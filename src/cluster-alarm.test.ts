import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcp, type AddressInfo } from 'node:net';
import { KubeConfig, loadAllYaml, type V1Node } from '@kubernetes/client-node';
import { acceptInvite, createInvite, setMails, userBySession } from './auth.ts';
import { checkCluster, clusterProblems, databaseWatch, readWorld, sendTestAlarm, type Reading } from './cluster-alarm.ts';
import type { DbCluster, LonghornVolume, World } from './cluster-health.ts';
import { sql } from './db.ts';
import { translator } from './i18n.ts';
import { mailOwner } from './alarm.ts';
import { DAY, HOUR, MIN, type Message } from './watch.ts';

const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
process.env.KUBERNETES_SERVICE_HOST = '10.43.0.1';
const tag = `ca${randomBytes(3).toString('hex')}`;
const reset = () => sql`DELETE FROM settings WHERE key = 'cluster_alarm'`;
beforeEach(async () => { if (process.env.DATABASE_URL) await reset(); });
after(async () => {
  if (process.env.DATABASE_URL) {
    await reset();
    await sql`DELETE FROM users WHERE name LIKE ${tag + '%'}`;
    await sql`DELETE FROM invites WHERE name LIKE ${tag + '%'}`;
    await sql`DELETE FROM node_metrics WHERE node LIKE ${tag + '%'}`;
    await sql`DELETE FROM login_failures WHERE key LIKE ${'mail:' + tag + '%'}`;
  }
  await sql.end();
});

const GB = 2 ** 30;
const start = Date.parse('2026-12-28T12:00:00Z');
const node = (name: string, ready = true, cordoned = false) => ({ metadata: { name }, spec: { unschedulable: cordoned }, status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'Unknown' }] } }) as unknown as V1Node;
const volume = (name: string, robustness: string): LonghornVolume => ({ metadata: { name }, status: { state: 'attached', robustness, kubernetesStatus: { namespace: 'zot', pvcName: name } } });
const shipliDb = (ready: number): DbCluster => ({ metadata: { name: 'shipli-db', namespace: 'shipli-system' }, spec: { instances: 2 }, status: { readyInstances: ready, currentPrimary: 'shipli-db-1', instancesStatus: { healthy: ['shipli-db-1', 'shipli-db-2'].slice(0, ready) } } });

/** Cluster mit drei Nodes, einer Uhr und zwei Postausgängen; die Prüfung läuft jede Minute wie im Betrieb. */
function lab() {
  const free: Record<string, number> = { n1: 50, n2: 50, n3: 50 };
  const w: World = {
    nodes: ['n1', 'n2', 'n3'].map((n) => node(n)), disks: [], longhornNodes: [], volumes: [], overProvisioning: 200, minimalAvailable: 25, clusters: [shipliDb(2)], certificates: [],
    projects: [{ id: 1, name: 'blog', user: 'anna', user_id: 7, quiet: false }], domains: [], dns: new Map(), fills: [],
  };
  const l = {
    w, free, now: start, unreadable: [] as string[], arrives: true, mails: [] as string[], owner: [] as string[],
    async run(minutes: number, each?: (minute: number) => void) {
      for (let i = 0; i < minutes; i++) {
        l.now += MIN;
        each?.(i);
        w.disks = Object.entries(free).map(([n, f]) => ({ node: n, used: 0, free: (f / 100) * 60 * GB, total: 60 * GB }));
        const reading: Reading = { world: w, unreadable: new Set(l.unreadable) };
        // was nicht antwortet, kommt leer an
        if (l.unreadable.includes('nodes')) reading.world = { ...w, nodes: [], volumes: [], clusters: [], longhornNodes: [], certificates: [] };
        const text = (m: Message) => m(translator('en')).join('\n');
        await checkCluster(reading, async (m) => { if (l.arrives) l.mails.push(text(m)); return l.arrives; }, async (id, m) => { l.owner.push(`${id} ${text(m)}`); return true; }, l.now);
      }
    },
  };
  return l;
}

test('Alles gut: keine Mail, kein Hinweis', db, async () => {
  const l = lab();
  await l.run(60);
  assert.deepEqual([l.mails, l.owner, await clusterProblems(l.now)], [[], [], []]);
});

test('Volle Platte: Warnung, dringend, zurück ohne neue Mail, Entwarnung', db, async () => {
  const l = lab();
  l.free.n1 = 14;
  await l.run(15);
  assert.equal(l.mails.length, 0, 'das Kubelet bekommt Zeit zum Aufräumen');
  await l.run(1);
  assert.match(l.mails[0], /^Shipli: problem in the cluster\n[\s\S]*- Node n1: disk 86% full, deleting old images/);
  l.free.n1 = 8;
  await l.run(10);
  assert.equal(l.mails.length, 2);
  assert.match(l.mails[1], /- Node n1: disk 92% full, from 95% Kubernetes stops apps there/);
  assert.equal((await clusterProblems(l.now)).length, 1, 'eine Zeile pro Platte');
  l.free.n1 = 14;
  await l.run(60);
  assert.equal(l.mails.length, 2, 'weniger schlimm ist nichts Neues');
  l.free.n1 = 30;
  await l.run(12);
  assert.equal(l.mails.length, 3);
  assert.match(l.mails[2], /fine again/);
  assert.deepEqual(await clusterProblems(l.now), []);
});

test('Direkt auf dringend und dann nur noch voll: auch das ist nur eine Meldung', db, async () => {
  const l = lab();
  l.free.n1 = 5;
  await l.run(30);
  l.free.n1 = 14;
  await l.run(120);
  assert.equal(l.mails.length, 1);
});

test('Platte pendelt um die Schwelle: eine Mail', db, async () => {
  const l = lab();
  await l.run(12 * 60, (i) => { l.free.n1 = i % 2 ? 14.5 : 15.5; });
  assert.equal(l.mails.length, 1);
});

test('Node weg: zuerst er, die Folgen eine Stunde später zusammen, dann einmal am Tag', db, async () => {
  const l = lab();
  l.w.nodes[2] = node('n3', false);
  l.w.clusters = [shipliDb(1)];
  l.w.volumes = ['a', 'b', 'c'].map((v) => volume(v, 'degraded'));
  await l.run(5);
  assert.equal(l.mails.length, 0);
  await l.run(1);
  assert.match(l.mails[0], /- Node n3 has not been ready since 2026-12-28 12:01 UTC/);
  await l.run(180);
  assert.equal(l.mails.length, 2);
  assert.match(l.mails[1], /Node n3[\s\S]*zot\/a[\s\S]*zot\/b[\s\S]*zot\/c[\s\S]*only 1 of 2 instances ready/);
  await l.run(24 * 60);
  assert.equal(l.mails.length, 3, 'Erinnerung');
});

test('Wartung: Node gesperrt und neu gestartet, Kopien holen auf, keine Mail', db, async () => {
  const l = lab();
  for (const i of [0, 1, 2]) {
    l.w.nodes[i] = node(`n${i + 1}`, false, true);
    l.w.volumes = [volume('a', 'degraded')];
    l.w.clusters = [shipliDb(1)];
    await l.run(15);
    l.w.nodes[i] = node(`n${i + 1}`, true, true);
    await l.run(20);
    l.w.nodes[i] = node(`n${i + 1}`);
    l.w.volumes = [volume('a', 'healthy')];
    l.w.clusters = [shipliDb(2)];
    await l.run(5);
  }
  assert.deepEqual(l.mails, []);
});

test('Ausgefallenes Volume: sofort', db, async () => {
  const l = lab();
  l.w.volumes = [volume('a', 'faulted'), volume('b', 'unknown')];
  await l.run(1);
  assert.match(l.mails[0], /- Volume zot\/a has failed/);
  assert.doesNotMatch(l.mails[0], /zot\/b/);
});

test('Datenbank ohne Primary nach zehn Minuten; eine Umschaltung dauert kürzer', db, async () => {
  const l = lab();
  l.w.clusters = [shipliDb(0)];
  await l.run(3);
  l.w.clusters = [shipliDb(2)];
  await l.run(20);
  assert.equal(l.mails.length, 0);
  l.w.clusters = [shipliDb(0)];
  await l.run(11);
  assert.match(l.mails[0], /Database shipli-system\/shipli-db has had no primary/);
  assert.doesNotMatch(l.mails[0], /instances ready/);
});

test('API weg: eine Meldung, bekannte Probleme bleiben stehen, danach kein Fehlalarm', db, async () => {
  const l = lab();
  l.w.volumes = [volume('a', 'faulted')];
  await l.run(1);
  l.unreadable = ['nodes', 'longhorn', 'cnpg', 'certs'];
  await l.run(10);
  assert.equal(l.mails.length, 1, 'ein kurzer Aussetzer ist kein Alarm');
  await l.run(5 * 60);
  assert.equal(l.mails.length, 2);
  assert.match(l.mails[1], /the Kubernetes API does not respond[\s\S]*zot\/a/);
  assert.equal((await clusterProblems(l.now)).length, 2);
  l.unreadable = [];
  await l.run(30);
  assert.equal(l.mails.length, 2, 'das Volume ist noch immer ausgefallen');
  l.w.volumes = [];
  await l.run(12);
  assert.match(l.mails[2], /fine again/);
});

test('Nur Longhorn unlesbar: nach einer Stunde, der Rest wird weiter geprüft', db, async () => {
  const l = lab();
  l.unreadable = ['longhorn'];
  await l.run(60);
  assert.equal(l.mails.length, 0);
  await l.run(1);
  assert.match(l.mails[0], /The state of Longhorn cannot be read since/);
  l.w.nodes[0] = node('n1', false);
  await l.run(6);
  assert.match(l.mails[1], /Node n1 has not been ready/);
});

test('Versand scheitert: bleibt offen, die Oberfläche zeigt es trotzdem', db, async () => {
  const l = lab();
  l.arrives = false;
  l.w.volumes = [volume('a', 'faulted')];
  await l.run(5);
  assert.deepEqual(await clusterProblems(l.now), ['Volume zot/a ist ausgefallen, keine seiner Kopien ist lesbar']);
  l.arrives = true;
  await l.run(3);
  assert.equal(l.mails.length, 1);
});

test('Besitzer: volle Datenbank an ihn, dringend nochmals, sonst einmal pro Woche; der Admin hört nichts', db, async () => {
  const l = lab();
  const fill = (used: number) => { l.w.fills = [{ project_id: 1, what: 'db', used: used * GB, total: 100 * GB }]; };
  fill(88);
  await l.run(12);
  assert.equal(l.owner.length, 1);
  assert.match(l.owner[0], /^7 Shipli: please have a look at blog\n[\s\S]*- blog: database 88% full \(88 of 100 GB\)/);
  await l.run(60);
  fill(96);
  await l.run(5);
  assert.equal(l.owner.length, 2);
  await l.run(3 * 24 * 60);
  assert.equal(l.owner.length, 2);
  fill(10);
  await l.run(15);
  assert.deepEqual([l.owner.length, l.mails.length, (await clusterProblems(l.now)).length], [2, 0, 0], 'keine Entwarnung nötig, er hat selbst aufgeräumt');
});

test('Hinweis, wenn die Prüfung nie lief oder steht; ausserhalb eines Clusters nichts', db, async () => {
  assert.deepEqual(await clusterProblems(start), ['Der Cluster wurde noch nie geprüft']);
  const l = lab();
  await l.run(1);
  assert.deepEqual(await clusterProblems(l.now + 5 * MIN), []);
  assert.deepEqual(await clusterProblems(l.now + 11 * MIN), ['Die Prüfung des Clusters steht seit 2026-12-28 12:01 UTC']);
  delete process.env.KUBERNETES_SERVICE_HOST;
  assert.deepEqual(await clusterProblems(l.now + DAY), []);
  process.env.KUBERNETES_SERVICE_HOST = '10.43.0.1';
});

test('Datenbank von Shipli weg: nur die erste Replika meldet, einmal, mit den gemerkten Adressen', async () => {
  const sent: string[] = [];
  let first = false;
  const watch = databaseWatch(async () => [{ email: 'admin@example.com', lang: 'en' }], async () => first,
    async (m, admins, ok) => { sent.push(`${ok} ${admins.map((a) => a.email).join()} ${m(translator('en'))[0]}`); return true; });
  await watch(true, start);
  await watch(false, start + MIN);
  await watch(false, start + 10 * MIN);
  assert.deepEqual(sent, [], 'die andere Replika meldet');
  first = true;
  await watch(false, start + 11 * MIN);
  await watch(false, start + 12 * MIN);
  await watch(true, start + 20 * MIN);
  await watch(true, start + 21 * MIN);
  // ein Failover dauert höchstens etwa zwei Minuten
  await watch(false, start + 22 * MIN);
  await watch(false, start + 25 * MIN);
  await watch(true, start + 26 * MIN);
  assert.deepEqual(sent, ['false admin@example.com Shipli: database not reachable', 'true admin@example.com Shipli: database reachable again']);
});

// ---- Lesen aus einer Attrappe der API

async function api(answer: (path: string) => unknown) {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url!.split('?')[0];
    paths.push(path);
    const body = answer(path);
    const code = typeof body === 'number' ? body : 200;
    res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(code === 200 ? body : { code }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const kc = new KubeConfig();
  kc.loadFromClusterAndUser({ name: 'c', server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, skipTLSVerify: true }, { name: 'u' });
  return { kc, paths, close: () => { server.closeAllConnections(); server.close(); } };
}

const user = async (name: string) => (await userBySession(await acceptInvite(await createInvite(`${tag}${name}@example.com`, `${tag}${name}`), 'langes-passwort')))!;

test('Liest Messwerte aus der Datenbank und den Rest aus der API', db, async () => {
  const u = await user('a');
  const [p] = await sql<{ id: number }[]>`INSERT INTO projects (user_id, name, repo, stopped) VALUES (${u.id}, 'blog', 'x', false) RETURNING id`;
  const [d] = await sql<{ id: number }[]>`INSERT INTO domains (project_id, name, status) VALUES (${p.id}, ${tag + '.ch'}, 'cert') RETURNING id`;
  const pod = (name: string, more: object) => sql`INSERT INTO pod_metrics ${sql({ at: new Date(), user_id: u.id, project: 'blog', pod: name, cpu: 0, memory: 0, disk: 0, rx: 0, tx: 0, ...more })}`;
  await pod('blog-1-2', { folder: 5, folder_total: 10 });
  await pod('blog-db-1', { db: 3, db_total: 10 });
  await pod('blog-db-2', { db: 7, db_total: 10 });
  const row = (at: Date, free: number) => sql`INSERT INTO node_metrics ${sql({ at, node: tag, cpu: 0, cpu_total: 0, memory: 0, memory_total: 0, disk: 1, disk_total: 100, rx: 0, tx: 0, disk_free: free })}`;
  await row(new Date(Date.now() - MIN), 50);
  await row(new Date(), 40);
  const late = { metadata: { name: 'c', namespace: `shipli-u-${u.name}`, labels: { 'shipli/domain': String(d.id) } }, spec: {}, status: { notAfter: new Date(Date.now() + DAY).toISOString(), renewalTime: new Date(Date.now() - 9 * DAY).toISOString() } };
  const a = await api((path) => (path.endsWith('/storage-over-provisioning-percentage') ? { value: '150' } : path.includes('/settings/') ? 404
    : path.endsWith('/certificates') ? { items: [late] } : { items: path === '/api/v1/nodes' ? [node('n1')] : [] }));
  const asked: string[] = [];
  const { world, unreadable } = await readWorld(a.kc, sql, async (name) => { asked.push(name); return { ok: true, text: 'stimmt' }; });
  a.close();
  assert.equal(unreadable.size, 0);
  assert.deepEqual(world.disks.find((x) => x.node === tag), { node: tag, used: 1, free: 40, total: 100 });
  assert.deepEqual(world.fills.filter((f) => f.project_id === p.id), [{ project_id: p.id, what: 'folder', used: 5, total: 10 }, { project_id: p.id, what: 'db', used: 7, total: 10 }]);
  assert.deepEqual([world.overProvisioning, world.minimalAvailable, world.nodes.length], [150, 25, 1]);
  assert.deepEqual(asked, [`${tag}.ch`], 'DNS nur für überfällige');
  assert.equal(world.projects.find((x) => x.id === p.id)!.quiet, false);
  await sql`UPDATE users SET suspended_at = now() WHERE id = ${u.id}`;
  const b = await api((path) => (path === '/api/v1/nodes' ? { items: [] } : path.includes('longhorn') ? 403 : 404));
  const second = await readWorld(b.kc, sql);
  b.close();
  assert.equal(second.world.projects.find((x) => x.id === p.id)!.quiet, true, 'gesperrter User');
  assert.deepEqual([...second.unreadable], ['longhorn'], '403 ist ein Problem, 404 (nicht installiert) nicht');
  const c = await api(() => 503);
  const third = await readWorld(c.kc, sql);
  c.close();
  assert.ok(third.unreadable.has('nodes') && third.unreadable.has('certs'));
  assert.deepEqual(c.paths.filter((x) => x !== '/api/v1/nodes'), [], 'ohne API nicht noch dreimal warten');
});

// ---- Versand über Attrappen von Mailserver und ntfy

/** Nimmt jede Mail an. */
async function smtp() {
  const mails: string[] = [];
  const server = createTcp((s) => {
    let data: string | undefined;
    s.on('error', () => {});
    s.write('220 test\r\n');
    let rest = '';
    s.on('data', (chunk) => {
      rest += chunk;
      for (let i = rest.indexOf('\r\n'); i >= 0; i = rest.indexOf('\r\n')) {
        const line = rest.slice(0, i);
        rest = rest.slice(i + 2);
        if (data !== undefined) {
          if (line === '.') { mails.push(data); data = undefined; s.write('250 ok\r\n'); } else data += `${line}\n`;
        } else if (/^DATA/i.test(line)) { data = ''; s.write('354 los\r\n'); }
        else if (/^QUIT/i.test(line)) s.end('221 ok\r\n');
        else s.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.SHIPLI_SMTP_URL = `smtp://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { mails, close: () => { delete process.env.SHIPLI_SMTP_URL; server.close(); } };
}

test('Probe-Alarm: beide Wege, auch ohne Mailserver, und Fehler werden genannt', db, async () => {
  const u = await user('b');
  await sql`UPDATE users SET is_admin = true, lang = 'de' WHERE id = ${u.id}`;
  assert.deepEqual(await sendTestAlarm(u), { mails: 0, alert: false, mailReady: false, alertReady: false });
  const posts: { title?: string; priority?: string; body: string }[] = [];
  let code = 200;
  const ntfy = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => { posts.push({ title: String(req.headers.title), priority: String(req.headers.priority), body }); res.writeHead(code).end(); });
  });
  await new Promise<void>((r) => ntfy.listen(0, '127.0.0.1', r));
  process.env.SHIPLI_ALERT_URL = `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}/thema`;
  assert.deepEqual(await sendTestAlarm(u), { mails: 0, alert: true, mailReady: false, alertReady: true });
  assert.equal(posts[0].title, 'Shipli: test alarm');
  assert.match(posts[0].body, /Nothing happened/);
  code = 500;
  const mail = await smtp();
  const r = await sendTestAlarm(u);
  assert.ok(r.mails >= 1 && !r.alert && r.alertReady);
  assert.ok(mail.mails.some((m) => m.includes(`To: ${tag}b@example.com`) && /Subject: Shipli: Probe-Alarm/.test(m)), 'in der Sprache des Admins');
  mail.close();
  ntfy.close();
  delete process.env.SHIPLI_ALERT_URL;
});

test('Mail an den Besitzer: Link zum Abbestellen, Drossel, abbestellt, gesperrt', db, async () => {
  const u = await user('c');
  const mail = await smtp();
  const send = () => mailOwner(u.id, (t) => [t('Shipli: Bitte bei {0} nachsehen', 'blog'), 'x']);
  assert.equal(await send(), true);
  assert.match(mail.mails[0].replaceAll('=\n', ''), /\/mails\/[0-9a-f]{32}/);
  for (let i = 0; i < 4; i++) await send();
  assert.equal(await send(), false, 'höchstens fünf in 15 Minuten');
  await sql`DELETE FROM login_failures WHERE key = ${`mail:${u.email}`}`;
  await setMails(u.id, false);
  assert.equal(await send(), false);
  await sql`UPDATE users SET mails = true, suspended_at = now() WHERE id = ${u.id}`;
  assert.equal(await send(), false);
  assert.equal(mail.mails.length, 5);
  mail.close();
});

// ---- der Alarm nützt nur, wenn die Rechte im Manifest reichen, und mehr als lesen soll es nicht sein
test('Manifest: Shipli darf lesen, was der Alarm liest, und in longhorn-system nichts ändern', () => {
  type Rule = { apiGroups: string[]; resources: string[]; resourceNames?: string[]; verbs: string[] };
  const text = readFileSync('deploy/shipli.yaml', 'utf8');
  const all = loadAllYaml(text.replace(/\$\{\w+\}/g, 'x')) as { kind: string; metadata: { name: string; namespace?: string }; rules: Rule[]; roleRef: { name: string }; subjects: { name: string }[] }[];
  const cluster = all.find((o) => o.kind === 'ClusterRole' && o.metadata.name === 'shipli')!.rules;
  for (const resource of ['nodes', 'pods', 'clusters', 'certificates']) assert.ok(cluster.some((r) => r.resources.includes(resource) && r.verbs.includes('list')), resource);
  const roles = all.filter((o) => o.kind === 'RoleBinding' && o.metadata.namespace === 'longhorn-system' && o.subjects.some((s) => s.name === 'shipli')).map((b) => b.roleRef.name);
  const rules = all.filter((o) => o.kind === 'Role' && o.metadata.namespace === 'longhorn-system' && roles.includes(o.metadata.name)).flatMap((o) => o.rules);
  for (const resource of ['nodes', 'volumes']) assert.ok(rules.some((r) => r.resources.includes(resource) && r.verbs.includes('list')), resource);
  assert.deepEqual({ ...rules.find((r) => r.resources.includes('settings')) }, { apiGroups: ['longhorn.io'], resources: ['settings'], resourceNames: ['storage-over-provisioning-percentage', 'storage-minimal-available-percentage'], verbs: ['get'] });
  assert.deepEqual([...new Set(rules.flatMap((r) => r.verbs))].sort(), ['get', 'list']);
  assert.match(text, /serviceAccountName: shipli\n[\s\S]*name: SHIPLI_ALERT_URL, value: "\$\{SHIPLI_ALERT_URL\}"[\s\S]*name: zot-sync/);
});
