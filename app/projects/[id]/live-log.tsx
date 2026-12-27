'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Status } from '../../status.tsx';
import { summarizeLog } from '../../../src/log-view.ts';
import { translateLog } from '../../../src/i18n.ts';
import { useT } from '../../lang.tsx';

import { startLiveLogPolling, type LiveLogState } from '../../../src/live-log-poll.ts';

export function LiveLog({ id, initial }: { id: number; initial: LiveLogState }) {
  const t = useT();
  const [polled, setPolled] = useState(initial);
  // ist der Build laut Server fertig, gilt dessen Stand: dann fragt niemand mehr nach, und polled kann veraltet sein
  const state = initial.status === 'building' ? polled : initial;
  const [connectionLost, setConnectionLost] = useState(false);
  const [debug, setDebug] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const router = useRouter();

  useEffect(() => {
    if (initial.status !== 'building') return;
    return startLiveLogPolling(
      (signal) => fetch(`/api/deployments/${id}`, { cache: 'no-store', signal }),
      (next) => {
        setPolled(next);
        if (next.status !== 'building') router.refresh();
      },
      setConnectionLost,
    );
  }, [id, initial.status, router]);

  useEffect(() => {
    const el = pre.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.log, debug]);

  const { text, hidden } = summarizeLog(state.log);
  const shown = translateLog(debug ? state.log : text, t);

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Status status={state.status} />
        {state.url && <a className="link text-sm" href={state.url} target="_blank" rel="noopener">{state.url}</a>}
        <label className="pick ml-auto"><input type="checkbox" checked={debug} onChange={(e) => setDebug(e.target.checked)} /> Debug</label>
      </div>
      {connectionLost && state.status === 'building' && <p role="status" className="mt-2 text-xs text-muted">{t('Verbindung zum Build-Log unterbrochen.')}</p>}
      <pre className="log" ref={pre} aria-live="polite">{shown || t('Warte auf den Build …')}</pre>
      {!debug && hidden > 0 && <p className="mt-2 text-xs text-muted">{hidden} {t('Zeilen ausgeblendet, alles unter „Debug“.')}</p>}
    </>
  );
}
