# one-ngo

NGO platform, relocated from `legacy/ngo-platform`: the server in the five-layer layout
(`http -> application -> runtime -> domain`, `infrastructure` behind ports) and the Angular web app in `apps/onengo/web/`.

- This is one npm workspace with one root `package-lock.json`; install every package and app with `npm ci` at the repository root.
- The file moves into this layout are recorded in Appendix A of `docs/documents.html#architecture` (history; the move script is gone).
- Layer rules: `tests/unit/platform/layer-architecture.test.ts` with the exact baseline `tests/support/platform/layer-allowlist.json` (empty).
- Conformance rules (runtime/application siblings, re-exports, port files, composition wiring, SQL types) allow no violations and no pending list; see section 4.4 of `docs/documents.html#architecture`.
- Commands: `npm run typecheck`, `npm run build:server`, `npm run operator:server:build`, `npm run web:build`, `npm run operator:web:build`, and `npm test` (tests need local PostgreSQL; see `tests/support/platform/test-database.ts`).
- Tests live in `tests/`: `tests/unit` (no database; `npm run test:unit`), `tests/integration` (PostgreSQL; `npm run test:integration`), `tests/e2e` (Playwright) and `tests/support` (shared helpers, fixtures and allowlists). Each has a folder per package or app. Tests find repository files through `tests/support/paths.ts`, not their own location.

## Web app

`apps/onengo/web/` is the Angular app from `legacy/ngo-platform/web`. It is a workspace in the root lockfile. The main-server build copies its browser output into the deploy artifact.

- Server contract types reach the app only through `apps/onengo/web/src/app/core/contracts.ts` (type-only, from `packages/platform/src/http/contracts`).
- Browser-safe platform rules are exposed only through `@onengo/platform/browser`; reusable Angular controls and navigation helpers are consumed directly from `@onengo/web-kit`, with no main-web compatibility aliases.
- `npm start` serves the main API and copied main web build. The operator API and copied operator web build are a separate deployable.

## Locale

Shared product assets live in the `@onengo/product` workspace: message catalogues in `packages/product/locale/`, definition schemas in `packages/product/schemas/`, and installable modules in `packages/product/modules/`. The platform resolves these directories through `PATHS`, while the web app imports locale JSON through `@onengo/product`. `apps/onengo/web/scripts/locale-areas.mjs` keeps each locale key in its area's file and writes `apps/onengo/web/src/app/core/i18n/i18n-text.ts`.

Platform-private deployment data stays in `packages/platform`: SQL migrations are under `migrations/`, and the built-in baseline module files are at the package root. Server builds assemble both owners into the internal `dist/product/` artifact layout.

## Composition

`packages/platform/src/platform.ts` is the composition root and only calls the per-capability wiring in `packages/platform/src/composition/`. Only `platform.ts` and the exported API entry points may import `packages/platform/src/composition/`; composition may import every layer. The transitional organisation CLI has been removed: organisation lifecycle operations are available only through the authenticated operator app.

Deployment is split between `apps/onengo/server` (`service: default`) and `apps/onengo-console/server` (`service: console`, public App Engine address). The one-shot deploy command is the only process that accepts `OWNER_DATABASE_URL`. Main serving requires `SYSTEM_DATABASE_URL` and `RUNTIME_DATABASE_URL`; console serving requires `CONSOLE_SYSTEM_DATABASE_URL` and `CONSOLE_RUNTIME_DATABASE_URL`. No serving login owns schema objects or can migrate. Console sign-in requires two-factor authentication and an enabled console account.

The checked-in App Engine manifests contain placeholders, not secrets. `.github/workflows/ci.yml` runs every unit test on every pull request. This repository deploys nothing itself: `.github/workflows/release.yml` runs the tests again after a merge, tags the merged commit (`1.2.0-develop.1` on `develop`, `1.2.0` on `main`, from `version` in `package.json`), builds both servers and attaches the bundle (`.github/scripts/package-release.mjs`) to a GitHub Release, then starts the `Deploy` workflow in the separate public deploy repository (`vars.DEPLOY_REPO`). That repository holds no source; it downloads the bundle, checks it, and deploys `develop` releases to stage on Cloud Run and `main` releases to production on App Engine (after a reviewer approves), filling the placeholders and moving secrets to Secret Manager. Rollback and cleanup run there too. Browser tests and performance tests are not part of deploys; run `Browser tests` (`e2e-test.yml`) or `Performance test` (`perf-test.yml`) by hand in the deploy repository, which checks out `tests/e2e` or `tests/perf` from here. Their logs are public, so they keep no report: run the tests locally for the Playwright report or the JMeter dashboard. Full plan: `docs/documents.html#deployment`.

