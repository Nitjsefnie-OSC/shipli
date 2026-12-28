import { mailReady } from '../../src/mail.ts';
import { forgotPasswordAction } from '../actions.ts';
import { ErrorBox } from '../error-box.tsx';
import { AuthCard } from '../auth-card.tsx';
import { Submit } from '../submit.tsx';
import { getT } from '../i18n.ts';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('Passwort vergessen') };
}

export default async function ForgotPassword({ searchParams }: { searchParams: Promise<{ error?: string; sent?: string }> }) {
  const t = await getT();
  const { error, sent } = await searchParams;
  return (
    <AuthCard subtitle={t('Passwort vergessen')}>
      {!mailReady() ? (
        <p className="text-sm text-muted">{t('Dieses Shipli verschickt keine Mails. Bitte den Admin um einen Link für ein neues Passwort.')}</p>
      ) : sent ? (
        <p className="notice-ok" role="status">{t('Gibt es zu dieser E-Mail ein Konto, ist ein Link unterwegs. Er gilt 1 Stunde.')}</p>
      ) : (
        <form action={forgotPasswordAction} className="space-y-4">
          <label className="field"><span>{t('E-Mail')}</span><input name="email" type="email" autoComplete="email" required autoFocus /></label>
          <ErrorBox error={error} />
          <Submit className="btn-primary w-full" busy={t('Wird geschickt …')}>{t('Link per Mail schicken')}</Submit>
        </form>
      )}
      <p className="text-center text-sm"><a className="link" href="/login">{t('Zurück zum Login')}</a></p>
    </AuthCard>
  );
}
