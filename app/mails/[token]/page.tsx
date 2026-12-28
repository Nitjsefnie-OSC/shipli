import { unsubscribeAction } from '../../actions.ts';
import { ErrorBox } from '../../error-box.tsx';
import { AuthCard } from '../../auth-card.tsx';
import { Submit } from '../../submit.tsx';
import { getT } from '../../i18n.ts';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('Mails abbestellen') };
}

/** Link aus den Mails von src/alarm.ts. Ohne Login, die Adresse kann jemandem gehören, der hier gar kein Konto will. */
export default async function Unsubscribe(props: { params: Promise<{ token: string }>; searchParams: Promise<{ error?: string; done?: string }> }) {
  const t = await getT();
  const { token } = await props.params;
  const { error, done } = await props.searchParams;
  return (
    <AuthCard subtitle={t('Mails abbestellen')}>
      {done ? (
        <p className="notice-ok" role="status">{t('Abbestellt. Unter „Konto“ lassen sich die Mails wieder einschalten.')}</p>
      ) : (
        // erst der Klick bestellt ab: Mailprogramme und Virenscanner öffnen Links von selbst
        <form action={unsubscribeAction} className="space-y-4">
          <p className="text-sm text-muted">{t('Shipli mailt dir dann nicht mehr, wenn ein Deploy scheitert, eine App immer wieder abstürzt, ein Ordner oder eine Datenbank fast voll ist oder ein Zertifikat nicht erneuert wird.')}</p>
          <input type="hidden" name="token" value={token} />
          <ErrorBox error={error} />
          <Submit className="btn-primary w-full" busy={t('Speichert …')}>{t('Mails abbestellen')}</Submit>
        </form>
      )}
    </AuthCard>
  );
}
