// Datenbank-Import: startet den Job aus src/db-load.ts, reicht die Datei in Stücken zu ihm durch und merkt sich, wie er
// ausging (database_imports). Den Stand liest jede Replika aus dem Cluster, darum überlebt er ein Neuladen und auch den
// Ausfall der Replika, die ihn startete. Lokal gegen k3d geht nur der Weg über die URL, der Laptop erreicht keine Pod-IPs.
import { randomBytes } from 'node:crypto';
import { BatchV1Api, CoreV1Api, KubeConfig, KubernetesObjectApi, type V1Pod } from '@kubernetes/client-node';
import type { User } from './auth.ts';
import { sql } from './db.ts';
import { LOAD_MEMORY, LOAD_PORT, loadError, loadManifests, parseSource, readResult } from './db-load.ts';
import { databaseState, getDatabase } from './databases.ts';
import { apply, defaultPod, labels, namespaceOf, quotaShortfall } from './deploy.ts';
import { CHUNK_BYTES } from './import-upload.ts';
import { getLimits } from './limits.ts';
import { getProject } from './projects.ts';
import { refuseRestoring } from './restore-lock.ts';

// so lange darf der Pod zum Starten brauchen (Image holen, Node voll)
const START_MS = 5 * 60_000;

export type DatabaseImport = {
  id: number;
  status: 'running' | 'done' | 'failed';
  source: 'file' | 'url';
  code: string | null; // Grund des Scheiterns, z. B. not_empty
  message: string;
  notes: string[]; // was beim Einspielen wegfiel
  bytes: number;
  created_at: Date;
};
/** phase: start (Pod kommt, Verbindung), load, finish (Indexe und COMMIT); nur solange er läuft. */
export type ImportState = DatabaseImport & { phase?: string };
type Row = { id: number; project_id: number; job: string; secret: boolean; status: DatabaseImport['status']; created_at: Date; user: string; size_mib: number | null };

const kube = () => {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  return kc;
};
const codeOf = (err: unknown) => (err as { code?: number }).code;

/** Der letzte Import in die heutige Datenbank; Importe in eine gelöschte zählen nicht. */
export async function lastImport(userId: number, projectId: number): Promise<DatabaseImport | undefined> {
  const [row] = await sql<(Omit<DatabaseImport, 'bytes'> & { bytes: string })[]>`
    SELECT i.id, i.status, i.source, i.code, i.message, i.notes, i.bytes, i.created_at FROM database_imports i
    JOIN projects p ON p.id = i.project_id JOIN project_databases d ON d.project_id = p.id
    WHERE p.id = ${projectId} AND p.user_id = ${userId} AND i.created_at >= d.created_at ORDER BY i.id DESC LIMIT 1`;
  return row && { ...row, bytes: Number(row.bytes) };
}

/** Stand für die Oberfläche; holt bei einem laufenden Import Fortschritt oder Ergebnis aus dem Cluster. */
export async function importState(user: User, projectId: number): Promise<ImportState | undefined> {
  const last = await lastImport(user.id, projectId);
  if (last?.status !== 'running') return last;
  const live = await syncImport(kube(), last.id, true);
  return live ? { ...last, ...live } : lastImport(user.id, projectId);
}

/** Alle laufenden Importe, alle 30 s mit der Messung (src/metrics.ts): das Ergebnis im Cluster gibt es nur eine Stunde. */
export async function syncImports(): Promise<void> {
  const rows = await sql<{ id: number }[]>`SELECT id FROM database_imports WHERE status = 'running'`;
  if (!rows.length) return;
  const kc = kube();
  for (const { id } of rows) await syncImport(kc, id).catch((err) => console.warn(`Import ${id}: ${(err as Error).message}`));
}

async function finish(id: number, r: { ok: boolean; code?: string; message?: string; notes?: string[]; bytes?: number }): Promise<void> {
  await sql`UPDATE database_imports SET status = ${r.ok ? 'done' : 'failed'}, code = ${r.code || null}, message = ${r.message ?? ''}, notes = ${r.notes ?? []},
    bytes = ${r.bytes ?? 0}, finished_at = now() WHERE id = ${id} AND status = 'running'`;
}

/** Schreibt das Ergebnis fest, sobald es eines gibt; sonst Fortschritt (nur mit progress). */
async function syncImport(kc: KubeConfig, id: number, progress = false): Promise<{ phase: string; bytes: number } | undefined> {
  const [row] = await sql<Row[]>`SELECT i.id, i.project_id, i.job, i.secret, i.status, i.created_at, u.name AS user, d.size_mib FROM database_imports i
    JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = p.user_id LEFT JOIN project_databases d ON d.project_id = p.id WHERE i.id = ${id}`;
  if (row?.status !== 'running') return undefined;
  const core = kc.makeApiClient(CoreV1Api);
  const namespace = namespaceOf(row.user);
  const pod: V1Pod | undefined = (await core.listNamespacedPod({ namespace, labelSelector: `job-name=${row.job}` })).items[0];
  const state = pod?.status?.containerStatuses?.find((c) => c.name === 'load')?.state;
  // ab hier hat der Pod die Zugangsdaten; das Secret muss nicht warten, bis Kubernetes den Job wegräumt
  if (row.secret && (state?.running || state?.terminated)) await dropSecret(core, namespace, row);

  if (state?.terminated) {
    const result = readResult(state.terminated.message);
    if (result?.ok) await finish(id, result);
    else {
      const failed = result ?? { code: state.terminated.reason === 'OOMKilled' ? 'memory' : 'internal', text: '', notes: [], bytes: 0 };
      await finish(id, { ok: false, code: failed.text.includes('shipli_not_empty') ? 'not_empty' : failed.code, bytes: failed.bytes, notes: failed.notes, message: loadError(failed, row.size_mib ?? 0).message });
    }
    return undefined;
  }
  if (state?.running) {
    if (!progress) return { phase: 'start', bytes: 0 };
    const line = await core.readNamespacedPodLog({ name: pod!.metadata!.name!, namespace, container: 'load', tailLines: 1, limitBytes: 1000 }).catch(() => '');
    try {
      const p = JSON.parse(line) as { phase?: unknown; bytes?: unknown };
      return { phase: String(p.phase).slice(0, 20), bytes: Number(p.bytes) || 0 };
    } catch {
      return { phase: 'start', bytes: 0 };
    }
  }

  const waited = Date.now() - row.created_at.getTime();
  if (!pod && waited > 60_000) {
    // Pod weg, ohne ein Ergebnis zu hinterlassen: Node ausgefallen, oder der Job lief in seine Frist
    const job = await kc.makeApiClient(BatchV1Api).readNamespacedJob({ name: row.job, namespace }).catch((err) => { if (codeOf(err) !== 404) throw err; });
    if (!job || job.status?.failed) {
      await dropSecret(core, namespace, row);
      await finish(id, { ok: false, code: 'unknown', message: loadError({ code: 'unknown', text: '' }, 0).message });
      return undefined;
    }
  }
  if (waited > START_MS) {
    // Jobs löschen darf Shipli nicht. Ein Pod, der doch noch käme, startet ohne Secret nicht, oder wartet vergeblich auf die Datei
    await dropSecret(core, namespace, row);
    await finish(id, { ok: false, code: 'start', message: new Error('Der Import ist nicht rechtzeitig gestartet. Versuch es später nochmals.').message });
    return undefined;
  }
  return { phase: 'start', bytes: 0 };
}

async function dropSecret(core: CoreV1Api, namespace: string, { id, job, secret }: Pick<Row, 'id' | 'job' | 'secret'>): Promise<void> {
  if (!secret) return;
  await core.deleteNamespacedSecret({ name: job, namespace }).catch((err) => { if (codeOf(err) !== 404) throw err; });
  await sql`UPDATE database_imports SET secret = false WHERE id = ${id}`;
}

export type ImportInput = { url: string; confirm?: string } | { size: number; confirm?: string };

/** Startet den Import. Mit einer Datei kommt ein Token zurück, mit dem der Browser sie in Stücken schickt (sendChunk). */
export async function startImport(user: User, projectId: number, input: ImportInput): Promise<{ id: number; token?: string }> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  const db = await getDatabase(user.id, projectId);
  if (!db) throw new Error('Dieses Projekt hat keine Datenbank');
  const confirm = input.confirm?.trim();
  if (confirm && confirm !== project.name) throw new Error(`Zum Ersetzen genau "${project.name}" eintippen`);
  const source = 'url' in input ? parseSource(input.url) : undefined;
  if ('size' in input) {
    if (!Number.isSafeInteger(input.size) || input.size <= 0) throw new Error('Zuerst eine Datei auswählen');
    if (input.size > db.size_mib * 2 ** 20) throw loadError({ code: 'file_size', text: '' }, db.size_mib);
  }
  if (!(await databaseState(user.name, project.name))?.ready) throw new Error('Die Datenbank läuft gerade nicht. Versuch es später nochmals.');

  const kc = kube();
  const core = kc.makeApiClient(CoreV1Api);
  const namespace = namespaceOf(user.name);
  // vorher prüfen: sonst nimmt Kubernetes den Job an, und sein Pod kommt nie
  const limits = await getLimits(user.id);
  const quota = await core.readNamespacedResourceQuota({ name: 'shipli-default', namespace }).catch(() => undefined);
  if (quotaShortfall(user.name, limits, quota?.status, { ...defaultPod(user.name, limits), 'limits.memory': `${LOAD_MEMORY}Mi` })) {
    throw new Error(`Der Import braucht ${LOAD_MEMORY} MiB RAM und etwas CPU aus deiner Grenze, so viel ist nicht frei. Stoppe die App so lange, oder frag den Admin nach mehr.`);
  }

  // Kubernetes hängt fünf Zeichen an, zusammen zwei Teile: so zählt der Pod zum Projekt (projectOfPod)
  const job = `${project.name}-i${randomBytes(4).toString('hex')}`;
  let id: number;
  try {
    [{ id }] = await sql.begin(async (tx) => {
      // startRestore (src/restore.ts) sperrt dieselbe Zeile: ein Import liefe sonst in eine Datenbank, die gerade getauscht wird
      await tx`SELECT 1 FROM projects WHERE id = ${projectId} FOR UPDATE`;
      await refuseRestoring(tx, user.id, projectId);
      return tx<{ id: number }[]>`INSERT INTO database_imports (project_id, source, job, secret) VALUES (${projectId}, ${source ? 'url' : 'file'}, ${job}, ${!!source}) RETURNING id`;
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new Error('Für diese Datenbank läuft schon ein Import');
    throw err;
  }
  const token = randomBytes(32).toString('hex');
  try {
    if (source) {
      await core.createNamespacedSecret({ namespace, body: { metadata: { name: job, namespace, labels: labels(user.name) }, stringData: { source: JSON.stringify(source) } } })
        // nur der Code: was sonst in der Antwort steht, gehört neben Zugangsdaten nicht ins Log
        .catch((err) => { throw new Error(`Kubernetes nimmt das Secret nicht an (${codeOf(err) ?? 'keine Verbindung'})`); });
    }
    const [policy, manifest] = loadManifests(user.name, project.name, { name: job, sizeMib: db.size_mib, replace: !!confirm, from: source ? { secret: job } : { token } });
    if (!source) await apply(KubernetesObjectApi.makeApiClient(kc), policy);
    const created = await kc.makeApiClient(BatchV1Api).createNamespacedJob({ namespace, body: manifest });
    // geht mit dem Job weg, falls dropSecret nie drankommt
    if (source) await core.patchNamespacedSecret({ name: job, namespace, body: [{ op: 'add', path: '/metadata/ownerReferences', value: [{ apiVersion: 'batch/v1', kind: 'Job', name: job, uid: created.metadata!.uid! }] }] });
  } catch (err) {
    if (source) await core.deleteNamespacedSecret({ name: job, namespace }).catch(() => {});
    await sql`DELETE FROM database_imports WHERE id = ${id}`;
    throw err;
  }
  // ältere braucht niemand mehr
  await sql`DELETE FROM database_imports WHERE project_id = ${projectId} AND id < ${id}`;
  return source ? { id } : { id, token };
}

/** Reicht ein Stück der Datei an den Pod weiter. 503: nochmals schicken, 410: der Import ist vorbei. */
export async function sendChunk(user: User, projectId: number, id: number, token: string, offset: number, last: boolean, data: Uint8Array<ArrayBuffer>): Promise<number> {
  if (!/^[0-9a-f]{64}$/.test(token) || !Number.isSafeInteger(id) || !Number.isSafeInteger(offset) || offset < 0 || data.length > CHUNK_BYTES) return 400;
  const [row] = await sql<{ job: string }[]>`SELECT i.job FROM database_imports i JOIN projects p ON p.id = i.project_id
    WHERE i.id = ${id} AND i.source = 'file' AND i.status = 'running' AND p.id = ${projectId} AND p.user_id = ${user.id}`;
  if (!row) return 410;
  const pods = await kube().makeApiClient(CoreV1Api).listNamespacedPod({ namespace: namespaceOf(user.name), labelSelector: `job-name=${row.job}` });
  const { podIP, phase } = pods.items[0]?.status ?? {};
  if (phase === 'Succeeded' || phase === 'Failed') return 410;
  if (!podIP) return 503;
  const res = await fetch(`http://${podIP}:${LOAD_PORT}/`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'X-Offset': String(offset), 'X-Last': last ? '1' : '0' },
    body: data,
    redirect: 'error',
    signal: AbortSignal.timeout(35_000),
  }).catch(() => undefined);
  // vom Pod zählt nur der Status, dort lief schon SQL des Users
  await res?.body?.cancel();
  return res?.status ?? 503;
}
