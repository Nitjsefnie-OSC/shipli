import { Suspense } from 'react';
import { update, version } from '../src/version.ts';
import { getT } from './i18n.ts';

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
