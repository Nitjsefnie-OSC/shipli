// Backups zurückholen auf der Kommandozeile, im Pod von Shipli. Aufgerufen von install/restore.sh (shipli restore …).
import { sql } from '../src/db.ts';
import { translator } from '../src/i18n.ts';
import { isKind, listBackups, startRestore, untilSynced, type Kind } from '../src/restore.ts';
import { follow, restoreAll } from '../src/restore-all.ts';
import type { User } from '../src/auth.ts';

const en = translator('en');
const [target, kind, time] = process.argv.slice(2);
const usage = () => { throw new Error('usage: shipli restore list | all | <user>/<project> folder|database [<time>|latest]'); };
const iso = (d: Date) => d.toISOString().slice(0, 16) + 'Z';
const STEPS: Record<string, string> = { pruefen: 'checking the backup', laden: 'loading the backup', anhalten: 'stopping the app', tauschen: 'swapping the volume', starten: 'starting', zurueck: 'failed, putting the previous data back' };

async function list() {
  const rows = await sql<{ id: number; user_id: number; user: string; name: string }[]>`SELECT p.id, p.user_id, u.name AS "user", p.name FROM projects p JOIN users u ON u.id = p.user_id ORDER BY u.name, p.name`;
  for (const p of rows) {
    for (const k of ['folder', 'database'] as const) {
      const b = await listBackups(p.user_id, p.id, k);
      if (b.length) console.log(`${p.user}/${p.name} ${k}: ${b.length} backups, ${iso(b.at(-1)!.at)} to ${iso(b[0].at)}`);
    }
  }
}

async function one(path: string, k: Kind) {
  const [userName, name] = path.split('/');
  const [p] = await sql<(User & { project_id: number })[]>`SELECT u.id, u.email, u.name, p.id AS project_id FROM projects p JOIN users u ON u.id = p.user_id WHERE u.name = ${userName} AND p.name = ${name}`;
  if (!p) throw new Error(`no project ${path}`);
  if (time === 'latest') await untilSynced();
  const backups = await listBackups(p.id, p.project_id, k);
  if (!time) {
    if (!backups.length) throw new Error(`no backups of the ${k} of ${path}`);
    for (const b of backups) console.log(`${iso(b.at)}${b.kept ? '  (before the last restore)' : ''}`);
    return;
  }
  const backup = time === 'latest' ? backups.find((b) => !b.kept) : backups.find((b) => iso(b.at) === time);
  if (!backup) throw new Error(`no backup from ${time}, run without a time to see the list`);
  const id = await startRestore(p, p.project_id, k, backup.source, name);
  const r = await follow(p, p.project_id, k, id, (s) => {
    if (s.status === 'running' || s.status === 'waiting') console.log(s.stalled ? 'no answer from deploy/wiederherstellen, still waiting' : s.status === 'waiting' ? 'waiting' : `${STEPS[s.step]}${s.progress === null ? '' : ` ${s.progress} %`}`);
  });
  if (r.status === 'failed') throw new Error(`${en(r.error ?? '')}. The previous data is still in use.`);
  console.log(`Restored the ${k} of ${path} from ${iso(backup.at)}. The data from before stays for 7 days.`);
}

try {
  if (target === 'list') await list();
  else if (target === 'all') {
    const bad = await restoreAll((line) => console.log(line.replace(/(?<=: FAILED, ).*/s, (m) => en(m))));
    if (bad) throw new Error(`${bad} project(s) are not complete, see above. Run it again after fixing the cause, finished ones are skipped`);
  } else if (target?.includes('/') && isKind(kind ?? '')) await one(target, kind as Kind);
  else usage();
} catch (err) {
  console.error(`Error: ${en((err as Error).message)}`);
  process.exitCode = 1;
}
await sql.end();
