'use client';

import { useActionState } from 'react';
import { resetUserPasswordAction, type InviteState } from '../actions.ts';
import { ErrorBox } from '../error-box.tsx';
import { Submit } from '../submit.tsx';
import { useT } from '../lang.tsx';
import { InviteLink } from './invite-link.tsx';

export function ResetPassword({ userId }: { userId: number }) {
  const t = useT();
  const [state, action] = useActionState<InviteState, FormData>(resetUserPasswordAction, {});
  return (
    <div className="mt-3 mb-4 grid gap-3 border-b-2 border-line pb-4">
      <form action={action} className="flex flex-wrap items-center gap-3">
        <input type="hidden" name="userId" value={userId} />
        <Submit className="btn" busy={t('Wird erzeugt …')}>{t('Link für neues Passwort')}</Submit>
        <span className="min-w-52 flex-1 text-sm text-muted">{t('Für jemanden, der sein Passwort vergessen hat. Bis der Link benutzt wird, gilt das alte weiter.')}</span>
      </form>
      <ErrorBox error={state.error} />
      {state.link && <InviteLink link={state.link} text={t('Link 1 Stunde gültig und nur einmal einlösbar. Gib ihn nur der Person selbst, er öffnet ihr Konto.')} />}
    </div>
  );
}
