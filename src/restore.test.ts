import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KubeConfig, loadAllYaml } from '@kubernetes/client-node';
import { sql } from './db.ts';
import { EN } from './en.ts';
import { lastRestore, listBackups, startRestore, untilSynced, withoutTwins, type Kind } from './restore.ts';
import { activeJobs, advance, belongsTo, clients, expireKept, PREFIX, syncBackups } from './restore-run.ts';
import { restoreAll } from './restore-all.ts';
import { deleteProject, setStopped, startDeploy, startPending } from './projects.ts';
import { deleteDatabase } from './databases.ts';
import type { User } from './auth.ts';

// Nachgebauter Cluster im Speicher: nimmt Objekte an wie die API und tut in tick() ungefähr, was Kubernetes, Longhorn und
// CloudNativePG täten. content sagt, was auf einem Volume liegt, damit sich zeigt, welcher Stand am Ende wirklich hängt.
type Obj = { kind?: string; metadata: { name: string; namespace?: string; uid?: string; labels?: Record<string, string>; annotations?: Record<string, string>; ownerReferences?: { uid: string }[]; creationTimestamp?: string; deletionTimestamp?: string }; spec?: any; status?: any };
const suffix = Date.now().toString(36);
const store = new Map<string, Obj>();
const content = new Map<string, string>();
const requests: { verb: string; group: string; resource: string; namespace: string; name: string }[] = [];
let uids = 0;
let down = false; // API antwortet nicht
let restoreFails = false;
let grown = 0; // Longhorn legt das neue Volume so gross an (Bytes)
let podsStuck = false;
let quotaFull = false;
const unreadable = new Set<string>(); // Volumes, mit denen weder App noch Postgres startet

const COLLECTIONS = new Set(['persistentvolumes', 'persistentvolumeclaims', 'pods', 'services', 'serviceaccounts', 'secrets', 'resourcequotas', 'limitranges', 'namespaces', 'deployments', 'jobs', 'roles', 'rolebindings',
  'poddisruptionbudgets', 'leases', 'clusters', 'volumes', 'backups', 'engines', 'networkpolicies', 'endpointslices']);
const clusterWide = new Set(['persistentvolumes', 'namespaces']);
const base: Record<string, string> = { volumes: '/apis/longhorn.io/v1beta2', backups: '/apis/longhorn.io/v1beta2', engines: '/apis/longhorn.io/v1beta2', clusters: '/apis/postgresql.cnpg.io/v1', deployments: '/apis/apps/v1',
  jobs: '/apis/batch/v1', roles: '/apis/rbac.authorization.k8s.io/v1', rolebindings: '/apis/rbac.authorization.k8s.io/v1', poddisruptionbudgets: '/apis/policy/v1', leases: '/apis/coordination.k8s.io/v1' };
const at = (resource: string, name: string, namespace = '') => `${base[resource] ?? '/api/v1'}${clusterWide.has(resource) ? '' : `/namespaces/${namespace}`}/${resource}/${name}`;
const put = (resource: string, o: Obj) => {
  o.metadata.uid ??= `uid-${++uids}`;
  o.metadata.creationTimestamp ??= new Date(Date.now() + 5000).toISOString();
  store.set(at(resource, o.metadata.name, o.metadata.namespace), o);
  return o;
};
const get = (resource: string, name: string, namespace = '') => store.get(at(resource, name, namespace));
const all = (resource: string) => [...store].filter(([k]) => k.split('/').at(-2) === resource).map(([, o]) => o);
const drop = (resource: string, o: Obj) => store.delete(at(resource, o.metadata.name, o.metadata.namespace));

function merge(into: any, patch: any): any {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = { ...(into ?? {}) };
  for (const [k, v] of Object.entries(patch)) if (v === null) delete out[k]; else out[k] = merge(out[k], v);
  return out;
}

async function api(req: IncomingMessage, res: ServerResponse) {
  let body = '';
  for await (const chunk of req) body += chunk;
  const json = (o: unknown, code = 200) => void res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
  const fail = (code: number, message = '') => json({ kind: 'Status', code, message }, code);
  if (down) return fail(503);
  const url = new URL(req.url!, 'http://x');
  let path = url.pathname;
  const parts = path.split('/').filter(Boolean);
  if (path === '/api/v1' || (parts[0] === 'apis' && parts.length === 3)) {
    const kinds: [string, string][] = [['namespaces', 'Namespace'], ['resourcequotas', 'ResourceQuota'], ['limitranges', 'LimitRange'], ['networkpolicies', 'NetworkPolicy'], ['clusters', 'Cluster']];
    return json({ kind: 'APIResourceList', resources: kinds.map(([name, kind]) => ({ name, kind, namespaced: name !== 'namespaces' })) });
  }
  const isScale = path.endsWith('/scale');
  if (isScale) path = path.slice(0, -'/scale'.length);
  const seg = path.split('/');
  const isList = COLLECTIONS.has(seg.at(-1)!);
  const resource = isList ? seg.at(-1)! : seg.at(-2)!;
  const nsAt = seg.indexOf('namespaces');
  const namespace = nsAt > 0 && resource !== 'namespaces' ? seg[nsAt + 1] : '';
  const verb = req.method === 'GET' ? (isList ? 'list' : 'get') : { POST: 'create', PATCH: 'patch', DELETE: 'delete' }[req.method!]!;
  requests.push({ verb, group: parts[0] === 'apis' ? parts[1] : '', resource: isScale ? `${resource}/scale` : resource, namespace, name: isList ? (body ? JSON.parse(body).metadata?.name ?? '' : '') : seg.at(-1)! });
  if (resource === 'endpointslices') return json({ endpoints: [{ addresses: ['10.0.0.11'] }], ports: [{ port: 6443 }] });
  if (verb === 'list') {
    const want = (url.searchParams.get('labelSelector') ?? '').split(',').filter(Boolean).map((l) => l.split('='));
    return json({ items: all(resource).filter((o) => (!namespace || o.metadata.namespace === namespace) && want.every(([k, v]) => o.metadata.labels?.[k] === v)) });
  }
  const now = store.get(path);
  if (verb === 'create') {
    const o = JSON.parse(body) as Obj;
    o.metadata.namespace ??= namespace || undefined;
    if (get(resource, o.metadata.name, namespace)) return fail(409);
    if (resource === 'persistentvolumeclaims' && quotaFull) return fail(403, 'exceeded quota');
    return json(put(resource, o), 201);
  }
  if (verb === 'patch' && req.headers['content-type']?.includes('apply-patch')) return json(put(resource, merge(now, JSON.parse(body))));
  if (!now) return fail(404);
  if (verb === 'patch') store.set(path, merge(now, JSON.parse(body)));
  if (verb === 'delete') {
    // PVCs warten auf ihre Pods, der Cluster auf seine
    if (['persistentvolumeclaims', 'clusters'].includes(resource)) now.metadata.deletionTimestamp ??= new Date().toISOString();
    else store.delete(path);
  }
  return json(store.get(path) ?? { kind: 'Status', status: 'Success' });
}

const owned = (o: Obj, by: Obj) => o.metadata.ownerReferences?.some((r) => r.uid === by.metadata.uid);
const DEPENDENTS: [string, string][] = [['services', '-rw'], ['services', '-r'], ['services', '-ro'], ['serviceaccounts', ''], ['roles', ''], ['rolebindings', ''], ['poddisruptionbudgets', '-primary'], ['leases', ''], ['secrets', '-app'], ['secrets', '-ca']];

function tick() {
  const uidsThere = new Set([...store.values()].map((o) => o.metadata.uid));
  for (const [key, o] of store) if (o.metadata.ownerReferences?.length && !o.metadata.ownerReferences.some((r) => uidsThere.has(r.uid)) && !key.includes('persistentvolumeclaims')) store.delete(key);
  for (const pvc of all('persistentvolumeclaims')) {
    if (pvc.metadata.ownerReferences?.length && !pvc.metadata.ownerReferences.some((r) => uidsThere.has(r.uid))) pvc.metadata.deletionTimestamp ??= 'jetzt';
    const used = all('pods').some((p) => p.metadata.namespace === pvc.metadata.namespace && p.spec.pvc === pvc.metadata.name);
    const pv = get('persistentvolumes', pvc.spec.volumeName);
    if (pvc.metadata.deletionTimestamp && !used) {
      drop('persistentvolumeclaims', pvc);
      if (pv) pv.status = { phase: 'Released' };
    } else if (pv && pvc.status?.phase !== 'Bound' && pv.spec.claimRef.name === pvc.metadata.name && (pv.spec.claimRef.uid ?? pvc.metadata.uid) === pvc.metadata.uid) {
      pv.spec.claimRef.uid = pvc.metadata.uid;
      pv.status = { phase: 'Bound' };
      pvc.status = { phase: 'Bound' };
    }
  }
  for (const pv of all('persistentvolumes')) {
    if (pv.status?.phase !== 'Released' || pv.spec.persistentVolumeReclaimPolicy !== 'Delete') continue;
    drop('persistentvolumes', pv);
    store.delete(at('volumes', pv.metadata.name, 'longhorn-system'));
    content.delete(pv.metadata.name);
  }
  for (const v of all('volumes')) {
    if (!v.spec.fromBackup) continue;
    if (!v.status) {
      v.spec.size = String(grown || v.spec.size);
      v.status = { state: 'attached', restoreInitiated: true, restoreRequired: true };
      put('engines', { metadata: { name: `${v.metadata.name}-e`, namespace: 'longhorn-system', labels: { longhornvolume: v.metadata.name } }, status: { restoreStatus: { a: { progress: 40 }, b: { progress: 60 } } } });
    } else if (restoreFails) v.status.conditions = [{ type: 'Restore', status: 'False', reason: 'RestoreFailure' }];
    else if (v.status.restoreRequired) {
      v.status = { state: 'detached', restoreInitiated: true, restoreRequired: false };
      content.set(v.metadata.name, `aus ${v.spec.fromBackup}`);
    }
  }
  for (const d of all('deployments')) {
    const { name, namespace } = d.metadata;
    const pod = get('pods', `${name}-0`, namespace);
    if (!d.spec.replicas && pod && !podsStuck) drop('pods', pod);
    const pvc = get('persistentvolumeclaims', `${name}-data`, namespace);
    if (d.spec.replicas && !pod) put('pods', { metadata: { name: `${name}-0`, namespace, labels: { 'shipli/project': name } }, spec: { pvc: pvc?.metadata.name } });
    else if (d.spec.replicas && (!pvc || (pvc.status?.phase === 'Bound' && !unreadable.has(pvc.spec.volumeName)))) pod!.status = { conditions: [{ type: 'PodReadyToStartContainers', status: 'True' }] };
  }
  for (const c of all('clusters')) {
    const { name, namespace } = c.metadata;
    const pods = all('pods').filter((p) => owned(p, c));
    if (c.metadata.deletionTimestamp) {
      if (pods.length) for (const p of pods) drop('pods', p); else drop('clusters', c);
      continue;
    }
    const pvcs = all('persistentvolumeclaims').filter((p) => p.metadata.namespace === namespace && p.metadata.labels?.['cnpg.io/cluster'] === name);
    if (!c.status) {
      const orphans = pvcs.filter((p) => !p.metadata.ownerReferences?.length && p.metadata.annotations?.['cnpg.io/nodeSerial']);
      if (!orphans.length) put('jobs', { metadata: { name: `${name}-1-initdb`, namespace } });
      for (const p of orphans) p.metadata.ownerReferences = [{ uid: c.metadata.uid! }];
      for (const [resource, end] of DEPENDENTS) if (!get(resource, name + end, namespace)) put(resource, { metadata: { name: name + end, namespace, ownerReferences: [{ uid: c.metadata.uid! }] } });
      c.status = { phase: 'Setting up primary', readyInstances: 0 };
      continue;
    }
    const first = pvcs.find((p) => p.metadata.name === (c.status.currentPrimary ?? `${name}-1`));
    if (!first || unreadable.has(first.spec.volumeName)) continue;
    if (!pods.length) put('pods', { metadata: { name: `${name}-1`, namespace, labels: { 'cnpg.io/cluster': name }, ownerReferences: [{ uid: c.metadata.uid! }] }, spec: { pvc: `${name}-1` } });
    c.status = { phase: 'Cluster in healthy state', readyInstances: 1, currentPrimary: first.metadata.name };
    if (c.spec.instances === 2 && pvcs.length < 2) volume('database', namespace!, name, 2, `klon von ${content.get(first.spec.volumeName)}`, c.metadata.uid);
    if (c.spec.instances === 2 && pvcs.length === 2) c.status.readyInstances = 2;
  }
}

const GIB = 2 ** 30;
/** Volume samt PV und PVC, wie es der CSI-Treiber anlegte. */
function volume(kind: Kind, namespace: string, name: string, i: number, data: string, owner?: string): string {
  const uid = `${kind === 'folder' ? 'f' : 'd'}${suffix}${++uids}`;
  const v = `pvc-${uid}`;
  const pvc = kind === 'folder' ? `${name}-data` : `${name}-${i}`;
  put('volumes', { metadata: { name: v, namespace: 'longhorn-system' }, spec: { size: String(GIB) } });
  put('persistentvolumes', { metadata: { name: v }, spec: { capacity: { storage: '1Gi' }, persistentVolumeReclaimPolicy: 'Delete', storageClassName: 'longhorn', claimRef: { namespace, name: pvc, uid } }, status: { phase: 'Bound' } });
  put('persistentvolumeclaims', { metadata: { name: pvc, namespace, uid, labels: kind === 'folder' ? { 'shipli/project': name } : { 'cnpg.io/cluster': name }, ...(owner && { ownerReferences: [{ uid: owner }] }) },
    spec: { volumeName: v, resources: { requests: { storage: '1Gi' } } }, status: { phase: 'Bound' } });
  content.set(v, data);
  return v;
}
const backup = (name: string, v: string, namespace: string, pvcName: string, when: string, more: object = {}) => put('backups', { metadata: { name, namespace: 'longhorn-system' },
  status: { state: 'Completed', url: `s3://x?backup=${name}`, volumeName: v, volumeSize: String(GIB), snapshotCreatedAt: when, labels: { KubernetesStatus: JSON.stringify({ namespace, pvcName }) }, ...more } });

const server = createServer((req, res) => void api(req, res));
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const dir = mkdtempSync(join(tmpdir(), 'shipli-restore-'));
process.env.KUBECONFIG = join(dir, 'config');
process.env.SHIPLI_BACKUP_TARGET = 's3://test@test/';
writeFileSync(process.env.KUBECONFIG, JSON.stringify({
  apiVersion: 'v1', kind: 'Config', 'current-context': 'test', users: [{ name: 'test', user: {} }],
  clusters: [{ name: 'test', cluster: { server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'insecure-skip-tls-verify': true } }], contexts: [{ name: 'test', context: { cluster: 'test', user: 'test' } }],
}));
const kc = new KubeConfig();
kc.loadFromDefault();
const k = clients(kc);
const skip = !process.env.DATABASE_URL && 'DATABASE_URL fehlt';

after(async () => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true });
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM users WHERE name LIKE ${`w${suffix}%`}`;
  await sql.end();
});
beforeEach(() => {
  store.clear();
  content.clear();
  unreadable.clear();
  down = restoreFails = podsStuck = quotaFull = false;
  grown = 0;
});

let users = 0;
async function newUser(): Promise<User> {
  const name = `w${suffix}${++users}`;
  const [u] = await sql<User[]>`INSERT INTO users (email, name, password_hash, volume_limit) VALUES (${`${name}@example.com`}, ${name}, 'x', 8192) RETURNING id, email, name`;
  return u;
}
const newProject = async (u: User, name = 'blog', replicas = 1) =>
  (await sql<{ id: number }[]>`INSERT INTO projects (user_id, name, repo, replicas) VALUES (${u.id}, ${name}, 'https://github.com/a/b', ${replicas}) RETURNING id`)[0].id;

/** Projekt mit laufender App und Ordner oder Datenbank, dazu ein Backup von gestern. */
async function setup(kind: Kind, replicas = 1) {
  const user = await newUser();
  const id = await newProject(user, 'blog', replicas);
  const ns = `shipli-u-${user.name}`;
  if (kind === 'folder') await sql`UPDATE projects SET volume_path = '/data', volume_mib = 1024 WHERE id = ${id}`;
  else await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${id}, 1024)`;
  put('deployments', { metadata: { name: 'blog', namespace: ns }, spec: { replicas } });
  let v: string;
  if (kind === 'folder') v = volume('folder', ns, 'blog', 1, 'heute');
  else {
    const c = put('clusters', { metadata: { name: 'blog-db', namespace: ns }, spec: { instances: replicas }, status: { phase: 'Cluster in healthy state', readyInstances: replicas, currentPrimary: `blog-db-${replicas}` } });
    for (let i = 1; i <= replicas; i++) {
      v = volume('database', ns, 'blog-db', i, `heute ${i}`, c.metadata.uid);
      put('pods', { metadata: { name: `blog-db-${i}`, namespace: ns, labels: { 'cnpg.io/cluster': 'blog-db' }, ownerReferences: [{ uid: c.metadata.uid! }] }, spec: { pvc: `blog-db-${i}` } });
    }
    for (const [resource, end] of DEPENDENTS) put(resource, { metadata: { name: `blog-db${end}`, namespace: ns, ownerReferences: [{ uid: c.metadata.uid! }] } });
  }
  tick();
  tick();
  const name = `b-${user.name}`;
  backup(name, v!, ns, kind === 'folder' ? 'blog-data' : `blog-db-${replicas}`, '2026-12-01T10:00:00Z');
  await syncBackups(k);
  return { user, id, ns, v: v!, backup: name };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Lässt den Dienst laufen, bis der Auftrag fertig ist; each: nach jedem Durchlauf. Jeder Durchlauf liest den Stand neu, wie nach einem Neustart. */
async function run(s: Setup, kind: Kind, each: (step: string, i: number) => void | Promise<void> = () => {}, ms = 10_000) {
  let now = Date.now();
  for (let i = 0; i < 400; i++) {
    const job = (await activeJobs()).find((j) => j.project_id === s.id);
    if (!job) break;
    await advance(k, job, now += ms);
    tick();
    await each(job.step, i);
  }
  return (await lastRestore(s.user.id, s.id, kind))!;
}
const mountedContent = (ns: string, pvc: string) => content.get(get('persistentvolumeclaims', pvc, ns)?.spec.volumeName);
const appRunning = (ns: string) => get('deployments', 'blog', ns)!.spec.replicas;

test('Ordner: Backup hängt danach am Projekt, der bisherige Stand bleibt sieben Tage und lässt sich zurücktauschen', { skip }, async () => {
  const s = await setup('folder');
  const list = await listBackups(s.user.id, s.id, 'folder');
  assert.deepEqual(list.map((b) => [b.source, b.at.toISOString(), b.size_mib, b.kept]), [[s.backup, '2026-12-01T10:00:00.000Z', 1024, false]]);
  await assert.rejects(startRestore(s.user, s.id, 'folder', s.backup, 'blogg'), /genau "blog"/);
  await sql`UPDATE projects SET volume_mib = 2048 WHERE id = ${s.id}`;
  await startRestore(s.user, s.id, 'folder', s.backup, 'blog');

  const seen = new Set<string>();
  const progress = new Set<number | null>();
  const r = await run(s, 'folder', async (step) => {
    seen.add(step);
    progress.add((await lastRestore(s.user.id, s.id, 'folder'))!.progress);
    // zu keiner Zeit ist der bisherige Stand weg
    assert.equal(content.get(s.v), 'heute', step);
  });
  assert.equal(r.status, 'done', r.error ?? '');
  assert.deepEqual([...seen], ['pruefen', 'laden', 'anhalten', 'tauschen', 'starten']);
  assert.ok(progress.has(50), [...progress].join());
  assert.equal(mountedContent(s.ns, 'blog-data'), `aus s3://x?backup=${s.backup}`);
  assert.equal(get('persistentvolumeclaims', 'blog-data', s.ns)!.spec.resources.requests.storage, '2048Mi');
  assert.equal(appRunning(s.ns), 1);
  const old = get('persistentvolumes', s.v)!;
  assert.equal(old.spec.persistentVolumeReclaimPolicy, 'Retain');
  assert.ok(new Date(old.metadata.annotations!['shipli/behalten-bis']).getTime() > Date.now() + 6 * 24 * 3600_000);

  // Longhorn sichert das alte Volume weiter: spätere Backups davon zeigen den Stand beim Austausch, nicht den der App
  const fresh = get('persistentvolumeclaims', 'blog-data', s.ns)!.spec.volumeName as string;
  backup(`${s.backup}-alt`, s.v, s.ns, 'blog-data', '2027-03-01T10:00:00Z');
  backup(`${s.backup}-neu`, fresh, s.ns, 'blog-data', '2027-03-01T10:00:00Z');
  await syncBackups(k);
  const now = await listBackups(s.user.id, s.id, 'folder');
  assert.deepEqual(now.map((b) => [b.source, b.kept]), [[s.v, true], [`${s.backup}-neu`, false], [s.backup, false]]);

  // zurücktauschen, ohne Backup
  await startRestore(s.user, s.id, 'folder', s.v, 'blog');
  const back = await run(s, 'folder');
  assert.equal(back.status, 'done', back.error ?? '');
  assert.equal(mountedContent(s.ns, 'blog-data'), 'heute');
  assert.equal(get('persistentvolumes', fresh)!.spec.persistentVolumeReclaimPolicy, 'Retain');
  assert.deepEqual((await listBackups(s.user.id, s.id, 'folder')).filter((b) => b.kept).map((b) => b.source), [fresh]);
  // das eingehängte Volume gilt wieder als normales: löscht jemand das Projekt, geht es mit
  assert.equal(all('persistentvolumes').filter((p) => p.metadata.labels?.['shipli/ausgetauscht']).length, 1);

  await expireKept(k, new Date(Date.now() + 6 * 24 * 3600_000));
  assert.ok(get('persistentvolumes', fresh));
  await expireKept(k, new Date(Date.now() + 8 * 24 * 3600_000));
  tick();
  assert.equal(content.has(fresh), false);
  assert.equal(mountedContent(s.ns, 'blog-data'), get('persistentvolumeclaims', 'blog-data', s.ns)!.status && 'heute');
  assert.equal((await listBackups(s.user.id, s.id, 'folder')).some((b) => b.kept), false);
});

for (const kind of ['folder', 'database'] as const) {
  const pvc = kind === 'folder' ? 'blog-data' : 'blog-db-1';
  const later = new Date(Date.now() + 8 * 24 * 3600_000);

  test(`${kind}: läuft die Frist während des Zurücktauschens ab, bleibt das Volume bis zum Schluss`, { skip }, async () => {
    const s = await setup(kind);
    const data = content.get(s.v);
    await startRestore(s.user, s.id, kind, s.backup, 'blog');
    assert.equal((await run(s, kind)).status, 'done');
    await startRestore(s.user, s.id, kind, s.v, 'blog');
    const r = await run(s, kind, async () => {
      if ((await activeJobs()).some((j) => j.project_id === s.id)) await expireKept(k, later);
    });
    assert.equal(r.status, 'done', r.error ?? '');
    assert.equal(mountedContent(s.ns, pvc), data);
    assert.equal(appRunning(s.ns), 1);
    // danach ist es wieder das normale Volume des Projekts und läuft nicht mehr ab
    await expireKept(k, later);
    tick();
    assert.equal(mountedContent(s.ns, pvc), data);
  });

  test(`${kind}: fehlt das aufbewahrte Volume beim Zurücktauschen, kommt der bisherige Stand zurück`, { skip }, async () => {
    const s = await setup(kind);
    await startRestore(s.user, s.id, kind, s.backup, 'blog');
    await run(s, kind);
    const data = mountedContent(s.ns, pvc);
    await startRestore(s.user, s.id, kind, s.v, 'blog');
    const r = await run(s, kind, (step) => { if (step === 'pruefen') drop('persistentvolumes', get('persistentvolumes', s.v)!); });
    assert.equal(r.status, 'failed');
    assert.match(r.error!, /gibt es nicht mehr/);
    assert.equal(mountedContent(s.ns, pvc), data);
    assert.equal(appRunning(s.ns), 1);
    // das Projekt ist wieder frei
    await (await import('./restore-lock.ts')).refuseRestoring(sql, s.user.id, s.id);
  });
}

for (const replicas of [1, 2]) {
  test(`Datenbank mit ${replicas} Instanz(en): neuer Cluster auf dem Volume aus dem Backup`, { skip }, async () => {
    const s = await setup('database', replicas);
    const before = get('clusters', 'blog-db', s.ns)!.metadata.uid;
    await startRestore(s.user, s.id, 'database', s.backup, 'blog');
    const r = await run(s, 'database', (step) => {
      assert.equal(content.get(s.v), `heute ${replicas}`, step);
      // die App darf erst laufen, wenn die alte Datenbank weg und die neue da ist
      if (step === 'tauschen') assert.equal(appRunning(s.ns), 0);
      const c = get('clusters', 'blog-db', s.ns);
      const secret = get('secrets', 'blog-db-app', s.ns);
      if (c && secret && !c.metadata.deletionTimestamp) assert.ok(owned(secret, c), 'Secret des alten Clusters übernommen');
    });
    assert.equal(r.status, 'done', r.error ?? '');
    const c = get('clusters', 'blog-db', s.ns)!;
    assert.notEqual(c.metadata.uid, before);
    assert.equal(c.spec.instances, replicas);
    assert.equal(c.spec.storage.size, '1024Mi');
    assert.equal(get('jobs', 'blog-db-1-initdb', s.ns), undefined);
    assert.equal(mountedContent(s.ns, 'blog-db-1'), `aus s3://x?backup=${s.backup}`);
    if (replicas === 2) assert.equal(mountedContent(s.ns, 'blog-db-2'), `klon von aus s3://x?backup=${s.backup}`);
    assert.equal(appRunning(s.ns), replicas);
    tick();
    // nur der Primary bleibt liegen
    assert.deepEqual(all('persistentvolumes').filter((p) => p.metadata.labels?.['shipli/ausgetauscht']).map((p) => p.metadata.name), [s.v]);
    assert.equal(all('persistentvolumes').length, replicas + 1);
  });

  test(`Datenbank mit ${replicas} Instanz(en): startet das Backup nicht, läuft wieder der bisherige Stand`, { skip }, async () => {
    const s = await setup('database', replicas);
    await startRestore(s.user, s.id, 'database', s.backup, 'blog');
    const r = await run(s, 'database', () => { for (const v of all('volumes')) if (v.metadata.name.startsWith(PREFIX)) unreadable.add(v.metadata.name); }, 30_000);
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'Mit dem Stand aus dem Backup startet nichts');
    assert.equal(mountedContent(s.ns, 'blog-db-1'), `heute ${replicas}`);
    assert.equal(get('clusters', 'blog-db', s.ns)!.status.readyInstances >= 1, true);
    assert.equal(appRunning(s.ns), replicas);
    assert.equal(get('persistentvolumes', s.v)!.spec.persistentVolumeReclaimPolicy, 'Delete');
    assert.equal([...store.keys()].some((x) => x.includes(PREFIX) && !x.includes('engines')), false, 'Reste');
    assert.deepEqual((await listBackups(s.user.id, s.id, 'database')).map((b) => b.source), [s.backup]);
  });
}

test('ohne Ordner und Datenbank im Cluster (neue VMs): wird angelegt', { skip }, async () => {
  for (const kind of ['folder', 'database'] as const) {
    const s = await setup(kind, 1);
    const b = get('backups', s.backup, 'longhorn-system')!;
    store.clear();
    put('backups', b);
    await startRestore(s.user, s.id, kind, s.backup, 'blog');
    assert.ok(get('namespaces', s.ns), 'Namespace legt Shipli an');
    const r = await run(s, kind);
    assert.equal(r.status, 'done', r.error ?? '');
    assert.equal(mountedContent(s.ns, kind === 'folder' ? 'blog-data' : 'blog-db-1'), `aus s3://x?backup=${s.backup}`);
  }
});

test('scheitert ein Schritt, bleibt oder kommt der bisherige Stand', { skip }, async () => {
  const cases: [string, () => void, RegExp, boolean][] = [
    ['Longhorn lädt nicht', () => { restoreFails = true; }, /liess sich nicht laden/, false],
    ['grösser als eingestellt', () => { grown = 2 * GIB; }, /grösser als eingestellt/, false],
    ['App steht nicht still', () => { podsStuck = true; }, /nicht anhalten/, false],
    ['PVC abgelehnt', () => { quotaFull = true; }, /nicht austauschen/, true],
    ['Dateisystem unlesbar', () => { for (const v of all('volumes')) if (v.metadata.name.startsWith(PREFIX)) unreadable.add(v.metadata.name); }, /startet nichts/, true],
  ];
  for (const [what, breakIt, error, swapped] of cases) {
    const s = await setup('folder');
    await startRestore(s.user, s.id, 'folder', s.backup, 'blog');
    let deleted = false;
    const r = await run(s, 'folder', (step) => {
      breakIt();
      assert.equal(content.get(s.v), 'heute', `${what}, ${step}`);
      deleted ||= !get('persistentvolumeclaims', 'blog-data', s.ns);
      // der Admin gibt wieder Platz frei; bis dahin versucht es der Dienst weiter
      if (step === 'zurueck') quotaFull = podsStuck = false;
    }, 30_000);
    assert.equal(r.status, 'failed', what);
    assert.match(r.error!, error);
    assert.ok(EN[r.error!], `ohne Übersetzung: ${r.error}`);
    assert.equal(deleted, swapped, what);
    assert.equal(mountedContent(s.ns, 'blog-data'), 'heute', what);
    assert.equal(appRunning(s.ns), 1, what);
    assert.equal(get('persistentvolumes', s.v)!.spec.persistentVolumeReclaimPolicy, 'Delete', what);
    tick();
    assert.equal([...store.keys()].some((x) => x.includes(PREFIX) && !x.includes('engines')), false, `${what}: Reste`);
    beforeEachReset();
  }
});
function beforeEachReset() {
  store.clear();
  content.clear();
  unreadable.clear();
  restoreFails = podsStuck = quotaFull = false;
  grown = 0;
}

test('API weg: der Dienst wartet, statt den Auftrag zu verwerfen', { skip }, async () => {
  const s = await setup('folder');
  await startRestore(s.user, s.id, 'folder', s.backup, 'blog');
  const r = await run(s, 'folder', (step, i) => { down = i > 5 && i < 120; }, 30_000);
  assert.equal(r.status, 'done', r.error ?? '');
});

test('läuft die Datenbank aus dem Backup schon mit der App, tauscht nichts mehr zurück', { skip }, async () => {
  const s = await setup('database', 2);
  await startRestore(s.user, s.id, 'database', s.backup, 'blog');
  const r = await run(s, 'database', () => {
    // die zweite Instanz kommt nie hoch
    const c = get('clusters', 'blog-db', s.ns);
    if (c?.metadata.annotations?.['shipli/volume'] && c.status?.readyInstances === 2) c.status.readyInstances = 1;
  }, 30_000);
  assert.equal(r.status, 'done');
  assert.equal(mountedContent(s.ns, 'blog-db-1'), `aus s3://x?backup=${s.backup}`);
});

test('gestoppt oder gesperrt: die App bleibt nach dem Zurückholen stehen', { skip }, async () => {
  const s = await setup('folder');
  await sql`UPDATE projects SET stopped = true WHERE id = ${s.id}`;
  get('deployments', 'blog', s.ns)!.spec.replicas = 0;
  await startRestore(s.user, s.id, 'folder', s.backup, 'blog');
  assert.equal((await run(s, 'folder')).status, 'done');
  assert.equal(appRunning(s.ns), 0);
});

test('nur eigene Backups: anderer User, früheres Projekt mit demselben Namen, gefälschter Eintrag', { skip }, async () => {
  const a = await setup('folder');
  const b = await setup('folder');
  await assert.rejects(startRestore(b.user, b.id, 'folder', a.backup, 'blog'), /gibt es nicht mehr/);
  await assert.rejects(startRestore(b.user, a.id, 'folder', a.backup, 'blog'), /Projekt nicht gefunden/);
  await assert.rejects(startRestore(a.user, a.id, 'database', a.backup, 'blog'), /gibt es nicht mehr/);
  assert.deepEqual(await listBackups(b.user.id, a.id, 'folder'), []);
  assert.equal(await lastRestore(b.user.id, a.id, 'folder'), undefined);

  // Projekt gelöscht, neues mit demselben Namen: PVC und Backups von früher zählen nicht
  await sql`DELETE FROM projects WHERE id = ${a.id}`;
  const again = await newProject(a.user);
  await sql`UPDATE projects SET volume_path = '/data', volume_mib = 1024 WHERE id = ${again}`;
  get('persistentvolumeclaims', 'blog-data', a.ns)!.metadata.creationTimestamp = new Date(Date.now() - 60_000).toISOString();
  await syncBackups(k);
  assert.deepEqual(await listBackups(a.user.id, again, 'folder'), []);
  await assert.rejects(startRestore(a.user, again, 'folder', a.backup, 'blog'), /gibt es nicht mehr/);

  // jemand mit Zugriff auf die Datenbank trägt fremde Volumes ein, z. B. das von Shipli selbst
  volume('database', 'shipli-system', 'shipli-db', 1, 'geheim');
  for (const [name, namespace, pvc] of [['fremd1', 'shipli-system', 'shipli-db-1'], ['fremd2', a.ns, 'blog-data'], ['fremd3', b.ns, 'anderes-data']]) {
    const id = `${name}-${suffix}`;
    backup(id, `vol-${id}`, namespace, pvc, '2026-12-01T10:00:00Z');
    await sql`INSERT INTO project_volumes (volume, project_id, kind) VALUES (${`vol-${id}`}, ${b.id}, 'folder')`;
    await syncBackups(k);
    assert.equal((await listBackups(b.user.id, b.id, 'folder')).some((x) => x.source === id), false, name);
    await sql`INSERT INTO restores (project_id, kind, source, at) VALUES (${b.id}, 'folder', ${id}, now())`;
    const r = await run(b, 'folder');
    assert.equal(r.status, 'failed');
    assert.equal(r.error, 'Dieses Backup gehört nicht zu diesem Projekt');
    assert.ok(!all('volumes').some((v) => v.spec.fromBackup), name);
  }
  assert.equal(mountedContent(b.ns, 'blog-data'), 'heute');
});

test('hängende Aufträge halten andere nicht auf, geladen werden höchstens fünf', { skip }, async () => {
  const user = await newUser();
  const ids: number[] = [];
  for (let i = 0; i < 14; i++) {
    const id = await newProject(user, `p${i}`);
    await sql`INSERT INTO restores (project_id, kind, source, at, status, step) VALUES (${id}, 'folder', 'x', now(), ${i < 9 ? 'running' : 'waiting'}, ${i < 6 ? 'zurueck' : i < 9 ? 'laden' : 'pruefen'})`;
    ids.push(id);
  }
  const jobs = (await activeJobs()).filter((j) => ids.includes(j.project_id));
  assert.deepEqual(jobs.map((j) => ids.indexOf(j.project_id)), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  await sql`DELETE FROM users WHERE id = ${user.id}`;
});

test('Backup gehört nur zum passenden PVC', () => {
  const of = (namespace: string, pvcName: string) => ({ metadata: { name: 'b' }, status: { labels: { KubernetesStatus: JSON.stringify({ namespace, pvcName }) } } });
  assert.equal(belongsTo(of('shipli-u-anna', 'blog-db-2'), 'anna', 'blog', 'database'), true);
  assert.equal(belongsTo(of('shipli-u-anna', 'blog-db-data'), 'anna', 'blog', 'database'), false); // Ordner eines Projekts blog-db
  assert.equal(belongsTo(of('shipli-u-anna', 'blog-db-1-db-1'), 'anna', 'blog', 'database'), false);
  assert.equal(belongsTo(of('shipli-u-anna-2', 'blog-data'), 'anna', 'blog', 'folder'), false);
  assert.equal(belongsTo({ metadata: { name: 'b' }, status: { labels: null } }, 'anna', 'blog', 'folder'), false);
});

test('Liste: von zwei Instanzen nur eine', () => {
  const row = (source: string, volume: string, minute: number, main: boolean) => ({ source, volume, main, size_mib: 1, at: new Date(Date.UTC(2026, 11, 1, 10, minute)) });
  assert.deepEqual(withoutTwins([row('r2', 'b', 61, false), row('p1', 'a', 1, true), row('r1', 'b', 0, false)]).map((r) => r.source), ['r2', 'p1']);
  assert.deepEqual(withoutTwins([row('r2', 'b', 1, false), row('r1', 'a', 0, false)]).map((r) => r.source), ['r2']);
});

test('Datenbank von Shipli älter als der Tausch: ein späteres Backup des ausgetauschten Volumes gilt nicht als neuester Stand', { skip }, async () => {
  const s = await setup('folder');
  const { user } = s;
  await startRestore(user, s.id, 'folder', s.backup, 'blog');
  await run(s, 'folder');
  const [{ volume: now }] = await sql`SELECT volume FROM project_volumes WHERE project_id = ${s.id} AND replaced_at IS NULL`;
  const before = await sql`SELECT volume, replaced_at, kept_until FROM project_volumes WHERE project_id = ${s.id} AND replaced_at IS NOT NULL`;
  assert.deepEqual(before.map((v) => v.volume), [s.v]);

  // die Datenbank kommt aus einem Dump von vor dem Tausch, danach sichert Longhorn beide Volumes, das alte zuletzt
  await sql`UPDATE project_volumes SET replaced_at = NULL, kept_until = NULL WHERE project_id = ${s.id}`;
  const status = (more: object) => ({ labels: { KubernetesStatus: JSON.stringify({ namespace: s.ns, pvcName: 'blog-data', ...more }) } });
  backup('richtig', now, s.ns, 'blog-data', '2026-12-02T10:00:00Z', status({ pvStatus: 'Bound', lastPVCRefAt: '' }));
  backup('ausgetauscht', s.v, s.ns, 'blog-data', '2026-12-02T10:01:00Z', status({ pvStatus: 'Released', lastPVCRefAt: '2026-12-02T09:30:00Z' }));
  const kept = get('persistentvolumes', s.v)!;
  drop('persistentvolumes', kept); // neue VMs: das alte Volume gibt es nur noch als Backup
  await syncBackups(k);
  const list = await listBackups(user.id, s.id, 'folder');
  assert.deepEqual(list.map((b) => [b.source, b.at.toISOString()]), [['richtig', '2026-12-02T10:00:00.000Z'], ['ausgetauscht', '2026-12-02T09:30:00.000Z'], [s.backup, '2026-12-01T10:00:00.000Z']]);

  // liegt es noch im Cluster, ist der Weg zurück wieder da
  put('persistentvolumes', kept);
  await syncBackups(k);
  const [first] = await listBackups(user.id, s.id, 'folder');
  assert.deepEqual([first.source, first.kept], [s.v, true]);
  const [again] = await sql`SELECT kept_until FROM project_volumes WHERE volume = ${s.v}`;
  assert.equal(again.kept_until.getTime(), before[0].kept_until.getTime());

  // ein noch älterer Dump kennt das Volume gar nicht: sein Backup gehört trotzdem zum Projekt
  const pvc = get('persistentvolumeclaims', 'blog-data', s.ns)!;
  drop('persistentvolumeclaims', pvc);
  await sql`DELETE FROM project_volumes WHERE volume = ${now}`;
  await syncBackups(k); // ohne volumeCreated ist nicht belegt, dass es nicht von einem früheren Projekt stammt
  assert.equal((await listBackups(user.id, s.id, 'folder')).some((b) => b.source === 'richtig'), false);
  const right = get('backups', 'richtig', 'longhorn-system')!;
  right.status.volumeCreated = new Date(Date.now() - 24 * 3600_000).toISOString(); // älter als das Projekt
  await syncBackups(k);
  assert.equal((await listBackups(user.id, s.id, 'folder')).some((b) => b.source === 'richtig'), false);
  right.status.volumeCreated = new Date(Date.now() + 1000).toISOString();
  const [failed] = await sql`INSERT INTO restores (project_id, kind, source, at, status, state) VALUES (${s.id}, 'folder', 'x', now(), 'failed', ${sql.json({ volume: now })}) RETURNING id`;
  await syncBackups(k);
  assert.equal((await listBackups(user.id, s.id, 'folder')).some((b) => b.source === 'richtig'), false);
  await sql`DELETE FROM restores WHERE id = ${failed.id}`;
  await syncBackups(k);
  assert.equal((await listBackups(user.id, s.id, 'folder')).some((b) => b.source === 'richtig'), true);
  put('persistentvolumeclaims', pvc);

  // umgekehrt: der Dump kennt das Zurücktauschen nicht, das benutzte Volume gilt darin als ausgetauscht
  await sql`UPDATE project_volumes SET replaced_at = now() - interval '1 day' WHERE volume = ${now}`;
  await syncBackups(k);
  assert.equal((await sql`SELECT replaced_at FROM project_volumes WHERE volume = ${now}`)[0].replaced_at, null);
});

test('Longhorn räumt ein Backup auf: es verschwindet aus der Liste, eine leere Antwort löscht nichts', { skip }, async () => {
  const s = await setup('folder');
  const b = get('backups', s.backup, 'longhorn-system')!;
  drop('backups', b);
  await syncBackups(k);
  assert.equal((await listBackups(s.user.id, s.id, 'folder')).length, 1);
  backup('anderes', 'vol-x', 'zot', 'zot-0', '2026-12-01T10:00:00Z');
  await syncBackups(k);
  assert.equal((await listBackups(s.user.id, s.id, 'folder')).length, 0);
});

test('auf eine frische Liste der Backups warten', { skip }, async () => {
  await setup('folder'); // gleicht ab
  await untilSynced(5, 50);
  await sql`UPDATE settings SET value = ${sql.json({ at: new Date(Date.now() - 10 * 60_000).toISOString() })} WHERE key = 'backups-synced'`;
  await assert.rejects(untilSynced(5, 50), /Liste der Backups/);
  // antwortet Longhorn mit einer leeren Liste, hat es das Ziel noch nicht gelesen
  store.clear();
  await syncBackups(k);
  await assert.rejects(untilSynced(5, 50), /Liste der Backups/);
});

test('während des Zurückholens: kein Deploy, Stoppen oder Löschen, ein Push wartet', { skip }, async () => {
  const s = await setup('folder');
  await startRestore(s.user, s.id, 'folder', s.backup, 'blog');
  const busy = /wird gerade ein Backup zurückgeholt/;
  await assert.rejects(startRestore(s.user, s.id, 'folder', s.backup, 'blog'), busy);
  await assert.rejects(startDeploy(s.user, s.id), (err: Error & { building?: boolean }) => busy.test(err.message) && err.building === true);
  await assert.rejects(setStopped(s.user, s.id, true), busy);
  await assert.rejects(deleteProject(s.user, s.id, 'blog'), busy);
  await sql`UPDATE projects SET pending_sha = 'abc' WHERE id = ${s.id}`;
  assert.equal(await startPending(s.id), undefined);
  assert.equal((await sql`SELECT pending_sha FROM projects WHERE id = ${s.id}`)[0].pending_sha, 'abc');
  await run(s, 'folder');

  const d = await setup('database');
  await startRestore(d.user, d.id, 'database', d.backup, 'blog');
  await assert.rejects(deleteDatabase(d.user, d.id, 'blog'), busy);
  await run(d, 'database');
  // und umgekehrt: während eines Imports kein Zurückholen der Datenbank
  await sql`INSERT INTO database_imports (project_id, source, job) VALUES (${d.id}, 'file', 'blog-i1')`;
  await assert.rejects(startRestore(d.user, d.id, 'database', d.backup, 'blog'), /läuft schon ein Import/);

  // umgekehrt: während eines Builds kein Zurückholen
  await sql`INSERT INTO deployments (project_id) VALUES (${s.id})`;
  await assert.rejects(startRestore(s.user, s.id, 'folder', s.backup, 'blog'), /läuft noch ein Build/);
});

test('neuer Cluster: alles Fehlende kommt zurück, danach deployt Shipli, und ein zweiter Aufruf ändert nichts', { skip }, async (t) => {
  const f = await setup('folder');
  const both = await setup('database', 2);
  await sql`UPDATE projects SET volume_path = '/data', volume_mib = 1024 WHERE id = ${f.id}`;
  const empty = await newUser();
  const emptyId = await newProject(empty);
  await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${emptyId}, 1024)`;
  const broken = await setup('folder');
  // eigener Branch: startPending nimmt einen gemerkten Commit nur, wenn der Branch dazu passt
  await sql`UPDATE projects SET branch = 'release' WHERE id = ${f.id}`;
  for (const id of [f.id, both.id, emptyId, broken.id]) await sql`INSERT INTO deployments (project_id, status, sha) VALUES (${id}, 'done', ${'a'.repeat(40)})`;
  const backups = [f, both].map((s) => get('backups', s.backup, 'longhorn-system')!);
  store.clear();
  content.clear();
  for (const b of backups) put('backups', b);

  let running = true;
  const service = (async () => {
    for (let now = Date.now(); running; tick()) {
      for (const job of (await activeJobs()).filter((j) => [f.id, both.id, broken.id].includes(j.project_id))) await advance(k, job, now += 10_000);
      await new Promise((r) => setTimeout(r, 2));
    }
  })();
  t.after(() => { running = false; });
  const only = [f.user.id, both.user.id, empty.id, broken.user.id];
  const first: string[] = [];
  assert.equal(await restoreAll((l) => first.push(l), 5, only), 1);
  const pending = async (id: number) => (await sql`SELECT pending_sha FROM projects WHERE id = ${id}`)[0].pending_sha;
  assert.equal(mountedContent(f.ns, 'blog-data'), `aus s3://x?backup=${f.backup}`);
  assert.equal(mountedContent(both.ns, 'blog-db-1'), `aus s3://x?backup=${both.backup}`);
  assert.ok(get('clusters', 'blog-db', `shipli-u-${empty.name}`), 'ohne Backup eine leere Datenbank');
  assert.equal(first.filter((l) => l.includes('no backup')).length, 1, first.join('\n'));
  for (const id of [f.id, both.id, emptyId]) assert.equal(await pending(id), 'a'.repeat(40));
  // ohne seine Daten kein Deploy, der legte einen leeren Ordner an
  assert.equal(first.filter((l) => l.includes('FAILED')).length, 1, first.join('\n'));
  assert.equal(await pending(broken.id), null);

  put('backups', backup(broken.backup, broken.v, broken.ns, 'blog-data', '2026-12-01T10:00:00Z'));
  for (const ns of [f.ns, both.ns, `shipli-u-${empty.name}`]) put('deployments', { metadata: { name: 'blog', namespace: ns }, spec: { replicas: 1 } });
  const second: string[] = [];
  assert.equal(await restoreAll((l) => second.push(l), 5, only), 0);
  assert.deepEqual(second.map((l) => l.split('/')[0]), [broken.user.name, broken.user.name], second.join('\n'));
  running = false;
  await service;
});

test('der Dienst kommt mit den Rechten aus deploy/shipli.yaml aus', { skip }, async () => {
  const docs = loadAllYaml(readFileSync('deploy/shipli.yaml', 'utf8').replace(/\$\{SHIPLI_\w+\}/g, 'x')) as { kind: string; metadata: { name: string; namespace?: string }; rules?: { apiGroups: string[]; resources: string[]; verbs: string[]; resourceNames?: string[] }[] }[];
  const roles = docs.filter((d) => /Role$/.test(d.kind) && d.metadata.name === 'wiederherstellen');
  assert.equal(roles.length, 2);
  const mine: typeof requests = [];
  for (const kind of ['folder', 'database'] as const) {
    const s = await setup(kind, kind === 'folder' ? 1 : 2);
    await startRestore(s.user, s.id, kind, s.backup, 'blog');
    requests.length = 0;
    await run(s, kind, () => { for (const v of all('volumes')) if (v.metadata.name.startsWith(PREFIX) && kind === 'database') unreadable.add(v.metadata.name); }, 30_000);
    await syncBackups(k);
    await expireKept(k);
    mine.push(...requests);
  }
  const missing = mine.filter((q) => !roles.some((r) => (r.kind === 'ClusterRole' || r.metadata.namespace === q.namespace)
    && r.rules!.some((x) => x.apiGroups.includes(q.group) && x.resources.includes(q.resource) && x.verbs.includes(q.verb) && (!x.resourceNames || x.resourceNames.includes(q.name)))));
  assert.deepEqual([...new Set(missing.map((q) => `${q.verb} ${q.group}/${q.resource}`))], []);
  // Secrets darf er nie lesen, und Schreiben nur, was die Policy shipli-wiederherstellen erlaubt
  assert.ok(!roles.some((r) => r.rules!.some((x) => x.resources.some((n) => n === 'secrets' || n === '*') && x.verbs.some((v) => v !== 'delete'))));
  for (const q of mine.filter((x) => !['get', 'list'].includes(x.verb))) {
    if (q.resource === 'persistentvolumes') assert.ok(q.verb === 'patch' || q.name.startsWith(PREFIX), q.name);
    else if (q.namespace === 'longhorn-system') assert.ok(q.resource === 'volumes' && q.name.startsWith(PREFIX), q.name);
    else assert.match(q.namespace, /^shipli-u-/);
    if (q.resource === 'secrets') assert.match(q.name, /-db-(app|superuser|ca|server|replication)$/);
  }
});
