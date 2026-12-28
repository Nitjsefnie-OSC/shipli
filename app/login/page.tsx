import { getRegistration } from '../../src/auth.ts';
import { mailReady } from '../../src/mail.ts';
import { loginAction } from '../actions.ts';
import { ErrorBox } from '../error-box.tsx';
import { AuthCard } from '../auth-card.tsx';
import { Submit } from '../submit.tsx';
import { getT } from '../i18n.ts';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('Anmelden') };
}

export default async function Login({ searchParams }: { searchParams: Promise<{ error?: string; deleted?: string }> }) {
  const t = await getT();
  const { error, deleted } = await searchParams;
  const mode = await getRegistration();
  return (
    <AuthCard subtitle={t('Push. Build. Läuft.')}>
      {deleted && <p className="notice-ok" role="status">{t('Dein Konto ist gelöscht.')}</p>}
      <form action={loginAction} className="space-y-4">
        <label className="field"><span>{t('E-Mail')}</span><input name="email" type="email" autoComplete="email" required autoFocus /></label>
        <label className="field"><span>{t('Passwort')}</span><input name="password" type="password" autoComplete="current-password" required /></label>
        <ErrorBox error={error} />
        <Submit className="btn-primary w-full" busy={t('Melde an …')}>{t('Anmelden')}</Submit>
        {mailReady() && <p className="text-center text-sm"><a className="link" href="/passwort">{t('Passwort vergessen?')}</a></p>}
      </form>
      {mode !== 'invite' && <a className="btn w-full" href="/registrieren">{mode === 'request' ? t('Einladung anfragen') : t('Registrieren')}</a>}
    </AuthCard>
  );
}
