import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { sql } from './db.ts';
import { acceptInvite, createInvite, userBySession } from './auth.ts';
import { translator } from './i18n.ts';
import { firstSteps, hideFirstSteps, testStep } from './first-steps.ts';

const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
const env = { ...process.env };
after(async () => {
  process.env = env;
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM users WHERE name LIKE ${'f' + suffix + '%'}`;
  await sql`DELETE FROM invites WHERE name LIKE ${'f' + suffix + '%'}`;
  await sql.end();
});
async function newUser(tag: string, admin = false) {
  const name = `f${suffix}-${tag}`;
  return { ...(await userBySession(await acceptInvite(await createInvite(`${name}@example.com`, name), 'langes-passwort')))!, is_admin: admin };
}
const open = (steps: Awaited<ReturnType<typeof firstSteps>>) => steps?.filter((s) => !s.done).map((s) => s.key);

test('Erste Schritte: ein User sieht nur seine, erledigt ist, was stimmt', db, async () => {
  const u = await newUser('normal');
  const other = await newUser('anderer');
  assert.deepEqual(open(await firstSteps(u)), ['github', 'project', 'domain']);
  // was andere haben, zählt nicht
  const [{ id: foreign }] = await sql<{ id: number }[]>`INSERT INTO projects (user_id, name, repo) VALUES (${other.id}, 'x', 'https://github.com/a/b') RETURNING id`;
  await sql`INSERT INTO deployments (project_id, status) VALUES (${foreign}, 'done')`;
  assert.deepEqual(open(await firstSteps(u)), ['github', 'project', 'domain']);

  const [{ id }] = await sql<{ id: number }[]>`INSERT INTO projects (user_id, name, repo) VALUES (${u.id}, 'x', 'https://github.com/a/b') RETURNING id`;
  await sql`INSERT INTO deployments (project_id, status) VALUES (${id}, 'failed')`;
  assert.deepEqual(open(await firstSteps(u)), ['github', 'project', 'domain'], 'gescheitert zählt nicht');
  await sql`INSERT INTO deployments (project_id, status) VALUES (${id}, 'done')`;
  await sql`INSERT INTO github_apps (user_id, app_id, slug, html_url, pem, webhook_secret) VALUES (${u.id}, ${Date.now()}, 's', 'h', 'p', 'w')`;
  const steps = await firstSteps(u);
  assert.deepEqual(open(steps), ['github', 'domain']);
  assert.deepEqual(steps![0], { key: 'github', done: false, created: true });
  assert.deepEqual(steps!.at(-1), { key: 'domain', done: false, projectId: id });

  await sql`UPDATE github_apps SET installation_id = 1 WHERE user_id = ${u.id}`;
  await sql`INSERT INTO domains (project_id, name) VALUES (${id}, ${`${suffix}.example.com`})`;
  assert.deepEqual(open(await firstSteps(u)), ['domain'], 'eingetragen allein reicht nicht');
  await sql`UPDATE domains SET status = 'cert' WHERE project_id = ${id}`;
  assert.deepEqual(open(await firstSteps(u)), []);
});

test('Erste Schritte: Admin mit Initialpasswort, Zertifikat und Backup; ausgeblendet bleibt weg', db, async () => {
  const a = await newUser('chef', true);
  Object.assign(process.env, { SHIPLI_ADMIN_EMAIL: a.email.toUpperCase(), SHIPLI_ADMIN_PASSWORD: 'langes-passwort', SHIPLI_APP_URL: 'https://shipli.example.com' });
  delete process.env.SHIPLI_BACKUP_TARGET;
  delete process.env.SHIPLI_DOMAIN_SCHEME;
  const dns = async () => ({ state: 'warten', text: 'noch kein Eintrag' }) as const;
  const steps = await firstSteps(a, async () => false, dns);
  assert.deepEqual(open(steps), ['password', 'https', 'github', 'project', 'domain', 'backup'], 'Freunde gibt es schon');
  assert.deepEqual(steps![1], { key: 'https', done: false, host: 'shipli.example.com', dns: { state: 'warten', text: 'noch kein Eintrag' } });
  Object.assign(process.env, { SHIPLI_ADMIN_PASSWORD: 'ein-anderes', SHIPLI_BACKUP_TARGET: 's3://x@y/' });
  assert.deepEqual(open(await firstSteps(a, async () => true, dns)), ['github', 'project', 'domain', 'backup'], 'ein Ziel allein ist noch kein Backup');
  process.env.SHIPLI_DOMAIN_SCHEME = 'https';
  assert.ok(!(await firstSteps(a, async () => false, dns))!.some((s) => s.key === 'https'), 'ein Proxy davor hat das Zertifikat');
  await hideFirstSteps(a.id);
  assert.equal(await firstSteps(a, async () => false, dns), undefined);
});

test('Schritt testen: sagt, woran es liegt', db, async () => {
  const de = translator('de');
  const u = await newUser('tester');
  const says = async (key: string) => { const r = await testStep(u, key, de); return `${r.ok ? '✓' : '✗'} ${r.text}`; };
  assert.equal(await says('github'), '✗ Noch keine GitHub App erstellt');
  assert.equal(await says('domain'), '✗ Noch keine Domain eingetragen');
  assert.equal(await says('project'), '✗ Noch kein Projekt angelegt');
  const [{ id }] = await sql<{ id: number }[]>`INSERT INTO projects (user_id, name, repo) VALUES (${u.id}, 'shop', 'https://github.com/a/b') RETURNING id`;
  assert.equal(await says('project'), '✗ shop ist angelegt, aber noch nie deployt');
  await sql`INSERT INTO deployments (project_id, status) VALUES (${id}, 'failed')`;
  assert.match(await says('project'), /^✗ Der letzte Deploy von shop ist gescheitert/);
  await sql`INSERT INTO deployments (project_id, status) VALUES (${id}, 'done')`;
  assert.match(await says('project'), /^✓/);
  // Schritte der Admins gibt es für andere nicht
  for (const key of ['backup', 'password', 'erfunden']) await assert.rejects(testStep(u, key, de), /Diesen Schritt gibt es nicht/);

  const a = await newUser('chef2', true);
  Object.assign(process.env, { SHIPLI_ADMIN_EMAIL: a.email, SHIPLI_ADMIN_PASSWORD: 'langes-passwort', SHIPLI_APP_URL: 'https://shipli.example.com' });
  delete process.env.SHIPLI_DOMAIN_SCHEME;
  delete process.env.SHIPLI_BACKUP_TARGET;
  const cert = async () => false;
  assert.match((await testStep(a, 'password', de, cert, async () => ({ state: 'ok', text: 'stimmt' }))).text, /gilt noch/);
  assert.match((await testStep(a, 'https', de, cert, async () => ({ state: 'falsch', text: 'zeigt auf 1.2.3.4 statt 5.6.7.8' }))).text, /^DNS von shipli.example.com: zeigt auf 1\.2\.3\.4/);
  assert.match((await testStep(a, 'https', de, cert, async () => ({ state: 'ok', text: 'stimmt' }))).text, /Port 80/);
  assert.deepEqual(await testStep(a, 'backup', de, cert, async () => ({ state: 'ok', text: 'stimmt' })), { ok: false, text: 'Es ist kein Ziel eingerichtet' });
});
