---
name: write-test
description: Write or fix a test in Shipli. Shows which existing fake (Kubernetes, registry, GitHub, DNS, mail server, shell commands) to use, and the rules for the shared test database. Use when adding tests, or when a test fails or is flaky.
---

# Write a test

Tests use `node:test` and lie next to the code (`src/x.ts`, `src/x.test.ts`). No test framework, no mocking library, no internet, no cluster. Names of tests say what must hold, in German or English.

```sh
npm test -- src/projects.test.ts                             # one file
npm test -- --test-name-pattern='Zurückrollen' src/projects.test.ts   # one test
npm test                                                     # all, about a minute
npm run test:pages                                           # builds, then opens every page
```

## Where it belongs

| You changed | Test goes to | What is there already |
|---|---|---|
| deploys, rollback, logs, stopping, mails to users | `src/projects.test.ts` | `cluster()` plays the Kubernetes API and the registry, `mailed()` a mail server |
| Kubernetes objects, build script | `src/deploy.test.ts` | compares the manifests, no server needed |
| login, invites, tokens, limits on attempts | `src/auth.test.ts` | `newUser()` |
| an MCP tool | `src/mcp.test.ts` | `call(token, tool, args)`; add the tool to the list and to the test with user A and B |
| who may do what | `src/access.test.ts` | `CALLS`, every function called with a stranger |
| domains, DNS | `src/domains.test.ts` | `fetch` replaced with `t.mock.method` |
| GitHub | `src/github.test.ts` | the same |
| scripts in `infra/`, `install/`, `deploy/` | `infra/scripts.test.ts` | `run()` puts fake `ssh`, `kubectl`, `docker` first in the PATH |
| pages and routes | `scripts/pages.ts` | finds them by itself, only special cases need a line |

## Rules

- **Shared database:** all files run at the same time on one Postgres. Give every user a name with the random `suffix` of the file, delete them in `after()`, and never count or change rows of others. Settings for all of Shipli (`settings`) have to be put back in `finally`.
- **Needs Postgres:** pass `db` as options (`test('…', db, async () => …)`), so the test is skipped without one. `after()` returns early then and otherwise ends with `sql.end()`, or the run hangs.
- **Time:** pass `now` or a short limit into the function, as `login` and `signedBody` do. Do not sleep and hope.
- **Prove it:** break the code on purpose, see the test fail for the right reason, and put the code back. A test that was never red proves nothing.
- **A bug fix** gets the test that would have caught it, with one line on what went wrong.
