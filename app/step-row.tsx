'use client';

import { useActionState, type ReactNode } from 'react';
import { testStepAction, type StepTest } from './actions.ts';
import { useT } from './lang.tsx';
import { Submit } from './submit.tsx';

/** Ein Schritt aus „Erste Schritte“. Der Knopf „Testen“ prüft ihn wirklich, sein Ergebnis zählt mehr als der Stand der Seite. */
export function StepRow({ step, number, done, next, title, text, href, action }: {
  step: string; number: number; done: boolean; next: boolean; title: string; text: ReactNode; href?: string; action?: string;
}) {
  const t = useT();
  const [result, test] = useActionState<StepTest | undefined, FormData>(testStepAction, undefined);
  const ok = result ? result.ok : done;
  return (
    <li className="flex gap-3 py-3">
      <span className={`step-mark ${ok ? 'done' : ''}`} aria-hidden="true">{ok ? '✓' : number}</span>
      <div className="min-w-0 flex-1 sm:flex sm:items-start sm:gap-4">
        <div className="min-w-0 flex-1">
          <h3 className={ok ? 'text-muted' : 'font-semibold'}>{title}{ok && <span className="sr-only"> ({t('erledigt')})</span>}</h3>
          {!ok && <div className="mt-0.5 text-sm text-muted">{text}</div>}
          <p role="status" className={`text-sm font-semibold [overflow-wrap:anywhere] ${result ? 'mt-1' : ''} ${ok ? 'text-ok' : 'text-warn'}`}>{result && `${ok ? '✓' : '✗'} ${result.text}`}</p>
        </div>
        <div className="mt-2 flex flex-wrap gap-2.5 sm:mt-0">
          {!ok && href && <a className={`${next ? 'btn-primary' : 'btn'} btn-sm`} href={href}>{action}</a>}
          <form action={test}>
            <input type="hidden" name="step" value={step} />
            <Submit className="btn btn-sm" busy={t('Testet …')} aria-label={t('{0}: testen', title)}>{t('Testen')}</Submit>
          </form>
        </div>
      </div>
    </li>
  );
}
