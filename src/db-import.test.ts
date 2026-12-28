import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { V1Job, V1Secret } from '@kubernetes/client-node';
import postgres from 'postgres';
import { acceptInvite, createInvite, userBySession } from './auth.ts';
import { importState, lastImport, sendChunk, startImport, syncImports } from './db-import.ts';
import { sql } from './db.ts';
import { projectOfPod } from './metrics.ts';
import { createProject } from './projects.ts';

// Import von Anfang bis Ende: nachgebaute Kubernetes-API auf localhost, der Job läuft als eigener Prozess gegen Postgres
const url = process.env.DATABASE_URL;
const psql = () => { try { return !!execFileSync('psql', ['--version']); } catch { return false; } };
const db = { skip: !url ? 'DATABASE_URL fehlt' : !psql() && 'psql fehlt' };
const suffix = randomBytes(3).toString('hex');
const target = `shipli_import_${suffix}`;
const dir = mkdtempSync(join(tmpdir(), 'shipli-import-'));

const secrets = new Map<string, V1Secret>();
const jobs: V1Job[] = [];
const bodies: string[] = []; // alles, was Shipli an Kubernetes schickt, ausser Secrets
let pod: { child?: ChildProcess; result: string; log: string; running: boolean } | undefined;
let refuse: 'secrets' | 'jobs' | undefined;
const children: ChildProcess[] = [];

function startPod(job: V1Job) {
  const { command, env } = job.spec!.template.spec!.containers[0];
  const p: NonNullable<typeof pod> = { result: join(dir, randomBytes(4).toString('hex')), log: '', running: true };
  const { hostname, port } = new URL(url!);
  const own = Object.fromEntries(env!.map((e) => [e.name, e.valueFrom ? secrets.get(e.valueFrom.secretKeyRef!.name!)?.stringData?.[e.valueFrom.secretKeyRef!.key] ?? '' : e.value ?? '']));
  p.child = spawn(command![0], [command![1], command![2].replace('/dev/termination-log', p.result)], {
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...own, PGHOST: hostname, PGPORT: port || '5432', PGUSER: target, PGPASSWORD: target, PGDATABASE: target },
  });
  children.push(p.child);
  p.child.stdout!.on('data', (d) => { p.log += d; });
  p.child.on('exit', () => { p.running = false; });
  pod = p;
}

const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { pathname } = new URL(req.url!, 'http://x');
  const last = pathname.split('/').at(-1)!;
  const json = (value: unknown, status = 200) => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  if (/^\/apis?\/([^/]+\/)?v1$/.test(pathname)) return json({ resources: [{ kind: 'NetworkPolicy', name: 'networkpolicies', namespaced: true }] });
  if (req.method === 'POST' && last === refuse) return json({ kind: 'Status', code: 403, message: `forbidden: ${body}` }, 403);
  if (pathname.includes('/secrets')) {
    if (req.method === 'POST') { const s = JSON.parse(body) as V1Secret; secrets.set(s.metadata!.name!, s); return json(s, 201); }
    if (req.method === 'PATCH') { secrets.get(last)!.metadata!.ownerReferences = JSON.parse(body)[0].value; return json({}); }
    return json({}, secrets.delete(last) ? 200 : 404);
  }
  if (body) bodies.push(body);
  if (req.method === 'POST' && last === 'jobs') { jobs.push(JSON.parse(body)); return json({ metadata: { ...jobs.at(-1)!.metadata, uid: 'job-uid' } }, 201); }
  if (last === 'log') return void res.end(pod!.log.trim().split('\n').at(-1));
  if (last === 'pods') {
    if (!pod) return json({ items: [] });
    const state = pod.running ? { running: {} } : { terminated: { exitCode: 0, message: existsSync(pod.result) ? readFileSync(pod.result, 'utf8') : undefined } };
    return json({ items: [{ metadata: { name: 'pod-1' }, status: { podIP: '127.0.0.1', phase: pod.running ? 'Running' : 'Succeeded', containerStatuses: [{ name: 'load', state }] } }] });
  }
  if (pathname.includes('/clusters/')) return json({ spec: { instances: 1 }, status: { phase: 'Cluster in healthy state', readyInstances: 1 } });
  if (req.method === 'PATCH') return json(JSON.parse(body));
  return json({ kind: 'Status', code: 404 }, 404);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
process.env.KUBECONFIG = join(dir, 'config');
writeFileSync(process.env.KUBECONFIG, JSON.stringify({
  apiVersion: 'v1', kind: 'Config', 'current-context': 'test', users: [{ name: 'test', user: {} }],
  clusters: [{ name: 'test', cluster: { server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'insecure-skip-tls-verify': true } }], contexts: [{ name: 'test', context: { cluster: 'test', user: 'test' } }],
}));
after(async () => {
  for (const c of children) c.kill('SIGKILL');
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true });
  if (!url) return;
  await sql`DELETE FROM users WHERE name LIKE ${'i' + suffix + '%'}`;
  await sql`DELETE FROM invites WHERE name LIKE ${'i' + suffix + '%'}`;
  await sql.unsafe(`DROP DATABASE IF EXISTS ${target} WITH (FORCE)`);
  await sql.unsafe(`DROP ROLE IF EXISTS ${target}`);
  await sql.end();
});

async function newProject(tag: string) {
  const name = `i${suffix}-${tag}`;
  const user = (await userBySession(await acceptInvite(await createInvite(`${name}@example.com`, name, false), 'langes-passwort')))!;
  const id = await createProject(user, tag, 'https://github.com/lueli11/webseite');
  await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${id}, 512)`;
  return { user, id };
}
async function settled(user: Awaited<ReturnType<typeof newProject>>['user'], id: number) {
  for (const until = Date.now() + 60_000; Date.now() < until;) {
    const s = await importState(user, id);
    if (s?.status !== 'running') return s!;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Import endet nicht');
}

test('Import aus einer Datei: Stand überlebt ein Neuladen, volle Datenbank braucht den Projektnamen, nur der Besitzer kommt heran', db, async () => {
  // ohne Superuser, wie die Rolle app bei CloudNativePG
  await sql.unsafe(`CREATE ROLE ${target} LOGIN PASSWORD '${target}'`);
  await sql.unsafe(`CREATE DATABASE ${target} OWNER ${target}`);
  const { user, id } = await newProject('datei');
  const other = await newProject('fremd');
  const text = new Uint8Array(Buffer.from('CREATE TABLE t (x int);\nINSERT INTO t VALUES (7);\n'));
  await assert.rejects(startImport(other.user, id, { size: 1 }), /Projekt nicht gefunden/);
  await assert.rejects(startImport(user, id, { size: 0 }), /auswählen/);
  await assert.rejects(startImport(user, id, { size: 513 * 2 ** 20 }), /grösser als die Datenbank/);
  await assert.rejects(startImport(user, id, { size: 1, confirm: 'falsch' }), /genau "datei"/);
  await sql`UPDATE users SET memory_limit = 128 WHERE id = ${user.id}`;
  await assert.rejects(startImport(user, id, { size: 1 }), /256 MiB RAM/);
  await sql`UPDATE users SET memory_limit = 2048 WHERE id = ${user.id}`;
  assert.equal(await importState(user, id), undefined);
  assert.equal(jobs.length, 0);

  const run = async (confirm?: string) => {
    pod = undefined;
    const { id: importId, token } = await startImport(user, id, { size: text.length, confirm });
    // der Pod kommt erst noch
    assert.equal(await sendChunk(user, id, importId, token!, 0, true, text), 503);
    assert.deepEqual([(await importState(user, id))!.status, (await importState(user, id))!.phase], ['running', 'start']);
    await assert.rejects(startImport(user, id, { size: 1 }), /läuft schon ein Import/);
    assert.equal(await sendChunk(other.user, id, importId, token!, 0, true, text), 410);
    assert.equal(await sendChunk(other.user, other.id, importId, token!, 0, true, text), 410);
    startPod(jobs.at(-1)!);
    assert.equal(await importState(other.user, id), undefined);
    for (let status, until = Date.now() + 60_000; status !== 200;) {
      assert.ok(Date.now() < until, 'Einspieler antwortet nicht');
      assert.notEqual(await sendChunk(user, id, importId, 'f'.repeat(64), 0, true, text), 200);
      status = await sendChunk(user, id, importId, token!, 0, true, text);
      assert.ok(status === 200 || status === 503, String(status));
      await new Promise((r) => setTimeout(r, 50));
    }
    const s = await settled(user, id);
    assert.equal(await sendChunk(user, id, importId, token!, 0, true, text), 410);
    return s;
  };
  const first = await run();
  assert.deepEqual([first.status, first.message, first.bytes > 40], ['done', '', true]);
  const refused = await run();
  assert.deepEqual([refused.status, refused.code], ['failed', 'not_empty']);
  assert.equal((await run('datei')).status, 'done');
  const check = postgres(url!.replace(/\/[^/]*$/, `/${target}`), { max: 1 });
  assert.deepEqual([...await check`SELECT x FROM t`], [{ x: 7 }]);
  await check.end();
  // ein Eintrag pro Projekt, und die Pods zählen in der Messung zu ihm
  assert.equal((await sql`SELECT 1 FROM database_imports WHERE project_id = ${id}`).length, 1);
  assert.equal(projectOfPod(`${jobs[0].metadata!.name}-abcde`), 'datei');
  // neu angelegte Datenbank: der alte Import zählt nicht mehr
  await sql`UPDATE project_databases SET created_at = now() + interval '1 second' WHERE project_id = ${id}`;
  assert.equal(await lastImport(user.id, id), undefined);
});

test('Import über eine URL: das Passwort steht nur im Secret, und das verschwindet, sobald der Job läuft', db, async () => {
  const { user, id } = await newProject('url');
  const source = 'postgres://geheimuser:geheimespasswort@geheimerhost.invalid/geheimedb';
  const leaks = async () => {
    const rows = await sql`SELECT row_to_json(i)::text AS r FROM database_imports i WHERE project_id = ${id}`;
    for (const text of [...bodies, ...rows.map((r) => r.r as string)]) assert.doesNotMatch(text, /geheim(user|espasswort|erhost|edb)/);
  };
  const logged: unknown[] = [];
  const original = { error: console.error, warn: console.warn, log: console.log };
  for (const k of ['error', 'warn', 'log'] as const) console[k] = (...args: unknown[]) => { logged.push(...args); };
  try {
    // lehnt Kubernetes ab, bleibt nichts zurück, und die Antwort (sie zitiert hier das Secret) geht nirgends hin
    for (const what of ['secrets', 'jobs'] as const) {
      refuse = what;
      await assert.rejects(startImport(user, id, { url: source }), (err: Error) => !/geheimespasswort/.test(JSON.stringify([err.message, err])));
      assert.deepEqual([secrets.size, (await sql`SELECT 1 FROM database_imports WHERE project_id = ${id}`).length], [0, 0]);
    }
    refuse = undefined;
    pod = undefined;
    const started = await startImport(user, id, { url: source });
    assert.equal(started.token, undefined);
    const [secret] = secrets.values();
    assert.equal(JSON.parse(secret.stringData!.source).password, 'geheimespasswort');
    assert.deepEqual(secret.metadata!.ownerReferences!.map((o) => [o.kind, o.uid]), [['Job', 'job-uid']]);
    await syncImports();
    assert.equal(secrets.size, 1); // der Pod braucht es noch
    await leaks();
    startPod(jobs.at(-1)!);
    await syncImports();
    assert.equal(secrets.size, 0);
    const s = await settled(user, id);
    assert.deepEqual([s.status, s.message], ['failed', 'Die Adresse der anderen Datenbank gibt es nicht']);
    await leaks();
  } finally {
    Object.assign(console, original);
    refuse = undefined;
  }
  assert.doesNotMatch(JSON.stringify(logged), /geheim(user|espasswort|erhost|edb)/);
});

test('Import: ein Pod, der nie kommt oder ohne Ergebnis verschwindet, bleibt nicht ewig „läuft“', db, async () => {
  const { user, id } = await newProject('weg');
  pod = undefined;
  await startImport(user, id, { url: 'postgres://u:p@db.example.com/d' });
  await syncImports();
  assert.equal((await lastImport(user.id, id))!.status, 'running');
  // den Job gibt es nicht mehr
  await sql`UPDATE database_imports SET created_at = now() - interval '2 minutes' WHERE project_id = ${id}`;
  await sql`UPDATE project_databases SET created_at = now() - interval '1 hour' WHERE project_id = ${id}`;
  await syncImports();
  const gone = (await lastImport(user.id, id))!;
  assert.deepEqual([gone.status, gone.code, secrets.size], ['failed', 'unknown', 0]);

  // abgestürzt ohne Ergebnis: kein Text aus dem Pod, aber ein Ende
  await startImport(user, id, { size: 1 });
  pod = { result: join(dir, 'nichts'), log: '', running: false };
  const crashed = await settled(user, id);
  assert.deepEqual([crashed.status, crashed.code], ['failed', 'internal']);
});
