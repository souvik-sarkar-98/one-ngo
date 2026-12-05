# One Console architecture and database review

Date: 2 December 2026. Scope: migrations 001–009, `utilities/access`, `apps/onengo-console`, `apps/onengo`, `packages/*`.

This was a read-only review. Every finding comes from code or schema that was read, and each one cites a path and line. Anything that needs production data to confirm is marked **Assumption** and has a query you can run in section 2.

## Progress (updated 2 December 2026)

Items fixed since the review are marked **Done** or **Partly done** where they appear below. The fixes are not committed or deployed yet. They pass locally: typecheck, unit tests (1308 of 1308), hygiene (69 of 69) and integration tests (1413 of 1413).

| Item | Status | What changed |
|---|---|---|
| Finding 1: shared managed indexes (BE-19 in part) | Done | Migration `011_managed_index_tenant_safety.sql` adds `app_try_numeric`, which returns null for non-numeric text, and the numeric, `lat` and `lng` indexes use it (`pg/query-compiler/index-expressions.ts`). Managed indexes are never unique; the save checks uniqueness under an advisory lock (`runtime/records/save/unique.ts`). Changed indexes get new names, and the old one is dropped only once its replacement is ready. Two-tenant tests are in `tests/integration/platform/indexes.test.ts`. The `record_unique_key` side table was not needed. |
| Finding 2: blocking index builds | Done | Builds are `CREATE INDEX CONCURRENTLY` only, by the owner login, in the deploy step or a hand run of the deploy repository's Managed indexes workflow. Nothing builds on a schedule. The owner function `app_managed_index_ddl` now only drops. Builds wait at most 60 s for a lock and drops 5 s. A failed build logs `index.build_failed`. |
| Finding 3: console MFA (BE-02) | Done | `CONSOLE_OIDC_MFA_AMR` (or `CONSOLE_OIDC_MFA_ACR`) is checked at sign-in and step-up (`console/operators/provider.ts`). In production the console refuses to start without it (`console/settings.ts`). |
| Finding 4: console error handler (BE-01) | Done | Errors are logged with a request id, returned in an `x-request-id` header, and unexpected errors return a generic 500 (`console/http/server.ts`). |
| Finding 6: login limits (DB-37) | Partly done | `access/001` and `access/002` set `CONNECTION LIMIT 10`, `statement_timeout 30s` and `idle_in_transaction_session_timeout 60s`, and verify them. Existing logins still need the commented `ALTER ROLE` block run. `VALID UNTIL` and stage/prod separation (DB-36) are not done, and query V6 has not been run. |
| Finding 8: pools and timeouts (BE-07, BE-09) | Partly done | `connectionTimeoutMillis` defaults to 30 s, every pool has an error handler, and a connection whose rollback fails is discarded (`pg/pg-database.ts`). Export, erasure, retention and migration jobs raise the statement timeout for their own transaction (`pg/long-running.ts`). The session-row `FOR UPDATE` (BE-08) is not changed. |
| FE-01: onboarding draft | Done | The draft is kept in sessionStorage and cleared on logout (`apps/onengo-console/web/src/app/services/onboard-draft.ts`). |
| DB-38: access script text | Partly done | The stale comments are fixed. The two files are not yet generated from one template. |
| Finding 5: short-lived data (DB-03, DB-10 to DB-16) | Done | Migration `012_short_lived_data.sql` grants each serving role the deletes its rules need and adds a few supporting indexes. The main tick (`applyRetention`, as `ngo_main_system`) removes expired passkey challenges, old notifications (unread in-app ones are kept longer), connector deliveries, finished imports, and finished jobs with their items once no import or data migration shows them. The console tick (`applyOperatorRetention`, as `ngo_operator`) removes expired sign-in states, step-ups and sessions. It keeps each operator's latest session and any session or step-up the platform audit or a waiting scheduled change names, and clears provider tokens from ended sessions. It nulls `organisation_onboarding.input` N days after the request ended, and deletes anonymous `security.*` audit rows through the owner function `app_purge_security_events`. The append-only trigger still refuses everything else. Tenant bind keys now record `refreshed_at` (at most hourly while a server runs), and only keys idle for the period (at least 24 hours) are purged. Keys from older servers have none and are kept. A server whose key was purged registers it again and retries. Every period has an environment variable and a default, **pending confirmation** (open question 6). Batches stay bounded, and the financial guard is unchanged. Tests are in `tests/integration/platform/short-lived-data.test.ts`. |
| BE-10: console schedules at zero instances | Done | The console has a protected `/internal/tick`, built like the main app's: GET only with App Engine's cron header, POST with that header or `CONSOLE_TICK_SECRET`, 403 otherwise. It runs due schedules and the console retention. Prod uses a second `cron.yaml` entry (`target: console`, every 30 minutes); stage uses Cloud Scheduler `ngo-console-tick` (deploy repository). The one-minute in-process check stays. Changes are claimed with `skip locked`, so no change runs twice. |
| BE-11: console readiness | Done | The console's `GET /ready` uses `pg/readiness.ts`. |
| BE-04: anonymous audit writes | Partly done | Retention is set (DB-15). Writes are still not rate-limited before they reach the database. |
| DB-32, DB-33: console activity and insight view | Partly done | Migration 012 adds `platform_audit (at desc, id desc)` and a partial `audit_event (tenant_id, at)` index for `action = 'data.exported'`. The activity search still pages by OFFSET (`directory.ts`); keyset paging is not done. |
| Timeouts audit (follows finding 8) | Done | The public receipt image and page no longer hold a transaction open across a file read or a definition read, which could exceed the 60 s idle limit or exhaust the 3-connection pool (`application/actions/receipt-link.ts`; tests in `tests/unit/platform/receipt-link.test.ts`). `linksOf` in `record-store.ts` runs its queries in turn instead of at once, which removes a `pg` deprecation warning. Left alone: definition reads inside open transactions (a wider change), the outbox claim query, and OFFSET paging in exports and report jobs. Lock waits behind long jobs on sequence counters are unverified. |

Not started: findings 7, 9 and 10, and the other DB, BE and FE items not listed above. Queries V1 to V9 have not been run. Migration numbers in section 6 have moved: `010` is the separate onboarding-approval work and `011` is the managed-index fix, so the remaining planned migrations started at `012`. `012` is now the short-lived data work, so the next one is `013`.

**The short version.** The schema basics are solid:

- money is stored as `numeric(14,2)`;
- every timestamp is `timestamptz`;
- there are no `varchar` or `serial` columns;
- tenants are separated by row-level security with a tenant seal;
- record queries go through a whitelist of allowed SQL clauses;
- no SQL injection was found.

The biggest risks are elsewhere:

1. **Shared indexes leak rules across tenants.** The runtime-managed record indexes are shared by every tenant that uses the same record type key. One tenant's index choices can make another tenant's saves fail.
2. **Index builds can block writes.** Building those indexes can fall back to a mode that blocks all writes to `record`, for every tenant.
3. **Console MFA is not enforced.** The operator console says MFA is required, but the code never checks for it.
4. **Console errors are unsafe.** The console's error handler shows raw error messages to the user and logs nothing.
5. **Short-lived data is never purged.** About a dozen tables of sessions, challenges and similar data have no cleanup.
6. **The database login setup is weak.** Stage and prod appear to share a cluster and its group roles, and the logins have no connection limits or timeouts.

**Path shorthand used throughout:**

- Bare migration file names such as `001_core.sql` are in `packages/platform/migrations/`.
- `pg/` means `packages/platform/src/infrastructure/postgres/`.
- `console/` means `apps/onengo-console/server/src/`.
- `main/` means `apps/onengo/server/src/`.
- `access/` means `utilities/access/`.

---

## 1. Executive summary: top 10 findings

Effort scale: S is under 1 day, M is 1–5 days, L is more than 5 days.

| # | Finding | Severity | Effort | Evidence |
|---|---|---|---|---|
| 1 | **Managed indexes are shared across tenants.** The index predicate has no tenant, so (a) a unique index one tenant creates also enforces uniqueness for every other tenant using that type key, and (b) a `::numeric`, `lat` or `lng` cast built for tenant A also runs on tenant B's rows. If B stores text in that field, B's insert or update fails with error 22P02, or A's index build fails. The integration test sets up exactly this case (same key, number in one tenant, text in the other) but never writes a non-numeric value. | Critical. **Done** | M | `pg/query-compiler/index-expressions.ts:24-31,40`; `pg/stores/owner/managed-indexes.ts:16-19`; `packages/platform/src/runtime/definitions/index-manager.ts:33-34`; `tests/integration/platform/indexes.test.ts:46-68` |
| 2 | **Index builds can lock `record` for all tenants.** When `CONCURRENTLY` is not allowed, the build falls back to a plain `CREATE INDEX`. That takes a SHARE lock and blocks every write to `record` until the build finishes. | High. **Done** | M | `008_system_access.sql:26-55`; `managed-indexes.ts:85-94`; `index-manager.ts:170-177` |
| 3 | **Console MFA is not enforced.** `amr` (the login's authentication methods) is only recorded as an "assurance" value. The step-up check needs only a recent login. The error text says "MFA step-up is required", and the bootstrap doc and wireframes both promise MFA. | High. **Done** | S | `console/operators/provider.ts:95-98`; `console/http/server.ts:80,290,305`; `access/create-first-operator.sql:27`; `docs/wireframes/operator-console/index.html:63` |
| 4 | **The console error handler is unsafe.** It returns raw `error.message`, picks 403 or 400 by regex on the message text, never returns 500, and logs nothing. | High. **Done** | S | `console/http/server.ts:136-144` (compare the main app at `main/http/errors.ts`) |
| 5 | **Short-lived data grows without limit.** Nothing purges:<br>• `operator_login_state`, `operator_session` and `operator_step_up` (there is no DELETE grant either);<br>• `passkey_challenge`, `notification` and `tenant_bind_key`;<br>• `job`/`job_item` and `connector_delivery`;<br>• `platform_audit` security events;<br>• the PII in `organisation_onboarding.input`. | High. **Done** | M | `pg/retention.ts:74-86` (the full rule list); `006_operator.sql:50-96,102-122`; `002_identity.sql:240-256,283-293`; `pg/pg-database.ts:196-220` |
| 6 | **Stage and prod logins are risky.** Group roles are cluster-wide, and the only barrier between stage and prod is the CONNECT revoke in `003`. The logins have no `CONNECTION LIMIT`, `statement_timeout`, `idle_in_transaction_session_timeout` or `VALID UNTIL`. | High (**Assumption**: shared cluster). **Partly done**: limits and timeouts | S | `access/003_stage_prod_access_refine.sql:1-12`; `access/001_…_stage.sql`, `access/002_…_prod.sql` |
| 7 | **The system role has broad cross-tenant access.** `ngo_main_system` gets `using (true)` policies on almost every table, plus DELETE on `audit_event`. `ngo_operator` can write to `app_user`, `password_token`, `tenant_auth_*` and `refresh_token`. | High | L | `008_system_access.sql:57-133` (DELETE at 82; operator grants at 101-103) |
| 8 | **Pool and timeout settings are fragile.** Pools allow 3 connections (main) or 2 (console). There is no `connectionTimeoutMillis`, no statement timeout outside the readiness probe, and no `pool.on('error')` handler. On top of that, every console request locks its session row with `FOR UPDATE`. | Medium. **Partly done**: pools and timeouts | S | `pg/pg-database.ts:113-124`; `packages/platform/src/composition/entry.ts:47,151`; `console/operators/security.ts:139-151` |
| 9 | **Indexes are missing on hot paths and retention filters.** The affected columns include:<br>• `refresh_token(user_id)` and `refresh_token(expires_at)`;<br>• `tenant_member(user_id)`;<br>• `transfer(journal_entry_id)` and `journal_entry(source_record_id)`;<br>• `platform_audit(at)`;<br>• `script_run(at)` and `automation_run(done_at)`. | Medium | S | Details in section 2 |
| 10 | **Tenant export is incomplete and slow.** It skips five tenant tables. It pages with OFFSET over ctid inside one REPEATABLE READ transaction, which is O(n²) and holds back vacuum until the export ends. | Medium | M | `pg/tenant-export.ts:6-59,96-114` |

---

## 2. Database

### 2a. Unused, duplicate and write-only objects

| ID | Sev | Evidence | Impact | Recommendation |
|---|---|---|---|---|
| DB-01 | Low | `record_link` (`001_core.sql:364-370`) is never read or written by application code. Its only references are `pg/tenant-export.ts:19`, `008:88` and `tests/integration/platform/kysely.test.ts:64`. | Dead schema that still costs grants and RLS upkeep. | Drop if it isn't on the roadmap (open question 1). |
| DB-02 | Low | `script_run` (`001:471-484`) is write-only. Its only writer is `pg/stores/record-store.ts:433`, the only other code that touches it is the retention delete, and it has no index on `at`. | Storage spent on forensic data nobody reads. | Keep it and add an `(at)` index, or drop it if no one uses it for forensics. |
| DB-03 | Low. **Done** | The `passkey_challenge_expiry` index is never used. Lookups are by id only (`pg/stores/passkey-store.ts:52-66`) and nothing deletes rows. | The table and index grow forever. | Keep the index and add a purge rule that uses it. |
| DB-04 | Low | `operator_step_up.nonce_hash` holds `digest(opaque())`, a hash of a random value that is never compared (`console/operators/security.ts:193-195`). It also sits inside a unique constraint (`006:88,94`), which makes that constraint meaningless. | Junk column and junk constraint. | Drop the column and replace the constraint with `(session_id, action, target)`, or remove it. |
| DB-05 | Low | `operator_login_state.nonce_hash`, `next_path` and `issuer` (`006:53-55`) are only ever inserted. The login flow reads `verifier_ciphertext`, which already holds the same data. | Duplicate data kept in clear text. | Drop the clear-text copies. |
| DB-06 | Info | These columns are written and never read: `refresh_token.replaced_by` (`pg/stores/owner/session.ts:100`), `operator_session.rotated_at`, `payment_intent.confirmed_by` (`payment-store.ts:228`), `connector.archived_by` (`connector-store.ts:160`), `user_identity.email_at_link` (`system-identity.ts:67`). | Probably intended as an audit trail. | Keep, but document them as forensic-only. |
| DB-07 | Medium | `fiscal_period.reopen_reason` (`003:27`) is overwritten on every reopen (`ledger-store.ts:44`). | Reopen history for a financial period is lost. | Record reopens in `audit_event` or a `fiscal_period_event` table. |
| DB-08 | Low | `receipt_issuer.signatory_file_id` duplicates position 0 of `receipt_signatory_file`, as the migration itself notes (`005:100`). | The two copies can drift apart. | Merge: read from the child table, then drop the column. |
| DB-09 | Medium | `published_report` is missing from the system role's SELECT list, while `published_report_signatory` is on it (`008:85-94`). The tenant export also skips both (`tenant-export.ts:6-59`). | Grants are inconsistent and exports are incomplete. | Confirm whether this is intended (open question 2). |

**Table-usage scan.** Counts of typed reads, typed writes and raw SQL across all source:

- **`passkey_challenge`** is only ever inserted and read back by id, and nothing deletes it (DB-03, DB-11).
- **`payment_event`** is only written. It works as a duplicate-check log for payment webhooks (`payment-store.ts:203`), so keep it but add a retention period.
- **`oidc_login` and `connector_oauth_state`** show no reads only because they are consumed in the same statement that updates or deletes them. They are not write-only.
- **`transfer`** has no typed reads, but it is read through a raw SQL join (`money-account-store.ts:189`), which is why DB-30 asks for an index.
- **The operator-console and 009 tables** (`operator_*`, `organisation_close_request`, `operator_invitation`, `organisation_note`, `organisation_tag`, `organisation_schedule`) are reached only through raw SQL (see BE-13).

### 2b. Short-lived data and cleanup

Retention currently covers 11 tables (`pg/retention.ts:74-86`). Each rule deletes one 5,000-row batch per tick (`retention.ts:91-98`), and the tick is hourly (`apps/onengo/server/cron.yaml`). That caps each table at about 120,000 rows per day. The audit archive runs only when `auditDays` is set (`retention.ts:100-125`).

| ID | Sev | Table(s) | Evidence | Gap |
|---|---|---|---|---|
| DB-10 | High. **Done** | `operator_login_state`, `operator_session`, `operator_step_up` | `006:50-96`; no rule, and no DELETE grant in `008` | Grows forever; holds encrypted provider tokens |
| DB-11 | Medium. **Done** | `passkey_challenge` | `002:283-293` | No purge |
| DB-12 | Medium. **Done** | `notification` (has an `html` column) | `002:240-256` | No purge; it is also the widest row (full HTML) |
| DB-13 | Medium. **Done** | `tenant_bind_key` | `001:128-131`; rows removed only on graceful close (`pg-database.ts:196-201,211-220`) | Crashes and scale-downs leave rows behind |
| DB-14 | Medium. **Done** | `job`, `job_item`, `connector_delivery`, `record_import` | `001:548-600,617-648` | No purge |
| DB-15 | Medium. **Done** | `platform_audit` security events (written for unauthenticated traffic) | `console/http/server.ts:119-126,157-160`; append-only (`006:125-147`) | Anonymous traffic can fill it; the wireframes say retention "needs agreeing" (`index.html:97`) |
| DB-16 | Medium (PII). **Done** | `organisation_onboarding.input` | `006:102-122` | Admin contact data kept forever |
| DB-17 | Medium | Retention filters with no index: `refresh_token.expires_at`, `script_run.at`, `automation_run.done_at`, failed `outbox_event` rows, and the expiry columns of `email_code`, `password_token` and `oidc_login` | `002:69-94,103-150`; `001:451-513` | Each 5,000-row batch does a sequential scan |
| DB-18 | Medium | `pg/infrastructure/audit/audit-archive.ts:24` opens archive files with flag `wx` | — | After a crash, the retry fails with EEXIST and the archive stays stuck |

**Suggested cleanup strategy:**

- **Schedule.** Keep the hourly tick, but loop each rule until a batch returns fewer than 5,000 rows or a 30–60 second time budget runs out.
- **Batching and locks.** Keep deletes on ctid or primary key batches. Before each batch, set `SET LOCAL lock_timeout = '2s'` and `statement_timeout = '30s'`.
- **Indexes.** Give every retention filter a supporting index (see migration 010 below).
- **Append-only tables.** For `audit_event` and `platform_audit`, plan monthly partitions so you can detach and drop old months instead of running DELETE (section 2e).

### 2c. Storage efficiency

| ID | Sev | Evidence | Notes |
|---|---|---|---|
| DB-19 | Info (good) | Money is `numeric(14,2)`. All timestamps are `timestamptz`; a scan of 001–007 found no `timestamp without time zone`, `varchar` or `serial`. `record.data` is jsonb compressed with lz4, and `audit_event` uses a bigint identity key. | Keep these conventions. |
| DB-20 | Low | High-churn tables use random v4 `uuid` primary keys (`gen_random_uuid()`): `outbox_event`, `refresh_token`, `notification`, `connector_delivery`, `job_item`. | Random inserts spread across the B-tree, causing page splits and bloat. Each key also costs 16 bytes against 8 for a bigint, in the heap and in every index. Consider time-ordered uuidv7 for new tables. |
| DB-21 | Low | `record.search_text` is a copy of values in `data`, used by the trigram index `record_search` (`001:359`). | That payload is stored twice, plus the trigram index on top. Check the actual size with `pg_stats.avg_width` (query V3). |
| DB-22 | Low | Actor columns (`created_by`, `updated_by`, `actor_id`) are free text with no foreign key, throughout 001–006. | No integrity, and wider than a uuid. They mix user ids and values like `api:name`. |

No row-size numbers are given here; any figure without table statistics would be a guess. Query V3 returns real bytes per row and per-column average widths.

### 2d. Normalization and integrity

| ID | Sev | Evidence | Recommendation |
|---|---|---|---|
| DB-23 | Medium | Child tables carry their own `tenant_id` but have only single-column foreign keys to their parents, for example `journal_line` to `journal_entry` (`003:49-61`), approval decisions and receipts. Foreign-key checks bypass row-level security, so a runtime insert could point at another tenant's parent id. | Add `unique (tenant_id, id)` on parent tables, then composite foreign keys `(tenant_id, parent_id)`. |
| DB-24 | Medium | `fiscal_period` has `check (ends_on >= starts_on)` but nothing stops overlapping periods (`003:20-31`). | Add `exclude using gist (tenant_id with =, daterange(starts_on, ends_on, '[]') with &&)`. This needs the `btree_gist` extension; check for existing overlaps first with query V8. |
| DB-25 | Low | `operator_session.provider_tokens_ciphertext` is nullable (`006:73`), but the code always writes it (`security.ts:102-105`) and reads it without a null check (`security.ts:143`). | Add `NOT NULL`, via a `NOT VALID` check constraint first. |
| DB-26 | Low | `payment_intent.currency` has no format check. Counters such as `job.progress`, `attempts` and `record_import.row_count` have no `>= 0` checks. | Add CHECK constraints. |

### 2e. Scale: missing indexes, query plans, partitioning

| ID | Sev | Query or path | Evidence | Index or fix |
|---|---|---|---|---|
| DB-27 | Medium | Revoking a user's refresh tokens: `where user_id = ? and revoked_at is null` | `pg/stores/owner/session.ts:139-154`, `sign-in.ts:130`; existing indexes in `002:69-94` | `(user_id) where revoked_at is null` |
| DB-28 | Medium | Looking up a user's memberships by `user_id` | `account.ts:44-48`; the primary key is `(tenant_id, user_id)` (`002:34-43`) | `tenant_member(user_id)` |
| DB-29 | Medium | Reading journal entries by `source_record_id` | `record-store.ts:208`; the only index is partial, `source_rule is not null` (`003:33-46`) | `(tenant_id, source_record_id)` |
| DB-30 | Low | Joining transfers to journal entries | `money-account-store.ts:189`; `003:290-302` | `transfer(journal_entry_id)` |
| DB-31 | Low | Foreign keys with no supporting index | `role_assignment(tenant_id, role_key)` (`002:45-63`); `record_import(job_id)` and `(file_id)` (`001:583-600`) | Add the indexes |
| DB-32 | Medium | Console activity search: catch-all `($n is null or …)` filters plus `ilike '%q%'`, ordered by `at desc`, paged with OFFSET | `console/operators/directory.ts:192-224`; no `(at)` index (`006:125-147`) | `platform_audit(at desc)`; switch to keyset paging; add a trigram index only if needed |
| DB-33 | Medium | The `operator_tenant_insight` view runs correlated subqueries for every tenant, including `action = 'data.exported'` | `009_console_extensions.sql:106-115` | Partial index on `audit_event(tenant_id, at) where action = 'data.exported'` |
| DB-34 | Low | Outbox claim uses `pending OR expired-processing`; only the pending branch has an index | `pg/stores/outbox-store.ts:21-47`; `001:451-466` | Partial index on the processing branch, or split into two queries with UNION ALL |
| DB-35 | Medium | Erasure scans whole-tenant tables with `strpos(payload::text, …)` | `005:286-394` | Acceptable for occasional jobs. Run them off-peak with `statement_timeout`, and add a `subject_ids` array column with a GIN index if they get slow. |

**Partitioning candidates** (**Assumption**: volumes unknown; check with query V1):

- `audit_event` and `platform_audit`: monthly range partitions on `at`, so old months can be detached instead of deleted;
- `notification` and `connector_delivery`, if they grow large;
- `record`: do **not** partition by tenant yet. The managed indexes are created on `record` itself, so partitioning would multiply them.

### 2f. Access model

| ID | Sev | Evidence | Recommendation |
|---|---|---|---|
| DB-36 | High (**Assumption**) | One file, `access/003_stage_prod_access_refine.sql:1-12`, revokes PUBLIC CONNECT on both `onengo_prod` and `onengo_stage`, which suggests one shared cluster. Group roles are cluster-wide, so if 003 is not applied, a stage login could connect to prod with the same privileges. | Use separate clusters, or separate group roles per environment. At minimum, check with query V6. |
| DB-37 | Medium. **Done** in the access scripts; existing logins need the commented `ALTER ROLE` block (`VALID UNTIL` not set) | Logins have no `CONNECTION LIMIT`, `VALID UNTIL` or role-level `statement_timeout` / `idle_in_transaction_session_timeout` (`access/001`, `access/002`). | `ALTER ROLE … SET statement_timeout = '30s'`, `idle_in_transaction_session_timeout = '60s'`, and a `CONNECTION LIMIT` matched to pool size times instances. |
| DB-38 | Low. **Partly done**: stale text fixed, no template yet | The stage and prod files are identical except for login names. They contain stale text: "Migrations 001 to 007" (line 27), a stage header that says "prod", and a login name at line 20 that doesn't match line 135. | Generate both files from one template. |
| DB-39 | Medium. **Partly done**: MFA is now enforced, so the claim holds; the grants are unchanged | `access/create-first-operator.sql` grants all nine actions (lines 99-102), runs as the owner, and claims MFA (line 27). | Grant only `operators`. Fix the MFA claim (finding 3). |
| DB-40 | High | `ngo_main_system`: cross-tenant `using (true)` policies plus DELETE on `audit_event`, `script_run` and `automation_run` (`008:57-133`, line 82). `ngo_operator`: writes to identity tables (`008:101-103`). Row-level security is not FORCEd, so owners bypass it (`001:798-811`). | Split out a `ngo_main_retention` role for the deletes. Narrow the system policies to the tables the scheduler actually touches. Consider `FORCE ROW LEVEL SECURITY` on tenant tables. |

### Verification queries

Replace `:schema` with your schema name. The `pg_stat_*` views are only meaningful after a full traffic cycle, so check `pg_stat_database.stats_reset` first.

```sql
-- V1: table activity, growth and dead rows (DB-01, DB-02, DB-10..16, partitioning)
select relname, n_live_tup, n_dead_tup, seq_scan, idx_scan, n_tup_ins, n_tup_upd, n_tup_del, last_autovacuum
from pg_stat_user_tables where schemaname = :'schema' order by n_live_tup desc;

-- V2: indexes never scanned (DB-03, and validates the indexes added later)
select s.relname, s.indexrelname, s.idx_scan, pg_size_pretty(pg_relation_size(s.indexrelid)) size
from pg_stat_user_indexes s join pg_index i on i.indexrelid = s.indexrelid
where s.schemaname = :'schema' and s.idx_scan = 0 and not i.indisunique
order by pg_relation_size(s.indexrelid) desc;

-- V3: real row sizes (DB-12, DB-20, DB-21)
select c.relname, pg_size_pretty(pg_total_relation_size(c.oid)) total, pg_size_pretty(pg_relation_size(c.oid)) heap,
       c.reltuples::bigint est_rows, (pg_relation_size(c.oid) / nullif(c.reltuples, 0))::int bytes_per_row
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = :'schema' and c.relkind in ('r','p') order by pg_total_relation_size(c.oid) desc;
select attname, avg_width, null_frac from pg_stats where schemaname = :'schema' and tablename = 'record';

-- V4: foreign keys whose first column is not the first column of any index (approximate; DB-27..31)
select c.conrelid::regclass tbl, c.conname, pg_get_constraintdef(c.oid)
from pg_constraint c
where c.contype = 'f' and c.connamespace = :'schema'::regnamespace
  and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1]);

-- V5: managed-index exposure: record types shared by more than one tenant (finding 1)
select mi.name, mi.type_key, mi.field, mi.cast_as, count(distinct r.tenant_id) tenants
from managed_index mi join record r on r.type_key = mi.type_key and r.deleted_at is null
group by 1,2,3,4 having count(distinct r.tenant_id) > 1;
-- ...and rows that would break a numeric cast (substitute the type key and field):
select tenant_id, count(*) from record
where type_key = 'gadget' and deleted_at is null and data->>'size' is not null
  and data->>'size' !~ '^\s*[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?\s*$'
group by 1;

-- V6: stage/prod separation and login limits (DB-36, DB-37)
select r.rolname, r.rolcanlogin, r.rolconnlimit, r.rolvaliduntil, array_agg(m.rolname) member_of
from pg_roles r left join pg_auth_members am on am.member = r.oid left join pg_roles m on m.oid = am.roleid
where r.rolname like 'ngo\_%' group by 1,2,3,4 order by 1;
select datname, datacl from pg_database where datname in ('onengo_prod','onengo_stage');
select r.rolname, has_database_privilege(r.rolname, 'onengo_prod', 'CONNECT') can_connect_prod
from pg_roles r where r.rolname like '%stage%login';
select * from pg_db_role_setting;

-- V7: watch locks during a managed index build (finding 2)
select pid, mode, granted, query_start, left(query, 80) from pg_locks l join pg_stat_activity a using (pid)
where l.relation = 'record'::regclass;
select * from pg_stat_progress_create_index;

-- V8: overlapping fiscal periods (run before adding the DB-24 constraint)
select a.tenant_id, a.key, b.key from fiscal_period a join fiscal_period b
  on a.tenant_id = b.tenant_id and a.id < b.id
 and daterange(a.starts_on, a.ends_on, '[]') && daterange(b.starts_on, b.ends_on, '[]');

-- V9: backlog of rows with no purge (DB-10..16)
select 'operator_session' t, count(*) from operator_session where expires_at < now()
union all select 'passkey_challenge', count(*) from passkey_challenge
union all select 'tenant_bind_key', count(*) from tenant_bind_key
union all select 'notification', count(*) from notification
union all select 'platform_audit', count(*) from platform_audit;
```

For query plans, run `EXPLAIN (ANALYZE, BUFFERS)` on: the activity list (`directory.ts:192-224`) with and without a search term; `select * from operator_tenant_insight`; and the refresh-token revoke in `session.ts:139-154`.

---

## 3. Backend

| ID | Sev | Evidence | Impact | Recommendation |
|---|---|---|---|---|
| BE-01 | High. **Done** | `console/http/server.ts:136-144` | Raw error messages reach users, there is no 500 status, and nothing is logged | Reuse the main handler (`main/http/errors.ts`): log with a request id, return a generic 500 |
| BE-02 | High. **Done** | `console/operators/provider.ts:95-98`; `server.ts:80` | Operators can do privileged actions with single-factor logins | Require an MFA value in `amr` (or the IdP's equivalent `acr`) at login and at step-up |
| BE-03 | Medium | `server.ts:47-51,86-117` | Rate limiting covers only sign-in and is in memory; that works only because `max_instances: 1` | Rate-limit all `/op/*` routes, and use the database-backed limiter (`pg/stores/rate-limit-store.ts`) if the console scales out |
| BE-04 | Medium. **Partly done**: retention set (DB-15); writes not yet rate-limited | `server.ts:119-126,157-160` | Anonymous requests write to `platform_audit`; the deduplication map is simply cleared at 5,000 entries | Rate-limit these writes before they reach the database; set a retention period (DB-15) |
| BE-05 | Medium | `server.ts:540-565` | A batch sign-in change can be half-applied if one step fails | Run the batch in one transaction |
| BE-06 | Medium | `console/operators/approvals.ts:62-70` (count-based threshold), `:80-87` (GET does an UPDATE) | The two-person close rule depends on how many operators hold `close`, and is checked only in the HTTP layer. With one holder, a single operator can close an organisation (the wireframes list this as an open point, `index.html:93`). | Move the rule into the domain layer and make it explicit policy. Move the expiry update to the scheduler. |
| BE-07 | Medium. **Done** | `pg/pg-database.ts:113-124`; `entry.ts:47,151` | Pools max out at 3 and 2. With no connect timeout, requests hang. Without `pool.on('error')`, node-postgres's documented behaviour is that an idle-client error crashes the process. | Set `connectionTimeoutMillis`, a role-level or per-connection `statement_timeout`, and a pool error handler |
| BE-08 | Medium | `console/operators/security.ts:139-151` | Every request locks its session row with `FOR UPDATE`, so parallel requests from one tab queue up on a 2-connection pool | Lock only when the session is being rotated |
| BE-09 | Low. **Done** | `pg-database.ts:240-250` | If rollback itself throws, the client goes back to the pool without the error, and the original error may be masked | Release with the error; keep the original error |
| BE-10 | Medium. **Done** | `console/main.ts:68-71`; console `app.yaml` (`min_instances: 0`) | `setInterval` schedules don't run while the instance is scaled to zero | Add a console `cron.yaml` that calls a protected tick route, as the main app does (`main/plugins/internal.ts`) |
| BE-11 | Low. **Done** | `server.ts:146` | Console `/health` does not check the database | Reuse `pg/readiness.ts` for a `/ready` route |
| BE-12 | Medium | Console routes check input by hand; `main/plugins/admin.ts:97-99` has no body schema for theme and layout | Weak input validation | Use Fastify JSON schemas with the strict Ajv setup from `main/validation.ts` |
| BE-13 | Medium | About 1,400 lines of raw SQL in the console app layer (`console/operators/directory.ts`, `approvals.ts`, `security.ts`), although `db-types.ts` already covers those tables | Two data-access styles; refactors are untyped | Move into typed Kysely stores under platform's `operator` entry point |
| BE-14 | Medium | `pg/tenant-export.ts:6-59,96-114` | Exports miss tables; slow O(n²) paging; vacuum held back | Add the missing tables; page by primary key |
| BE-15 | Medium | `audit-archive.ts:24` | Archive gets stuck after a crash | Write to a temp file and rename, or treat an existing complete file as done |
| BE-16 | Low | `server.ts:194` | The refusal redirect puts issuer and subject in the URL, which ends up in logs and browser history | Use a short-lived opaque reference instead |
| BE-17 | Low | `entry.ts:106-117` | `getCaFromEnv` reads `process.env` instead of its `env` parameter and uses `console.log` | Pass `env` through and use the logger |
| BE-18 | Info (good) | SQL is parameterised; keys are checked by regex (`index-expressions.ts:12-17`); clauses are whitelisted (`004:14-68`); console-interpolated fragments are constants (`directory.ts:139-150`); `demand()` permission checks are used throughout services | No SQL injection found | Keep the raw-SQL baseline test |
| BE-19 | Medium. **Partly done**: tests added for findings 1, 3 and 4 and for operator-table retention | Test counts: console server has 8 unit tests and 1 integration file; console web has 3 tests; no test writes conflicting values across tenants for managed indexes (`indexes.test.ts:58-68`) | The highest-risk paths are the least tested | Add tests for findings 1, 3 and 4 and for retention of the operator tables |

---

## 4. Frontend

Both apps run zoneless with signals. Routes are lazy-loaded, and lists use `@for`. `OnPush` is used nowhere, which matters less with signals than it would with zones.

| ID | Sev | Evidence | Impact | Recommendation |
|---|---|---|---|---|
| FE-01 | Medium. **Done** | `apps/onengo-console/web/src/app/organisations/onboard.screen.ts:276,286`; logout at `services/operator-api.ts:50` does not clear storage | Onboarding draft PII (admin email, phone, address) stays in localStorage after logout | Use sessionStorage, and clear it on logout |
| FE-02 | Medium (WCAG 2.1.1) | `apps/onengo-console/web/src/app/activity/activity.screen.ts:60,73` | Activity rows are `<tr (click)>` with no tabindex or key handler, so keyboard users can't open the detail drawer | Put a button or link in the row (compare `builder/roles/roles.screen.ts:40`, which does this correctly) |
| FE-03 | Low | `apps/onengo/web/src/app/builder/editors/page/page-editor.ts:67` | A clickable `div` with no role visible on the matched line; this needs a manual check | Same fix as FE-02 |
| FE-04 | Low | `apps/onengo/web/src/app/ui/breadcrumb.ts` has no importers and nearly duplicates the web-kit version; `ui/labels.ts` and `viewport.ts` only re-export web-kit | Dead code | Delete; import from web-kit directly |
| FE-05 | Medium | Two HTTP clients: `operator-api.ts` (fetch, CSRF, its own error shape) and `apps/onengo/web/src/app/services/api.ts` (token in memory, refresh via cookie) | Error handling and retries are implemented twice | Put a shared `HttpCore` in web-kit with pluggable auth (CSRF cookie or bearer token plus refresh) |
| FE-06 | Low | Very large files: `migration.screen.ts` (1,162 lines), `migration-store.ts` (1,005), `memory-gateway.ts` (1,280) | Hard to review | Split by step or sub-feature |
| FE-07 | Low | Console `app.ts:13` says "NGOOne"; the main app default is "OneNGO" | Inconsistent branding (the wireframes also say NGOOne) | Product decision (open question 5) |
| FE-08 | Info (good) | `bypassSecurityTrustHtml` is used only in `sandbox=""` iframes (`template-preview.ts:50-63,108-110`; `report.screen.ts:48,56`); innerHTML goes through sanitisers (`html-editor.ts:98-183`, `rich-text-field.ts:228-238`); the main app keeps its access token in memory; console routes are gated by `operatorGuard(action)` | — | Keep |
| FE-09 | Low | aria-label counts: 196 in main, 23 in console. A scan for images without alt text found only matches in TypeScript services, likely false positives. | Accessibility coverage unknown | Add axe-core checks to the e2e suite (`tests/e2e`) |
| FE-10 | Info | Bundle budgets: console 300/400 kB, main 400/600 kB. No CDK virtual scrolling; console lists are capped at 200 per page by the server. | — | Measure with `ng build --stats-json`; add virtual scrolling only if long main-app lists show jank |

**Comparison with the wireframes.** The console implements the screens in `docs/wireframes/operator-console`, including role templates (`operators.screen.ts:5,36`) and the last-administrator guard (`console/operators/directory.ts:41,296`). The wireframe says operators sign in with MFA (`index.html:63`), but the code doesn't enforce it (finding 3).

**The other two apps:**

- `apps/onengo-guide` is the in-app user-guide SPA (routes `:section/:chapter`). It imports web-kit in 2 places, so web-kit API changes affect it.
- `apps/service-sandbox` contains local, test-only stand-ins for Razorpay, Cashfree, Google sign-in, GCS, email and the pwned-passwords API. Keep it out of production deploys.

---

## 5. Shared-code map

| Item | Lives today | Target | Migration risk |
|---|---|---|---|
| `required()` env helper, Fastify bootstrap, security headers, trustProxy | Both `server.ts` and both `bootstrap.ts` (2 lines differ) | `packages/kernel/http` | Low. The CSP strings differ, so pass them as config. |
| Error handler (logging, request id, 500) | `main/http/errors.ts` vs `console/http/server.ts:136-144` | `kernel/http` | Low. Fixes BE-01. |
| `/health` and `/ready` | `main/plugins/internal.ts`, console `server.ts:146` | `kernel/http` plus `pg/readiness.ts` | Low |
| Body validation (strict Ajv) | `main/validation.ts` only | `kernel/http` | Medium. Console routes need schemas written. |
| Rate limiting | `MemoryRateLimiter` and `clientAddressKey` (already in kernel); DB limiter in platform | Already shared | Low |
| Pool wrapper | `pg/pg-database.ts` and a duplicate in `kernel/src/db/index.ts:32-78` | Keep the platform one; delete the kernel copy | Low. Check importers first. |
| Operator data access | Raw SQL in `console/operators/*` | Platform `operator` entry point (typed stores) | Medium. The audit-write paths need careful tests. |
| Web HTTP client | `operator-api.ts`, `services/api.ts` | `packages/web-kit` (`HttpCore`) | Medium. Two auth models to support. |
| Breadcrumb, labels, viewport | Main `ui/*` shims | web-kit (already there) | Low |

**Proposed web-kit boundary:** layout, design-system components, accessibility helpers, `safeNext`, and the HTTP core belong in web-kit. Domain screens and stores stay in the apps.

---

## 6. DB cleanup plan

### Keep, merge or drop

| Decision | Tables or columns |
|---|---|
| **Keep, unchanged** | `tenant`, `record`, ledger and money tables (003), receipts, organisation and privacy tables (005), `bank_*` (007), the 009 tables, `tenant_seal_key`, `schema_compatibility`, `kysely_migration` |
| **Keep, add retention** | `operator_login_state`, `operator_session`, `operator_step_up`, `passkey_challenge`, `notification`, `tenant_bind_key`, `job`/`job_item`, `connector_delivery`, `record_import`, `payment_event`, `platform_audit` (security events), `organisation_onboarding.input` (null it out after N days) |
| **Keep, add indexes** | Everything listed in DB-17 and DB-27 to DB-34 |
| **Merge** | `receipt_issuer.signatory_file_id` into `receipt_signatory_file` (DB-08) |
| **Drop (after confirmation)** | `record_link` (DB-01); `operator_step_up.nonce_hash` and its unique constraint (DB-04); `operator_login_state.nonce_hash`, `next_path`, `issuer` (DB-05); `script_run` only if nobody needs it for forensics (DB-02) |

### Migration sequence

Two constraints shape this sequence. Migrations are forward-only with no down files, and the Kysely migrator runs each file in one transaction. That means `CREATE INDEX CONCURRENTLY` cannot run inside a migration. The plan is to build each index concurrently from an ops script first, then let the migration's `create index if not exists` record it as a no-op. Each migration also needs `SCHEMA_LEVEL` and `SERVER_SCHEMA_MINIMUMS` raised.

| Migration | Contents | Rollback |
|---|---|---|
| `010_hot_path_indexes.sql` | The indexes from DB-17 and DB-27 to DB-34, pre-built concurrently | `drop index concurrently if exists …` from an ops script. Reads only get slower; no data is lost. |
| `011_retention_grants.sql` (**Done** as `012_short_lived_data.sql`: DELETE grants for the system and operator roles, plus owner functions for the bind-key and security-event purges) | A new `ngo_main_retention` role, or DELETE grants for the system/operator roles, on the DB-10 to DB-16 tables. The new purge rules go in `retention.ts` (code). | `revoke delete …`. The code rules are behind config and can be turned off. |
| `012_integrity_not_valid.sql` | Check constraints added as `NOT VALID` (DB-25, DB-26); `unique (tenant_id, id)` on parent tables, built concurrently beforehand | `alter table … drop constraint …` |
| `013_integrity_validate.sql` | `VALIDATE CONSTRAINT`; composite tenant foreign keys (DB-23); the fiscal-period exclusion constraint (DB-24, after query V8 returns no rows) | Drop the constraints. Validation only takes a SHARE UPDATE EXCLUSIVE lock. |
| `014_managed_index_fix.sql` (**Done** as `011_managed_index_tenant_safety.sql`: the safe cast and non-unique indexes, with uniqueness checked by the save under an advisory lock instead of a side table) | An immutable safe-cast function such as `app_try_numeric(text)`, used by numeric, lat and lng indexes. Uniqueness moves to a side table `record_unique_key(tenant_id, type_key, field, value_hash)` with that as the primary key. Then rebuild `rx_*` indexes (code change in `index-expressions.ts`). | Keep the old `rx_*` names until the new ones are `ready`. Rollback means switching the code flag back. |
| `015_drop_vestigial.sql` | The DB-01, DB-04 and DB-05 drops; the DB-08 merge (after the code reads the child table) | Take `pg_dump -t` of each affected table first. Rollback recreates them from the 001 and 006 definitions and restores the dump. |
| `016_partition_audit.sql` (60–90 days) | New monthly-partitioned `audit_event` and `platform_audit`, copied in batches, then swapped by rename, with the append-only triggers recreated | Keep the old tables renamed `*_legacy` until verified; rename them back to roll back |

---

## 7. Quick wins and roadmap

### Quick wins (under a day each)

1. **Done.** Use the main app's error handler in the console (BE-01).
2. **Done.** Enforce MFA via `amr`/`acr` in `provider.ts` and at sign-in (BE-02), once the IdP's claim values are known (open question 3).
3. Build the hot-path indexes concurrently (migration 010).
4. **Done.** Set role-level `statement_timeout`, idle-in-transaction timeouts and `CONNECTION LIMIT` (DB-37); add `connectionTimeoutMillis` and `pool.on('error')` (BE-07).
5. **Done.** Clear the onboarding draft on logout, or move it to sessionStorage (FE-01).
6. Make activity rows keyboard-accessible (FE-02).
7. Delete the dead breadcrumb and shims (FE-04).
8. **Done.** Fix the stale comments in the access scripts and the MFA claim (DB-38, DB-39).
9. Run queries V1, V5, V6 and V9 in stage and prod to confirm the assumptions.

### 30 days

- **Done.** Fix managed-index isolation (migration 014 and the code change), with a two-tenant integration test.
- **Done.** Stop the blocking index fallback: build from an owner job that can use `CONCURRENTLY`, with `lock_timeout`. The owner builds in the deploy step and in hand runs of the deploy repository's Managed indexes workflow.
- **Done.** Add retention for the operator tables, challenges, notifications and bind keys (migration 012 and code).
- **Done.** Add a console cron and readiness route (BE-10, BE-11).

### 60 days

- Integrity constraints (migrations 012 and 013).
- Complete the tenant export and switch it to primary-key paging (BE-14).
- Fix the archive crash-retry bug (BE-15).
- Move console SQL into typed platform stores (BE-13).
- Add route schemas (BE-12).
- Narrow `ngo_main_system` and split out the retention role (DB-40).

### 90 days

- Partition the audit tables (migration 016).
- Separate stage and prod clusters or roles (DB-36).
- Move the shared kernel HTTP code and the web-kit `HttpCore` into packages (section 5).
- Add axe-core to e2e.
- Split the large frontend files.

---

## 8. Open questions and assumptions

1. Is `record_link` planned for a future feature, or can it be dropped? Is `script_run` used for forensics?
2. Are `published_report` (and its signatories) intentionally left out of the system SELECT grants and the tenant export (DB-09)?
3. Which `amr`/`acr` values does the console IdP send for MFA? The enforcement rule depends on them. **Answered:** Auth0 sends `amr` `mfa`. Set `CONSOLE_OIDC_MFA_AMR=mfa`, and set the tenant's MFA policy to "Always".
4. **Assumption:** stage and prod share one PostgreSQL cluster (DB-36). Query V6 confirms it.
5. Is the console brand "NGOOne" or "OneNGO" (FE-07)?
6. What retention periods should apply to security events, operator sessions, notifications and onboarding input? Each now has a configurable default, pending this answer (`RETENTION_DEFAULTS` and `OPERATOR_RETENTION_DEFAULTS` in `pg/retention.ts`; the environment names are in `.env.example`). Legal advice is pending on the 8-year default for financial tables (`retention.ts:43-59`).
7. **Assumption:** table volumes and query frequencies. No production statistics were available, so the partitioning and index priorities should be re-ranked once V1 and V2 results are in.
8. Should the two-person close rule hold even when only one operator holds `close` (BE-06; wireframe `index.html:93`)?
