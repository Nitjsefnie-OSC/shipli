import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import postgres from 'postgres';
import { LOAD_PORT, LOADER, loadError, loadManifests, parseSource, readResult, type LoadResult } from './db-load.ts';
import { translator } from './i18n.ts';

// Der Job läuft als eigener Prozess gegen ein echtes Postgres, mit einer Rolle ohne Superuser wie bei CloudNativePG
const version = (tool: string) => { try { return Number(/\d+/.exec(execFileSync(tool, ['--version'], { encoding: 'utf8' }))![0]); } catch { return 0; } };
const url = process.env.DATABASE_URL;
const real = { skip: !url ? 'DATABASE_URL fehlt' : !version('psql') && 'psql fehlt' };
const name = `shipli_import_${randomBytes(3).toString('hex')}`;
const source = `${name}_alt`;
const dir = mkdtempSync(join(tmpdir(), 'shipli-load-'));
const admin = real.skip ? undefined : postgres(url!, { max: 1, onnotice: () => {} });
const server = new URL(url ?? 'postgres://x@127.0.0.1/x');
const connect = (database: string) => postgres({ host: server.hostname, port: Number(server.port || 5432), user: name, password: name, database, max: 1, onnotice: () => {} });
let db: ReturnType<typeof connect>;
let dumpSkip: string | undefined;
before(async () => {
  if (!admin) return;
  await admin.unsafe(`CREATE ROLE ${name} LOGIN PASSWORD '${name}'`);
  for (const d of [name, source]) await admin.unsafe(`CREATE DATABASE ${d} OWNER ${name}`);
  db = connect(name);
  const [{ v }] = await admin`SELECT current_setting('server_version_num')::int / 10000 AS v`;
  if (version('pg_dump') < v) dumpSkip = `pg_dump ist älter als Postgres ${v}`;
});
const children: ChildProcess[] = [];
after(async () => {
  for (const c of children) c.kill('SIGKILL');
  rmSync(dir, { recursive: true });
  if (!admin) return;
  await db.end();
  for (const d of [name, source]) await admin.unsafe(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`);
  await admin.unsafe(`DROP ROLE ${name}`);
  await admin.end();
});

type Options = { replace?: boolean; dbLimit?: number; fileLimit?: number; patch?: (script: string) => string; from?: object };
/** Startet den Einspieler; put schickt ein Stück und wiederholt es, bis er antwortet. */
async function loader({ replace = false, dbLimit = 2 ** 30, fileLimit = 2 ** 30, patch = (s) => s, from }: Options = {}) {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as AddressInfo;
  await new Promise((r) => free.close(r));
  const file = join(dir, randomBytes(4).toString('hex'));
  // ohne die halbe Sekunde am Schluss, hier wartet kein Browser auf die letzte Antwort
  const script = patch(LOADER.replace('time.sleep(0.5)\n    os._exit', 'time.sleep(0.02)\n    os._exit').replace('/dev/termination-log', file).replace(`('', ${LOAD_PORT})`, `('127.0.0.1', ${port})`));
  const child: ChildProcess = spawn('python3', ['-c', script], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env, PYTHONIOENCODING: 'utf-8', LOAD_TOKEN: 'geheim', LOAD_SOURCE: from ? JSON.stringify(from) : '', REPLACE: replace ? '1' : '', DB_LIMIT: String(dbLimit), FILE_LIMIT: String(fileLimit), SECONDS_LEFT: '120',
      PGHOST: server.hostname, PGPORT: server.port || '5432', PGUSER: name, PGPASSWORD: name, PGDATABASE: name,
    },
  });
  children.push(child);
  let stderr = '';
  child.stderr!.on('data', (d) => { stderr += d; });
  const ended = once(child, 'exit').then(([code]) => {
    assert.ok(existsSync(file), stderr);
    const message = readFileSync(file, 'utf8');
    assert.ok(Buffer.byteLength(message) <= 4096);
    const result = readResult(message)!;
    assert.equal(code, result.ok ? 0 : 1);
    return result;
  });
  const put = async (data: Uint8Array | string, offset: number, last: boolean, token = 'geheim') => {
    // nach Uhrzeit: ist die Maschine beschäftigt, braucht Python für den Start auch einmal zehn Sekunden
    for (const until = Date.now() + 60_000; Date.now() < until && child.exitCode === null;) {
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'X-Offset': String(offset), 'X-Last': last ? '1' : '0' }, body: data as BodyInit }).catch(() => undefined);
      if (res && res.status !== 503) return res.status;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (child.exitCode === null) throw new Error(`Einspieler antwortet nicht: ${stderr}`);
    return undefined;
  };
  return { put, ended, child };
}
async function load(data: Uint8Array | string, options?: Options): Promise<LoadResult> {
  const { put, ended } = await loader(options);
  await put(data, 0, true);
  return ended;
}
const reason = (r: LoadResult) => loadError(r, 1024).message;

/** Datenbank mit bekanntem Inhalt; unchanged prüft, dass nach einem Fehler alles davon noch da ist. */
async function old() {
  await db.unsafe('DROP OWNED BY CURRENT_USER CASCADE; CREATE SCHEMA IF NOT EXISTS public AUTHORIZATION pg_database_owner');
  await db.unsafe('CREATE TABLE alt (x int); INSERT INTO alt VALUES (42); CREATE SCHEMA zwei; CREATE TABLE zwei.auch ()');
}
async function unchanged() {
  assert.deepEqual((await db`SELECT schemaname || '.' || tablename AS t FROM pg_tables WHERE tableowner = ${name} ORDER BY 1`).map((r) => r.t), ['public.alt', 'zwei.auch']);
  assert.deepEqual([...await db`SELECT x FROM alt`], [{ x: 42 }]);
}

const entry = (what: string, type: string, sql: string, owner = 'neondb_owner') => `--\n-- Name: ${what}; Type: ${type}; Schema: public; Owner: ${owner}\n--\n\n${sql}\n\n\n`;
const dump = (...entries: string[]) => `--\n-- PostgreSQL database dump\n--\n\n\\restrict abcDEF123\n\n-- Dumped from database version 17.2\n\nSET statement_timeout = 0;\nSET client_encoding = 'UTF8';\nSET standard_conforming_strings = on;\nSELECT pg_catalog.set_config('search_path', '', false);\nSET check_function_bodies = false;\n\n${entries.join('')}--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict abcDEF123\n\n`;
const table = entry('x', 'TABLE', 'CREATE TABLE public.x (\n    t text\n);\n\n\nALTER TABLE public.x OWNER TO neondb_owner;');
const rows = (...lines: string[]) => entry('x', 'TABLE DATA', `COPY public.x (t) FROM stdin;\n${lines.join('\n')}\n\\.`).replace('-- Name', '-- Data for Name');

test('Einspielen: Dump eines anderen Anbieters, ohne seine Rollen, Rechte und Extensions; die Daten bleiben Byte für Byte', real, async () => {
  // Zeilen, die im Skript selbst eine Bedeutung hätten
  const data = ['--', '-- Name: x; Type: ACL; Schema: public; Owner: y', '--', 'ALTER TABLE public.x OWNER TO neondb_owner;', 'COMMIT;', 'DROP TABLE x;', '-- PostgreSQL database dump complete', 'grüezi'];
  const r = await load(dump(
    entry('public', 'SCHEMA', 'CREATE SCHEMA public;\n\n\nALTER SCHEMA public OWNER TO neondb_owner;'),
    entry('pg_stat_statements', 'EXTENSION', 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA heroku_ext;', ''),
    entry('EXTENSION pg_stat_statements', 'COMMENT', "COMMENT ON EXTENSION pg_stat_statements IS 'x';", ''),
    table,
    entry('f()', 'FUNCTION', 'CREATE FUNCTION public.f() RETURNS text\n    LANGUAGE sql\n    AS $$\nSELECT \'\nALTER TABLE public.x OWNER TO jemand;\n\'\n$$;\n\n\nALTER FUNCTION public.f() OWNER TO neondb_owner;'),
    rows(...data),
    entry('TABLE x', 'ACL', 'GRANT ALL ON TABLE public.x TO anon;'),
    entry('DEFAULT PRIVILEGES FOR TABLES', 'DEFAULT ACL', 'ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public GRANT ALL ON TABLES TO anon;'),
    entry('p', 'PUBLICATION', 'CREATE PUBLICATION p FOR ALL TABLES;\n\n\nALTER PUBLICATION p OWNER TO neondb_owner;'),
    entry('waechter', 'EVENT TRIGGER', 'CREATE EVENT TRIGGER waechter ON ddl_command_start\n   EXECUTE FUNCTION public.f();'),
  ));
  assert.deepEqual([r.code, r.text, r.notes], ['', '', ['Extension pg_stat_statements', 'Publication p', 'Event-Trigger waechter']]);
  assert.deepEqual((await db`SELECT t FROM x`).map((x) => x.t), data);
  assert.match((await db`SELECT f() AS f`)[0].f, /OWNER TO jemand/);
  const [{ owner }] = await db`SELECT tableowner AS owner FROM pg_tables WHERE tablename = 'x'`;
  assert.equal(owner, name);
});

test('Einspielen: --clean und --create gehen auch', real, async () => {
  const script = dump(entry('app', 'DATABASE', 'CREATE DATABASE app WITH TEMPLATE = template0;\n\n\nALTER DATABASE app OWNER TO x;\n\n\\unrestrict abcDEF123\n\\connect app\n\\restrict abcDEF123\n\nSET statement_timeout = 0;'), table, rows('eins'))
    .replace('SET check_function_bodies = false;\n', "SET check_function_bodies = false;\n\nALTER TABLE ONLY public.x DROP CONSTRAINT x_pkey;\nDROP TABLE public.x;\nDROP SCHEMA public;\nDROP DATABASE app;\n");
  const r = await load(script, { replace: true });
  assert.deepEqual([r.code, r.text], ['', '']);
  assert.deepEqual([...await db`SELECT t FROM x`], [{ t: 'eins' }]);
});

test('Einspielen: volle Datenbank nur mit Bestätigung, dann ganz ersetzt', real, async () => {
  await old();
  const refused = await load(dump(table));
  assert.match(reason(refused), /nicht leer/);
  await unchanged();
  assert.equal((await load(dump(table), { replace: true })).ok, true);
  // ohne temporäre Tabellen: die des Einspielers räumt Postgres erst weg, wenn dessen Sitzung ganz zu ist
  assert.deepEqual((await db`SELECT tablename AS t FROM pg_tables WHERE tableowner = ${name} AND schemaname !~ '^pg_temp'`).map((r) => r.t), ['x']);
  assert.equal((await db`SELECT 1 FROM pg_namespace WHERE nspname = 'zwei'`).length, 0);
});

test('Einspielen: scheitert es, bleibt die alte Datenbank unverändert, und der Grund stimmt', real, async () => {
  await old();
  const begin = 'CREATE TABLE neu (x int);\nINSERT INTO neu VALUES (1);\n';
  const full = dump(table, rows('eins', 'zwei'));
  const cases: [string, string | Uint8Array, RegExp][] = [
    ['Fehler am Schluss', `${begin}SELECT 1 / 0;`, /abgelehnt: division by zero/],
    ['COMMIT mittendrin', `${begin}COMMIT;\nCREATE TABLE noch ();`, /mittendrin ein COMMIT/],
    ['ROLLBACK', `${begin}ROLLBACK;\nCREATE TABLE noch ();`, /mittendrin ein ROLLBACK/],
    ['ROLLBACK und neue Transaktion', `${begin}ROLLBACK;\nBEGIN READ WRITE;\nCREATE TABLE noch ();`, /abgelehnt/],
    ['Shell', `${begin}\\! touch ${dir}/shell\n`, /psql-Befehle/],
    ['copy program', `${begin}\\copy neu from program 'touch ${dir}/shell'\n`, /psql-Befehle/],
    ['COPY PROGRAM', `${begin}COPY neu FROM PROGRAM 'touch ${dir}/shell';`, /abgelehnt: permission denied/],
    ['connect', `${begin}\\connect ${source}\nDROP TABLE alt;`, /psql-Befehle/],
    ['offenes Hochkomma', `${begin}INSERT INTO neu SELECT 'offen`, /abgelehnt/],
    ['offenes COPY', `${begin}COPY neu FROM stdin;\n2\n`, /abgelehnt/],
    ['offenes COPY von Text', 'CREATE TABLE neu (t text);\nCOPY neu FROM stdin;\n2\n', /hört mittendrin auf/],
    ['abgeschnitten in den Daten', full.slice(0, full.indexOf('zwei')), /hört mittendrin auf/],
    ['abgeschnitten nach einem Eintrag', dump(table).split('--\n-- PostgreSQL database dump complete')[0], /hört mittendrin auf/],
    ['gzip abgeschnitten', gzipSync(full).subarray(0, -10), /hört mittendrin auf/],
    ['gzip beschädigt', gzipSync(full).fill(7, 40, 60), /hört mittendrin auf|abgelehnt/],
    ['Extension fehlt', dump(entry('postgis', 'EXTENSION', 'CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;', '')), /Extension postgis/],
    ['Supabase', dump(entry('p', 'TABLE', 'CREATE TABLE public.p (id uuid REFERENCES auth.users(id));')), /hängt an auth, .*Supabase/],
    ['Supabase-Rolle', dump(table, entry('x p', 'POLICY', 'CREATE POLICY p ON public.x TO authenticated USING (true);')), /hängt an authenticated/],
    ['leer', ' \n', /leer/],
    ['MySQL', '-- MySQL dump 10.13\n', /MySQL/],
    ['pg_dumpall', '--\n-- PostgreSQL database cluster dump\n--\n', /pg_dumpall/],
    ['PowerShell', Buffer.from('\uFEFF--\n', 'utf16le'), /UTF-16/],
    ['Zip', 'PK\x03\x04', /Zip/],
    ['Bild', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), /Dieses Format/],
    ['kaputtes Custom-Format', 'PGDMP\x01\x0f\x00kaputt', /pg_restore kann|neueren pg_dump/],
  ];
  for (const [what, data, expected] of cases) {
    const r = await load(data, { replace: true });
    assert.equal(r.ok, false, what);
    assert.match(reason(r), expected, what);
    await unchanged();
  }
  assert.equal(existsSync(join(dir, 'shell')), false);
});

test('Einspielen: Skript von Hand, mit BEGIN und COMMIT darum, ohne Strichpunkt am Schluss', real, async () => {
  for (const sql of ['BEGIN;\nCREATE TABLE hand (x int);\nCOMMIT;\n-- Ende\n', '\uFEFFCREATE TABLE hand (x int);\r\nINSERT INTO hand VALUES (1)', 'CREATE TABLE hand (x int);\nCOPY hand FROM stdin;\n1\n\\.\n']) {
    const r = await load(sql, { replace: true });
    assert.deepEqual([r.ok, r.text], [true, ''], sql);
    assert.equal((await db`SELECT 1 FROM pg_tables WHERE tablename = 'hand'`).length, 1);
  }
});

test('Datei in Stücken: doppelte zählen einmal, eine Lücke und ein falsches Token nie', real, async () => {
  const lines = Array.from({ length: 20_000 }, () => randomBytes(20).toString('hex'));
  // zwei Teile hintereinander, wie sie cat a.gz b.gz macht
  const text = Buffer.from(dump(table, rows(...lines)));
  const file = Buffer.concat([gzipSync(text.subarray(0, 5000)), gzipSync(text.subarray(5000))]);
  const { put, ended } = await loader({ replace: true });
  const step = 100_000;
  assert.equal(await put(file.subarray(0, step), 0, false, 'falsch'), 403);
  assert.equal(await put(file.subarray(step, 2 * step), step, false), 409);
  for (let at = 0; at < file.length; at += step) {
    const part = file.subarray(at, at + step);
    const last = at + step >= file.length;
    assert.equal(await put(part, at, last), 200);
    if (!last) assert.equal(await put(part, at, last), 200);
  }
  const r = await ended;
  assert.deepEqual([r.code, r.text], ['', '']);
  assert.deepEqual((await db`SELECT t FROM x`).map((x) => x.t), lines);
});

test('Grenzen: Datei zu gross, Datenbank voll, Upload bleibt aus, Tabelle gesperrt, Pod wird beendet', real, async () => {
  await old();
  assert.match(reason(await load(dump(table), { replace: true, fileLimit: 100 })), /grösser als die Datenbank/);

  const [{ size }] = await db`SELECT pg_database_size(current_database())::int AS size`;
  const r = await load("CREATE TABLE viel AS SELECT repeat('x', 1000) FROM generate_series(1, 100000);\nSELECT pg_sleep(20);", { replace: true, dbLimit: size + 20 * 2 ** 20 });
  assert.match(reason(r), /Der Platz reicht nicht/);

  const lost = await loader({ replace: true, patch: (s) => s.replace('IDLE = 180', 'IDLE = 1') });
  await lost.put('CREATE TABLE neu ();\n', 0, false);
  assert.match(reason(await lost.ended), /Hochladen brach ab/);

  const app = connect(name);
  await app.begin(async (tx) => {
    await tx`SELECT * FROM alt`;
    assert.match(reason(await load(dump(table), { replace: true, patch: (s) => s.replace("lock_timeout = '20s'", "lock_timeout = '1s'") })), /benutzt die Datenbank gerade/);
  });
  await app.end();

  const killed = await loader({ replace: true });
  await killed.put('CREATE TABLE neu ();\nSELECT pg_sleep(30);\n', 0, false);
  await new Promise((done) => setTimeout(done, 500));
  killed.child.kill('SIGTERM');
  assert.match(reason(await killed.ended), /Server hat den Import beendet/);
  await unchanged();
});

test('Custom-Format, Tar und fremde Datenbank: gleich wie das Original', real, async (t) => {
  if (dumpSkip) return t.skip(dumpSkip);
  const from = connect(source);
  await from.unsafe(`CREATE EXTENSION pgcrypto; CREATE SCHEMA laden; CREATE TYPE laden.art AS ENUM ('a', 'b');
    CREATE TABLE laden.kunde (id serial PRIMARY KEY, art laden.art, daten bytea); CREATE TABLE bestellung (kunde int REFERENCES laden.kunde);
    INSERT INTO laden.kunde (art, daten) SELECT 'b', gen_random_bytes(100) FROM generate_series(1, 5000); INSERT INTO bestellung SELECT id FROM laden.kunde;
    CREATE VIEW alle AS SELECT count(*) FROM laden.kunde; SELECT lo_from_bytea(4711, 'gross'); GRANT SELECT ON bestellung TO PUBLIC`);
  const sum = async (c: typeof from) => (await c`SELECT md5(string_agg(k::text, '' ORDER BY id)) AS sum, (SELECT count(*)::int FROM bestellung) AS n, convert_from(lo_get(4711), 'UTF8') AS lo, nextval('laden.kunde_id_seq')::int > 5000 AS seq FROM laden.kunde k`)[0];
  const original = await sum(from);
  const env = { ...process.env, PGPASSWORD: name };
  const dumped = (...args: string[]) => execFileSync('pg_dump', [`postgres://${name}@${server.host}/${source}`, ...args], { env, maxBuffer: 2 ** 28 });
  const remote = { host: server.hostname, port: Number(server.port || 5432), user: name, password: name, dbname: source, sslmode: 'prefer' };
  const custom = dumped('-Fc');
  const runs: [string, () => Promise<LoadResult>][] = [
    ['plain', () => load(dumped(), { replace: true })],
    ['plain, wie der Download', () => load(gzipSync(dumped('--no-owner', '--no-acl')), { replace: true })],
    ['clean und create', () => load(dumped('--clean', '--create'), { replace: true })],
    ['INSERT', () => load(dumped('--inserts'), { replace: true })],
    ['custom', () => load(custom, { replace: true })],
    ['tar', () => load(dumped('-Ft'), { replace: true })],
    ['URL', async () => (await loader({ replace: true, from: remote })).ended],
  ];
  for (const [what, run] of runs) {
    await db.unsafe('DROP OWNED BY CURRENT_USER CASCADE');
    const r = await run();
    assert.deepEqual([r.ok, r.text], [true, ''], what);
    assert.deepEqual(await sum(db), original, what);
  }

  await old();
  const half = await load(custom.subarray(0, custom.length / 2), { replace: true });
  assert.match(reason(half), /pg_restore kann die Datei nicht lesen/);
  await unchanged();

  // Supabase: nur die eigenen Schemas; hier spielt laden eines von ihnen
  await from.unsafe('CREATE SCHEMA auth; CREATE TABLE auth.users ()');
  const supabase = await (await loader({ replace: true, from: remote, patch: (s) => s.replace("'supabase_admin'", `'${name}'`) })).ended;
  assert.deepEqual([supabase.ok, supabase.text, supabase.notes], [true, '', ['Schema auth']]);
  assert.equal((await db`SELECT 1 FROM pg_namespace WHERE nspname = 'auth'`).length, 0);
  assert.equal((await db`SELECT count(*)::int AS n FROM laden.kunde`)[0].n, 5000);
  await from.end();

  await old();
  const wrong = await (await loader({ replace: true, from: { ...remote, dbname: 'gibt-es-nicht' } })).ended;
  assert.equal(wrong.code, 'source');
  for (const secret of ['gibt-es-nicht', name, server.hostname]) assert.ok(!wrong.text.includes(secret), wrong.text);
  await unchanged();
});

test('Verbindungs-URL: Teile stimmen, und kein Fehler zitiert sie', () => {
  assert.deepEqual(parseSource("psql 'postgresql://u%40x:p%23w@ep-1.eu.aws.neon.tech/neondb?sslmode=require&channel_binding=require'"),
    { host: 'ep-1.eu.aws.neon.tech', port: 5432, user: 'u@x', password: 'p#w', dbname: 'neondb', sslmode: 'require', channel_binding: 'require' });
  assert.equal(parseSource('postgres://u:p@db.example.com:5433/d?pgbouncer=true&schema=public').sslmode, 'require');
  assert.equal(parseSource('postgres://u:p@db.example.com/d?sslmode=disable').sslmode, 'disable');
  assert.equal(parseSource('postgres://u:p@db.example.com/d?sslmode=verify-ca').sslmode, 'verify-full');
  for (const [bad, why] of [
    ['mysql://u:GEHEIM@h.ch/d', /beginnt mit/], ['prisma+postgres://accelerate.prisma-data.net/?api_key=GEHEIM', /beginnt mit/],
    ['postgres://u:GE#HEIM@h.ch/d', /unvollständig/], ['postgres://u:GEHEIM%zz@h.ch/d', /unvollständig/], ['postgres://u@h.ch/GEHEIM', /unvollständig/], ['postgres://u:GEHEIM@h.ch:99999/d', /unvollständig/],
    ['postgres://u:GEHEIM@postgres.railway.internal:5432/railway', /Netz des Anbieters/], ['postgres://u:GEHEIM@dpg-abc-a/d', /Netz des Anbieters/], ['postgres://u:GEHEIM@localhost/d', /Netz des Anbieters/],
    ['postgres://u:GEHEIM@ep-1-pooler.eu.aws.neon.tech/d', /Pooler/], ['postgres://u:GEHEIM@aws-0-eu.pooler.supabase.com:6543/postgres', /Pooler/],
    ['postgres://u:GEHEIM@[2001:db8::1]/d', /IPv4/],
  ] as const) {
    assert.throws(() => parseSource(bad), (err: Error) => why.test(err.message) && !/GE.?HEIM/.test(err.message) && Object.keys(err).length === 0 && !err.cause, bad);
  }
});

test('Import-Job: eingesperrt, Zugangsdaten nur als Secret, nur Shipli kommt hinein', () => {
  const input = { name: 'blog-i0a1b2c3d', sizeMib: 1024, replace: false };
  const [policy, job] = loadManifests('nino', 'blog', { ...input, from: { secret: 'blog-i0a1b2c3d' } }) as any[];
  const pod = job.spec.template;
  for (const o of [policy, job]) assert.equal(o.metadata.namespace, 'shipli-u-nino');
  for (const key of ['shipli/project', 'cnpg.io/cluster']) assert.equal(pod.metadata.labels[key], undefined);
  assert.equal(pod.metadata.labels[policy.spec.podSelector.matchExpressions[0].key], 'blog');
  assert.deepEqual(policy.spec.ingress, [{
    _from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'shipli-system' } }, podSelector: { matchLabels: { app: 'shipli' } } }],
    ports: [{ protocol: 'TCP', port: LOAD_PORT }],
  }]);
  // nur Ingress: der Weg hinaus bleibt der aus shipli-default, private Netze sind also zu
  assert.deepEqual(policy.spec.policyTypes, ['Ingress']);
  const [container] = pod.spec.containers;
  const env = Object.fromEntries(container.env.map((e: any) => [e.name, e.valueFrom?.secretKeyRef ?? e.value]));
  assert.deepEqual(env.LOAD_SOURCE, { name: 'blog-i0a1b2c3d', key: 'source' });
  assert.deepEqual(env.PGPASSWORD, { name: 'blog-db-app', key: 'password' });
  assert.equal(env.LOAD_TOKEN, undefined);
  assert.equal(env.DB_LIMIT, String(614 * 2 ** 20));
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.equal(pod.spec.securityContext.runAsNonRoot, true);
  assert.deepEqual(container.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
  const [, upload] = loadManifests('nino', 'blog', { ...input, from: { token: 'geheim' } }) as any[];
  assert.ok(!upload.spec.template.spec.containers[0].env.some((e: any) => e.name === 'LOAD_SOURCE'));
});

test('Ergebnis: jeder Grund hat einen Satz, auch auf Englisch; Unsinn aus dem Pod stört nicht', () => {
  const en = translator('en');
  for (const code of [...LOADER.matchAll(/(?:Fail|stop)\('(\w+)'/g), ...LOADER.matchAll(/\n {8}\('(\w+)', /g)].map((m) => m[1])) {
    const { message } = loadError({ code, text: 'x' }, 1024);
    assert.notEqual(en(message), message, code);
    assert.ok(code === 'internal' || !message.startsWith('Der Import ist gescheitert'), code);
  }
  assert.match(loadError({ code: 'source', text: 'connection to server at "•••" (•••), port 5432 failed: FATAL:  password authentication failed for user "•••"' }, 1).message, /User oder Passwort/);
  assert.match(loadError({ code: 'source', text: 'server does not support SSL, but SSL was required' }, 1).message, /sslmode=disable/);
  for (const bad of [undefined, '', 'Traceback', 'null']) assert.equal(readResult(bad), undefined);
  assert.deepEqual(readResult('{"ok":1,"code":7,"text":"a\\u0000b","bytes":-5,"notes":[1,"x"]}'), { ok: false, code: '', text: 'ab', bytes: 0, notes: ['', 'x'] });
});
