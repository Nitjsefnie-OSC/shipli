import postgres, { type Sql } from 'postgres';

// Nur eine Replika misst und meldet: wer die Sperre (Advisory Lock) hat. Sie hängt an einer eigenen Verbindung, nicht an
// einer aus dem Pool, und Postgres gibt sie frei, sobald diese Verbindung weg ist.
const LOCK = 7462;

/** db: die Verbindung mit der Sperre oder der Anfrage danach; undefined, wenn die Datenbank nicht antwortet. */
export type Lead = { db?: Sql; leads: boolean };

export function leadership(url: string, timeoutMs = 10_000) {
  let db: Sql | undefined;
  const open = () => postgres(url, {
    max: 1,
    onnotice: () => {},
    connect_timeout: 5,
    // sonst schlösse postgres.js die Verbindung nach 30 bis 60 min, und mit ihr ginge die Sperre
    max_lifetime: null,
    connection: {
      application_name: 'shipli-messung',
      // Fällt der Node dieser Replika aus, schliesst niemand die Verbindung. Mit den Standardwerten merkt Postgres das
      // erst nach über zwei Stunden, und so lange mässe und meldete niemand; so sind es etwa 25 s
      tcp_keepalives_idle: 10,
      tcp_keepalives_interval: 5,
      tcp_keepalives_count: 3,
      tcp_user_timeout: 25_000,
    },
  });
  return {
    /** Vor jeder Runde: habe ich die Sperre (noch), oder ist sie frei? */
    async check(): Promise<Lead> {
      const conn = (db ??= open());
      let timer: NodeJS.Timeout;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error()), timeoutMs); });
      try {
        // nach einem Abbruch verbindet postgres.js von selbst neu, dann ohne Sperre: darum jedes Mal nachsehen
        const [{ ok }] = await Promise.race([conn<{ ok: boolean }[]>`
          SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = ${LOCK} AND pid = pg_backend_pid() AND granted)
            THEN true ELSE pg_try_advisory_lock(${LOCK}) END AS ok`, late]);
        return { db: conn, leads: ok };
      } catch {
        // der Primary kann samt Node weg sein, dann hängt die Verbindung minutenlang: wegwerfen, nächste Runde neu
        db = undefined;
        void conn.end({ timeout: 0 }).catch(() => {});
        return { leads: false };
      } finally {
        clearTimeout(timer!);
      }
    },
    /** Verbindung schliessen und die Sperre freigeben. */
    end: async () => { await db?.end({ timeout: 0 }); db = undefined; },
  };
}
