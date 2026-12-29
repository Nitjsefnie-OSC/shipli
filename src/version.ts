// Welche Version läuft, und ob es eine neuere gibt. Beide Werte stehen im Image (Dockerfile, .github/workflows/image.yml),
// nicht in der Konfiguration: die nennt beim Update noch die alte Version.
const CHECK_MS = 6 * 3600_000;

/** undefined: selbst gebaut ohne Angabe, z. B. next dev. */
export const version = () => process.env.SHIPLI_BUILD || undefined;

const parse = (v: string) => /^v(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(v);

/** Ist release neuer als die laufende Version? Eine Testversion (v1.2.3-rc.1) ist älter als v1.2.3; main vergleicht niemand. */
export function isNewer(release: string, running: string): boolean {
  const [a, b] = [parse(release), parse(running)];
  if (!a || !b) return false;
  for (const i of [1, 2, 3]) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i]);
  return !a[4] && !!b[4];
}

let last: { at: number; tag: Promise<string | undefined> } | undefined;

/** Neuestes Release auf GitHub, Testversionen zählt GitHub dort nicht mit. Ohne Antwort undefined, alle 6 h neu gefragt. */
async function latestRelease(): Promise<string | undefined> {
  const repo = process.env.SHIPLI_BUILD_REPO;
  if (!repo) return undefined;
  if (!last || Date.now() - last.at > CHECK_MS) {
    last = {
      at: Date.now(),
      tag: fetch(`https://api.github.com/repos/${repo}/releases/latest`, { cache: 'no-store', signal: AbortSignal.timeout(4000) })
        .then(async (res) => (res.ok ? ((await res.json()) as { tag_name: string }).tag_name : undefined))
        .catch(() => undefined),
    };
  }
  return last.tag;
}

/** Die neuere Version samt Link, wenn es eine gibt. */
export async function update(latest = latestRelease): Promise<{ tag: string; url: string } | undefined> {
  const running = version();
  // main und eigene Builds haben nichts zum Vergleichen, dann auch nicht fragen
  if (!running || !parse(running)) return undefined;
  const tag = await latest();
  return tag && isNewer(tag, running) ? { tag, url: `https://github.com/${process.env.SHIPLI_BUILD_REPO}/releases/tag/${tag}` } : undefined;
}
