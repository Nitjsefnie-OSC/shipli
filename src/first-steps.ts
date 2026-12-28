import { KubeConfig, KubernetesObjectApi } from '@kubernetes/client-node';
import { sql } from './db.ts';
import { verifyPassword, type User } from './auth.ts';
import { checkDns, type Light } from './domains.ts';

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

/** undefined: ausgeblendet oder alles erledigt. */
export async function firstSteps(user: User, cert: () => Promise<boolean> = certReady, dns: (host: string) => Promise<Light> = checkDns): Promise<Step[] | undefined> {
  const [row] = await sql<{ steps_hidden: boolean; password_hash: string; installed: boolean | null; live: boolean; project: number | null; domain: boolean; others: boolean }[]>`
    SELECT u.steps_hidden, u.password_hash,
      (SELECT installation_id IS NOT NULL FROM github_apps WHERE user_id = u.id) AS installed,
      EXISTS (SELECT 1 FROM deployments d JOIN projects p ON p.id = d.project_id WHERE p.user_id = u.id AND d.status = 'done') AS live,
      (SELECT min(id) FROM projects WHERE user_id = u.id) AS project,
      EXISTS (SELECT 1 FROM domains d JOIN projects p ON p.id = d.project_id WHERE p.user_id = u.id) AS domain,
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
  if (user.is_admin) steps.push({ key: 'friends', done: row.others }, { key: 'backup', done: !!process.env.SHIPLI_BACKUP_TARGET });
  return steps.every((s) => s.done) ? undefined : steps;
}

export async function hideFirstSteps(userId: number): Promise<void> {
  await sql`UPDATE users SET steps_hidden = true WHERE id = ${userId}`;
}
