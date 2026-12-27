'use client';

import { useActionState } from 'react';
import { createInviteAction, type InviteState } from '../actions.ts';
import { ErrorBox } from '../error-box.tsx';
import { Submit } from '../submit.tsx';
import { useT } from '../lang.tsx';
import { InviteLink } from './invite-link.tsx';

export function InviteForm() {
  const t = useT();
  const [state, action] = useActionState<InviteState, FormData>(createInviteAction, {});
  return (
    <section className="card grid gap-3 p-4">
      <h2 className="font-display text-lg font-extrabold">{t('Einladen')}</h2>
      <form action={action} className="flex flex-wrap items-end gap-3">
        <label className="field min-w-52 flex-1"><span>{t('E-Mail')}</span><input name="email" type="email" required autoComplete="off" /></label>
        <label className="field min-w-40 flex-1"><span>Username</span>
          <input name="name" required maxLength={40} pattern="[A-Za-z0-9]+(-[A-Za-z0-9]+)*" autoComplete="off" spellCheck={false} />
        </label>
        <label className="flex items-center gap-2 pb-2 text-sm"><input name="admin" type="checkbox" /> Admin</label>
        <Submit className="btn-primary" busy={t('Wird erzeugt …')}>{t('Link erzeugen')}</Submit>
      </form>
      <ErrorBox error={state.error} />
      {state.link && <InviteLink link={state.link} />}
    </section>
  );
}
