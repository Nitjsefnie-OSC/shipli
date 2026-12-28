import { currentUser } from '../../../../session.ts';
import { errorText } from '../../../../error-text.ts';
import { importState, sendChunk, startImport, type ImportInput } from '../../../../../src/db-import.ts';
import { CHUNK_BYTES } from '../../../../../src/import-upload.ts';

type Ctx = { params: Promise<{ id: string }> };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** Eine App unter derselben Hauptdomain gilt dem Browser als gleiche Site, er schickte das Cookie mit. */
const foreign = (req: Request) => (req.headers.get('sec-fetch-site') ?? 'same-origin') !== 'same-origin';

/** Stand des letzten Imports, null ohne. */
export async function GET(_req: Request, ctx: Ctx) {
  const user = await currentUser();
  if (!user) return json({ error: 'Nicht angemeldet' }, 401);
  try {
    return json((await importState(user, Number((await ctx.params).id))) ?? null);
  } catch (err) {
    return json({ error: errorText(err) }, 502);
  }
}

/** Import starten: { url } oder { size }, dazu confirm. Die URL kommt im Body, damit sie in keinem Zugriffslog steht. */
export async function POST(req: Request, ctx: Ctx) {
  if (foreign(req)) return json({}, 403);
  const user = await currentUser();
  if (!user) return json({ error: 'Nicht angemeldet' }, 401);
  if (!(Number(req.headers.get('content-length')) <= 10_000)) return json({}, 413);
  // nicht errorText: ein Fehler von JSON.parse zitiert den Body
  const body = await req.json().catch(() => undefined) as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object') return json({}, 400);
  const confirm = typeof body.confirm === 'string' ? body.confirm : undefined;
  const input: ImportInput = typeof body.url === 'string' ? { url: body.url, confirm } : { size: Number(body.size), confirm };
  try {
    return json(await startImport(user, Number((await ctx.params).id), input));
  } catch (err) {
    return json({ error: errorText(err) }, 400);
  }
}

/** Ein Stück der Datei: ?import=…&offset=…&last=1, Token aus POST im Header. */
export async function PUT(req: Request, ctx: Ctx) {
  if (foreign(req)) return json({}, 403);
  const user = await currentUser();
  if (!user) return json({}, 401);
  // vor dem Lesen: mehr als ein Stück kommt nie in den Speicher
  if (!req.headers.get('content-length') || Number(req.headers.get('content-length')) > CHUNK_BYTES) return json({}, 413);
  const q = new URL(req.url).searchParams;
  const data = new Uint8Array(await req.arrayBuffer());
  try {
    return json({}, await sendChunk(user, Number((await ctx.params).id), Number(q.get('import')), req.headers.get('x-import-token') ?? '', Number(q.get('offset') ?? NaN), q.get('last') === '1', data));
  } catch (err) {
    console.warn(`Import, Stück nicht weitergereicht: ${(err as Error).message}`);
    return json({}, 503);
  }
}
