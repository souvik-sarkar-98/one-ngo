# One Console performance test plan

Date: 2 December 2026. Scope: the main app (`apps/onengo`, App Engine service `default`), the operator console (`apps/onengo-console`, service `console`), and the PostgreSQL database behind both.

This plan builds on `docs/plans/architecture-review-2026-12.md` (called "the review" below). Facts about the system come from code and config, with a path cited. Targets and volumes that are not in the code are marked **Proposed** or **Assumption** and need sign-off before testing starts.

**The short version.**

- The system is small by design: one F1 instance per service, a database pool of 3 (main) or 2 (console), and 40 or 20 concurrent requests per instance. The first question to answer is where that ceiling sits, not how far it scales.
- Several findings in the review are performance risks that only a load test will confirm: pool exhaustion with no connect timeout, the console's per-request row lock, write-blocking index builds, missing indexes, and the O(n²) tenant export.
- Two things must happen before any test on stage. First, confirm stage and prod do not share a database cluster (review DB-36); if they do, load on stage can slow down prod. Second, add a stage-only way to raise the per-address rate limit, otherwise the load generator is capped at about 5 requests per second.
- Tooling: k6 for HTTP load on a dedicated perf environment, the existing `npm run measure` for local and CI regression, `pg_stat_statements` and the review's verification queries for the database, and Lighthouse for the web apps.

**Path shorthand** is the same as the review: `pg/` is `packages/platform/src/infrastructure/postgres/`, `console/` is `apps/onengo-console/server/src/`, `main/` is `apps/onengo/server/src/`.

---

## 1. System under test

| Item | Main app | Console | Evidence |
|---|---|---|---|
| Runtime | Node 22 on App Engine standard, `F1` | Same | `apps/onengo/server/app.yaml`, `apps/onengo-console/server/app.yaml` |
| Instances | `min_instances: 0`, `max_instances: 1` | Same | both `app.yaml` |
| Concurrent requests per instance | 40 | 20 | `max_concurrent_requests` in both `app.yaml` |
| Database pool | 3 (`DATABASE_POOL_SIZE`) | 2 | `packages/platform/src/composition/entry.ts:47,151` |
| Pool connect timeout / statement timeout | None (review BE-07) | None | `pg/pg-database.ts:113-124` |
| Rate limits (per client address, per minute) | API 300, auth 30, webhooks 600 | login 20, callback 30, step-up 20, refresh 60 | `main/http/server.ts:124-126`; `console/http/server.ts:49` |
| Memory alert | 300 MB RSS | — | `MEMORY_ALERT_MB` in `app.yaml`; `packages/kernel/src/observability/index.ts:35` |
| Background work | Hourly `/internal/tick` (jobs, outbox, retention, workflows) | In-process `setInterval`, stops at zero instances (review BE-10) | `apps/onengo/server/cron.yaml`; `console/main.ts:68-71` |
| Retention throughput | One 5,000-row batch per rule per tick, about 120,000 rows per table per day | — | `pg/retention.ts:91-98` |

Two consequences shape the whole plan:

1. **Concurrency is capped three times over.** App Engine allows 40 requests in flight, the app has 3 database connections, and there is no second instance to scale out to. Under load, requests will wait for a connection with no timeout. The test must find out whether that turns into slow responses, App Engine errors, or both.
2. **The rate limiter counts per client address.** App Engine's front end supplies the real client address (`main/http/client-address.ts:18-20`). A load generator on one machine is capped at 300 API calls per minute. The same applies to a real NGO office where every staff member sits behind one router, so the plan also tests that case on purpose (scenario S-13).

## 2. Goals

The tests should answer these questions, in this order:

1. What are the baseline latencies of the main user journeys with one user and realistic data?
2. At what request rate does each service stop meeting its targets, and what breaks first: CPU, memory, database connections, or database queries?
3. How long does a cold start take, and what happens to requests that arrive during it?
4. Does memory, latency or table size drift over several hours, including hourly ticks?
5. Which queries degrade as a tenant's data grows, and which of the review's index recommendations fix them?
6. Do known locking risks (index builds, the console session lock) cause visible stalls under concurrent use?
7. Do the web apps stay within their bundle and page-load budgets?

## 3. Targets

Existing budgets are already enforced by `utilities/measure.mjs`. Keep them, and add the proposed ones once agreed.

| Metric | Target | Status | Source |
|---|---|---|---|
| Spawn to first signed-in API response | < 4,000 ms | Existing | `utilities/measure.mjs:670` |
| RSS peak with 2 concurrent script saves | < 250 MB | Existing | `measure.mjs:672` |
| Record create p95 | < 500 ms | Existing | `measure.mjs:675` |
| Pay transition p95 | < 500 ms | Existing | `measure.mjs:677` |
| Main web initial JS + CSS | ≤ 90 kB gzip | Existing | `measure.mjs:68,169` |
| Single-record read p95 (`GET /api/records/:type/:id`, shell calls) | < 300 ms | **Proposed** | — |
| List and search p95 (`POST /api/records/:type/query`) | < 800 ms | **Proposed** | — |
| Finance reads p95 (balances, trial balance, account ledger) | < 1,500 ms at the large-tenant volume | **Proposed** | — |
| Report run p95 | < 3,000 ms | **Proposed** | — |
| Console list and activity search p95 | < 1,000 ms | **Proposed** | — |
| Error rate at design load (excluding intended 429s) | < 0.5%, and zero 5xx caused by the app | **Proposed** | — |
| RSS during soak | Stays under the 300 MB alert; growth under 10% per hour after warm-up | **Proposed** | — |
| `/internal/tick` duration with a realistic backlog | < 60 s | **Proposed** | — |
| Largest Contentful Paint on key screens (mid-range phone, 4G profile) | < 2.5 s | **Proposed** | — |

## 4. Workload model

No production traffic data was available. The model below is an **Assumption** to replace with numbers from App Engine request logs (requests per minute by path, for the busiest hour of the busiest week).

**Personas and journeys:**

| Persona | Share of traffic | Main calls |
|---|---|---|
| NGO staff (records) | 45% | Shell load (`/api/people/me`, `/api/runtime/definitions`, `/api/runtime/messages`, `/api/organisation`, `/api/approvals/count`, `/api/notifications`), record query, record read, create, transition |
| Finance user | 20% | `/api/money/balances`, `/api/ledger/trial-balance`, `/api/money/accounts/:key/ledger`, statement import and auto-match, receipt print |
| Administrator | 5% | People, roles, settings, builder draft and publish |
| Public (no sign-in) | 20% | `/api/public/forms/:code/:type`, `/api/public/receipts/:token`, `/webhooks/payments/:provider/:tenantKey` |
| Operator (console) | 10% of console traffic only | `/op/home`, `/op/organisations`, `/op/audit`, `/op/organisations/:code/insight`, approvals |

**Load levels.** Work out the design load from the business numbers in section 11 (open question 1) with:

> requests per second = active organisations × concurrent users per organisation × requests per user per minute ÷ 60

Until those numbers exist, run the load steps at 2, 5, 10, 20 and 40 requests per second, with 5–15 seconds of think time between user actions. 40 matches the main app's `max_concurrent_requests`.

**Peak periods to model.** The financial year starts in April (`measure.mjs:299-302`), so March year-end receipts and the year-end journey (`tests/e2e/specs/journeys/donation/e2e-07-year-end.spec.ts`) are the likely peak, along with donation campaigns that drive public forms and payment webhooks.

**Data volumes** (**Assumption** until review query V1 gives real counts):

| Tier | Records per tenant | Journal entries | `audit_event` rows | `platform_audit` rows | Tenants |
|---|---|---|---|---|---|
| Small | 1,000 | 2,000 | 10,000 | — | 20 |
| Medium | 50,000 | 100,000 | 500,000 | — | 5 |
| Large | 500,000 | 1,000,000 | 5,000,000 | 2,000,000 (shared) | 1 |

Run every read scenario against a Large tenant that shares the database with the Small and Medium ones, because row-level security and the shared managed indexes (review finding 1) mean one tenant's data affects another's plans.

## 5. Environment

| Environment | Use | Notes |
|---|---|---|
| Local (`npm run measure -- bundle`) | Quick checks, CI regression, profiling | Already starts the bundled server against a throwaway local database and times create and pay. It refuses non-local hosts (`measure.mjs:440-447`). |
| Perf (new, in the stage project) | All load, stress, spike, soak and volume tests | Separate App Engine service versions with the **same** `app.yaml` settings as prod (F1, `max_instances: 1`, pool 3 and 2), and a **separate Cloud SQL instance** of the same tier as prod. |
| Prod | Never load-tested | Use only for read-only statistics (review queries V1, V2, V3) to calibrate volumes. |

**Prerequisites before the first perf run:**

1. **Isolate the database.** Run review query V6. If stage and prod share a cluster, do not load-test stage; create the separate perf instance.
2. **Rate-limit override for perf only.** `main.ts:89-97` does not pass `rateLimits` to `buildServer`, so the limits can't be changed by config today. Either add environment variables such as `API_RATE_LIMIT` (read only when set, left unset in prod), or spread the load across many source addresses (for example a distributed k6 run). The first is simpler and more repeatable.
3. **External services off.** Set `BREACHED_PASSWORD_CHECK=off`, point payment providers, email, Google sign-in and file storage at `apps/service-sandbox`. Never send load to real Razorpay, Cashfree or email.
4. **Console sign-in for scripts.** Console routes need an OIDC session. Use the service-sandbox Google stand-in as the perf IdP, or seed `operator_session` rows directly (open question 4).
5. **Load generator location.** Run it in the same Google Cloud region as the perf services, so network time doesn't hide server time.
6. **Database observability.** Enable `pg_stat_statements` and `auto_explain` (`log_min_duration = 500ms`) on the perf instance, and reset statistics before each run.

## 6. Test types

| Type | What it does | Duration | Pass condition |
|---|---|---|---|
| Baseline | One virtual user per scenario, warm instance | 10 min per scenario | Records p50, p95, p99 for every call; no target is applied yet |
| Load | Ramp to design load over 5 min, hold | 30 min | All section 3 targets met |
| Stress | Step up by one load level every 5 min until targets break or errors exceed 1% | Until break | The breaking point and the first resource to run out are recorded; the service recovers within 2 min once load drops |
| Spike | From zero instances, 40 concurrent requests at once; repeat with a warm instance | 5 min each | Cold start time recorded; no request lost; first response < 4 s |
| Soak | Design load, constant | 6 h, covering at least 6 hourly ticks | RSS and latency stay flat after warm-up; no connection leaks; tick finishes each time |
| Volume | Baseline and load runs against the Large tier | Per scenario | Section 3 targets met at Large |
| Contention | Specific concurrency cases (section 7, scenarios S-10, C-03) | Per scenario | No request stalls longer than 5 s |
| Front end | Lighthouse on key screens; `npm run measure -- web` | Per build | Section 3 front-end targets met |

## 7. Scenarios

Priority: P1 must pass before release, P2 should pass, P3 is informational.

### Main app

| ID | Pri | Scenario | Calls | What it shows | Linked finding |
|---|---|---|---|---|---|
| S-01 | P1 | Sign-in and refresh | `POST /api/auth/login`, `POST /api/auth/refresh` | Password-check CPU cost on F1; behaviour at the auth limit of 30 per minute | — |
| S-02 | P1 | Shell load after sign-in | `/api/people/me`, `/api/runtime/definitions`, `/api/runtime/messages`, `/api/organisation`, `/api/approvals/count`, `/api/notifications` | The fixed cost every page pays; payload sizes of definitions and messages | — |
| S-03 | P1 | Record list and search | `POST /api/records/:type/query` with filters, sort, paging and search text | Trigram search on `record.search_text` and managed-index use at volume | DB-21, finding 1 |
| S-04 | P1 | Donation create, mark paid, print receipt | `POST /api/records/donation`, `.../transitions/markPaid`, `GET /api/print/receipt/:id` | Write path with a before-save script, journal posting and gap-free receipt numbering under concurrency | DB-29 |
| S-05 | P1 | Finance reads | `/api/money/balances?asOf=`, `/api/ledger/trial-balance?asOf=`, `/api/money/accounts/:key/ledger` | Aggregation cost over years of journal lines | DB-29, DB-30 |
| S-06 | P2 | Bank statement import and auto-match | `POST /api/money/accounts/:key/statement`, `.../statement/auto-match` | Large CSV handling and matching cost | — |
| S-07 | P2 | Reports | `POST /api/reports/:key/run`, `.../preview`, `.../publish` | CPU and memory for report rendering on F1 | — |
| S-08 | P2 | Bulk and import | `POST /api/records/:type/bulk`, `POST /api/records/:type/imports`, `/api/imports/:id/run`, `GET /api/records/:type/export.csv` | Long requests and background jobs competing with interactive users for 3 connections | BE-07 |
| S-09 | P1 | Public traffic | `GET`/`POST /api/public/forms/:code/:type`, `GET /api/public/receipts/:token`, `POST /webhooks/payments/:provider/:tenantKey` (sandbox signatures) | A donation campaign burst; webhook duplicate checks on `payment_event` | DB retention for `payment_event` |
| S-10 | P1 | Publish a definition that adds a managed index while S-04 runs | `POST /api/builder/definitions/:kind/:key/publish` | Whether the index build blocks writes to `record` for every tenant; watch with review query V7 | Finding 2 |
| S-11 | P2 | Hourly tick with a backlog | `/internal/tick` after seeding outbox, jobs and expired rows | Tick duration; whether it slows interactive traffic | DB-17, retention cap |
| S-12 | P2 | Tenant export at Medium and Large | `GET /api/admin/export` | Duration and memory; vacuum held back during the export | Finding 10, BE-14 |
| S-13 | P2 | One office, many users | 20 users from one source address with the **default** rate limits | Whether normal office use hits the 300 per minute API limit | — |
| S-14 | P3 | Notifications and approvals inbox | `/api/notifications`, `/api/approvals/inbox`, `/api/approvals/query` | Growth of `notification`, which has no purge | DB-12 |

### Console

| ID | Pri | Scenario | Calls | What it shows | Linked finding |
|---|---|---|---|---|---|
| C-01 | P1 | Activity search | `GET /op/audit` with and without a search term, deep pages; `GET /op/audit.csv` | Catch-all filters, `ilike`, OFFSET paging, and no `(at)` index on 2 million rows | DB-32 |
| C-02 | P1 | Home and organisation insight | `GET /op/home`, `GET /op/organisations`, `GET /op/organisations/:code/insight` | Cost of the `operator_tenant_insight` view as tenant count grows | DB-33 |
| C-03 | P1 | Parallel requests from one session | 6 parallel GETs per operator session, 3 operators | Queueing on the per-request `FOR UPDATE` session lock with a pool of 2 | BE-08 |
| C-04 | P2 | Anonymous traffic | Unauthenticated hits on `/op/*` and sign-in routes | Write load on `platform_audit` from security events | BE-04, DB-15 |
| C-05 | P3 | Cold start after scale to zero | First request after the instance has stopped | Cold start time; missed `setInterval` work | BE-10 |

### Front end

| ID | Pri | Scenario | What it shows |
|---|---|---|---|
| W-01 | P1 | `npm run measure -- web` in CI | Main web stays ≤ 90 kB gzip; console size reported |
| W-02 | P2 | Lighthouse (mobile, 4G profile) on sign-in, home, a record list at Large volume, the Money page, trial balance, and the console activity screen | LCP, total blocking time, layout shift |
| W-03 | P3 | Long lists in the main app | Whether lists need virtual scrolling (review FE-10) |

## 8. Hypotheses to confirm

These are the failures the review's findings predict. Each test run should confirm or rule them out.

1. **Pool exhaustion.** At more than 3 slow requests in flight, the remaining requests wait on the pool with no timeout (`pg/pg-database.ts:113-124`), so latency climbs sharply well before CPU is busy. Expected in S-08 and the S-03 stress run.
2. **Console session lock.** Parallel requests from one console tab queue up behind `FOR UPDATE` on the session row (`console/operators/security.ts:139-151`). Expected in C-03.
3. **Index build stalls.** Publishing a definition that adds an index blocks `record` writes for every tenant (`pg/stores/owner/managed-indexes.ts:85-94`). Expected in S-10.
4. **Missing indexes at volume.** Refresh-token revoke, membership lookup, journal lookups by source record, and console activity search switch to sequential scans at the Large tier (review DB-27 to DB-33).
5. **Export cost grows with the square of the row count.** The tenant export pages with OFFSET over ctid in one transaction (`pg/tenant-export.ts:96-114`). Expected in S-12.
6. **Retention can't keep up.** Expired rows are created faster than one 5,000-row batch per hour clears them. Expected in the soak.
7. **Office rate limit.** Twenty staff behind one router exceed 300 API calls per minute during normal use. Expected in S-13.

Re-run the affected scenarios after each fix in the review's migration `010_hot_path_indexes.sql` and the pool changes (BE-07), so each change has a measured before and after.

## 9. Tooling and test assets

| Need | Tool | Where |
|---|---|---|
| HTTP load on perf | k6 (JavaScript scenarios, thresholds that match section 3, JSON summary output) | New folder `tests/perf/` with one script per scenario and a shared sign-in helper |
| Local and CI regression | `npm run measure -- bundle` (existing) | Add the read scenarios S-02, S-03 and S-05 to `measure.mjs` so CI catches regressions without a cloud environment |
| Test data | A seeding script built on the same platform calls as `seed()` in `measure.mjs:486-513` (provision tenant, enable modules, open fiscal year, add members), plus bulk record and journal generation for the Medium and Large tiers | `tests/perf/seed/` |
| Database | `pg_stat_statements`, `auto_explain`, review queries V1, V2, V3 and V7, `pg_stat_activity` wait events, `npm run measure -- db` | Run before and after each test |
| App Engine | Cloud Monitoring: latency by path, instance count, memory, CPU; request logs for 429 and 5xx | Dashboard saved for the perf project |
| Front end | Lighthouse CI against the perf web build | CI job, run on demand |

The alternative to k6 is autocannon, which stays inside the Node toolchain but has no built-in multi-stage scenarios or thresholds. k6 is the better fit for ramp, spike and soak profiles.

## 10. Running and reporting

**Where it runs.** The JMeter plans in `tests/perf/jmeter` run from the public deploy repository's `Performance test` workflow (`perf-test.yml`), one workflow for the main app and the console with the profiles `load`, `stress`, `spike`, `soak` and `shared-session`, against `stage` or a `perf` environment, never prod. Its logs are public, so a run keeps only its summary (the per-request table from `check-results.mjs --public`); there is no JMeter dashboard, results file or log to download. For those, run the plan locally. `tests/perf/db/capture.mjs` prints SQL text from `pg_stat_statements`, so it is not part of the workflow: run it from a trusted machine that can reach the database, before and after the run.

**Run procedure, per test:**

1. Deploy the build under test to the perf services. Record the commit and `app.yaml` settings.
2. Reset `pg_stat_statements` and table statistics. Run review queries V1 and V3 for the starting sizes.
3. Warm the instance with 1 minute of baseline traffic (except for spike tests).
4. Run the k6 scenario. Collect the k6 summary, Cloud Monitoring graphs, and database snapshots every 60 seconds (`pg_stat_activity`, locks, connections in use).
5. Afterwards, capture the top 20 statements by total time and by mean time, and `EXPLAIN (ANALYZE, BUFFERS)` for any statement over 500 ms.

**Report for each scenario:** requests per second achieved; p50, p95 and p99 latency; error rate split by 429, 4xx and 5xx; peak RSS and CPU; database connections in use and the longest wait; top queries; pass or fail against section 3; and the bottleneck found. Keep reports in `docs/plans/perf-results/` with the date and commit in the file name.

**Exit criteria for the first round:**

- Every P1 scenario meets its targets at design load.
- The stress breaking point and the first resource to run out are recorded for both services.
- The soak shows no memory or latency drift.
- Each hypothesis in section 8 is confirmed or ruled out, and confirmed ones have an owner and a fix.

## 11. Schedule

Sizes are rough estimates (S under 2 days, M 2 to 5 days, L over 5 days), not measured.

| Phase | Work | Size |
|---|---|---|
| 0. Prerequisites | Run V6; set up the perf database and services; add the perf-only rate-limit override; wire the sandbox services; settle console sign-in for scripts | M |
| 1. Local baseline | Extend `measure.mjs` with S-02, S-03, S-05; write the seeding script for the three data tiers | M |
| 2. Perf baseline and load | k6 scripts for the P1 scenarios; baseline and load runs on both services | M |
| 3. Stress, spike and soak | Stress and spike on both services; one 6-hour soak | M |
| 4. Volume and contention | Large-tier runs; S-10, S-11, S-12, C-03; before-and-after runs for migration 010 and the pool fixes | M |
| 5. Front end and CI | Lighthouse runs; add the measure checks and a weekly perf baseline job to CI | S |

## 12. Risks

| Risk | Mitigation |
|---|---|
| Load on a shared stage and prod cluster slows prod | Prerequisite 1: separate perf database, confirmed with V6 |
| Real payments, emails or password-breach API calls during a test | Prerequisite 3: sandbox only, `BREACHED_PASSWORD_CHECK=off` |
| Rate limits make results meaningless | Prerequisite 2, plus S-13 run with default limits on purpose |
| The perf-only rate-limit override reaches prod | Read it only when the variable is set; check prod `app.yaml` and Secret Manager config in release review |
| Synthetic data hides real query plans | Calibrate tier sizes and field shapes against V1 and V3 from prod; include text in numeric-looking fields to reproduce finding 1 |
| Cloud cost of soak and perf database | Tear down the perf Cloud SQL instance between rounds; keep a snapshot of the seeded data |
| Results from one F1 instance don't predict future scaling | Treat raising `max_instances` or the instance class as a separate test round once the single-instance limits are known |

## 13. Open questions

1. How many organisations and active users are expected in the next 12 months, and how many staff use the app at the same time in a busy office? This sets the design load.
2. Are the proposed targets in section 3 acceptable, or are there agreed SLOs?
3. Is `max_instances: 1` a cost decision that will stay, or can the perf round also test 2 instances?
4. How should load scripts sign in to the console: the sandbox Google stand-in, or seeded sessions?
5. Which Google Cloud region do the services run in, so the load generator can run next to them?
6. Is a separate perf Cloud SQL instance approved, at what tier, and who owns the cost?
