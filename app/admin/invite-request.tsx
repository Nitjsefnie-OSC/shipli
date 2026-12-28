'use client';

import { useActionState } from 'react';
import { approveRequestAction, rejectRequestAction, type InviteState } from '../actions.ts';
import { ErrorBox } from '../error-box.tsx';
import { Submit } from '../submit.tsx';
import { useT } from '../lang.tsx';
import { InviteLink } from './invite-link.tsx';
import { LimitFields } from './limit-fields.tsx';
import type { Limits } from '../../src/limits.ts';

export function InviteRequestRow({ id, name, email, message, limits, date }: { id: number; name: string; email: string; message: string; limits: Limits; date: string }) {
  const t = useT();
  const [state, approve] = useActionState<InviteState, FormData>(approveRequestAction, {});
  const done = state.sent || state.link;
  return (
    <li className="grid gap-2 border-t-2 border-line pt-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="font-extrabold">{name}</span>
        <span className="min-w-0 flex-1 truncate text-sm text-muted">{email}</span>
        <span className="text-sm text-muted">{date}</span>
      </div>
      {message && <p className="text-sm whitespace-pre-line [overflow-wrap:anywhere]">{message}</p>}
      <ErrorBox error={state.error} />
      {state.sent && <p className="notice-ok" role="status">{t('Freigegeben, der Link ist per Mail an {0} unterwegs.', email)}</p>}
      {state.link && <InviteLink link={state.link} />}
      {!done && (
        <div className="flex flex-wrap items-end gap-3">
          <form action={approve} className="grid w-full grid-cols-2 items-end gap-3 sm:w-auto sm:flex-1 sm:grid-cols-6">
            <input type="hidden" name="requestId" value={id} />
            <LimitFields limits={limits} />
            <Submit className="btn-primary" busy={t('Wird freigegeben …')}>{t('Freigeben')}</Submit>
          </form>
          <form action={rejectRequestAction}><input type="hidden" name="requestId" value={id} /><Submit className="btn" busy={t('Wird gelöscht …')}>{t('Ablehnen')}</Submit></form>
        </div>
      )}
    </li>
  );
}
