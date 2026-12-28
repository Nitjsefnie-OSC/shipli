// Dienst, der Backups zurückholt (src/restore-run.ts). Im Cluster: Deployment wiederherstellen in deploy/shipli.yaml.
import { KubeConfig } from '@kubernetes/client-node';
import { sql } from '../src/db.ts';
import { activeJobs, advance, clients, expireKept, reason, syncBackups } from '../src/restore-run.ts';

process.on('SIGTERM', () => process.exit(0));
const kc = new KubeConfig();
kc.loadFromDefault();
const k = clients(kc);

// nur einer arbeitet: fällt ein Node aus, startet der Ersatz, bevor feststeht, dass der alte Pod wirklich tot ist. Reisst
// die Verbindung mit der Sperre ab, endet der Prozess und beginnt neu
const LOCK = 7_300_002;
const conn = await sql.reserve();
// sonst hielte Postgres die Sperre eines toten Nodes noch zwei Stunden
await conn`SELECT set_config('tcp_keepalives_idle', '20', false), set_config('tcp_keepalives_interval', '5', false), set_config('tcp_keepalives_count', '3', false)`;
while (!(await conn<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(${LOCK}) AS ok`)[0].ok) await new Promise((r) => setTimeout(r, 5000));

const report = (err: unknown) => console.error(`wiederherstellen: ${reason(err)}`);
/** Höchstens so oft, wie verlangt; ein Fehler wartet bis zum nächsten Mal. */
const every = (ms: number, run: () => Promise<void>) => {
  let last = 0;
  return async () => {
    if (Date.now() - last < ms) return;
    last = Date.now();
    await run().catch(report);
  };
};
const sync = every(60_000, () => (process.env.SHIPLI_BACKUP_TARGET ? syncBackups(k) : Promise.resolve()));
const expire = every(10 * 60_000, () => expireKept(k));

for (;;) {
  await conn`SELECT 1`;
  const jobs = await activeJobs().catch((err) => (report(err), []));
  await Promise.all(jobs.map((job) => advance(k, job).catch(report)));
  await sync();
  await expire();
  await new Promise((r) => setTimeout(r, 3000));
}
