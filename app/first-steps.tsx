import type { ReactNode } from 'react';
import { firstSteps, type Step } from '../src/first-steps.ts';
import type { User } from '../src/auth.ts';
import type { T } from '../src/i18n.ts';
import { hideFirstStepsAction } from './actions.ts';
import { getT } from './i18n.ts';
import { StepRow } from './step-row.tsx';
import { Submit } from './submit.tsx';

type Text = { title: string; text: ReactNode; href?: string; action?: string };

function describe(step: Step, t: T): Text {
  switch (step.key) {
    case 'password': return {
      title: t('Eigenes Passwort setzen'),
      text: t('Du bist mit dem Passwort aus der Installation angemeldet. Es steht noch auf dem Server, auf dem du Shipli installiert hast.'),
      href: '/konto', action: t('Passwort ändern'),
    };
    case 'https': return {
      title: t('Shipli von aussen erreichbar machen'),
      text: <>
        {t('Im Router müssen die Ports 80 und 443 auf Shipli zeigen. Die genaue Adresse nennt dir „shipli status“ auf dem Proxmox-Host. Das Zertifikat für HTTPS kommt danach von selbst. „Testen“ ruft Shipli von Rechnern im Internet aus auf.')}
        {step.dns && <> {t('DNS von {0}:', step.host)} <strong className={step.dns.state === 'ok' ? 'text-ok' : 'text-warn'}>{t(step.dns.text)}</strong></>}
      </>,
    };
    case 'github': return {
      title: t('GitHub verbinden'),
      text: step.created
        ? t('Deine GitHub App ist erstellt. Installiere sie jetzt und wähle die Repos aus, die Shipli sehen darf.')
        : t('Shipli legt bei GitHub eine App an, die nur dir gehört. Damit gehen private Repos, und jeder Push deployt von selbst.'),
      href: step.created ? '/api/github/install' : '/api/github/create-app', action: step.created ? t('App installieren') : t('GitHub App erstellen'),
    };
    case 'project': return {
      title: t('Erstes Projekt deployen'),
      text: t('Trag unten einen Namen ein, wähle dein GitHub-Repo und klick auf „Anlegen“. Auf der Projektseite klickst du dann auf „Jetzt deployen“, und Shipli baut deine App und stellt sie online.'),
      href: '#neu', action: t('Neues Projekt'),
    };
    case 'domain': return {
      title: t('Eigene Domain aufschalten'),
      text: t('Im Projekt unter „Domains“ eintragen. Shipli zeigt dir die DNS-Einträge, prüft sie und holt das Zertifikat. „Testen“ ruft die Domain von Rechnern im Internet aus auf.'),
      ...(step.projectId && { href: `/projects/${step.projectId}?tab=domains`, action: t('Domains öffnen') }),
    };
    case 'friends': return {
      title: t('Freunde einladen'),
      text: t('Jede Person bekommt ihren eigenen, abgetrennten Bereich mit Grenzen für CPU, RAM und Speicher.'),
      href: '/admin', action: t('Einladen'),
    };
    case 'backup': return {
      title: t('Backups einschalten'),
      text: t('Shipli sichert stündlich auf dein NAS (NFS) oder in einen S3-Bucket. Das Ziel trägst du auf dem Server ein.'),
      href: 'https://github.com/lueli11/shipli#backups', action: t('Anleitung'),
    };
  }
}

/** Die ersten Schritte eines neuen Kontos, bis er die Liste ausblendet. */
export async function FirstSteps({ user }: { user: User }) {
  const t = await getT();
  const steps = await firstSteps(user);
  if (!steps) return null;
  const next = steps.find((s) => !s.done);
  return (
    <section className="card mb-6 p-5" aria-labelledby="first-steps">
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="first-steps" className="font-display text-lg font-extrabold">{t('Erste Schritte')}</h2>
        <span className="text-sm text-muted">{t('{0} von {1} erledigt', steps.filter((s) => s.done).length, steps.length)}</span>
        <form action={hideFirstStepsAction} className="ml-auto"><Submit className="btn btn-sm" busy={t('Speichert …')}>{t('Ausblenden')}</Submit></form>
      </div>
      {!next && <p className="notice-ok my-2" role="status">{t('Alles erledigt. Du kannst die Liste ausblenden.')}</p>}
      <ol className="rows">
        {steps.map((s, i) => <StepRow key={s.key} step={s.key} number={i + 1} done={s.done} next={s === next} {...describe(s, t)} />)}
      </ol>
    </section>
  );
}
