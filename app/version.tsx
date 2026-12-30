import { Suspense } from 'react';
import { update, version } from '../src/version.ts';
import { hideUpdateAction } from './actions.ts';
import { CopyButton } from './copy-button.tsx';
import { getT } from './i18n.ts';
import { Submit } from './submit.tsx';
import { hiddenUpdate } from './update-cookie.ts';

async function Update() {
  const [t, next] = [await getT(), await update()];
  if (!next) return null;
  return <> · <a className="link" href={next.url} target="_blank" rel="noopener">{t('{0} ist da', next.tag)}</a> {t('(auf dem Server „shipli update“ ausführen)')}</>;
}

/** Laufende Version in der Fusszeile, für Admins mit Hinweis auf eine neuere. */
export function Version({ admin }: { admin: boolean }) {
  const running = version();
  if (!running) return null;
  return (
    <p className="mt-3 text-center text-sm text-muted">
      Shipli {running}
      {admin && <Suspense fallback={null}><Update /></Suspense>}
    </p>
  );
}

async function Notice() {
  const [t, next, hidden] = [await getT(), await update(), await hiddenUpdate()];
  if (!next || next.tag === hidden) return null;
  return (
    <section className="notice-ok mb-3 grid gap-2" aria-label={t('Neue Version')}>
      <p><span className="font-bold">{t('Shipli {0} ist da', next.tag)}</span> {t('(du hast {0})', version()!)} · <a className="link" href={next.url} target="_blank" rel="noopener">{t('Was ist neu?')}</a></p>
      <p className="text-sm">{t('Auf dem Rechner ausführen, auf dem du Shipli installiert hast. Es sichert zuerst die Datenbank und geht zurück, wenn die neue Version nicht startet.')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="log min-w-0 flex-1 py-2">shipli update</code>
        <CopyButton text="shipli update" />
        <form action={hideUpdateAction}>
          <input type="hidden" name="tag" value={next.tag} />
          <Submit className="btn btn-sm" busy={t('Speichert …')}>{t('Ausblenden')}</Submit>
        </form>
      </div>
    </section>
  );
}

/** Nur für Admins, auf jeder Seite, bis sie ihn ausblenden; beim nächsten Release kommt er wieder. Die Fusszeile bleibt. */
export const UpdateNotice = () => <Suspense fallback={null}><Notice /></Suspense>;
