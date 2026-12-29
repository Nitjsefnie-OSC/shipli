// Backups zurückholen, Seite von Shipli: Liste und Aufträge. Shipli schreibt nur in die Datenbank; die Volumes tauscht ein
// eigener Dienst mit eigenem Service-Account (src/restore-run.ts), denn wer in longhorn-system Volumes aus Backups
// anlegt, kommt an die Daten aller User, und das soll ein kompromittiertes Shipli nicht können.
import { KubeConfig, KubernetesObjectApi } from '@kubernetes/client-node';
import { sql } from './db.ts';
import { apply, namespaceManifests } from './deploy.ts';
import { getDatabase, refreshDbPolicy } from './databases.ts';
import { getLimits } from './limits.ts';
import { getProject } from './projects.ts';
import type { User } from './auth.ts';

export type Kind = 'folder' | 'database';
/** kept: das Volume von vor dem letzten Zurückholen, es liegt noch im Cluster. */
export type Backup = { source: string; at: Date; size_mib: number; kept: boolean };
export type Restore = { id: number; kind: Kind; at: Date; status: 'waiting' | 'running' | 'done' | 'failed'; step: string; progress: number | null; error: string | null; finished_at: Date | null; stalled: boolean };

export const backupsEnabled = () => !!process.env.SHIPLI_BACKUP_TARGET;
export const isKind = (v: string): v is Kind => v === 'folder' || v === 'database';
const isId = (n: number) => Number.isSafeInteger(n) && n > 0;

type Row = { source: string; volume: string; at: Date; size_mib: number; main: boolean };
const TWIN_MS = 10 * 60_000;

/** Zwei Instanzen ergeben jede Stunde zwei fast gleiche Backups: nur das des Primary, ausser es fehlt. rows: neuestes zuerst. */
export function withoutTwins(rows: Row[]): Row[] {
  const mains = rows.filter((r) => r.main);
  const near = (a: Row, b: Row) => a.volume !== b.volume && Math.abs(a.at.getTime() - b.at.getTime()) < TWIN_MS;
  return rows.filter((r, i) => (r.main ? true : !mains.some((m) => near(m, r)) && !rows.slice(0, i).some((o) => !o.main && near(o, r))));
}

/** Was dieses Projekt zurückholen kann, das Neueste zuerst. Nur Volumes, die nachweislich ihm gehörten (project_volumes). */
export async function listBackups(userId: number, projectId: number, kind: Kind): Promise<Backup[]> {
  if (!isId(projectId)) return [];
  const kept = await sql<{ source: string; at: Date; size_mib: number | null }[]>`
    SELECT v.volume AS source, v.replaced_at AS at, (SELECT max(size_mib) FROM volume_backups WHERE volume = v.volume) AS size_mib
    FROM project_volumes v JOIN projects p ON p.id = v.project_id
    WHERE p.id = ${projectId} AND p.user_id = ${userId} AND v.kind = ${kind} AND v.kept_until > now() AND v.replaced_at IS NOT NULL
    ORDER BY v.replaced_at DESC`;
  // Longhorn sichert auch ausgetauschte Volumes jede Stunde weiter: davon reicht eines
  const rows = await sql<Row[]>`
    SELECT * FROM (SELECT DISTINCT ON (b.volume, b.at) b.name AS source, b.volume, b.at, b.size_mib, b.main
      FROM volume_backups b JOIN project_volumes v ON v.volume = b.volume JOIN projects p ON p.id = v.project_id
      WHERE p.id = ${projectId} AND p.user_id = ${userId} AND v.kind = ${kind} ORDER BY b.volume, b.at, b.name DESC) x
    ORDER BY at DESC, main DESC, source LIMIT 300`;
  const there = new Set(kept.map((k) => k.at.getTime()));
  return [
    ...kept.map((k) => ({ ...k, size_mib: k.size_mib ?? 0, kept: true })),
    ...withoutTwins(rows).filter((r) => !there.has(r.at.getTime())).map(({ source, at, size_mib }) => ({ source, at, size_mib, kept: false })),
  ].slice(0, 100);
}

/** Eintrag in settings: so frisch ist volume_backups. */
export const SYNCED = 'backups-synced';

/** Wartet, bis der Dienst die Liste der Backups eingelesen hat. Kommt die Datenbank aus einem Backup, ist die Liste darin alt. */
export async function untilSynced(ms = 2000, timeout = 5 * 60_000): Promise<void> {
  for (const end = Date.now() + timeout; ; await new Promise((r) => setTimeout(r, ms))) {
    const [ok] = await sql`SELECT 1 FROM settings WHERE key = ${SYNCED} AND (value->>'at')::timestamptz > now() - interval '2 minutes'`.catch(() => []);
    if (ok) return;
    if (Date.now() > end) throw new Error('Die Liste der Backups liess sich nicht einlesen. Den Grund zeigt: kubectl -n shipli-system logs deploy/wiederherstellen');
  }
}

/** Letzter Auftrag dieser Art, samt Fortschritt; stalled: der Dienst hat sich seit 2 min nicht gemeldet. */
export async function lastRestore(userId: number, projectId: number, kind: Kind): Promise<Restore | undefined> {
  if (!isId(projectId)) return undefined;
  const [r] = await sql<Restore[]>`
    SELECT r.id, r.kind, r.at, r.status, r.step, r.progress, r.error, r.finished_at,
      (r.status IN ('waiting', 'running') AND r.alive_at < now() - interval '2 minutes') AS stalled
    FROM restores r JOIN projects p ON p.id = r.project_id
    WHERE r.project_id = ${projectId} AND p.user_id = ${userId} AND r.kind = ${kind} ORDER BY r.id DESC LIMIT 1`;
  return r;
}

const gb = (mib: number) => `${(mib / 1024).toLocaleString('de-CH', { maximumFractionDigits: 2 })} GB`;

/** Legt den Auftrag an. source kommt vom User und gilt nur, wenn es in der Liste dieses Projekts steht. */
export async function startRestore(user: User, projectId: number, kind: Kind, source: string, confirm: string): Promise<number> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (!backupsEnabled()) throw new Error('Auf diesem Shipli sind keine Backups eingerichtet');
  if (confirm.trim() !== project.name) throw new Error(`Zum Zurückholen genau "${project.name}" eintippen`);
  const backup = (await listBackups(user.id, projectId, kind)).find((b) => b.source === source);
  if (!backup) throw new Error('Dieses Backup gibt es nicht mehr, wähle ein anderes');
  const db = await getDatabase(user.id, projectId);
  const mib = kind === 'folder' ? project.volume_mib : db?.size_mib;
  if (!mib) throw new Error(kind === 'folder' ? 'Lege zuerst wieder einen dauerhaften Ordner an' : 'Lege zuerst wieder eine Datenbank an');
  if (backup.size_mib > mib) throw new Error(`Das Backup braucht ${gb(backup.size_mib)}, eingestellt sind ${gb(mib)}. Stell zuerst die Grösse ein.`);

  // im neuen Cluster fehlen Namespace und Policies noch; der Dienst darf sie nicht anlegen
  const kc = new KubeConfig();
  kc.loadFromDefault();
  const objects = KubernetesObjectApi.makeApiClient(kc);
  for (const obj of namespaceManifests(user.name, await getLimits(user.id))) await apply(objects, obj);
  if (db && kind === 'database') await refreshDbPolicy(user.name, project.name, db, project.replicas);

  try {
    return await sql.begin(async (tx) => {
      // FOR UPDATE: ab hier beginnt kein Deploy mehr (startDeploy wartet auf diese Zeile)
      await tx`SELECT 1 FROM projects WHERE id = ${projectId} AND user_id = ${user.id} FOR UPDATE`;
      const [building] = await tx`SELECT 1 FROM deployments WHERE project_id = ${projectId} AND status = 'building' AND alive_at > now() - interval '2 minutes'`;
      if (building) throw new Error('Es läuft noch ein Build, bitte warten bis er fertig ist');
      const [importing] = kind === 'database' ? await tx`SELECT 1 FROM database_imports WHERE project_id = ${projectId} AND status = 'running'` : [];
      if (importing) throw new Error('Für diese Datenbank läuft schon ein Import');
      const [r] = await tx<{ id: number }[]>`INSERT INTO restores (project_id, kind, source, at) VALUES (${projectId}, ${kind}, ${source}, ${backup.at}) RETURNING id`;
      return r.id;
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new Error('Es wird gerade ein Backup zurückgeholt, bitte warten bis es fertig ist');
    throw err;
  }
}
