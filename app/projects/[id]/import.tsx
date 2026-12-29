'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import type { ImportState } from '../../../src/db-import.ts';
import { uploadFile } from '../../../src/import-upload.ts';
import { LocalTime, useT } from '../../lang.tsx';

const POLL_MS = 2000;
// der Job endete ohne eigenes Ergebnis: vielleicht nach dem COMMIT, dann ist schon alles neu
const UNSURE = ['unknown', 'memory', 'internal'];
const mb = (bytes: number, locale: string) => `${(bytes / 2 ** 20).toLocaleString(locale, { maximumFractionDigits: 1 })} MB`;

/** Datenbank aus einer Datei oder von einem anderen Anbieter übernehmen. Der Job läuft im Cluster, hier steht nur sein Stand. */
export function ImportDatabase({ projectId, project, initial }: { projectId: number; project: string; initial: ImportState | null }) {
  const t = useT();
  const router = useRouter();
  const [state, setState] = useState(initial);
  const [from, setFrom] = useState<'file' | 'url'>('file');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [upload, setUpload] = useState<{ sent: number; size: number }>();
  const [lost, setLost] = useState(false);
  const running = state?.status === 'running';
  // was der Upload von aussen wissen muss: ist der Import, zu dem er gehört, vorbei?
  const active = useRef<number | undefined>(undefined);
  const api = `/api/projects/${projectId}/import`;

  const poll = useCallback(async () => {
    try {
      const res = await fetch(api, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const next = await res.json() as ImportState | null;
      setLost(false);
      setState(next);
      if (next?.status !== 'running') active.current = undefined;
    } catch {
      setLost(true);
    }
  }, [api]);

  useEffect(() => {
    if (!running) return;
    let timer: ReturnType<typeof setTimeout>;
    let stop = false;
    const next = () => { timer = setTimeout(async () => { await poll(); if (!stop) next(); }, POLL_MS); };
    next();
    return () => { stop = true; clearTimeout(timer); };
  }, [running, poll]);

  // solange die Datei hochlädt, fragt der Browser vor dem Schliessen nach
  useEffect(() => {
    if (!upload) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [upload]);

  async function start(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const file = form.get('file');
    const confirm = String(form.get('confirm') ?? '');
    setError('');
    setBusy(true);
    try {
      const res = await fetch(api, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(from === 'url' ? { url: form.get('url'), confirm } : { size: file instanceof File ? file.size : 0, confirm }),
      });
      const body = await res.json() as { id?: number; token?: string; error?: string };
      if (!res.ok || !body.id) return setError(body.error ?? 'Das hat nicht geklappt. Versuch es nochmals oder frag den Admin.');
      const { id, token } = body;
      active.current = id;
      setState({ id, status: 'running', source: from, code: null, message: '', notes: [], bytes: 0, created_at: new Date(), phase: 'start' });
      if (!token || !(file instanceof File)) return;
      setUpload({ sent: 0, size: file.size });
      await uploadFile(
        file,
        (part, offset, last) => fetch(`${api}?import=${id}&offset=${offset}${last ? '&last=1' : ''}`, { method: 'PUT', headers: { 'X-Import-Token': token, 'Content-Type': 'application/octet-stream' }, body: part }),
        (sent) => setUpload({ sent, size: file.size }),
        () => active.current !== id,
      );
      await poll();
    } catch {
      setError('Das hat nicht geklappt. Versuch es nochmals oder frag den Admin.');
    } finally {
      setUpload(undefined);
      setBusy(false);
      router.refresh();
    }
  }

  const uploaded = upload && upload.sent === upload.size;
  const phase = upload && !uploaded && (upload.sent > 0 || state?.phase !== 'start') ? t('Lädt hoch: {0} von {1}', mb(upload.sent, t.locale), mb(upload.size, t.locale))
    : state?.phase === 'load' ? t('Spielt ein, bisher {0} SQL', mb(state.bytes, t.locale))
    : state?.phase === 'finish' ? t('Baut Indexe und schliesst ab')
    : t('Startet, das dauert bis zu einer Minute');

  return (
    <details id="import" className="mt-4 border-t-2 border-line pt-4" open={!!state || undefined}>
      <summary className="label cursor-pointer">{t('Datenbank importieren')}</summary>
      <p className="mt-3 mb-3 text-sm text-muted">{t('Übernimmt alle Daten aus einer Datei oder direkt von einem anderen Anbieter. Der Import gilt ganz oder gar nicht: scheitert er, bleibt alles, wie es war. Stoppe die App so lange, sie wartet sonst auf die gesperrten Tabellen. Braucht währenddessen 256 MiB RAM aus deiner Grenze.')}</p>
      {state && (
        <div className={`mb-3 ${state.status === 'done' ? 'notice-ok' : state.status === 'failed' ? 'notice-bad' : 'notice-warn'}`} role="status">
          {running && <p>{phase}{upload && !uploaded && <> · {t('Lass diese Seite offen.')}</>}</p>}
          {upload && !uploaded && <progress className="mt-2 w-full" value={upload.sent} max={upload.size} aria-label={t('Hochgeladen')} />}
          {state.status === 'done' && <p>{t('Import fertig: {0} SQL eingespielt.', mb(state.bytes, t.locale))} <LocalTime iso={new Date(state.created_at).toISOString()} /></p>}
          {state.status === 'failed' && <p>{t(state.message)}{!UNSURE.includes(state.code ?? '') && <> {t('Die Datenbank ist unverändert.')}</>} <LocalTime iso={new Date(state.created_at).toISOString()} /></p>}
          {state.status === 'done' && state.notes.length > 0 && <p className="mt-1">{t('Weggelassen, weil es zum alten Anbieter gehört oder hier nicht geht: {0}', state.notes.join(', '))}</p>}
          {lost && <p className="mt-1">{t('Verbindung unterbrochen, der Import läuft weiter.')}</p>}
        </div>
      )}
      {error && <p className="notice-bad mb-3" role="alert">{t(error)}</p>}
      <form onSubmit={start} className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <label className="pick"><input type="radio" name="from" checked={from === 'file'} onChange={() => setFrom('file')} /> {t('Datei')}</label>
          <label className="pick"><input type="radio" name="from" checked={from === 'url'} onChange={() => setFrom('url')} /> {t('Verbindungs-URL')}</label>
        </div>
        {from === 'file' ? (
          <label className="field"><span>{t('.sql, .sql.gz oder Custom-Format von pg_dump (.dump)')}</span><input type="file" name="file" required /></label>
        ) : (
          <>
            <label className="field"><span>{t('URL der anderen Postgres-Datenbank')}</span><input type="password" name="url" placeholder="postgresql://user:…@host/db" required autoComplete="off" spellCheck={false} /></label>
            <p className="text-sm text-muted">{t('Geht mit Neon (Vercel), Railway, Heroku, Render, Supabase und jeder anderen, die aus dem Internet erreichbar ist. Shipli braucht die URL nur für diesen Import und löscht sie, sobald er läuft. Dort ändert sich nichts. Was die alte App nach dem Start noch schreibt, fehlt hier.')}</p>
          </>
        )}
        {state?.code === 'not_empty' && !running && (
          <label className="field"><span>{t('Ersetzt die Datenbank vollständig, alle Tabellen darin gehen verloren. Lade sie vorher herunter, wenn du sie noch brauchst. Zum Bestätigen')} <strong className="text-ink">{project}</strong> {t('eintippen')}</span>
            <input name="confirm" required autoComplete="off" spellCheck={false} />
          </label>
        )}
        <button className={state?.code === 'not_empty' ? 'btn-primary danger' : 'btn-primary'} disabled={busy || running} aria-busy={busy || running}>{busy || running ? t('Importiert …') : t('Importieren')}</button>
      </form>
    </details>
  );
}
