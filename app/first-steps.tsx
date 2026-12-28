import type { ReactNode } from 'react';
import { firstSteps, type Step } from '../src/first-steps.ts';
import type { User } from '../src/auth.ts';
import type { T } from '../src/i18n.ts';
import { hideFirstStepsAction } from './actions.ts';
import { getT } from './i18n.ts';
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
        {t('Leite im Router TCP 80 und 443 an die Ingress-IP weiter. Das Zertifikat kommt danach von selbst.')}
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
      text: t('Name und Repo wählen, „Anlegen“, dann auf der Projektseite „Jetzt deployen“. Ein Dockerfile braucht es nicht, die App muss nur auf $PORT hören.'),
      href: '#neu', action: t('Neues Projekt'),
    };
    case 'domain': return {
      title: t('Eigene Domain aufschalten'),
      text: t('Im Projekt unter „Domains“ eintragen. Shipli zeigt dir die DNS-Einträge, prüft sie und holt das Zertifikat.'),
      ...(step.projectId && { href: `/projects/${step.projectId}?tab=domains`, action: t('Domains öffnen') }),
    };
    case 'friends': return {
      title: t('Freunde einladen'),
      text: t('Jede Person bekommt ihren eigenen, abgetrennten Bereich mit Grenzen für CPU, RAM und Speicher.'),
      href: '/admin', action: t('Einladen'),
    };
    case 'backup': return {
      title: t('Backups einschalten'),
      text: t('Ohne Ziel gibt es keine. Du brauchst einen S3-Bucket und trägst ihn auf dem Server ein.'),
      href: 'https://github.com/lueli11/shipli#backups', action: t('Anleitung'),
    };
  }
}

/** Die ersten Schritte eines neuen Kontos, bis alles erledigt oder ausgeblendet ist. */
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
      <ol className="rows">
        {steps.map((s, i) => {
          const { title, text, href, action } = describe(s, t);
          return (
            <li key={s.key} className="flex gap-3 py-3">
              <span className={`step-mark ${s.done ? 'done' : ''}`} aria-hidden="true">{s.done ? '✓' : i + 1}</span>
              <div className="min-w-0 flex-1 sm:flex sm:items-start sm:gap-4">
                <div className="min-w-0 flex-1">
                  <h3 className={s.done ? 'text-muted' : 'font-semibold'}>{title}{s.done && <span className="sr-only"> ({t('erledigt')})</span>}</h3>
                  {!s.done && <p className="mt-0.5 text-sm text-muted">{text}</p>}
                </div>
                {!s.done && href && <a className={`${s === next ? 'btn-primary' : 'btn'} btn-sm mt-2 sm:mt-0`} href={href}>{action}</a>}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
