import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Die Skripte laufen mit einer erfundenen Konfiguration, und im PATH stehen Attrappen vor den echten Programmen:
// nichts davon erreicht einen Server. Jede Attrappe schreibt ihre Argumente nach calls.
function run(t: { after(fn: () => void): void }, script: string, config: Record<string, string>, stubs: Record<string, string>, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'shipli-infra-'));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, 'bin'));
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, 'bin', name), `#!/bin/bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  for (const [name, text] of Object.entries(config)) writeFileSync(join(dir, name), text);
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, SHIPLI_ENV: join(dir, 'shipli.env'), KUBECONFIG: join(dir, 'kubeconfig') };
  const r = spawnSync('bash', [script, ...args], { env, encoding: 'utf8' });
  return { out: r.stdout + r.stderr, calls: readFileSync(calls, 'utf8') };
}
const example = readFileSync('install/shipli.env.example', 'utf8');

test('manifests-sync.sh zeigt die Schlüssel des Backups nicht im Vergleich', (t) => {
  const { out } = run(t, 'infra/manifests-sync.sh', {
    'shipli.env': `${example}\nSHIPLI_BACKUP_TARGET=s3://shipli@garage/\nSHIPLI_BACKUP_ENDPOINT=http://10.0.5.10:3900\n`,
    'backup-s3': 'AWS_ACCESS_KEY_ID=neue-kennung\nAWS_SECRET_ACCESS_KEY=neues-geheimnis\n',
  }, {
    // auf der Node liegt noch der alte Schlüssel
    ssh: `case "$*" in *backup.yaml*) sed -e 's/"\${SHIPLI_BACKUP_KEY_ID}"/"alte-kennung"/' -e 's/"\${SHIPLI_BACKUP_KEY}"/"altes-geheimnis"/' "${process.cwd()}/infra/backup.yaml";; esac`,
  });
  assert.match(out, /AWS_SECRET_ACCESS_KEY/, 'der Unterschied selbst bleibt sichtbar');
  for (const secret of ['neue-kennung', 'neues-geheimnis', 'alte-kennung', 'altes-geheimnis']) assert.ok(!out.includes(secret), secret);
});

test('release.sh: Passwort für zot nie in den Argumenten eines Programms', (t) => {
  const { calls } = run(t, 'deploy/release.sh', { 'shipli.env': example, 'zot-release': 'geheimes-passwort', kubeconfig: '' }, {
    kubectl: 'exit 1',
    // hält fest, ob die Anmeldung trotzdem ankommt
    docker: `tmp=$(sed -n 's/.*-v \\([^:]*\\):.*/\\1/p' <<<"$*"); [ -n "$tmp" ] && echo "docker-auth $(cat "$tmp/auth.json" 2>/dev/null | tr -d ' \\n')" >> "$(dirname "$0")/../calls"; true`,
    // bricht vor dem Ausrollen ab
    curl: `[ "$1" = -K ] && echo "curl-config $(cat "$2")" >> "$(dirname "$0")/../calls"; exit 22`,
  });
  const argv = calls.split('\n').filter((l) => /^(docker|curl|kubectl) /.test(l));
  assert.ok(argv.some((l) => l.startsWith('docker run')) && argv.some((l) => l.startsWith('curl ')), calls);
  for (const line of argv) assert.ok(!line.includes('geheimes-passwort'), line);
  const auth = Buffer.from('release:geheimes-passwort').toString('base64');
  assert.ok(calls.includes(`docker-auth {"auths":{"10.0.80.11:30500":{"auth":"${auth}"}}}`), calls);
  assert.ok(calls.includes('curl-config user = "release:geheimes-passwort"'), calls);
});

// haben die Server nicht dieselbe Einstellung, startet k3s auf der neuen Node nicht
test('k3s-node.sh: neuer Cluster verschlüsselt Secrets, eine Node übernimmt die Einstellung der ersten', (t) => {
  const config = (mode: string, first: string) => run(t, 'infra/k3s-node.sh', { 'shipli.env': example }, {
    ssh: `case "$*" in *encryption-config.json*) echo ${first};; *config.yaml*) sed 's/^/config /' >> "$(dirname "$0")/../calls";; *) cat >/dev/null;; esac`,
  }, ['10.0.80.12', mode]).calls;
  assert.match(config('join', 'true'), /^config secrets-encryption: true$/m);
  const old = config('join', 'false');
  assert.match(old, /^config secrets-encryption: false$/m);
  // gefragt wird die erste Node, nicht die neue
  assert.match(old, /ubuntu@10\.0\.80\.11 .*encryption-config\.json/);
  assert.match(old, /^config kubelet-arg: \[pod-max-pids=4096\]$/m);
});

test('secrets.sh: antwortet die API nicht, entsteht kein neues Datenbank-Passwort', (t) => {
  const apply = (error: string) => run(t, 'infra/secrets.sh', { 'shipli.env': example, kubeconfig: '' }, {
    kubectl: `case "$*" in *"get secret"*) echo "${error}" >&2; exit 1;; *"-f -"*) sed 's/^/yaml /' >> "$(dirname "$0")/../calls";; esac`,
  });
  assert.match(apply('Error from server (NotFound): secrets not found').calls, /^yaml {3}password: /m);
  const down = apply('The connection to the server was refused');
  assert.ok(!down.calls.includes('password: '), down.calls);
  assert.match(down.out, /cannot be read/);
});

test('Installer: Adressen müssen privat, frei und verschieden sein', (t) => {
  const fns = readFileSync('install/proxmox.sh', 'utf8').match(/^next_ip\(\)[\s\S]*?^check_ips\(\)[\s\S]*?^}$/m)![0];
  const bash = (code: string) => spawnSync('bash', ['-c', `set -euo pipefail
die() { echo "$*"; exit 1; }
ping() { [ "\${!#}" = 10.0.80.13 ]; }
nodes=(10.0.80.11 10.0.80.12); SHIPLI_API_VIP=10.0.80.13 SHIPLI_INGRESS_IP=10.0.80.20
${fns}
${code}`], { encoding: 'utf8' }).stdout.trim();
  assert.equal(bash('free_ip'), '10.0.80.14');
  assert.equal(bash('check_ips "${nodes[@]}" "$SHIPLI_INGRESS_IP"; echo gut'), 'gut');
  assert.match(bash('check_ips "$SHIPLI_API_VIP"'), /already answers/);
  assert.match(bash('nodes=(203.0.113.5); check_ips 203.0.113.5'), /not a private address/);
  assert.match(bash('nodes=(10.0.80.300); check_ips 10.0.80.300'), /not an IPv4/);
  assert.match(bash('nodes=(10.0.80.20); check_ips 10.0.80.20'), /used twice/);
});

const backupConfig = { 'shipli.env': `${example}\nSHIPLI_BACKUP_TARGET=s3://shipli@garage/\nSHIPLI_BACKUP_ENDPOINT=http://10.0.5.10:3900\n`, 'backup-s3': 'AWS_ACCESS_KEY_ID=k\nAWS_SECRET_ACCESS_KEY=s\n', kubeconfig: '' };
const dumpBackup = (volume: string, at: string, namespace = 'shipli-system', pvcName = 'shipli-db-dumps', state = 'Completed') => ({ metadata: { name: `b-${volume}` },
  status: { state, url: `s3://x?backup=b-${volume}`, volumeName: volume, volumeSize: '1073741824', snapshotCreatedAt: at, labels: { KubernetesStatus: JSON.stringify({ namespace, pvcName }) } } });
/** Attrappe für kubectl; phase: wie der Pod endet, der den Dump einspielt. */
const restoreCluster = (phase = 'Succeeded') => ({
  sleep: '',
  kubectl: `case "$*" in
  *"get pvc shipli-db-dumps"*) echo -n vol-neu ;;
  *"get backups.longhorn.io"*) cat <<'JSON'
${JSON.stringify({ items: [dumpBackup('vol-alt', '2026-12-01T10:00:05Z'), dumpBackup('vol-neu', '2026-12-02T10:00:05Z'), dumpBackup('vol-app', '2026-12-02T10:00:06Z', 'shipli-u-anna', 'blog-data'),
    dumpBackup('vol-halb', '2026-12-02T11:00:05Z', 'shipli-system', 'shipli-db-dumps', 'Error'), { metadata: { name: 'b-leer' } }] })}
JSON
  ;;
  *"SELECT count(*) FROM restores"*) echo 0 ;;
  *"{.status.phase}"*) echo -n ${phase} ;;
  *"{.status.restoreInitiated}"*) echo -n "true false detached unknown" ;;
  *"{.spec.size}"*) echo -n 2147483648 ;;
  *"-f -"*) sed 's/^/yaml /' >> "$(dirname "$0")/../calls" ;;
esac`,
});

test('shipli restore shipli-db: Liste, Einspielen, und Shipli läuft danach in jedem Fall wieder', (t) => {
  process.env.SHIPLI_YES = '1';
  t.after(() => { delete process.env.SHIPLI_YES; });
  const go = (phase: string, ...args: string[]) => run(t, 'install/restore.sh', backupConfig, restoreCluster(phase), ['shipli-db', ...args]);

  const list = go('Succeeded');
  assert.match(list.out, /^2026-12-02T10:00Z\tthis cluster\n2026-12-01T10:00Z\tearlier cluster\n/);
  assert.ok(!/scale|yaml/.test(list.calls), list.calls);
  assert.match(go('Succeeded', '2026-12-02T11:00Z').out, /no backup from/); // unvollständig
  assert.match(go('Succeeded', 'latest').out, /no backup from/); // im neuen Cluster wäre das die leere Datenbank

  const up = (calls: string) => {
    const down = calls.indexOf('--replicas=0');
    assert.ok(down > 0 && calls.indexOf('scale deploy/shipli --replicas=2', down) > down && calls.indexOf('scale deploy/zot-sync deploy/wiederherstellen --replicas=1', down) > down, calls);
    assert.ok(calls.indexOf('"suspend":false') > calls.indexOf('"suspend":true'), calls);
    assert.match(calls, /delete volumes\.longhorn\.io\/shipli-db-restore-\d+/);
  };
  const ok = go('Succeeded', '2026-12-01T10:00Z');
  assert.match(ok.out, /The Shipli database is restored from 2026-12-01T10:00Z/);
  up(ok.calls);
  assert.match(ok.calls, /^yaml spec: \{ fromBackup: "s3:\/\/x\?backup=b-vol-alt", size: "1073741824"/m);
  // das PV ist so gross wie das Volume wirklich, nicht wie das Backup
  assert.match(ok.calls, /^yaml {3}capacity: \{ storage: "2147483648" \}/m);
  assert.match(ok.calls, /^yaml {5}- \{ name: backup, persistentVolumeClaim: \{ claimName: shipli-db-restore \} \}/m);
  assert.match(ok.calls, /node scripts\/seal\.ts/);

  const failed = go('Failed', '2026-12-01T10:00Z');
  assert.match(failed.out, /the database is unchanged/);
  up(failed.calls);

  const undo = go('Succeeded', 'undo');
  assert.match(undo.out, /is restored\. Undo/);
  assert.match(undo.calls, /^yaml {5}- \{ name: backup, emptyDir: \{\} \}/m);
  assert.ok(!undo.calls.includes('kind: Volume\n'));
});

test('shipli restore <projekt>: Zeit und Art gehen unverändert an Shipli, ohne Backup-Ziel nichts', (t) => {
  process.env.SHIPLI_YES = '1';
  t.after(() => { delete process.env.SHIPLI_YES; });
  const { calls } = run(t, 'install/restore.sh', backupConfig, restoreCluster(), ['anna/blog', 'folder', '2026-12-01T10:00Z']);
  assert.match(calls, /^kubectl -n shipli-system exec deploy\/shipli -- node scripts\/restore\.ts anna\/blog folder 2026-12-01T10:00Z$/m);
  assert.match(run(t, 'install/restore.sh', backupConfig, restoreCluster(), []).out, /usage: shipli restore list/);
  const without = run(t, 'install/restore.sh', { 'shipli.env': example, kubeconfig: '' }, restoreCluster(), ['all']);
  assert.match(without.out, /there are no backups/);
  assert.equal(without.calls, '');
});

// das Skript aus dem Pod gegen ein echtes Postgres; in einer eigenen Datenbank, weil es alles darin löscht
const pg = process.env.DATABASE_URL;
const psql = (db: string, sql: string) => spawnSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-tAc', sql, db], { encoding: 'utf8' });
const major = (s: string) => Number(/(\d+)/.exec(s)?.[1]);
const pgSkip = !pg ? 'DATABASE_URL fehlt' : major(spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).stdout ?? '') < major(psql(pg, 'SHOW server_version').stdout ?? '') || !psql(pg, 'SELECT 1').stdout ? 'pg_dump fehlt oder ist älter als der Server'
  : psql(pg, 'SELECT rolcreatedb AND rolcreaterole OR rolsuper FROM pg_roles WHERE rolname = current_user').stdout.trim() !== 't' && 'darf keine Datenbank samt User anlegen';

test('Dump einspielen: alles oder nichts, der Stand davor bleibt als Dump', { skip: pgSkip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'shipli-dump-'));
  const name = `shipli_dump_${process.pid}`;
  const url = new URL(pg!);
  // wie im Cluster: der User besitzt die Datenbank und ist kein Superuser
  assert.equal(psql(pg!, `CREATE ROLE ${name} LOGIN PASSWORD 'test'`).stderr, '');
  assert.equal(psql(pg!, `CREATE DATABASE ${name} OWNER ${name}`).stderr, '');
  Object.assign(url, { pathname: `/${name}`, username: name, password: 'test' });
  t.after(() => { psql(pg!, `DROP DATABASE ${name} WITH (FORCE)`); psql(pg!, `DROP ROLE ${name}`); rmSync(dir, { recursive: true }); });
  for (const d of ['backup', 'dumps', 'tmp']) mkdirSync(join(dir, d));
  const yaml = readFileSync('install/db-restore.yaml', 'utf8');
  const script = /- -ec\n +- \|\n([\s\S]*?)\n {6}resources:/.exec(yaml)![1].replace(/^ {10}/gm, '')
    .replaceAll('$$', '$') // das macht Kubernetes in command
    .replace(/\/(dumps|backup|tmp)(?=\/)/g, (_, d) => join(dir, d));
  const pod = (files: string, more = {}) => spawnSync('sh', ['-ec', script], { encoding: 'utf8', env: { ...process.env, PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: name, FILES: join(dir, files), WITHOUT_DUMP: '', ...more } });
  const q = (sql: string) => psql(url.href, sql).stdout.trim();
  const init = () => assert.equal(spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', 'db/schema.sql', url.href], { encoding: 'utf8' }).status, 0);

  init();
  q("INSERT INTO users (email, name, password_hash) VALUES ('a@b.c', 'anna', 'x')");
  q("INSERT INTO projects (user_id, name, repo) SELECT id, 'blog', 'r' FROM users");
  q("INSERT INTO restores (project_id, kind, source, at) SELECT id, 'folder', 'b', now() FROM projects");
  assert.equal(spawnSync('pg_dump', ['-Fc', '-f', join(dir, 'backup/shipli-20261201T0950Z.dump'), url.href]).status, 0);
  writeFileSync(join(dir, 'backup/shipli-20261201T0850Z.dump'), 'älter und kaputt');

  // danach kam etwas dazu, auch eine Tabelle, die der Dump nicht kennt und die auf eine von ihm zeigt
  q("INSERT INTO users (email, name, password_hash) VALUES ('d@e.f', 'neu', 'x')");
  q('CREATE TABLE spaeter (id int REFERENCES projects)');
  const r = pod('backup/shipli-*.dump');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Dump: shipli-20261201T0950Z\.dump\nRestored: 1 users, 1 projects/);
  assert.equal(q('SELECT string_agg(name, \',\') FROM users'), 'anna');
  assert.equal(q("SELECT to_regclass('spaeter') IS NULL"), 't');
  assert.equal(q('SELECT status FROM restores'), 'failed');
  init(); // Shipli spielt beim Start sein Schema ein, und neue Zeilen bekommen die nächste Nummer
  q("INSERT INTO projects (user_id, name, repo) SELECT id, 'zwei', 'r' FROM users");
  assert.equal(q('SELECT count(*) FROM projects'), '2');

  // zurück auf den Stand davor
  const undo = pod('dumps/before-restore-*.dump');
  assert.equal(undo.status, 0, undo.stderr);
  assert.equal(q('SELECT string_agg(name, \',\' ORDER BY id) FROM users'), 'anna,neu');
  assert.equal(readdirSync(join(dir, 'dumps')).length, 1);

  // kaputter Dump: nichts ändert sich
  writeFileSync(join(dir, 'backup/shipli-20261201T1050Z.dump'), 'kaputt');
  assert.notEqual(pod('backup/shipli-*.dump').status, 0);
  assert.equal(q('SELECT count(*) FROM users'), '2');
  assert.match(pod('backup/nichts-*.dump').stderr, /no dump in this backup/);
});

// save() schreibt die Konfiguration nach jedem update neu, was in der Liste fehlt, ist danach weg
test('Installer behält beim Speichern jede Einstellung aus der Vorlage', () => {
  const script = readFileSync('install/proxmox.sh', 'utf8');
  const saved = script.match(/\n {3}for v in ([\s\S]*?); do/)![1].split(/[\s\\]+/);
  const known = [...example.matchAll(/^#?(SHIPLI_\w+)=/gm)].map((m) => m[1]);
  assert.ok(known.length > 10);
  assert.deepEqual(known.filter((v) => !saved.includes(v)), []);
});

// ein Tag kann jemand nachträglich austauschen, die Prüfsumme nicht
test('Images und GitHub Actions stehen mit Prüfsumme da', () => {
  const read = (files: string[], pattern: RegExp) => files.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(pattern)].map((m) => `${f}: ${m[1]}`));
  const manifests = readdirSync('infra/manifests').map((f) => `infra/manifests/${f}`);
  const images = [
    ...read([...manifests, 'infra/backup.yaml', 'infra/isolation-test.sh', 'deploy/shipli.yaml', 'install/db-restore.yaml'], /^\s+(?:- )?image: (\S+)/gm),
    ...read(['Dockerfile'], /^FROM (\S+)/gm),
    ...read(['deploy/release.sh'], /(quay\.io\/\S+)/g),
  ].filter((i) => !i.endsWith('${SHIPLI_IMAGE}')); // das setzt infra/rollout.sh selbst auf den Digest
  assert.ok(images.length >= 7, images.join('\n'));
  assert.deepEqual(images.filter((i) => !/@sha256:[0-9a-f]{64}$/.test(i)), []);
  const actions = read(readdirSync('.github/workflows').map((f) => `.github/workflows/${f}`), /uses: (\S+)/g);
  assert.ok(actions.length >= 5);
  assert.deepEqual(actions.filter((a) => !/@[0-9a-f]{40}$/.test(a)), []);
});
