# Development

```bash
corepack enable            # Node 25+: npm install -g pnpm
pnpm install
pnpm dev            # runtime + API :8080 (tsx watch) + Next.js :3000; data in ./.data
```

In development the dashboard calls the API cross-origin (`NEXT_PUBLIC_API_URL`), and the API allows that origin via `CRAFTPANEL_CORS_ORIGINS` (set by `scripts/dev.mjs`). In production both are served from the same origin.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm dev` | API + dashboard with reload |
| `pnpm build` | Static export of the dashboard, then the bundled API in `apps/api/dist` |
| `pnpm start:runtime` | Start the independent production Minecraft runtime |
| `pnpm start` | Start the production runtime (unless one is running for this data directory) and dashboard together (`scripts/start.mjs`) |
| `pnpm test` | Vitest: unit + integration tests (no network required) |
| `pnpm test:e2e` | Playwright: full user flow against the production build with a real Minecraft server (needs internet, ~1 min after the first download). Run `npx playwright install chromium` once. |
| `pnpm test:site` | Build the website and open every built page at 390 and 1440 px (`apps/site/scripts/smoke.mjs`): console errors, horizontal overflow, scroll reveals. Needs Chromium (`SMOKE_CHROMIUM_PATH` points at an existing one) |
| `pnpm typecheck` | `tsc` for every package |
| `pnpm db:generate` | Generate a migration after editing `packages/database/src/schema.ts` |
| `pnpm --filter @craftpanel/site dev` | Website and user documentation (Astro + Starlight, `apps/site`) on :4321 |

## Website

`apps/site` is the public website at [craftpanel.vctr.site](https://craftpanel.vctr.site): a landing page (`src/pages/index.astro`) and the user documentation (`src/content/docs/docs/*.mdx`). Vercel builds it from `main` with `apps/site` as the root directory (`apps/site/vercel.json`). It isn't part of the release archive.

- The social preview `public/og.png` is rendered from `scripts/og.html` with `node apps/site/scripts/og.mjs`.
- When behaviour that users see changes, update the matching docs page in the same commit.

## Tests

- `packages/server-runtime/test`: lifecycle state machine with a fake Minecraft process (`fake-minecraft.mjs`): graceful stop, crash detection, spawn errors, stop timeout without auto-kill, player tracking, internal queries, newline rejection. Also log parsing (vanilla/Paper/26.x) and sandbox traversal/symlink escapes.
- `packages/backup/test`: archive round-trip, tamper detection, zip-slip, symlink entries and zip-bomb limits (hand-crafted malicious zips).
- `packages/config/test`: lossless `server.properties` editing, escapes, unicode, validation.
- `packages/minecraft-providers/test`: gamerule extraction, Java version parsing and compatibility policy, plugin.yml parsing, download host allowlist.
- `apps/api/test`: authentication, CSRF, Origin checks, the RBAC matrix for all roles, input validation, file-manager traversal, EULA enforcement, audit log, setup-token protection.
- `tests/e2e`: the primary success path in a browser: setup → wizard → install → EULA → start → console command → settings → backup → stop → restore.

`E2E_MOBILE=1 pnpm test:e2e` opens every page, tab, menu and dialog on phone sizes, with a real server behind them, and lists what sticks out, is cut off or is too small for a finger (`tests/e2e-mobile`). Add `E2E_BROWSER=webkit` for the engine of iPhones. Screenshots: `test-results/screens/mobile/`.

Applications need a Docker Engine: set `CRAFTPANEL_DOCKER_SOCKET` (and `CRAFTPANEL_DOCKER_CLI`, if `docker` with Compose isn't in `PATH`) and `pnpm dev` talks to it directly, without the container service. `E2E_APPLICATIONS=1 pnpm test:e2e` runs their browser flows, `CRAFTPANEL_TEST_DOCKER=<socket> pnpm vitest run packages/containers` the engine tests. `E2E_PLATFORMS=1 pnpm test:e2e` runs the flow with a connected platform against a mock and needs no Docker; `node scripts/orbit-contract.mjs` handles its [contract](../architecture/applications.md#orbit). On a Mac, a Linux VM with Docker (Lima, for example) works. Don't export these variables for the normal test run: a backup test records every `CRAFTPANEL_*` variable.

## Continuous integration

`.github/workflows/ci.yml` runs on pushes to `main` and `release/**`, pull requests, manually and once a week. Its first job also runs `node scripts/release.mjs check` (versions and changelog, see [RELEASING.md](../RELEASING.md)). A change only runs the jobs of the areas it touches; `scripts/ci-changes.mjs` holds the rules and `scripts/ci-changes.test.ts` tries them (`node scripts/ci-changes.mjs --files <paths>` shows what a change would run).

| Area | Runs when these change | Jobs |
| --- | --- | --- |
| `app` | `apps/api`, `apps/web`, `packages/*`, `plugins/`, `deploy/`, `scripts/`, `tests/`, root manifests | Typecheck, tests and build on Linux, Windows and macOS; the HTTPS deployment test; end-to-end with a real server on x64 and ARM64 |
| `install` | `apps/api`, `packages/*` except `packages/ui`, `deploy/`, `scripts/release.mjs`, `start.mjs`, `update.mjs`, root manifests | Linux installer, release package on Linux and Windows |
| `service` | The same as `install`, plus `scripts/real-tests/{isolation,limits,runtime-continuity,installer-fixtures,client}.mjs` | The installed Linux service with real Paper servers on x64 and ARM64 (root, systemd, cgroup v2): servers under their own game accounts that can't read the panel's secrets, resource limits and the out-of-memory stop, a player who stays connected through dashboard restarts and updates (`isolation.mjs`, `limits.mjs`, `runtime-continuity.mjs`) |
| `site` | `apps/site`, `packages/ui`, root manifests | Website unit tests, production build, smoke test of every page |
| `plugin` | `plugins/craftpanel-info`, `apps/api/assets/CraftPanelInfo.jar`, `scripts/build-info-plugin.mjs` | The committed jar matches its source |

Docs and other text (`docs/`, `*.md`) run nothing. Changes to `ci.yml` or `ci-changes.mjs`, the weekly run and a manual run without a choice and a push without a base to compare with run everything. Skipped jobs count as passing; `CI result` is the one check to require in branch protection, because a skipped matrix job reports without its operating system. A manual run (Actions → CI → Run workflow) can pick areas, for example `service`, to try one job on a branch without a pull request. When a new folder belongs to an area, add it to `AREAS` in `ci-changes.mjs` and to the test.

## Releases

Versioning, the changelog and the release steps are in [docs/RELEASING.md](../RELEASING.md). `.github/workflows/release.yml` publishes a pushed `v*` tag after CI passed on its commit.

## Conventions

- Workspace packages export TypeScript sources directly (no per-package build). The API is bundled by esbuild, and Next transpiles `@craftpanel/shared` and `@craftpanel/ui`.
- API errors are `AppError(status, code, message, hint)`, and the dashboard shows `message` and `hint`.
- Every route calls `requirePermission(req, "<permission>")`. Add new permissions to `packages/shared/src/roles.ts`.
- Never interpolate user input into shell commands; never call `spawn` with `shell: true`.

## Forking

A fork contains everything, including `apps/site` (the website source). Nothing is published from it: the site at craftpanel.vctr.site is deployed from this repository's `main` by the owner's Vercel project, and CI does not deploy it. A fork gets a live site only if its owner connects their own hosting (`apps/site/vercel.json` builds it).

If you publish a fork or run it under your own name, change what points at this project:

- `packages/shared/src/meta.ts`: repository, site URL and author, shown in the dashboard, the README and the in-game info card.
- `package.json` (author, homepage, repository, bugs) and `apps/site/astro.config.mjs` (`site`, GitHub links, edit link, social image URL), plus `apps/site/src/pages/index.astro` and `src/scripts/landing.ts`, which link to the site.
- The update check (`CRAFTPANEL_REPO` in `meta.ts`) and the installers (`REPO` in `deploy/install.sh`, `$Repo` in `deploy/install.ps1`) fetch releases from this repository; a fork that ships its own releases has to point all three at its own.
- The name, logo and mark: the license grants no right to use the licensor's trademarks, trade names or product names beyond identifying the origin of the software and displaying the license details (see [License](#license)), so a public fork should carry its own name and artwork. This is a summary of the license text, not legal advice.

## License

CraftPanel is licensed under the **Functional Source License 1.1, ALv2 Future License** (`FSL-1.1-ALv2`, [fsl.software](https://fsl.software)). It is source-available, and each version becomes open source two years after its release. Anyone may use, copy, modify and redistribute CraftPanel for any purpose other than a *Competing Use*. A Competing Use means offering it to others in a commercial product or service that substitutes for CraftPanel or offers substantially similar functionality, such as a paid hosting panel built on it. Internal use (including companies and paid game servers run with it), non-commercial education and research, and professional services for a licensee are explicitly permitted. Two years after a version is made available, it may additionally be used under the Apache License 2.0. Redistributed copies must keep the license and copyright notices.

Contributions are accepted under the same license. Earlier commits keep the license they were published under: AGPL-3.0-or-later up to the November 2026 license change, then PolyForm Strict 1.0.0 until the switch to FSL.

Dependency notes: runtime dependencies are MIT, ISC, Apache-2.0 or BSD licensed (Fastify and its plugins, Drizzle ORM, Zod, croner, yauzl/yazl, tar, React, Next.js, Radix UI, Tailwind CSS, lucide, sonner, cmdk, TanStack Query; the Inter, Mona Sans and Mona Sans Mono fonts committed in `packages/ui/src/styles/fonts/` and Geist Serif from the `geist` package, all under OFL-1.1). Their licenses allow use in a project under these terms; their notices ship with the release archive's `node_modules`. Minecraft server software, Paper and Java are **not** bundled; they are downloaded by the user's installation from their official sources under their own licenses (Minecraft EULA, GPL-3.0 for Paper, GPLv2+CE for Temurin).
