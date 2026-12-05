# One Console security test plan

Date: 2 December 2026. Scope: the main app (`apps/onengo`, App Engine service `default`), the operator console (`apps/onengo-console`, service `console`), the shared packages (`packages/*`), the PostgreSQL roles and policies (`packages/platform/migrations`, `utilities/access`), and the build and release pipeline (`.github`).

This plan builds on `docs/plans/architecture-review-2026-12.md` ("the review") and sits alongside `docs/plans/performance-test-plan-2026-12.md`. Facts about the system come from code and config, with a path cited. Line numbers are taken from the working tree on 2 December 2026, which includes uncommitted console and platform changes, so they may move. Anything that needs a running environment to confirm is written as a test with an expected result; nothing here has been exploited yet.

**The short version.**

- The foundations are good and already partly tested: sealed row-level security, a bound-parameter query compiler, a QuickJS script sandbox, scrypt passwords, rotating refresh tokens that end the whole session if one is reused, a strict CSP, and an SSRF-guarded connector HTTP client. There are 30+ security-focused test files (section 3).
- **The biggest gap is in the pipeline, not the code.** CI runs `npm run ci --skip-integration-tests` (`.github/workflows/ci.yml:92`; `utilities/ci.mjs:21-23,48-49`), so every row-level security, tenancy, console and `security/s4-*` integration test is skipped on every pull request and release, even though the workflow comment says it runs them. Fixing that is the first deliverable of this plan (SEC-N01).
- The highest-risk things to test by hand:
  1. Cross-tenant effects of shared managed indexes (review finding 1).
  2. Server-side request forgery (SSRF) through an organisation's own OIDC issuer and through the S3 storage endpoint. Both skip the private-address filter that connectors use.
  3. Login CSRF on the console, because the OIDC `state` is not bound to the browser.
  4. Console MFA, which is now enforced only when `CONSOLE_OIDC_MFA_AMR` or `CONSOLE_OIDC_MFA_ACR` is set.
  5. Ways around the two-person close rule and the last-administrator guard.
  6. What a compromised console could do with `ngo_operator`'s write access to identity tables.
- Testing runs on a dedicated security environment with its own database cluster and the `service-sandbox` stand-ins for payment and identity providers. Production gets passive checks only (headers, TLS, post-deploy smoke).

**Path shorthand** is the same as the review: `pg/` is `packages/platform/src/infrastructure/postgres/`, `console/` is `apps/onengo-console/server/src/`, `main/` is `apps/onengo/server/src/`, `access/` is `utilities/access/`. `P/` is `packages/platform/src/`.

---

## 1. Scope and rules of engagement

**In scope:**

- Every HTTP route of the main app (`main/http/plugins/*.ts`) and the console (`console/http/server.ts`), including public, webhook and internal routes.
- Both Angular web apps (`apps/onengo/web`, `apps/onengo-console/web`) and the user guide (`apps/onengo-guide/web`).
- Database roles, grants, row-level security policies and the tenant seal (migrations 001–011, `access/*.sql`).
- Secrets handling, field encryption, the App Engine and Secret Manager configuration, and the GitHub Actions workflows.

**Out of scope:**

- Attacks on third-party systems: Google sign-in, Razorpay, Cashfree, GCS, S3 and the pwned-passwords API. Use `apps/service-sandbox` stand-ins instead.
- Denial-of-service against shared Google infrastructure. Load-style abuse tests stay inside the rate-limit and resource-limit cases in section 5L, at low volume.
- Social engineering and physical security.
- The deploy repository named by `vars.DEPLOY_REPO`, which holds the GCP credentials (`.github/workflows/release.yml`). It is not in this repository. Review it separately (open question 4).

**Rules:**

1. Active testing only on the security environment (section 7). Never on production. Never on stage unless the review's DB-36 check (query V6) confirms stage and prod do not share a database cluster.
2. Use synthetic data only. No production dumps.
3. Stop and report straight away if a test reaches another tenant's data, a secret, the metadata server, or production. Do not keep exploiting it.
4. Written authorisation from the system owner before phase 3 (manual penetration testing), naming the testers, the environment, the window and an emergency contact (open question 1).

## 2. Threat model

**Assets, most valuable first:**

1. Tenant data: donor and beneficiary PII, sensitive encrypted fields, financial ledgers, receipts.
2. Tenant isolation itself. One organisation must never read or affect another.
3. Operator powers: onboarding, suspending and closing organisations, changing sign-in providers, minting first-administrator links.
4. Secrets: `TOKEN_SECRET`, `ENCRYPTION_KEY`, `CONSOLE_ENCRYPTION_KEY`, connector and payment-gateway secrets, database logins.
5. Money flows: payment intents and webhooks.
6. The audit trail (`audit_event`, `platform_audit`).

**Attackers:**

| Actor | Starting access | Main goals |
|---|---|---|
| Anonymous internet user | Public routes only | Account takeover, spam through public forms, enumeration, SSRF, denial of service |
| Low-privilege tenant user | Signed in, few permissions | Privilege escalation, reading fields or records they shouldn't |
| Malicious tenant administrator | Full rights in one tenant | Reaching other tenants (managed indexes, SSRF, script sandbox escape, foreign keys) |
| Rogue or compromised operator | Console session with some grants | Bypassing the two-person rule or the last-admin guard, acting without MFA, forging or hiding audit entries |
| Attacker holding one leaked secret or login | For example a runtime DB login, `TICK_SECRET` or a deploy token | Widening access |
| Supply-chain attacker | A malicious npm package or GitHub Action | Code execution in CI or at runtime |

**Trust boundaries to test across:**

- browser to API;
- API to database role (`app_runtime` versus `asSystem` owner pool);
- tenant to tenant inside the database;
- main app to console (they share the database but use different roles);
- app to outbound HTTP;
- script sandbox to host;
- CI to deploy.

## 3. Existing coverage

The suites below already exist. Phase 1 makes them run in CI and adds to them; it does not replace them.

| Area | Existing tests |
|---|---|
| Row-level security, tenancy, roles | `tests/integration/platform/tenancy.test.ts`, `secure-data-plane.test.ts`, `security/s4-infra.test.ts` (tenant switch blocked, runtime-role refusal) |
| Query injection | `tests/integration/platform/dynamic-sql-hostile.test.ts`, `tests/unit/platform/record-query.test.ts` |
| Main-app authentication | `sign-in-hardening`, `passkey-sign-in`, `api-keys`, `security/s4-identity` (integration); `tests/integration/onengo-server/auth-flows.test.ts`; `tests/unit/platform/password-policy.test.ts` |
| Authorisation | `permission-gaps`, `fine-permissions`, `route-guard` (every non-public route refuses anonymous callers), `security/s4-authz` |
| Hardening, HTTP | `hardening.test.ts`, `tests/integration/onengo-server/security/s4-http.test.ts` (open redirect, shared limiter) |
| SSRF | `security/s4-infra` (connector SSRF), `tests/unit/platform/external-service-hosts.test.ts`, `payment-provider-hosts.test.ts` |
| Money | `security/s4-money`, `payment-gateways`, `money-payments` |
| Scripts | `security/s4-scripts`, `tests/unit/platform/sandbox.test.ts`, `script-effects-validation.test.ts` |
| HTML | `tests/unit/platform/email-html.test.ts` |
| Console | `tests/unit/onengo-console-server/*` (security routes, sign-in limits, per-route grant, CSRF and step-up checks, operator MFA, error handler); `tests/integration/console/operator-console.test.ts`; `organisation-onboarding-approval.test.ts`; `tests/e2e/specs/console-sign-in.spec.ts` |
| Deployment | `tests/unit/kernel/deployment-manifests.test.ts` (no owner credentials in manifests) |

**Not covered by any test found:**

- SSRF through an OIDC issuer or the S3 endpoint;
- login CSRF, on the console and on connector OAuth;
- concurrency races in approvals and the last-admin guard;
- writing conflicting values into a shared managed index;
- forged audit rows;
- TLS to Postgres;
- production refusing sandbox endpoints.

## 4. Test approach

| Type | What | When | Tool |
|---|---|---|---|
| Automated regression | Existing vitest security suites plus the new cases in section 5, run on every pull request | Phase 1, then ongoing | vitest, the Postgres service already in `ci.yml` |
| Static analysis (SAST) | Taint and pattern rules for TypeScript: raw SQL, `fetch` with user-supplied URLs, `bypassSecurityTrust*`, `innerHTML`, `child_process`, weak crypto | Phase 1, then every pull request | CodeQL (`javascript-typescript`) or Semgrep |
| Dependencies (SCA) | Production and dev dependencies, GitHub Actions | Already `npm audit` and Dependabot; add `osv-scanner` and dev-dependency audit at moderate level | `npm audit`, `osv-scanner` |
| Secret scanning | Full git history and every pull request | Phase 1 | gitleaks |
| Configuration review | `app.yaml`, `cron.yaml`, Secret Manager, IAM, database role settings | Phase 2 | Manual, plus the review's query V6 |
| Dynamic scanning (DAST) | Authenticated baseline scan of both apps | Phase 2 | OWASP ZAP with an auth script per app |
| Manual penetration test | Business logic, authorisation, tenant isolation, console flows | Phase 3 | Burp Suite, `psql`, custom scripts |
| Retest | Every fixed finding gets a regression test before it is closed | Phase 4 | vitest |

## 5. Test cases

Priority: **P1** must pass before the next production release; **P2** within 30 days; **P3** within 90 days. "Expected" is the secure result. A test that gets a different result becomes a finding (section 9).

### A. Tenant isolation and database roles

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-A01 | P1 | Tenants A and B each define type key `gadget` with field `size`. A creates a numeric managed index on `size`, then B saves a record with `size = "large"`. Repeat with a unique index and the same value in both tenants. | B's save succeeds; A's uniqueness never constrains B. | Review finding 1; `pg/query-compiler/index-expressions.ts`; `migrations/011_managed_index_tenant_safety.sql` (uncommitted fix to retest) |
| SEC-A02 | P1 | As `app_runtime`, try to read, update and delete tenant B's rows after binding tenant A: through direct SQL, by forging `app.tenant_id` with `set_config`, by calling `app_bind_tenant` twice, and with a stale seal from an earlier transaction. | All fail. `app_tenant()` raises an error on a bad seal. | `001_core.sql:110-195`; extends `security/s4-infra` |
| SEC-A03 | P1 | Insert a child row (`journal_line`, approval decision, receipt) in tenant A that points at a parent id from tenant B. | Refused. Today the single-column foreign key probably accepts it, because foreign-key checks skip row-level security. | Review DB-23; `003:49-61` |
| SEC-A04 | P1 | Using an `ngo_operator` connection, insert a `password_token` row for a tenant user, then complete the main app's reset flow with it. | Should be impossible. If it works, a compromised console means account takeover in every tenant. | Review DB-40; `008_system_access.sql:101-106` |
| SEC-A05 | P2 | List every `asSystem` call site (about 27 files) and confirm each one is reachable only after an authorisation check, or from unauthenticated flows that scope by a hashed token. | No path where user input picks the tenant for an owner-pool query without checking it. | `pg-database.ts:200-202` |
| SEC-A06 | P2 | Run the review's query V6 on stage and prod. Try a stage login against `onengo_prod`. | Stage cannot connect to prod. Logins have `CONNECTION LIMIT`, `statement_timeout` and `idle_in_transaction_session_timeout`. | Review DB-36, DB-37; `access/003_stage_prod_access_refine.sql` |
| SEC-A07 | P2 | Start both servers with `DB_CA_CERT` unset and a URL without `sslmode`. Capture traffic to Postgres. | Production refuses to start without TLS. Today it connects in plain text. | `pg-database.ts:128-129`; `composition/entry.ts:106-127` |
| SEC-A08 | P3 | As `ngo_main_system`, delete `audit_event` rows outside the retention rule. | Only a dedicated retention role can delete. | Review DB-40; `008:82` |

### B. Main-app authentication

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-B01 | P1 | Brute force: 6 wrong passwords for one email, 21 from one IP across emails, and the same against email codes and TOTP. Then repeat across two instances or after a restart. | Lockout at 5 per email and 20 per IP, kept in the database, so restarts don't reset it. Record whether the edge limit (30/min) resets. | `identity-service.ts:946-976`; `P/composition/http.ts:88` |
| SEC-B02 | P1 | Account enumeration: compare responses and timings for known and unknown emails on login, email-code request, password reset and passkey options. | Same body and status; timing difference within noise (a dummy hash runs for unknown users). | `packages/kernel/src/crypto/index.ts:9-30`; `identity-service.ts:473-502` |
| SEC-B03 | P1 | JWT tampering: `alg: none`, HS256 signed with an empty or guessed key, RS256 header, changed `sub` or tenant claim, expired token, and a token used after logout or password reset. | All refused. Logout and reset end access within the 5-second actor cache. | `crypto/index.ts:44-55`; `identity-service.ts:109,537-561` |
| SEC-B04 | P1 | Refresh-token reuse: refresh twice with the same token, in parallel and in sequence. | One succeeds. Reusing a rotated token ends the whole session family. | `pg/stores/owner/session.ts:48-106` |
| SEC-B05 | P1 | CSRF on `/api/auth/refresh` and `/api/auth/logout` from a cross-site origin, with no `Origin`, with `Origin: null`, and with `Sec-Fetch-Site: cross-site`. | Refused unless the origin is in the allow list. | `main/http/plugins/auth.ts:51-62,100-114` |
| SEC-B06 | P2 | Reset and invite tokens: reuse, use after expiry, use after a newer token is issued, and token leakage through `Referer` (check `Referrer-Policy: no-referrer` on the reset page). | Single use; 30 minutes for reset, 7 days for invite; all sessions end on completion. | `identity-service.ts:680-740` |
| SEC-B07 | P2 | Passkeys: replayed assertion, assertion from an origin not in `PASSKEY_ORIGINS`, challenge reuse, and a user-handle swap. | All refused. | `P/infrastructure/webauthn/simplewebauthn.ts`; `passkey-service.ts` |
| SEC-B08 | P2 | Main-app OIDC: missing or reused `state`, wrong `nonce`, ID token for another audience, `email_verified: false`, `email_verified: "true"` as a string, an email outside the allowed domains, and `next=//evil.example`. | All refused; `safeNextPath` keeps redirects on site. | `P/application/identity/oidc.ts:183-307`; `packages/kernel/src/oidc/index.ts:9-30,81` |
| SEC-B09 | P3 | Password policy: confirm the pwned-passwords check is on in production, and record what happens when the API times out (it fails open today). Decide whether scrypt N=16384 should rise to 2^17. | Policy decision recorded. | `password-policy.ts:100-109`; `crypto/index.ts:9-30` |

### C. Main-app authorisation

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-C01 | P1 | For every signed-in route, call it as a user with no permissions and as a user with only the neighbouring permission. Generate the route list from the Fastify route table so new routes are picked up automatically. | 403 for every route that changes or reads protected data. Routes have no permission check of their own; each depends on its service calling `demand()`, so every route needs this test. | `main/http/context.ts:14-43`; `P/shared/permissions/permissions.ts:8-30` |
| SEC-C02 | P1 | IDOR: swap ids between tenants and between users for records, files (`/api/files/:id`), receipts, reports, jobs, connectors and API keys. | Not found or forbidden; never another tenant's data. | `file-service.ts:150-160` |
| SEC-C03 | P1 | Privilege escalation: a holder of `admin:roles` grants themselves `*`; a user with `config:*` edits a role; a user assigns a role above their own. | Only the documented path works. Record that `admin:roles` is effectively superuser (decision needed). | `permissions.ts:43-54` |
| SEC-C04 | P1 | Sensitive fields: query, sort, search (`search_text`), export, report, template placeholder and script input on a sensitive field by a user without read access. | The value never appears, including through search matches or sort order (a sorting oracle). | `P/runtime/records/query-ast.ts:71-141`; review DB-21 |
| SEC-C05 | P2 | API keys: use a key outside its scope, a revoked key, a key for another tenant's feed, and an `ApiKey` header on admin routes. | Refused. | `main/http/context.ts:14-30`; `data-feed.ts:36-66` |
| SEC-C06 | P2 | Tenant export (`/api/admin/export`): check who can call it, whether it requires a recent sign-in, and what it contains (raw `payment_event` payloads, audit rows). | Needs `data:export` plus a fresh sign-in (proposed). Secrets nulled. | `files.ts:121`; `pg/tenant-export.ts:72-117` |
| SEC-C07 | P2 | The `x-dev-*` test headers sent to a build with `NODE_ENV=production`, and to one with `NODE_ENV=test` on a cloud host. | Ignored in both. | `main/http/server.ts:63-68` |

### D. Public surfaces

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-D01 | P1 | Public record tokens (`GET/PATCH/DELETE /api/public/records/:token`) and public receipt tokens: measure token entropy, try enumeration, use after the record is deleted, and change fields the form doesn't expose. | At least 128-bit tokens, no enumeration, only form fields writable. | `main/http/plugins/public-form.ts:33-51`; `public-receipt.ts:39-48` |
| SEC-D02 | P2 | Public form abuse: bulk submissions from one IP and from rotating IPs, oversized bodies, hidden fields, and files on a form without a file field. | Per-IP limit holds. Record the spam risk (there is no CAPTCHA) as a product decision. | `public-form.ts` |
| SEC-D03 | P2 | Data feed CORS: an origin not in the organisation's list, `Origin: null`, and preflight with credentials. | No `Access-Control-Allow-Origin` for unknown origins. | `data-feed.ts:36-66` |
| SEC-D04 | P2 | `/internal/tick`: GET with `X-Appengine-Cron: true` from the internet (App Engine strips this header from external requests; confirm it), POST with a wrong or empty bearer, and timing of the compare. | Only cron and the correct `TICK_SECRET` work. | `main/http/plugins/internal.ts:15-39` |
| SEC-D05 | P3 | Organisation identity, logo and manifest routes: enumerate organisation codes. | 20/min per IP and a 150 ms floor make enumeration slow; confirm. | `organisation.ts:30,46-84` |

### E. Injection and content handling

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-E01 | P1 | Fuzz the query compiler with hostile field keys, operators, nested nodes, `near` values, sort keys and index definitions (property-based, around 10,000 cases). | No SQL error other than validation; no query plan change caused by a key. | `index-expressions.ts:12-42`; `record-query.ts:61-183` |
| SEC-E02 | P1 | Fuzz `sanitiseEmailHtml` and `sanitiseDocumentHtml` with mutation-XSS payloads, unclosed quotes in attributes, `<svg>`, `<math>`, `style` with `expression`, `url(javascript:)`, and HTML entities in `href`. The tag regex has `'[^']*` with no closing `'`, unlike `rich-text.ts:57`. | Output re-parsed in a browser runs no script. | `P/shared/records/email-html.ts:59,92-273` |
| SEC-E03 | P1 | Server HTML shown through `bypassSecurityTrustHtml`: confirm both iframes keep `sandbox=""` (no `allow-scripts`, no `allow-same-origin`), and that a template with a script payload doesn't run in the report and template previews. | No script runs. | `apps/onengo/web/src/app/print/report.screen.ts:56`; `builder/.../template-preview.ts:108` |
| SEC-E04 | P2 | File uploads: polyglot files (PNG+HTML, PDF+JS), SVG renamed to `.png`, macro OOXML, a UTF-16 CSV, a zip bomb in OOXML, and names with path separators, CRLF and Unicode right-to-left marks. | Type taken from the bytes; refused or served as an attachment with `nosniff`. Inline PDFs on the app origin: confirm the browser PDF viewer can't reach the origin. | `file-type.ts:23-80`; `files.ts:107-116`; `packages/kernel/src/files/index.ts:110` |
| SEC-E05 | P2 | CSV and XLSX export: values starting with `=`, `+`, `-`, `@`, tab, CR, and edge cases such as `-1+1` and `+91 98…`. | Formulas neutralised; real phone numbers left readable. | `P/infrastructure/transfer/csv.ts:79-82`; `reports/excel.ts:129` |
| SEC-E06 | P2 | Import: CSV with 20,001 rows, a 10 MB file, deeply quoted fields, and BOM and encoding tricks. | Caps enforced with a clear error and no memory spike. | `migration-service.ts:38-39,335-340` |
| SEC-E07 | P3 | Check whether the inline `<script>` in `apps/onengo/web/src/index.html:11-30` is blocked by `script-src 'self'`, and fix it (hash or external file) rather than loosen the CSP. | No CSP violation reports on load. | `main/http/server.ts:76-83` |

### F. Server-side request forgery and outbound calls

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-F01 | P1 | As a tenant administrator, set the organisation's OIDC issuer to an https host you control that redirects to, or whose discovery document points at, `127.0.0.1`, `10.x`, `169.254.169.254`, `metadata.google.internal`, and the console's own host. Also use the console's "test provider" action. | Refused before any request. Today the issuer only has to be https and is fetched with global `fetch`, which follows redirects. The metadata server needs a `Metadata-Flavor` header, which limits token theft, but internal probing is still possible. | `P/application/identity/oidc.ts:88-93,139,335-357`; `sign-in-service.ts:175-195` |
| SEC-F02 | P1 | Set an S3 storage connector `endpoint` to an internal or metadata address, then upload and download a file. | Refused, unless the caller passes the guarded connector fetch. Confirm which fetch reaches `S3FileStore`. | `connector-service.ts:942`; `P/infrastructure/files/storage-connector.ts:47-65`; `packages/kernel/src/files/s3.ts:76,118-133` |
| SEC-F03 | P2 | Connector HTTP guard regression: IPv6 forms (`::ffff:127.0.0.1`, `[::1]`), decimal and octal IPs, DNS rebinding, redirects, and entries in `CONNECTOR_ALLOWED_HOSTS` that are too broad. | Blocked; the IP is checked from the same DNS lookup used to connect. | `P/infrastructure/connectors/http.ts:24-184` |
| SEC-F04 | P2 | JWKS fetch amplification: send ID tokens with random `kid` values. | No more than one JWKS fetch per few seconds per issuer. Today `cooldownDuration: 0` allows one per request. | `oidc.ts:357` |
| SEC-F05 | P2 | In a production build, set `RAZORPAY_API_BASE`, `CASHFREE_API_BASE` and `PWNED_PASSWORDS_API_BASE` to sandbox addresses. | Refused, or at least logged loudly, in production. | `composition/entry.ts:58-103` |

### G. Payments and webhooks

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-G01 | P1 | Webhook with a bad signature, a signature over a different body (whitespace change), the right signature but a different `:tenantKey`, and the right signature with the event for another tenant's intent. | All refused; no state change. | `P/infrastructure/payments/providers.ts:55-146`; `main/http/plugins/payments.ts:46-58` |
| SEC-G02 | P1 | Replay a valid Razorpay webhook after 1 hour, and after its `payment_event` row is purged by retention. | No second state change. Razorpay has no timestamp check, so replay protection depends entirely on the event-id table; retention must not remove it too early. | `payment-store.ts:203-206`; review section 2a |
| SEC-G03 | P1 | Amount tampering: change the amount and currency in the client request and in the provider callback, and pay a partial amount. | The amount comes from definitions; a mismatch is audited and not marked paid. | `payment-service.ts:301-325` |
| SEC-G04 | P2 | The same webhook delivered 10 times in parallel. | One `payment_event`, one ledger posting. | `payment-service.ts:301` |

### H. Script sandbox

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-H01 | P1 | Escape attempts from QuickJS: reach `globalThis` host objects, `Function` constructors, prototype pollution of effect objects, oversized or cyclic return values, and effects that fail schema validation. | Nothing outside the returned data; effects validated. | `P/runtime/scripts/sandbox.ts`; `sandbox-worker.ts` |
| SEC-H02 | P2 | Resource exhaustion: infinite loop, deep recursion, memory growth to the limit, many concurrent runs from one tenant, and the same spread across instances. | The run is killed within its deadline; other tenants are unaffected. Concurrency caps are kept per instance; record this. | `sandbox.ts:11-17,124-196,224-229` |
| SEC-H03 | P2 | A user without `config:script:publish` calls try-it. | 403. | `builder-support.ts:561`; `security/s4-scripts` |

### I. Console authentication and session

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-I01 | P1 | Sign in and step up with an identity-provider account that has no second factor, with `CONSOLE_OIDC_MFA_AMR` / `_ACR` set and unset. Confirm the production Secret Manager config sets one of them. | Refused with `refused=mfa` when set. The startup warning must be treated as a release blocker in production. | `console/main.ts:43-53`; `console/operators/provider.ts:30-31,100`; `apps/onengo-console/server/app.yaml` (no MFA variable) |
| SEC-I02 | P1 | Login CSRF: start `/op/auth/login` as the attacker, stop before the callback, then send the victim to the attacker's callback URL. | The callback refuses because the state is not bound to this browser. Today `state` is checked only against the database. | `console/http/server.ts:168-181` |
| SEC-I03 | P1 | Step-up binding: use a `stepUpId` for another action, another target, another session, twice, and after 5 minutes. Also step up as a different identity-provider account. | All refused. | `console/operators/security.ts:190-209`; `server.ts:202-209` |
| SEC-I04 | P2 | `stepUpId` and the refusal's issuer and subject in redirect URLs: check whether they reach logs, browser history or `Referer`. | No reusable secret in a URL. Step-up ids are single-use, so the risk is low. | `server.ts:209,219`; review BE-16 |
| SEC-I05 | P2 | Session: cookie flags (`__Host-`, Secure, HttpOnly, SameSite=Strict), session fixation (set a cookie before login), the fixed 8-hour lifetime with no idle timeout, revocation on disable, and grant changes seen on the next request. | Flags present; a new token at login; disable and grant changes take effect at once. Decide on an idle timeout. | `security.ts:6,103,140-170`; `server.ts:81-83` |
| SEC-I06 | P2 | Back-channel logout: an unsigned JWT, wrong audience, wrong issuer, missing `events` claim, a replayed `jti`, and high request volume (this route is not rate limited). | All refused; rate limited. | `server.ts:249` |
| SEC-I07 | P2 | Error handling (retest of review BE-01, now changed): force database, validation and unknown errors. | Generic message, request id, a 500 for unknown errors, logged with an alert. | `server.ts:136-163`; `tests/unit/onengo-console-server/error-handler.test.ts` |
| SEC-I08 | P3 | `CONSOLE_OIDC_AUDIENCE` is required at startup; confirm what it is checked against. | Either used in ID-token or access-token validation, or removed. | `console/main.ts:52` |

### J. Console authorisation and business rules

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-J01 | P1 | Generate the console route list and call every route: with no session, with a session but no grant, without `x-csrf-token`, and without step-up where one is required. | Matches the guard table in the route tests; no route missing a guard. | `server.ts:272-280,379-386`; `tests/unit/onengo-console-server/*-routes.test.ts` |
| SEC-J02 | P1 | Two-person close bypasses: (a) an operator with `operators` removes the other close holders, then closes alone; (b) the requester invites a second account they control and approves with it; (c) approve while the requester is disabled or has lost `close`; (d) two approvals in parallel. | All refused. Today (a) and (b) probably succeed, because the threshold counts current close holders. | `console/operators/approvals.ts:68-78,151-173`; `onboarding-service.ts:274-276`; review BE-06 |
| SEC-J03 | P1 | Last-administrator guard: two admins disable each other at the same moment; relink an admin to a bogus login; count used temporary accounts. | At least one working admin always remains. Today the count runs unlocked at READ COMMITTED, and `relink` is unguarded. | `console/operators/directory.ts:286-307,369-390` |
| SEC-J04 | P1 | Actions without step-up that change tenant state: `POST /:requestId/administrator-link` (mints a first-admin set-password link), `PUT /:code/profile`, `POST /:code/modules`. Decide whether each needs step-up. | Administrator-link needs step-up (proposed), because it hands over a tenant. | `server.ts:550-561` |
| SEC-J05 | P2 | Audit integrity: as `ngo_operator`, insert a `platform_audit` row under another operator's name; try to update or delete one. Check that sign-in, logout, step-up creation and `audit.csv` downloads are audited. | Insert under another name is impossible or detectable; append-only holds; reads of sensitive exports are audited. | `006_operator.sql:149-179`; `directory.ts:742-749` |
| SEC-J06 | P2 | Invitations: accept with an identity whose `email_verified` is `"true"` (string) or missing, with a different email, and after the invitation expires. | Only a boolean `true` with a matching email is accepted. | `packages/kernel/src/oidc/index.ts:81`; `security.ts:117-136` |

### K. Front ends

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-K01 | P1 | Open redirects through `next` and `safeNext` on both apps: `//evil`, `/\evil`, `https:evil`, an encoded `%2F%2F`, and `javascript:`. | Stays on site. | `packages/kernel/src/oidc/index.ts:9-30`; `operator-api.ts:50` |
| SEC-K02 | P2 | Browser storage after logout: localStorage (saved views), sessionStorage (onboarding draft, pending step-up payload); main-app token only in memory. | No PII or tokens survive logout. | `find.screen.ts:21,142,149`; `onboard-draft.ts`; `pending-step.ts`; review FE-01 |
| SEC-K03 | P2 | Headers on both apps and the user guide: CSP, HSTS, `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Cache-Control: no-store` on `/api` and `/op`. Use ZAP plus a header snapshot test. | All present on every response, including errors and static files. | `main/http/server.ts:76-83,164-173`; `console/http/server.ts:139` |
| SEC-K04 | P3 | Run `npm audit` and a Retire.js scan on the built front-end bundles. | No known-vulnerable client libraries. | `apps/*/web` |

### L. Rate limits and denial of service

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-L01 | P1 | Spoof `X-Forwarded-For` with extra hops on both apps. | The limiter keys on the address App Engine adds, never on a client-supplied hop. | `main/http/client-address.ts:5-31`; `tests/unit/onengo-console-server/sign-in-limits.test.ts` |
| SEC-L02 | P2 | Anonymous requests that write `platform_audit` security events: send 10,000 refused requests. | Rate limited before the database; table growth bounded. | `console/http/server.ts:105-126`; review BE-04, DB-15 |
| SEC-L03 | P2 | Expensive queries as a signed-in user: `ilike '%a%'` search on a large tenant, deep nested filters, the maximum page size, a full export, and the console activity search with OFFSET. | Each stays within a statement timeout, or is rate limited. (Coordinate with performance scenarios; run at low volume.) | `record-query.ts`; `pg/tenant-export.ts`; `directory.ts:192-224` |
| SEC-L04 | P3 | Record how in-memory limits (auth, API, scripts, console) behave if either service scales past one instance. | Documented, or moved to the database-backed limiter. | `P/composition/http.ts:88`; review BE-03 |

### M. Secrets, cryptography and configuration

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-M01 | P1 | Secret Manager: least-privilege IAM on the secret, no secrets in `app.yaml` or release manifests, and startup refuses a clash between the two sources. | As designed; `deployment-manifests.test.ts` passes. | `packages/kernel/src/secrets/index.ts:23-84`; `.github/scripts/package-release.mjs:35,89-91` |
| SEC-M02 | P2 | Field encryption: swap ciphertext between two records and between two tenants, then decrypt. Rotate `ENCRYPTION_KEY` with `ENCRYPTION_KEY_PREVIOUS` and run `fields:reencrypt`. | Ciphertext moved to another record or tenant should fail (today the context is only `type.field`, so it decrypts). Rotation completes with no plaintext left. | `crypto/index.ts:104-149`; `P/runtime/records/sensitive.ts:17` |
| SEC-M03 | P2 | Key strength checks at startup: a short `TOKEN_SECRET`, `ENCRYPTION_KEY`, `TICK_SECRET` or `CONSOLE_ENCRYPTION_KEY`. | Refused at startup. | `.env.example` |
| SEC-M04 | P3 | Local hygiene: `.release/` holds filled manifests and `srv.cjs`, a static server with path traversal that listens on all interfaces. | Delete or bind to `127.0.0.1`; keep `.release/` ignored. | `.release/srv.cjs` |

### N. Supply chain and CI/CD

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-N01 | P1 | Run integration tests in CI: change `ci.yml:92` to `npm run ci` (the Postgres service is already set up), and add a canary test that fails if the integration project is skipped. | Every `tests/integration/**` security suite runs on every pull request and release. | `.github/workflows/ci.yml:25-29,92`; `utilities/ci.mjs:21-23,48-49` |
| SEC-N02 | P1 | Add a secret scan of full history and of every pull request. | No live secret in history; any found are rotated. | — |
| SEC-N03 | P2 | Add CodeQL or Semgrep with custom rules: `fetch(` whose URL comes from config or user input without the connector guard; `bypassSecurityTrust`; raw SQL outside the baseline (`tests/support/platform/raw-sql-baseline.json`). | Gate on new high findings. | — |
| SEC-N04 | P2 | Dependencies: add `npm audit` for dev dependencies at moderate level (non-blocking), `osv-scanner`, and an SBOM per release. Review `allowScripts` in `package.json` on each change. | Reported each week; high in production dependencies blocks. | `package.json:43,57-63` |
| SEC-N05 | P2 | Release path: the `DEPLOY_DISPATCH_TOKEN` scope (fine-grained, one repo, Actions only), `contents: write` only on the publish job, and branch protection (not available on the current plan, per `ci.yml:7-10`). | Least privilege. Record the branch-protection gap as an accepted risk until the plan changes. | `.github/workflows/release.yml` |
| SEC-N06 | P3 | Pin the Dockerfile base image by digest and use `npm ci` with the lockfile. | Reproducible, scanned image. | Dockerfile (see open question 4) |

### P. Privacy and data lifecycle

| ID | P | Test | Expected | Evidence |
|---|---|---|---|---|
| SEC-P01 | P2 | Erasure: erase a person, then search every table, the audit trail, notifications (HTML), exports, search text, file storage and logs for their name, email and phone. | Gone or pseudonymised everywhere except where the law requires it, and those places are documented. | `005_organisation_privacy.sql:232-394` |
| SEC-P02 | P2 | Retention: confirm the purge runs for operator sessions, login state, step-ups, passkey challenges, notifications, bind keys and onboarding input once the review's retention work lands. | Expired rows gone within one day. | Review DB-10 to DB-16; `pg/retention.ts:74-86` |
| SEC-P03 | P3 | Logs: grep a day of stage logs for emails, phone numbers, tokens and `Authorization` headers. | None. | `packages/kernel/src/observability` |

## 6. Hypotheses to confirm first

These come from reading the code. Each is the most likely finding in its area and should be tried first in phase 3.

| # | Hypothesis | Test | Likely severity if true |
|---|---|---|---|
| 1 | Integration security suites never run in CI | SEC-N01 (already confirmed in code) | High |
| 2 | A tenant admin can make the server fetch internal addresses through the OIDC issuer | SEC-F01 | High |
| 3 | An operator can close an organisation alone by first removing other close holders, or with a second account | SEC-J02 | High |
| 4 | A compromised console can take over any tenant user through `password_token` | SEC-A04 | High (needs a console compromise first) |
| 5 | Console login CSRF signs a victim into the attacker's operator session | SEC-I02 | Medium |
| 6 | Production console runs without MFA because neither MFA variable is set | SEC-I01 | High if true |
| 7 | A cross-tenant child row can be inserted through a single-column foreign key | SEC-A03 | Medium |
| 8 | Encrypted field values can be moved between records or tenants and still decrypt | SEC-M02 | Medium |
| 9 | Two admins can disable each other and leave the console with one or none | SEC-J03 | Medium |
| 10 | Connector OAuth callback can be completed in an admin's browser for an attacker's flow | Variant of SEC-I02 against `/api/connectors/oauth/callback` (`main/http/plugins/auth.ts:209-226`) | Medium |

## 7. Environment and test data

- **Security environment:** its own GCP project or at least its own Cloud SQL instance, with both services deployed from the release artefact under test. Same `app.yaml` settings as prod except URLs, and the MFA variables set as prod will set them.
- **Providers:** point Razorpay, Cashfree, Google sign-in, storage, email and pwned-passwords at `apps/service-sandbox`. Run it on a host reachable only from the security environment, never from production. It has hard-coded demo secrets (`apps/service-sandbox/server/src/constants.ts`).
- **Tenants and personas:** at least three tenants (A, B, and C with SSO on its own OIDC issuer). In each, seed:
  - an owner and an administrator;
  - a finance user;
  - a records-only user;
  - a user with no permissions;
  - an API key.

  Seed records with sensitive fields, files, receipts and payments. Use the same type keys in A and B on purpose (SEC-A01).
- **Operators:** four console operators: two with `close`, one with `operators` only, one with `audit` only. Plus the bootstrap admin from `access/create-first-operator.sql`.
- **Database access for testers:** one login per role (`ngo_main_runtime`, `ngo_main_system`, `ngo_operator`, `ngo_operator_runtime`), used only for section 5A.
- **Production:** passive checks only, after each release:
  - response headers and TLS configuration;
  - `/health`;
  - `tests/e2e/post-deploy/post-deploy.spec.ts` (the deploy repository's `Browser tests` workflow, suite `selected`; its logs are public, so it keeps no report, trace or screenshot);
  - a header snapshot.

## 8. Tooling

| Need | Tool | Notes |
|---|---|---|
| Regression tests | vitest (existing projects `unit`, `integration`) | New cases go under `tests/integration/platform/security/` and `tests/unit/onengo-console-server/` |
| Proxy and manual testing | Burp Suite (Community or Pro) | Save project files as evidence |
| DAST | OWASP ZAP baseline plus an authenticated scan | One context per app; exclude `/webhooks` and `/op/auth/backchannel-logout` from active scan |
| SAST | CodeQL or Semgrep | See SEC-N03 |
| Secrets | gitleaks | History and pull requests |
| Dependencies | `npm audit`, `osv-scanner`, Dependabot | Existing plus additions |
| Database | `psql` and the review's verification queries V1–V9 | SEC-A01 to A08 |
| Fuzzing | `fast-check` inside vitest | SEC-E01, E02 |
| Browser checks | Playwright (existing `tests/e2e`) | Storage after logout, open redirects, CSP violations. Run locally for the HTML report and traces: the deploy repository's `Browser tests` workflow keeps none |

## 9. Severity, reporting and retest

- **Severity:** CVSS 3.1 base score, adjusted for tenant impact. Any confirmed cross-tenant read or write is **Critical**, whatever the score.
- **Fix targets:** Critical within 72 hours, with a release block until fixed. High within 14 days. Medium within 30 days. Low within 90 days.
- **Each finding records:**
  - an id (`SEC-F-nnn`);
  - the test case id;
  - environment and build;
  - steps to reproduce;
  - request and response evidence, with secrets redacted;
  - impact;
  - the file and line;
  - a suggested fix.

  File it as an Azure DevOps bug tagged `security`, and restrict access to Critical and High until they are fixed.
- **Retest:** a finding is closed only when a regression test that reproduces it is merged and passes in CI (which needs SEC-N01 first).
- **Final report:** an executive summary, findings by severity, coverage against section 5, accepted risks with an owner, and residual risk.

## 10. Schedule

| Phase | Duration | Work | Exit |
|---|---|---|---|
| 1. Pipeline | Week 1 | SEC-N01, N02, N03; turn the P1 cases in sections 5A, 5C, 5I and 5J that can be automated into vitest tests | Integration suites green in CI; secret scan clean |
| 2. Scans and config | Week 2 | ZAP baseline and authenticated scans, header snapshot, database role review (queries V6 and V9), Secret Manager and IAM review | Scan findings triaged |
| 3. Manual testing | Weeks 3–4 | Section 6 hypotheses first, then the remaining P1 and P2 cases | Every P1 case run; findings filed |
| 4. Fix and retest | Weeks 5–6 | Fixes for Critical and High; regression tests | No open Critical or High; report signed off |
| Ongoing | Every pull request and release | CI suites, SAST, secrets, dependencies; P2 and P3 cases | — |

## 11. Entry and exit criteria

**Entry (before phase 3):**

- written authorisation (rule 4 in section 1);
- the security environment deployed from a tagged release;
- service-sandbox wired in;
- test personas seeded;
- query V6 run to confirm stage is isolated from prod;
- integration tests running in CI.

**Exit:**

- every P1 case run with a recorded result;
- no open Critical or High findings;
- every fixed finding has a regression test in CI;
- accepted risks signed off by the product owner;
- the report delivered.

## 12. Risks

| Risk | Mitigation |
|---|---|
| Stage and prod share a database cluster (review DB-36), so testing on stage could affect prod | Use a separate security environment; confirm with query V6 first |
| Uncommitted console and platform changes (MFA, error handler, managed indexes, onboarding approval) change the code under test | Test a tagged release; rerun SEC-A01, I01, I07 and J02 when those changes merge |
| Abuse tests trigger the in-memory rate limiter and slow testing | Use separate client addresses per tester; never disable limits in the environment under test |
| ZAP active scans create junk data or send emails | Run against the security environment only, with email going to the sandbox |
| Findings in the deploy repo are missed | Review it separately (open question 4) |

## 13. Open questions

1. Who gives written authorisation for phase 3, and who is the emergency contact?
2. Which `amr` or `acr` values does the console identity provider send for MFA, and is `CONSOLE_OIDC_MFA_AMR` or `_ACR` set in the production Secret Manager config? (Same as the review's open question 3.)
3. Should the two-person close and onboarding rules hold even when only one operator holds the grant (review BE-06)? The answer decides whether SEC-J02 (a) is a finding.
4. Can the testers see the deploy repository (`vars.DEPLOY_REPO`), the Dockerfile and the GCP IAM setup?
5. Is `admin:roles` meant to be effectively superuser within a tenant (SEC-C03)?
6. Is the lack of CAPTCHA on public forms an accepted risk (SEC-D02)?
7. Is an external penetration test required, for example by a funder or for compliance, or is this internal plan enough?
