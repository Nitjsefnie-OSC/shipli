import { KubeConfig, KubernetesObjectApi } from '@kubernetes/client-node';
import { sql } from './db.ts';
import { verifyPassword, type User } from './auth.ts';
import { backupProblems } from './backup.ts';
import { checkDns, checkDomains, type Light } from './domains.ts';
import { githubApp, listRepos } from './github.ts';
import type { T } from './i18n.ts';

// Checkliste für neue Konten auf der Startseite. Nichts davon wird abgehakt: jeder Schritt schaut nach, ob es stimmt.

export type Step =
  | { key: 'password' | 'project' | 'friends' | 'backup'; done: boolean }
  | { key: 'https'; done: boolean; host: string; dns?: Light }
  | { key: 'github'; done: boolean; created: boolean }
  | { key: 'domain'; done: boolean; projectId?: number };

/** Zertifikat der Oberfläche (deploy/shipli.yaml); false auch, wenn es sich nicht lesen lässt. */
async function certReady(): Promise<boolean> {
  try {
    const kc = new KubeConfig();
    kc.loadFromDefault();
    const cert = await KubernetesObjectApi.makeApiClient(kc).read({ apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: 'shipli', namespace: 'shipli-system' } });
    const { conditions = [] } = (cert as { status?: { conditions?: { type: string; status: string }[] } }).status ?? {};
    return conditions.some((c) => c.type === 'Ready' && c.status === 'True');
  } catch {
    return false;
  }
}

const backupOk = async () => !!process.env.SHIPLI_BACKUP_TARGET && !(await backupProblems()).length;

/** undefined: ausgeblendet. */
export async function firstSteps(user: User, cert: () => Promise<boolean> = certReady, dns: (host: string) => Promise<Light> = checkDns): Promise<Step[] | undefined> {
  const [row] = await sql<{ steps_hidden: boolean; password_hash: string; installed: boolean | null; live: boolean; project: number | null; domain: boolean; others: boolean }[]>`
    SELECT u.steps_hidden, u.password_hash,
      (SELECT installation_id IS NOT NULL FROM github_apps WHERE user_id = u.id) AS installed,
      EXISTS (SELECT 1 FROM deployments d JOIN projects p ON p.id = d.project_id WHERE p.user_id = u.id AND d.status = 'done') AS live,
      (SELECT min(id) FROM projects WHERE user_id = u.id) AS project,
      EXISTS (SELECT 1 FROM domains d JOIN projects p ON p.id = d.project_id WHERE p.user_id = u.id AND d.status = 'cert') AS domain,
      EXISTS (SELECT 1 FROM users WHERE id <> u.id) OR EXISTS (SELECT 1 FROM invites) AS others
    FROM users u WHERE u.id = ${user.id}`;
  if (!row || row.steps_hidden) return undefined;
  const steps: Step[] = [];
  const { SHIPLI_ADMIN_EMAIL: email, SHIPLI_ADMIN_PASSWORD: initial, SHIPLI_APP_URL: url = '' } = process.env;
  // das Initialpasswort steht im Klartext auf dem Rechner, auf dem der Installer lief
  if (user.is_admin && initial && email?.trim().toLowerCase() === user.email) {
    steps.push({ key: 'password', done: !(await verifyPassword(initial, row.password_hash)) });
  }
  // beendet ein Proxy davor TLS (SHIPLI_DOMAIN_SCHEME=https), braucht es das eigene Zertifikat nicht
  if (user.is_admin && url.startsWith('https://') && process.env.SHIPLI_DOMAIN_SCHEME !== 'https') {
    const host = new URL(url).hostname;
    const done = await cert();
    steps.push({ key: 'https', done, host, ...(!done && { dns: await dns(host) }) });
  }
  steps.push({ key: 'github', done: !!row.installed, created: row.installed !== null });
  steps.push({ key: 'project', done: row.live });
  steps.push({ key: 'domain', done: row.domain, projectId: row.project ?? undefined });
  if (user.is_admin) steps.push({ key: 'friends', done: row.others }, { key: 'backup', done: await backupOk() });
  return steps;
}

export async function hideFirstSteps(userId: number): Promise<void> {
  await sql`UPDATE users SET steps_hidden = true WHERE id = ${userId}`;
}

/** Der Knopf „Testen“: schaut genauer hin als die Liste und sagt, woran es liegt. */
export async function testStep(user: User, key: string, t: T, cert = certReady, dns = checkDns): Promise<{ ok: boolean; text: string }> {
  const step = (await firstSteps(user, cert, dns))?.find((s) => s.key === key);
  if (!step) throw new Error('Diesen Schritt gibt es nicht (mehr), lade die Seite neu');
  const no = (text: string) => ({ ok: false, text });
  const yes = (text: string) => ({ ok: true, text });
  switch (step.key) {
    case 'password': return step.done ? yes(t('Das Passwort aus der Installation gilt nicht mehr')) : no(t('Das Passwort aus der Installation gilt noch'));
    case 'https': {
      if (step.done) return yes(t('Zertifikat ausgestellt, Shipli ist von aussen erreichbar'));
      if (step.dns!.state !== 'ok') return no(`${t('DNS von {0}:', step.host)} ${t(step.dns!.text)}`);
      return no(t('DNS stimmt, aber das Zertifikat fehlt noch. Meist zeigt Port 80 im Router noch nicht auf Shipli. Direkt nach einer Änderung ein paar Minuten warten.'));
    }
    case 'github': {
      const app = await githubApp(user.id);
      if (!app) return no(t('Noch keine GitHub App erstellt'));
      if (!app.installation_id) return no(t('Die App ist erstellt, aber noch nicht installiert'));
      const repos = await listRepos(app);
      return repos.length ? yes(t('GitHub antwortet, freigegebene Repos: {0}', repos.length)) : no(t('GitHub antwortet, aber es ist kein Repo freigegeben'));
    }
    case 'project': {
      const [last] = await sql<{ name: string; status: string | null }[]>`
        SELECT p.name, d.status FROM projects p LEFT JOIN deployments d ON d.project_id = p.id WHERE p.user_id = ${user.id} ORDER BY d.id DESC NULLS LAST LIMIT 1`;
      if (step.done) return yes(t('Mindestens ein Projekt ist ausgerollt'));
      if (!last) return no(t('Noch kein Projekt angelegt'));
      if (last.status === 'building') return no(t('Der Deploy von {0} läuft noch', last.name));
      return no(last.status ? t('Der letzte Deploy von {0} ist gescheitert, im Log steht warum', last.name) : t('{0} ist angelegt, aber noch nie deployt', last.name));
    }
    case 'domain': {
      const projects = await sql<{ project_id: number }[]>`SELECT DISTINCT d.project_id FROM domains d JOIN projects p ON p.id = d.project_id WHERE p.user_id = ${user.id}`;
      // wie auf der Seite „Domains“: stimmt der DNS-Eintrag, holt das auch gleich das Zertifikat
      const all = (await Promise.all(projects.map((p) => checkDomains(user, p.project_id)))).flatMap((d) => d ?? []);
      if (!all.length) return no(t('Noch keine Domain eingetragen'));
      const good = all.find((d) => d.dns.state === 'ok' && d.cert.state === 'ok');
      if (good) return yes(t('{0} zeigt auf Shipli und hat ein Zertifikat', good.name));
      const [{ name, dns: d, cert: c }] = all;
      return no(`${name}: ${t(d.state === 'ok' ? c.text : d.text)}`);
    }
    case 'friends': return step.done ? yes(t('Es gibt weitere Konten oder Einladungen')) : no(t('Noch niemand eingeladen'));
    case 'backup': {
      if (!process.env.SHIPLI_BACKUP_TARGET) return no(t('Es ist kein Ziel eingerichtet'));
      const problems = await backupProblems();
      return problems.length ? no(problems.map((p) => t(p)).join('. ')) : yes(t('Alle Backups sind aktuell'));
    }
  }
}
