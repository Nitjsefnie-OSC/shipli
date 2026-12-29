'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { restoreAction } from '../../actions.ts';
import { ErrorBox } from '../../error-box.tsx';
import { LocalTime, useT } from '../../lang.tsx';
import { Submit } from '../../submit.tsx';

type Kind = 'folder' | 'database';
export type RestoreState = { id: number; at: string; status: 'waiting' | 'running' | 'done' | 'failed'; step: string; progress: number | null; error: string | null; stalled: boolean };
type Backup = { source: string; at: string; kept: boolean };

const INTERVAL_MS = 2000;
const busy = (r?: RestoreState) => r?.status === 'waiting' || r?.status === 'running';

/** Liste der Backups, Formular zum Zurückholen und der Stand des letzten Auftrags; der steht in der Datenbank und übersteht ein Neuladen. */
export function Backups({ projectId, project, kind, enabled, exists, backups, initial, error }: {
  projectId: number; project: string; kind: Kind; enabled: boolean; exists: boolean; backups: Backup[]; initial?: RestoreState; error?: string;
}) {
  const t = useT();
  const router = useRouter();
  const [polled, setPolled] = useState<RestoreState>();
  const [lost, setLost] = useState(false);
  // Zeiten in der Zeitzone des Browsers gibt es erst nach dem Laden (wie LocalTime, das in <option> nicht geht)
  const [locale, setLocale] = useState<string>();
  useEffect(() => setLocale(t.locale), [t.locale]);
  const state = busy(initial) && polled?.id === initial?.id ? polled : initial;

  const running = busy(initial) ? initial!.id : undefined;
  useEffect(() => {
    if (!running) return;
    const controller = new AbortController();
    let timer = setTimeout(poll, INTERVAL_MS);
    async function poll() {
      try {
        const res = await fetch(`/api/projects/${projectId}/restore?kind=${kind}`, { cache: 'no-store', signal: controller.signal });
        if (!res.ok) throw new Error(String(res.status));
        const next = await res.json() as RestoreState;
        setLost(false);
        setPolled(next);
        if (!busy(next)) return router.refresh();
      } catch {
        if (controller.signal.aborted) return;
        setLost(true);
      }
      timer = setTimeout(poll, INTERVAL_MS);
    }
    return () => { controller.abort(); clearTimeout(timer); };
  }, [running, projectId, kind, router]);

  const steps: Record<string, string> = {
    pruefen: t('Backup wird geprüft …'),
    laden: t('Backup wird geladen …'),
    anhalten: t('App wird angehalten …'),
    tauschen: t('Stand wird ausgetauscht …'),
    starten: t('Startet mit dem Stand aus dem Backup …'),
    zurueck: t('Gescheitert, der bisherige Stand kommt zurück …'),
  };
  const none = !enabled ? t('Auf diesem Shipli sind keine Backups eingerichtet. Der Admin schaltet sie ein, auf ein NAS oder in einen S3-Bucket.')
    : !backups.length ? t('Noch keines. Das erste entsteht zur nächsten vollen Stunde und steht einige Minuten später hier.')
      : !exists ? (kind === 'folder' ? t('Es gibt noch Backups eines früheren Ordners. Lege zuerst wieder einen Ordner an, dann kannst du sie zurückholen.')
        : t('Es gibt noch Backups einer früheren Datenbank. Lege zuerst wieder eine Datenbank an, dann kannst du sie zurückholen.')) : undefined;
  // ohne Ordner oder Datenbank und ohne frühere Backups gibt es hier nichts zu sagen
  if (!exists && !backups.length && !state) return null;

  return (
    <section id="backups" className="card rise mb-6 p-5" style={{ ['--i' as string]: 2 }}>
      <h2 className="label mb-1">{t('Backups')}</h2>
      {enabled && <p className="mb-4 text-sm text-muted">{t('Longhorn sichert stündlich (24 Stände) und täglich (14 Stände). Beim Zurückholen steht die App einige Minuten. Alles, was seit dem Backup dazukam, ist danach weg; der Stand von vorher bleibt sieben Tage hier in der Liste.')}</p>}
      <ErrorBox error={error} />
      {state && busy(state) && (
        <div className="mb-4" role="status" aria-live="polite">
          <p className="inline-flex items-center gap-2 text-sm font-semibold text-warn">
            <span className="dot dot-busy" aria-hidden="true" />
            {state.status === 'waiting' ? t('Wartet auf den Dienst …') : steps[state.step] ?? state.step}{state.progress !== null && ` ${state.progress} %`}
          </p>
          <p className="mt-1 text-sm text-muted">{t('Backup vom')} <LocalTime iso={state.at} /></p>
          {state.progress !== null && <progress className="mt-2 w-full" max={100} value={state.progress} />}
          {state.error && <p className="notice-bad mt-3">{t(state.error)}</p>}
          {state.stalled && <p className="notice-warn mt-3">{t('Der Dienst meldet sich gerade nicht. Es geht weiter, sobald er wieder läuft.')}</p>}
          {lost && <p className="mt-2 text-xs text-muted">{t('Verbindung unterbrochen, der Vorgang läuft weiter.')}</p>}
        </div>
      )}
      {state?.status === 'done' && <p className="notice-ok mb-4">{t('Stand vom')} <LocalTime iso={state.at} /> {t('ist zurückgeholt.')}</p>}
      {state?.status === 'failed' && <p className="notice-bad mb-4" role="alert">{t('Stand vom')} <LocalTime iso={state.at} /> {t('liess sich nicht zurückholen, es gilt der bisherige Stand:')} {t(state.error ?? '')}</p>}
      {none ? <p className="text-sm text-muted">{none}</p> : !busy(state) && (
        <form action={restoreAction} className="flex flex-wrap items-end gap-3">
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="kind" value={kind} />
          <label className="field min-w-48 flex-1"><span>{t('Backup vom')}</span>
            <select name="source" required>
              {backups.map((b) => (
                <option key={b.source} value={b.source}>{locale ? new Date(b.at).toLocaleString(locale) : b.at}{b.kept && ` (${t('vor dem letzten Zurückholen')})`}</option>
              ))}
            </select>
          </label>
          <label className="field min-w-48 flex-1"><span>{t('Ersetzt die jetzigen Daten. Zum Bestätigen')} <strong className="text-ink">{project}</strong> {t('eintippen')}</span>
            <input name="confirm" required autoComplete="off" spellCheck={false} />
          </label>
          <Submit className="btn-primary danger" busy={t('Startet …')}>{t('Zurückholen')}</Submit>
        </form>
      )}
    </section>
  );
}
