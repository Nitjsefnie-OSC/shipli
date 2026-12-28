import { CopyButton } from '../copy-button.tsx';
import { useT } from '../lang.tsx';

export function InviteLink({ link, text }: { link: string; text?: string }) {
  const t = useT();
  return (
    <div className="grid gap-2">
      <p className="notice-ok" role="status">{text ?? t('Link 7 Tage gültig und nur einmal einlösbar. Schick ihn der Person selbst, Shipli verschickt keine Mails.')}</p>
      <div className="flex flex-wrap items-center gap-3">
        <code className="log min-w-0 flex-1 py-2">{link}</code>
        <CopyButton text={link} />
      </div>
    </div>
  );
}
