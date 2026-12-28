import { currentUser } from '../../../../session.ts';
import { errorText } from '../../../../error-text.ts';
import { dumpDatabase } from '../../../../../src/db-dump.ts';

const back = (path: string) => new Response(null, { status: 303, headers: { Location: path } });

/** Datenbank herunterladen. POST statt GET: ein Link auf einer fremden Seite soll keinen Dump auslösen. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  // eine App unter derselben Hauptdomain gilt dem Browser als gleiche Site, er schickte das Cookie mit
  if ((req.headers.get('sec-fetch-site') ?? 'same-origin') !== 'same-origin') return new Response(null, { status: 403 });
  const user = await currentUser();
  if (!user) return back('/login');
  const id = Number((await ctx.params).id);
  try {
    const { file, body } = await dumpDatabase(user, id, req.signal);
    return new Response(body, { headers: { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'no-store' } });
  } catch (err) {
    return back(`/projects/${id}?${new URLSearchParams({ error: errorText(err), in: 'datenbank' })}#datenbank`);
  }
}
