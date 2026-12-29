import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { sql } from './db.ts';
import { acceptInvite, createInvite, userBySession } from './auth.ts';
import { testDomain } from './domains.ts';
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
  assert.deepEqual(open(await firstSteps(u)), ['domain'], 'erst der Test von aussen hakt ab');
  await sql`UPDATE domains SET status = 'cert', reached_at = now() WHERE project_id = ${id}`;
  assert.deepEqual(open(await firstSteps(u)), []);
});

test('Erste Schritte: Admin mit Initialpasswort, Zertifikat und Backup; ausgeblendet bleibt weg', db, async () => {
  const a = await newUser('chef', true);
  Object.assign(process.env, { SHIPLI_ADMIN_EMAIL: a.email.toUpperCase(), SHIPLI_ADMIN_PASSWORD: 'langes-passwort', SHIPLI_APP_URL: 'https://shipli.example.com' });
  delete process.env.SHIPLI_BACKUP_TARGET;
  delete process.env.SHIPLI_DOMAIN_SCHEME;
  const dns = async () => ({ state: 'warten', text: 'noch kein Eintrag' }) as const;
  const steps = await firstSteps(a, dns);
  assert.deepEqual(open(steps), ['password', 'https', 'github', 'project', 'domain', 'backup'], 'Freunde gibt es schon');
  assert.deepEqual(steps![1], { key: 'https', done: false, host: 'shipli.example.com', dns: { state: 'warten', text: 'noch kein Eintrag' } });
  Object.assign(process.env, { SHIPLI_ADMIN_PASSWORD: 'ein-anderes', SHIPLI_BACKUP_TARGET: 's3://x@y/' });
  assert.deepEqual(open(await firstSteps(a, dns)), ['https', 'github', 'project', 'domain', 'backup'], 'ein Ziel allein ist noch kein Backup');
  process.env.SHIPLI_DOMAIN_SCHEME = 'https';
  assert.ok(!(await firstSteps(a, dns))!.some((s) => s.key === 'https'), 'ein Proxy davor hat das Zertifikat');
  await hideFirstSteps(a.id);
  assert.equal(await firstSteps(a, dns), undefined);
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
  const good = async () => ({ state: 'ok', text: 'stimmt' }) as const;
  const never = async () => assert.fail('ohne DNS kein Test von aussen');
  assert.match((await testStep(a, 'password', de, good)).text, /gilt noch/);
  assert.match((await testStep(a, 'https', de, async () => ({ state: 'falsch', text: 'zeigt auf 1.2.3.4 statt 5.6.7.8' }), never)).text, /^DNS von shipli.example.com: zeigt auf 1\.2\.3\.4/);
  assert.deepEqual(await testStep(a, 'backup', de, good), { ok: false, text: 'Es ist kein Ziel eingerichtet' });

  // „von aussen erreichbar“: der Haken kommt mit dem geglückten Test und geht mit dem nächsten gescheiterten
  const https = async () => (await firstSteps(a, good))!.find((s) => s.key === 'https')!.done;
  const asked: unknown[] = [];
  const outside = (ok: boolean) => async (host: string, shipli: boolean) => { asked.push([host, shipli]); return { ok, text: 'x' }; };
  await testStep(a, 'https', de, good, outside(true));
  assert.equal(await https(), true);
  process.env.SHIPLI_APP_URL = 'https://andere.example.com';
  assert.equal(await https(), false, 'gilt nur für die getestete Adresse');
  process.env.SHIPLI_APP_URL = 'https://shipli.example.com';
  await testStep(a, 'https', de, good, outside(false));
  assert.equal(await https(), false);
  assert.deepEqual(asked, [['shipli.example.com', true], ['shipli.example.com', true]]);
});

test('Domain von aussen testen: nur die eigene, erst mit Zertifikat, Ergebnis bleibt gespeichert', db, async () => {
  const de = translator('de');
  const [u, other] = [await newUser('domi'), await newUser('fremd')];
  const [{ id: project }] = await sql<{ id: number }[]>`INSERT INTO projects (user_id, name, repo) VALUES (${u.id}, 'web', 'https://github.com/a/b') RETURNING id`;
  const [{ id }] = await sql<{ id: number }[]>`INSERT INTO domains (project_id, name, status) VALUES (${project}, ${`web-${suffix}.example.com`}, 'cert') RETURNING id`;
  // steht für checkDomains, das den Cluster braucht
  const state = (cert: 'ok' | 'warten') => async (user: { id: number }) => (user.id !== u.id ? undefined
    : [{ id, name: 'web.example.com', dns: { state: 'ok', text: 'stimmt' }, cert: { state: cert, text: 'wird ausgestellt' } }]) as never;
  const outside = (ok: boolean) => async () => ({ ok, text: 'x' });
  const done = async () => (await firstSteps(u))!.find((s) => s.key === 'domain')!.done;
  await assert.rejects(testDomain(other, project, id, de, outside(true), state('ok')), /Domain nicht gefunden/);
  const early = await testDomain(u, project, id, de, async () => assert.fail('ohne Zertifikat kein Test von aussen'), state('warten'));
  assert.deepEqual(early, { ok: false, text: 'web.example.com: wird ausgestellt' });
  assert.equal(await done(), false);
  await testDomain(u, project, id, de, outside(true), state('ok'));
  assert.equal(await done(), true);
  await testDomain(u, project, id, de, outside(false), state('ok'));
  assert.equal(await done(), false);
});
