'use client';

import type { Limits } from '../../src/limits.ts';
import { useT } from '../lang.tsx';

/** Felder für limitsOf (app/actions.ts). */
export function LimitFields({ limits }: { limits: Limits }) {
  const t = useT();
  return (
    <>
      <label className="field"><span>{t('CPU (Kerne)')}</span><input name="cpu" type="number" step="any" min="0.1" max="16" defaultValue={limits.cpu_limit / 1000} required /></label>
      <label className="field"><span>RAM (GB)</span><input name="memory" type="number" step="any" min="0.125" max="64" defaultValue={limits.memory_limit / 1024} required /></label>
      <label className="field"><span>{t('Speicher (GB)')}</span><input name="storage" type="number" step="any" min="0.25" max="1024" defaultValue={limits.storage_limit / 1024} required /></label>
      <label className="field"><span title={t('Für Ordner und Datenbanken zusammen. Belegt im Cluster das Dreifache (eine Kopie pro Node), eine Datenbank im Cluster-Modus das Sechsfache')}>{t('Ordner + DB (GB)')}</span><input name="volume" type="number" step="any" min="0" max="1024" defaultValue={limits.volume_limit / 1024} required /></label>
      <label className="field"><span>{t('Projekte')}</span><input name="projects" type="number" step="1" min="0" max="100" defaultValue={limits.max_projects} required /></label>
    </>
  );
}
