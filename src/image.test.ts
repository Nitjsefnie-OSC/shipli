import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

// Die Skripte laufen im Image aus den Quellen, und dort liegt nur, was das Dockerfile kopiert. Fehlt etwas, merkt es sonst
// erst der Pod im Cluster
test('Skripte im Image finden alles, was sie einbinden', () => {
  const docker = readFileSync('Dockerfile', 'utf8');
  const copied = [...docker.matchAll(/^COPY --from=build (.+)$/gm)].flatMap((m) => m[1].split(' ').slice(0, -1)).map((p) => p.replace('/app/', ''));
  const inImage = (path: string) => copied.some((c) => path === c || path.startsWith(`${c}/`));
  const packages = ['postgres', '@kubernetes/client-node', ...copied.filter((c) => c.startsWith('node_modules/')).map((c) => c.slice('node_modules/'.length))];
  const missing: string[] = [];
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!inImage(file)) missing.push(file);
    for (const [, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export) (?!type )[^;]*?from '([^']+)'/gm)) {
      if (from.startsWith('.')) { if (/\.ts$/.test(from)) walk(relative('.', join(dirname(file), from))); else if (!inImage(relative('.', join(dirname(file), from)))) missing.push(from); }
      else if (!from.startsWith('node:') && !packages.includes(from)) missing.push(`${file}: ${from}`);
    }
  };
  const scripts = copied.filter((c) => c.startsWith('scripts/'));
  assert.ok(scripts.includes('scripts/restore-service.ts') && scripts.length >= 6);
  for (const s of scripts) walk(s);
  assert.deepEqual(missing, []);
  assert.ok(seen.has('src/restore-run.ts') && seen.has('src/mail.ts'));
  // jedes Skript, das ein Manifest startet, ist auch dabei
  for (const [, script] of readFileSync('deploy/shipli.yaml', 'utf8').matchAll(/command: \[node, (scripts\/[\w-]+\.ts)\]/g)) assert.ok(scripts.includes(script) && existsSync(script), script);
});
