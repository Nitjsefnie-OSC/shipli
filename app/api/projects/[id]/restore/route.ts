import { currentUser } from '../../../../session.ts';
import { isKind, lastRestore } from '../../../../../src/restore.ts';

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return Response.json({ error: 'Nicht angemeldet' }, { status: 401 });
  const kind = new URL(req.url).searchParams.get('kind') ?? '';
  const restore = isKind(kind) ? await lastRestore(user.id, Number((await ctx.params).id), kind) : undefined;
  if (!restore) return Response.json({ error: 'Nicht gefunden' }, { status: 404 });
  return Response.json(restore);
}
