---
name: add-feature
description: Add or change a feature in Shipli, from the database column to the form, the MCP tool, the translation and the tests. Use for a new project setting, button, page, API route, server action, MCP tool or database column.
---

# Add a feature

First check that it is wanted: the README lists what is left out on purpose, and anything bigger than a small fix needs an issue. Then find the closest existing feature and copy its shape. For a setting per project that is `setBuild`: search for it and `setBuildAction`, and you see every place below.

## The path through the code

Skip the steps your change does not need.

1. **Column:** append to `db/schema.sql`, with `ADD COLUMN IF NOT EXISTS` and a default. The file runs on every start, and during an update the old version still works on the new schema. So never rename or drop something the last release uses.
2. **Logic:** a function in `src/`, never in `app/`. It takes `userId` or `user` first, then `projectId`, and every query filters by `user_id`. That filter is the only wall between two users. If nothing matches: `throw new Error('Projekt nicht gefunden')`.
   - Validate the input here, not in the form. The MCP server calls the same function.
   - Limits: `SELECT … FOR UPDATE` in a transaction, or two clicks at once get past them.
   - Cluster first, then the database, so that a failed step can be repeated.
   - Secrets go through `seal` and `unseal` in `src/crypt.ts`, and are never shown again, logged or put into a URL.
3. **Action:** in `app/actions.ts`. First line `const user = await requireUser();`. For admins `const admin = …`, and second line `if (!admin.is_admin) notFound();`. Pass errors to `withError`.
4. **Page or route:** `requireUser()` in pages, `currentUser()` in routes. A route that changes something with the login cookie is POST, and checks `sec-fetch-site` like `app/api/projects/[id]/database/route.ts`.
5. **Texts:** the German text is the key, the English one goes into `src/en.ts`. `t('…')` comes from `getT()` on the server and `useT()` in client components. Errors in `src/` stay `new Error('German text')`, they are translated when shown. Values are `{0}`. If you do not speak German, say so in the PR.
6. **MCP:** a tool in `src/mcp.ts` (English only) if an agent should be able to do it. Choose the hint honestly: `READ`, `ADD` or `CHANGE`. No tool deletes a project, folder or database, and none returns a secret.
7. **Kubernetes:** new kinds or verbs need a rule in `deploy/shipli.yaml`, as narrow as possible. Images only with `@sha256:`.
8. **Files used outside Next.js** (`scripts/*.ts` that run as their own pod): the `Dockerfile` copies each one by name, with everything it imports.

## Tests

`src/access.test.ts` fails for a new function with a `projectId` until it is listed there, and `scripts/pages.ts` visits new pages and routes by itself. Put a public page or action on their lists only if it really has to work without a login. For your own logic use the skill `write-test`.

```sh
npx tsc --noEmit
npm test
npm run test:pages
```

Then look at it in the browser (skill `run-locally`).
