// Eigene Datei, weil projects.ts und databases.ts sie brauchen und restore.ts beide einbindet.
import type { TransactionSql } from 'postgres';
import { sql } from './db.ts';

/** Während des Zurückholens gehört der Cluster-Teil des Projekts dem Dienst (src/restore-run.ts): kein Deploy, kein Löschen. */
export async function refuseRestoring(db: typeof sql | TransactionSql, userId: number, projectId: number | null = null): Promise<void> {
  const [active] = await db`SELECT 1 FROM restores r JOIN projects p ON p.id = r.project_id
    WHERE p.user_id = ${userId} AND p.id = coalesce(${projectId}::int, p.id) AND r.status IN ('waiting', 'running')`;
  if (active) throw new Error('Es wird gerade ein Backup zurückgeholt, bitte warten bis es fertig ist');
}
