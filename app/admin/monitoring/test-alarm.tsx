'use client';

import { useActionState } from 'react';
import { testAlarmAction, type TestAlarmState } from '../../actions.ts';
import { ErrorBox } from '../../error-box.tsx';
import { useT } from '../../lang.tsx';
import { Submit } from '../../submit.tsx';

export function TestAlarm() {
  const t = useT();
  const [state, action] = useActionState<TestAlarmState, FormData>(testAlarmAction, {});
  return (
    <div className="grid gap-3">
      <form action={action}>
        <Submit className="btn" busy={t('Wird verschickt …')}>{t('Probe-Alarm schicken')}</Submit>
      </form>
      {state.sent?.map((line) => <p key={line} className="notice-ok" role="status">{t(line)}</p>)}
      {state.errors?.map((line) => <ErrorBox key={line} error={line} />)}
    </div>
  );
}
