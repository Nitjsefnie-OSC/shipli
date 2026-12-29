'use client';

import { useState } from 'react';
import { parseEnvFile } from '../../../src/env-file.ts';
import { setEnvsAction } from '../../actions.ts';
import { useT } from '../../lang.tsx';
import { Submit } from '../../submit.tsx';

/** Ganze .env-Datei auf einmal. Die Vorschau rechnet der Browser, sie zeigt nur Namen. */
export function EnvImport({ projectId, existing, dbEnv }: { projectId: number; existing: string[]; dbEnv: string | null }) {
  const t = useT();
  const [text, setText] = useState('');
  let error = '';
  let names: string[] = [];
  let skipped: string[] = [];
  try {
    const parsed = parseEnvFile(text);
    names = Object.keys(parsed.env);
    skipped = parsed.skipped;
  } catch (err) {
    error = (err as Error).message;
  }
  return (
    <details className="mt-6 border-t-2 border-line pt-4">
      <summary className="label cursor-pointer">{t('Viele auf einmal')}</summary>
      <form action={setEnvsAction} className="mt-3 space-y-3">
        <input type="hidden" name="projectId" value={projectId} />
        <label className="field"><span>{t('Inhalt einer .env-Datei')}</span>
          <textarea name="text" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder={'API_KEY=…\nMAIL_FROM="…"'} required autoComplete="off" spellCheck={false} />
        </label>
        {error && <p className="notice-bad" role="alert">{t(error)}</p>}
        {names.length > 0 && (
          <div role="status">
            <p className="label mb-2">{t('Vorschau')} ({names.length})</p>
            <ul className="flex flex-wrap gap-2">
              {names.map((n) => <li key={n}><code className="chip">{n}</code>{existing.includes(n) && <span className="ml-1 text-sm text-muted">{t('wird überschrieben')}</span>}</li>)}
            </ul>
          </div>
        )}
        {skipped.length > 0 && <p className="text-sm text-muted">{t('Bleibt weg, das setzt Shipli selbst: {0}', skipped.join(', '))}</p>}
        {dbEnv && names.includes(dbEnv) && <p className="notice-warn">{t('{0} kommt aus der Datenbank dieses Projekts, sobald die App läuft. Beim Build gilt aber der Wert von hier: lösche die Zeile, wenn sie noch auf den alten Anbieter zeigt.', dbEnv)}</p>}
        <Submit className="btn-primary" busy={t('Speichert …')} disabled={!!error || !names.length}>{t('Alle speichern')}</Submit>
      </form>
    </details>
  );
}
