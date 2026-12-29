import { currentUser } from '../../../session.ts';
import { githubApp, listBranches } from '../../../../src/github.ts';
import { repoName } from '../../../../src/deploy.ts';

/** Branches eines Repos für die Auswahl (app/branch-field.tsx), mit der GitHub App des Users. Ohne Liste tippt er den Namen ein. */
export async function GET(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: 'Nicht angemeldet' }, { status: 401 });
  const repo = repoName(new URL(req.url).searchParams.get('repo') ?? '');
  const app = await githubApp(user.id);
  if (!repo || !app?.installation_id) return Response.json({ error: 'Nicht gefunden' }, { status: 404 });
  try {
    return Response.json(await listBranches(app, repo));
  } catch (err) {
    console.warn(`Branches von ${repo}: ${(err as Error).message}`);
    return Response.json({ error: 'Nicht gefunden' }, { status: 502 });
  }
}
