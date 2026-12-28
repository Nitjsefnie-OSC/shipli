'use client';

import { useState } from 'react';
import { useT } from '../../lang.tsx';

/** Formular ohne Server-Action, damit der Browser den Strom selbst speichert. Gesperrt, weil ein zweiter Klick den ersten abbräche. */
export function DownloadDatabase({ projectId }: { projectId: number }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  return (
    <form method="post" action={`/api/projects/${projectId}/database`} onSubmit={() => { setBusy(true); setTimeout(() => setBusy(false), 30_000); }}>
      <button className="btn" disabled={busy} aria-busy={busy}>{busy ? t('Wird vorbereitet …') : t('Herunterladen')}</button>
    </form>
  );
}
