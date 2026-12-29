import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Anleitungen für Mitwirkende und ihre Agenten: eine umbenannte Datei schickt sie sonst still ins Leere
test('Anleitungen nennen nur Dateien und npm-Befehle, die es gibt, und jeder Skill steht in AGENTS.md', () => {
  const skills = globSync('.claude/skills/*/SKILL.md');
  assert.ok(skills.length >= 4);
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  const wrong: string[] = [];
  for (const file of ['AGENTS.md', 'CONTRIBUTING.md', ...skills]) {
    const text = readFileSync(file, 'utf8');
    const paths = [...text.matchAll(/(?<![\w/.-])(?:app|src|db|scripts|deploy|infra|install|examples|\.github)\/[\w./[\]-]*\w\.\w+/g)].map((m) => m[0]);
    const links = [...text.matchAll(/\]\((?!https?:|#)([^)#]+)/g)].map((m) => join(dirname(file), m[1]));
    for (const path of [...paths, ...links]) if (path !== 'src/x.ts' && path !== 'src/x.test.ts' && !existsSync(path)) wrong.push(`${file}: ${path}`);
    for (const [, name] of text.matchAll(/npm run ([\w:]+)/g)) if (!scripts[name]) wrong.push(`${file}: npm run ${name}`);
  }
  for (const file of skills) {
    const name = file.split('/')[2];
    const text = readFileSync(file, 'utf8');
    if (!text.startsWith(`---\nname: ${name}\ndescription: `)) wrong.push(`${file}: name or description`);
    if (!readFileSync('AGENTS.md', 'utf8').includes(file)) wrong.push(`AGENTS.md: ${file}`);
  }
  assert.deepEqual(wrong, []);
});
