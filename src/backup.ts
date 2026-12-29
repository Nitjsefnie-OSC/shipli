import { BatchV1Api, type KubeConfig, type V1CronJob } from '@kubernetes/client-node';
import type { T } from './i18n.ts';
import { HOUR, adminList, deadline, loadState, mailAdmins, saveState, tell, when, type Problem, type Send } from './watch.ts';

// Alarm für die Admins, wenn ein Backup ausbleibt. Gemessen wird der letzte Erfolg, nicht der Fehlschlag: so fällt auch
// ein Backup auf, das gar nicht mehr startet, angehalten oder gelöscht ist. Longhorn legt für jeden RecurringJob einen
// CronJob mit demselben Namen an, und der gilt nur als erfolgreich, wenn jedes Volume gesichert ist (infra/backup.yaml).
const JOBS = [
  { namespace: 'shipli-system', name: 'shipli-db-dump', label: 'Dump der Shipli-Datenbank', hours: 3 },
  { namespace: 'longhorn-system', name: 'stuendlich', label: 'Stündliches Backup aller Volumes', hours: 3 },
  { namespace: 'longhorn-system', name: 'taeglich', label: 'Tägliches Backup aller Volumes', hours: 27 },
];
const INTERVAL_MS = 10 * 60_000;
// so lange darf die Prüfung selbst ausfallen (API-Server oder Node gerade weg), bevor auch das ein Alarm ist
const BLIND_MS = HOUR;

/** ranAt: letzte Prüfung, readAt: letzte, bei der die API antwortete, mailed: worüber die Admins schon Bescheid wissen. */
type State = { ranAt: string; readAt: string; problems: Problem[]; mailed: string[]; mailedAt?: string };

export type ReadJob = (namespace: string, name: string) => Promise<V1CronJob | undefined>;
export type { Send };

/** Backups sind optional (SHIPLI_BACKUP_TARGET in shipli.env); ohne Ziel gibt es nichts zu prüfen. */
const enabled = () => !!process.env.SHIPLI_BACKUP_TARGET;
const KEY = 'backup_alarm';

/** Eine Prüfung: Stand lesen, bei Änderung oder einmal am Tag mailen, Zustand speichern. apiKnown: den Ausfall der API meldet schon src/cluster-alarm.ts. */
export async function checkBackups(read: ReadJob, send: Send, now = Date.now(), apiKnown = false): Promise<void> {
  const old = await loadState<State>(KEY);
  let readAt = new Date(now).toISOString();
  let problems: Problem[] = [];
  try {
    for (const { namespace, name, label, hours } of JOBS) {
      const job = await read(namespace, name);
      // noch nie erfolgreich: ab dem Anlegen zählen, sonst meldet sich jede neue Installation sofort
      const last = job?.status?.lastSuccessfulTime ?? job?.metadata?.creationTimestamp;
      if (!last) problems.push({ name, text: `${label}: fehlt im Cluster` });
      else if (now - new Date(last).getTime() > hours * HOUR) problems.push({ name, text: `${label}: kein Erfolg seit ${when(last)}` });
    }
  } catch (err) {
    readAt = old?.readAt ?? readAt;
    problems = (old?.problems ?? []).filter((p) => p.name !== 'api');
    if (!apiKnown && now - Date.parse(readAt) > BLIND_MS) problems.push({ name: 'api', text: `Stand der Backups lässt sich nicht lesen seit ${when(readAt)}` });
    console.warn(`Stand der Backups: ${(err as Error).message}`);
  }
  const told = await tell({ mailed: old?.mailed ?? [], mailedAt: old?.mailedAt }, problems, send, message, now);
  await saveState(KEY, { ranAt: new Date(now).toISOString(), readAt, problems, ...told } satisfies State);
}

function message(problems: Problem[], t: T): [subject: string, text: string] {
  if (!problems.length) return [t('Shipli: Backups laufen wieder'), t('Alle Backups von Shipli waren wieder erfolgreich.')];
  return [
    t('Shipli: Backup ausgeblieben'),
    t('Bei den Backups von Shipli stimmt etwas nicht:\n\n{0}\n\nDiese Mail kommt einmal am Tag, bis es behoben ist.', problems.map((p) => `- ${t(p.text)}`).join('\n')),
  ];
}

/** true, sobald einer der Admins die Mail bekommt, damit eine kaputte Adresse nicht alle zehn Minuten neu mailt. */
const send: Send = async (message) => (await mailAdmins(message, await adminList())) > 0;

/** Steht der Ausfall der API schon im Alarm des Clusters? Dann nicht noch eine zweite Mail zum selben Grund. */
async function apiAlarm(): Promise<boolean> {
  const cluster = await loadState<{ seen?: { api?: { raised?: boolean } } }>('cluster_alarm');
  return !!cluster?.seen?.api?.raised;
}

export const readCronJob = (kc: KubeConfig): ReadJob => (namespace, name) =>
  deadline(kc.makeApiClient(BatchV1Api).readNamespacedCronJob({ namespace, name })).catch((err) => {
    if ((err as { code?: number }).code === 404) return undefined;
    throw err;
  });

let next = 0;

/** Ruft die Messung (src/metrics.ts) jede Runde auf; geprüft wird alle zehn Minuten, nie zweimal gleichzeitig. */
export async function watchBackups(kc: KubeConfig): Promise<void> {
  if (!enabled() || Date.now() < next) return;
  next = Infinity;
  try {
    await checkBackups(readCronJob(kc), send, Date.now(), await apiAlarm());
  } catch (err) {
    console.warn(`Backup-Alarm: ${(err as Error).message}`);
  } finally {
    next = Date.now() + INTERVAL_MS;
  }
}

/** Für den Hinweis an Admins in der Oberfläche; meldet auch, wenn die Prüfung selbst stillsteht. */
export async function backupProblems(now = Date.now()): Promise<string[]> {
  if (!enabled()) return [];
  const state = await loadState<State>(KEY);
  if (!state) return ['Die Backups wurden noch nie geprüft'];
  if (now - Date.parse(state.ranAt) > BLIND_MS) return [`Die Prüfung der Backups steht seit ${when(state.ranAt)}`];
  return state.problems.map((p) => p.text);
}
