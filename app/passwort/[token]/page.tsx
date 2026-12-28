import { resetByToken } from '../../../src/auth.ts';
import { resetPasswordAction } from '../../actions.ts';
import { ErrorBox } from '../../error-box.tsx';
import { AuthCard } from '../../auth-card.tsx';
import { Submit } from '../../submit.tsx';
import { getT } from '../../i18n.ts';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('Neues Passwort') };
}

export default async function ResetPassword(props: { params: Promise<{ token: string }>; searchParams: Promise<{ error?: string }> }) {
  const t = await getT();
  const { token } = await props.params;
  const { error } = await props.searchParams;
  const reset = await resetByToken(token);
  if (!reset) {
    return <AuthCard subtitle={t('Link ungültig')}><p className="text-sm text-muted">{t('Der Link ist abgelaufen oder wurde schon benutzt.')}</p></AuthCard>;
  }
  return (
    <AuthCard subtitle={t('Neues Passwort')}>
      <form action={resetPasswordAction} className="space-y-4">
        <p className="text-sm text-muted">{t('Lege ein neues Passwort für {0} fest. Danach sind alle anderen Geräte abgemeldet und alle API-Tokens widerrufen.', reset.email)}</p>
        <input type="hidden" name="token" value={token} />
        {/* damit der Passwort-Manager das Passwort der richtigen E-Mail zuordnet */}
        <input type="email" name="username" autoComplete="username" value={reset.email} readOnly hidden />
        <label className="field"><span>{t('Neues Passwort (mindestens 10 Zeichen)')}</span><input name="password" type="password" autoComplete="new-password" minLength={10} required autoFocus /></label>
        <ErrorBox error={error} />
        <Submit className="btn-primary w-full" busy={t('Speichert …')}>{t('Passwort ändern')}</Submit>
      </form>
    </AuthCard>
  );
}
