// Datei für den Datenbank-Import in Stücken hochladen, im Browser (app/projects/[id]/import.tsx)

/** Klein genug, dass ein Stück auch über eine langsame Leitung vor dem Timeout von Traefik (60 s) oben ist. */
export const CHUNK_BYTES = 4 * 2 ** 20;
const RETRY_MS = 2000;

export type SendChunk = (part: Blob, offset: number, last: boolean) => Promise<Response>;

/**
 * Schickt die Stücke der Reihe nach. Antwortet niemand (der Pod startet noch, die Datenbank kommt nicht nach, das Netz
 * war weg), kommt dasselbe Stück nochmals; der Pod erkennt am Offset, was er schon hat. false: der Import ist vorbei
 * oder lehnt ab, warum, sagt sein Stand.
 */
export async function uploadFile(file: Blob, send: SendChunk, progress: (sent: number) => void, ended: () => boolean, retryMs = RETRY_MS): Promise<boolean> {
  for (let offset = 0; ;) {
    if (ended()) return false;
    const end = Math.min(offset + CHUNK_BYTES, file.size);
    const last = end === file.size;
    const res = await send(file.slice(offset, end), offset, last).catch(() => undefined);
    if (res?.ok) {
      progress(end);
      if (last) return true;
      offset = end;
    } else if (res && res.status < 500) {
      return false;
    } else {
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }
}
