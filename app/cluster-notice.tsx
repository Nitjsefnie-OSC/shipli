import { clusterProblems } from '../src/cluster-alarm.ts';
import { getT } from './i18n.ts';

const SHOWN = 5;

/** Nur für Admins, auf jeder Seite wie der Hinweis zu den Backups; braucht weder Mail noch SHIPLI_ALERT_URL. */
export async function ClusterNotice() {
  const t = await getT();
  const problems = await clusterProblems();
  if (!problems.length) return null;
  return (
    <div className="notice-bad mb-3" role="alert">
      <p className="font-bold">{t('Im Cluster stimmt etwas nicht')}</p>
      {problems.slice(0, SHOWN).map((p) => <p key={p}>{t(p)}</p>)}
      {problems.length > SHOWN && <p><a className="link" href="/admin/monitoring#alarme">{t('… und {0} weitere', problems.length - SHOWN)}</a></p>}
    </div>
  );
}
