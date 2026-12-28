import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DUMP_PORT, DUMP_SERVER, dumpManifests } from './db-dump.ts';

// Der Server läuft wie im Job als eigener Prozess, nur pg_dump ist nachgebaut
const dir = mkdtempSync(join(tmpdir(), 'shipli-dump-'));
const linux = { skip: process.platform !== 'linux' && 'os.memfd_create gibt es nur auf Linux' };
const children: ReturnType<typeof spawn>[] = [];
after(() => {
  for (const c of children) c.kill('SIGKILL');
  rmSync(dir, { recursive: true });
});

async function dumper(pgDump: string) {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as AddressInfo;
  await new Promise((r) => free.close(r));
  const bin = mkdtempSync(join(dir, 'bin-'));
  writeFileSync(join(bin, 'pg_dump'), `#!/bin/sh\n${pgDump}\n`);
  chmodSync(join(bin, 'pg_dump'), 0o755);
  const child = spawn('python3', ['-c', DUMP_SERVER.replace(String(DUMP_PORT), String(port))], { cwd: bin, stdio: 'ignore', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DUMP_TOKEN: 'geheim' } });
  children.push(child);
  const ended = once(child, 'exit');
  const get = (token?: string, signal?: AbortSignal) => fetch(`http://127.0.0.1:${port}/`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal });
  for (let i = 0; !await get().catch(() => undefined); i++) {
    if (i > 100) throw new Error('Server startet nicht');
    await new Promise((r) => setTimeout(r, 50));
  }
  return { get, ended, bin };
}

test('Dump: nur mit Token, genau einmal, danach endet der Pod', linux, async () => {
  const { get, ended, bin } = await dumper('echo "$@" > args; cat daten');
  const sql = 'INSERT INTO x VALUES (1);\n'.repeat(200_000);
  writeFileSync(join(bin, 'daten'), gzipSync(sql, { level: 0 }));
  for (const token of [undefined, 'falsch', 'geheim2']) assert.equal((await get(token)).status, 403);
  assert.equal(existsSync(join(bin, 'args')), false);
  const res = await get('geheim');
  assert.equal(res.status, 200);
  assert.equal(gunzipSync(Buffer.from(await res.arrayBuffer())).toString(), sql);
  assert.deepEqual(await ended, [0, null]);
  await assert.rejects(get('geheim'));
});

test('Dump: scheitert pg_dump, kommt der Grund, und eine halbe Datei gilt nie als ganze', linux, async () => {
  const early = await dumper('echo "pg_dump: error: connection refused" >&2; exit 1');
  const res = await early.get('geheim');
  assert.deepEqual([res.status, await res.text()], [500, 'pg_dump: error: connection refused\n']);
  const late = await dumper('echo anfang; sleep 0.2; exit 1');
  const half = await late.get('geheim');
  assert.equal(half.status, 200);
  await assert.rejects(half.text());
});

test('Dump: bricht der Browser ab, hört pg_dump auf', linux, async () => {
  const { get, ended, bin } = await dumper('echo $$ > pid; exec yes');
  const abort = new AbortController();
  await get('geheim', abort.signal);
  abort.abort();
  await ended;
  assert.throws(() => process.kill(Number(readFileSync(join(bin, 'pid'), 'utf8')), 0), { code: 'ESRCH' });
});

test('Dump-Job: Passwort per secretKeyRef, eingesperrt, nur Shipli kommt hinein', () => {
  const [policy, job] = dumpManifests('nino', 'blog', 'geheim') as any[];
  const pod = job.spec.template;
  for (const o of [policy, job]) assert.equal(o.metadata.namespace, 'shipli-u-nino');
  // sonst schickte der Service der App Besucher zum Dump, oder die Policy der Datenbank öffnete ihm die Kubernetes-API
  for (const key of ['shipli/project', 'cnpg.io/cluster']) assert.equal(pod.metadata.labels[key], undefined);
  assert.equal(pod.metadata.labels[policy.spec.podSelector.matchExpressions[0].key], 'blog');
  // ein Eintrag mit beiden Selektoren: zwei Einträge liessen jeden Pod namens shipli hinein
  assert.deepEqual(policy.spec.ingress, [{
    _from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'shipli-system' } }, podSelector: { matchLabels: { app: 'shipli' } } }],
    ports: [{ protocol: 'TCP', port: DUMP_PORT }],
  }]);
  const [container] = pod.spec.containers;
  assert.deepEqual(container.env.find((e: any) => e.name === 'PGPASSWORD'), { name: 'PGPASSWORD', valueFrom: { secretKeyRef: { name: 'blog-db-app', key: 'password' } } });
  assert.deepEqual(container.env.filter((e: any) => e.value).map((e: any) => e.name), ['DUMP_TOKEN', 'PGHOST']);
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.equal(container.securityContext.readOnlyRootFilesystem, true);
  assert.equal(job.spec.ttlSecondsAfterFinished, 0);
});
