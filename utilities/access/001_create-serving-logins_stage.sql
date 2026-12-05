/*
 * =============================================================================
 *  CREATE THE SERVING LOGINS (stage, once per database)
 * =============================================================================
 *
 *  File     : utilities/access/001_create-serving-logins_stage.sql
 *  Follows  : docs/documents.html#deployment, section 6 (One-time setup, Database)
 *             (the statements the bundle test in
 *              tests/integration/onengo-server/artifact.test.ts also uses)
 *
 *  What this script does
 *    Creates the four login roles that the deployed servers connect with, and
 *    makes each one a member of its group role:
 *
 *      Login                             Group role            GitHub secret (stage)         Read by the server as
 *      --------------------------------  --------------------  ----------------------------  ----------------------------
 *      ngo_main_system_stage_login       ngo_main_system       SYSTEM_DATABASE_URL           SYSTEM_DATABASE_URL
 *      ngo_main_runtime_stage_login      ngo_main_runtime      RUNTIME_DATABASE_URL          RUNTIME_DATABASE_URL
 *      ngo_operator_stage_login          ngo_operator          CONSOLE_SYSTEM_DATABASE_URL   CONSOLE_SYSTEM_DATABASE_URL
 *      ngo_operator_runtime_stage_login  ngo_operator_runtime  CONSOLE_RUNTIME_DATABASE_URL  CONSOLE_RUNTIME_DATABASE_URL
 *
 *    The login names carry _stage because roles belong to the whole PostgreSQL
 *    server, not to one database. Production uses the same names without the
 *    suffix (utilities/access/002_create-serving-logins_prod.sql), which is what
 *    .env.example and docs/ show. 003_stage_prod_access_refine.sql grants each
 *    set of logins access to its own database only.
 *
 *    The GitHub secret names are mapped to the server names by
 *    .github/workflows/deploy-gcp.yml in the deploy repository. Use the GitHub
 *    secret names when you store the connection strings on its stage environment.
 *
 *    Each login gets a connection limit and statement and idle-in-transaction
 *    timeouts (Step 2). Logins created before then need them set by hand: see
 *    LOGINS CREATED EARLIER at the end of this file.
 *
 *  What this script does NOT do
 *    - It creates no tables, data, policies, functions or grants. The migrations
 *      in packages/platform/migrations own all of those, and
 *      `npm run deploy:prepare` runs them.
 *    - It sets no timeout on the owner login: migrations and index builds run
 *      longer than a request.
 *    - It inserts no sample data and no operator account. The first console
 *      operator is a separate step: utilities/access/create-first-operator.sql
 *      (docs/developer.html#first-operator).
 *    - It never writes a password to this file, to the shell history or to the
 *      server log. Passwords are typed at \password prompts.
 *
 *  Rules
 *    - If ANY of the four logins already exists, the script changes nothing and
 *      stops (\quit). Re-running it is safe.
 *    - If a group role is missing, the script stops with a message, because the
 *      migrations have not run yet.
 *    - One transaction. If any step fails, nothing is left behind.
 *
 *  Requirements
 *    - psql 10 or newer (for \if and \password).
 *    - Connect as the OWNER login (OWNER_DATABASE_URL), the one that ran the
 *      migrations. It needs CREATEROLE. Never run this as a serving login.
 *    - A terminal, because \password prompts for input.
 *
 *  How to run (after `npm run deploy:prepare` has run once with the owner URL)
 *    psql "$OWNER_DATABASE_URL" -v ON_ERROR_STOP=1 -f utilities/access/001_create-serving-logins_stage.sql
 *
 *    Use a long random password for each login (32 characters or more), for
 *    example from a password manager. Then put each login's connection string
 *    into the matching secret in GitHub (the deployment plan, section 10, step 4).
 *
 *  Afterwards
 *    The owner URL stays with the deploy job only. The serving logins never own
 *    schema objects, never have BYPASSRLS, and never migrate.
 * =============================================================================
 */

-- =============================================================================
-- GUARD: if any serving login already exists, change nothing and stop.
-- =============================================================================
SELECT
  EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN ('ngo_main_system_stage_login', 'ngo_main_runtime_stage_login',
                      'ngo_operator_stage_login', 'ngo_operator_runtime_stage_login')
  ) AS logins_exist,
  coalesce((
    SELECT string_agg(rolname, ', ' ORDER BY rolname)
    FROM pg_roles
    WHERE rolname IN ('ngo_main_system_stage_login', 'ngo_main_runtime_stage_login',
                      'ngo_operator_stage_login', 'ngo_operator_runtime_stage_login')
  ), '') AS existing_logins
\gset

\if :logins_exist
  \echo 'Serving logins already exist, so nothing was changed. Existing:' :existing_logins
  \quit
\endif

\echo 'No serving logins found. Creating the four logins.'

BEGIN;

-- =============================================================================
-- STEP 1: THE GROUP ROLES MUST EXIST
-- =============================================================================
-- Migration 001_core creates these roles. If one is missing, the migrations
-- have not been run against this database yet.

DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(r.role_name, ', ') INTO v_missing
  FROM (VALUES
    ('app_runtime'), ('ngo_main_system'), ('ngo_main_runtime'),
    ('ngo_operator'), ('ngo_operator_runtime')
  ) AS r (role_name)
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles p WHERE p.rolname = r.role_name);

  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION
      'group roles missing: %. Run npm run deploy:prepare with the owner URL first. Nothing was changed.',
      v_missing;
  END IF;
END
$$;


-- =============================================================================
-- STEP 2: CREATE THE LOGINS (no password yet) AND GRANT THEIR GROUPS
-- =============================================================================
-- NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE and NOCREATEDB are the defaults. They
-- are written out here so the intent is visible. The start-up check refuses a
-- runtime login that is a superuser, bypasses row security, or owns the schema.
--
-- A login with no password cannot sign in, so creating it before its password
-- is set is safe. The passwords are set in Step 3, in the same transaction.
--
-- A runaway statement or a transaction left open holds connections and locks
-- that every organisation shares; the timeouts end them. CONNECTION LIMIT 10
-- covers two server instances during a deploy (each pool holds 3 connections)
-- and a psql session.

CREATE ROLE ngo_main_system_stage_login
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 10;
ALTER ROLE ngo_main_system_stage_login SET statement_timeout = '30s';
ALTER ROLE ngo_main_system_stage_login SET idle_in_transaction_session_timeout = '60s';
GRANT ngo_main_system TO ngo_main_system_stage_login;

CREATE ROLE ngo_main_runtime_stage_login
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 10;
ALTER ROLE ngo_main_runtime_stage_login SET statement_timeout = '30s';
ALTER ROLE ngo_main_runtime_stage_login SET idle_in_transaction_session_timeout = '60s';
GRANT ngo_main_runtime TO ngo_main_runtime_stage_login;

CREATE ROLE ngo_operator_stage_login
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 10;
ALTER ROLE ngo_operator_stage_login SET statement_timeout = '30s';
ALTER ROLE ngo_operator_stage_login SET idle_in_transaction_session_timeout = '60s';
GRANT ngo_operator TO ngo_operator_stage_login;

CREATE ROLE ngo_operator_runtime_stage_login
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 10;
ALTER ROLE ngo_operator_runtime_stage_login SET statement_timeout = '30s';
ALTER ROLE ngo_operator_runtime_stage_login SET idle_in_transaction_session_timeout = '60s';
GRANT ngo_operator_runtime TO ngo_operator_runtime_stage_login;


-- =============================================================================
-- STEP 3: SET THE PASSWORDS (hidden prompts)
-- =============================================================================
-- \password asks for the password twice, hides what you type, and hashes it on
-- the client before sending it. The plain text never reaches the server, the
-- shell history, this file, or the server log.

\echo 'Set the password for ngo_main_system_stage_login (typed twice, hidden):'
\password ngo_main_system_stage_login

\echo 'Set the password for ngo_main_runtime_stage_login (typed twice, hidden):'
\password ngo_main_runtime_stage_login

\echo 'Set the password for ngo_operator_stage_login (typed twice, hidden):'
\password ngo_operator_stage_login

\echo 'Set the password for ngo_operator_runtime_stage_login (typed twice, hidden):'
\password ngo_operator_runtime_stage_login


-- =============================================================================
-- STEP 4: VERIFY BEFORE COMMIT
-- =============================================================================
-- A failed assertion rolls back the whole transaction, so the logins are never
-- left half set up.

DO $$
DECLARE
  v_login text;
BEGIN
  -- No serving login may be a superuser, bypass RLS, or create roles or databases.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN ('ngo_main_system_stage_login', 'ngo_main_runtime_stage_login',
                      'ngo_operator_stage_login', 'ngo_operator_runtime_stage_login')
      AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)
  ), 'a serving login has superuser, BYPASSRLS, CREATEROLE or CREATEDB';

  -- Every serving login has its connection limit and both timeouts.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname IN ('ngo_main_system_stage_login', 'ngo_main_runtime_stage_login',
                        'ngo_operator_stage_login', 'ngo_operator_runtime_stage_login')
      AND (r.rolconnlimit <> 10 OR NOT EXISTS (
        SELECT 1 FROM pg_db_role_setting s
        WHERE s.setrole = r.oid AND s.setdatabase = 0
          AND s.setconfig @> ARRAY['statement_timeout=30s', 'idle_in_transaction_session_timeout=60s']
      ))
  ), 'a serving login is missing its connection limit or timeouts';

  -- No serving login may own any table in the schema the migrations use.
  FOREACH v_login IN ARRAY ARRAY[
    'ngo_main_system_stage_login', 'ngo_main_runtime_stage_login',
    'ngo_operator_stage_login', 'ngo_operator_runtime_stage_login'
  ] LOOP
    ASSERT NOT EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_roles r ON r.oid = c.relowner
      WHERE r.rolname = v_login
        AND c.relnamespace = current_schema()::regnamespace
    ), format('%s owns a table in %s', v_login, current_schema());
  END LOOP;

  -- Tenant runtime logins must reach app_runtime, which row-level security checks.
  ASSERT pg_has_role('ngo_main_runtime_stage_login', 'app_runtime', 'MEMBER'),
    'ngo_main_runtime_stage_login must reach app_runtime';
  ASSERT pg_has_role('ngo_operator_runtime_stage_login', 'app_runtime', 'MEMBER'),
    'ngo_operator_runtime_stage_login must reach app_runtime';

  -- Control-plane logins must not reach app_runtime (migration 001 says so).
  ASSERT NOT pg_has_role('ngo_main_system_stage_login', 'app_runtime', 'MEMBER'),
    'ngo_main_system_stage_login must not reach app_runtime';
  ASSERT NOT pg_has_role('ngo_operator_stage_login', 'app_runtime', 'MEMBER'),
    'ngo_operator_stage_login must not reach app_runtime';
END
$$;

COMMIT;

\echo 'Serving logins created and verified.'
\echo 'Next: build the four connection strings with these logins and store them as the'
\echo 'deployment secrets (deployment plan, section 10, step 4). The owner URL stays with'
\echo 'the deploy job only.'


-- =============================================================================
-- LOGINS CREATED EARLIER (run once, as the owner login)
-- =============================================================================
-- The guard stops this script when the logins exist, so logins created before
-- Step 2 set limits need them set by hand:
--
--   ALTER ROLE ngo_main_system_stage_login CONNECTION LIMIT 10;
--   ALTER ROLE ngo_main_system_stage_login SET statement_timeout = '30s';
--   ALTER ROLE ngo_main_system_stage_login SET idle_in_transaction_session_timeout = '60s';
--   ALTER ROLE ngo_main_runtime_stage_login CONNECTION LIMIT 10;
--   ALTER ROLE ngo_main_runtime_stage_login SET statement_timeout = '30s';
--   ALTER ROLE ngo_main_runtime_stage_login SET idle_in_transaction_session_timeout = '60s';
--   ALTER ROLE ngo_operator_stage_login CONNECTION LIMIT 10;
--   ALTER ROLE ngo_operator_stage_login SET statement_timeout = '30s';
--   ALTER ROLE ngo_operator_stage_login SET idle_in_transaction_session_timeout = '60s';
--   ALTER ROLE ngo_operator_runtime_stage_login CONNECTION LIMIT 10;
--   ALTER ROLE ngo_operator_runtime_stage_login SET statement_timeout = '30s';
--   ALTER ROLE ngo_operator_runtime_stage_login SET idle_in_transaction_session_timeout = '60s';
--
-- The settings apply to connections opened afterwards, so restart the servers.


-- =============================================================================
-- CHECK THE RESULT (read-only, run any time)
-- =============================================================================
--   SELECT r.rolname, r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolconnlimit, s.setconfig
--   FROM pg_roles r
--   LEFT JOIN pg_db_role_setting s ON s.setrole = r.oid AND s.setdatabase = 0
--   WHERE r.rolname LIKE 'ngo\_%' ESCAPE '\'
--   ORDER BY r.rolname;
--
--   SELECT m.rolname AS login, g.rolname AS member_of
--   FROM pg_auth_members am
--   JOIN pg_roles m ON m.oid = am.member
--   JOIN pg_roles g ON g.oid = am.roleid
--   WHERE m.rolname LIKE 'ngo\_%login' ESCAPE '\'
--   ORDER BY login, member_of;
