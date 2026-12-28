-- =============================================================================
-- 004_prod_access_refine.sql   (PRODUCTION only, safe to re-run)
-- Connect to: onengo_prod, as avnadmin.  Run the whole file with "Execute script" (Alt+X).
--
-- Result:
--   * prod_owner owns onengo_prod and everything in it.
--   * The four prod serving logins and prod_owner can connect to onengo_prod.
--   * No stage role can connect to onengo_prod, and PUBLIC cannot either.
-- Never touches onengo_stage.
-- =============================================================================

DO $$
BEGIN
  IF current_database() <> 'onengo_prod' THEN
    RAISE EXCEPTION 'Connect to onengo_prod, not %', current_database();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prod_owner') THEN
    CREATE ROLE prod_owner LOGIN;
    RAISE NOTICE 'created prod_owner (set its password separately)';
  END IF;
END $$;

GRANT prod_owner TO avnadmin;

DO $$
BEGIN
  ALTER ROLE prod_owner LOGIN NOCREATEDB;
  BEGIN
    ALTER ROLE prod_owner CREATEROLE;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'CREATEROLE could not be granted. Run migration 001 and the login scripts as avnadmin instead.';
  END;
END $$;

ALTER DATABASE onengo_prod OWNER TO prod_owner;

DO $$
DECLARE
  prod_roles  text[] := ARRAY['ngo_main_system_login','ngo_main_runtime_login','ngo_operator_login','ngo_operator_runtime_login','prod_owner'];
  stage_roles text[] := ARRAY['ngo_main_system_stage_login','ngo_main_runtime_stage_login','ngo_operator_stage_login','ngo_operator_runtime_stage_login','stage_owner'];
  r text;
BEGIN
  EXECUTE 'REVOKE CONNECT, TEMPORARY ON DATABASE onengo_prod FROM PUBLIC';
  EXECUTE 'GRANT CONNECT ON DATABASE onengo_prod TO avnadmin';
  FOREACH r IN ARRAY prod_roles LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT CONNECT ON DATABASE onengo_prod TO %I', r);
    ELSE
      RAISE NOTICE 'role % does not exist yet; run this script again after creating it', r;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY stage_roles LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE CONNECT ON DATABASE onengo_prod FROM %I', r);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  v_owner constant text := 'prod_owner';
  r record;
BEGIN
  EXECUTE format('ALTER SCHEMA public OWNER TO %I', v_owner);
  FOR r IN
    SELECT c.oid::regclass AS obj, c.relkind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m')
       AND pg_get_userbyid(c.relowner) <> v_owner
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I',
      CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END, r.obj, v_owner);
  END LOOP;
  FOR r IN
    SELECT c.oid::regclass AS obj
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'S'
       AND pg_get_userbyid(c.relowner) <> v_owner
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a','i','e'))
  LOOP
    EXECUTE format('ALTER SEQUENCE %s OWNER TO %I', r.obj, v_owner);
  END LOOP;
  FOR r IN
    SELECT p.oid::regprocedure AS sig, p.prokind
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f','p')
       AND pg_get_userbyid(p.proowner) <> v_owner
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I',
      CASE r.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, r.sig, v_owner);
  END LOOP;
  RAISE NOTICE 'everything in public of % now belongs to %', current_database(), v_owner;
END $$;

-- Let the prod system and operator logins run SET ROLE app_runtime (the app's tenant queries need it).
-- INHERIT FALSE: the login only gets app_runtime's privileges while it has explicitly switched to it.
DO $$
DECLARE
  app_logins text[] := ARRAY['ngo_main_system_login','ngo_operator_login'];
  r text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    RAISE NOTICE 'role app_runtime does not exist yet; run this script again after creating it';
    RETURN;
  END IF;
  FOREACH r IN ARRAY app_logins LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT app_runtime TO %I WITH INHERIT FALSE, SET TRUE', r);
    ELSE
      RAISE NOTICE 'role % does not exist yet; run this script again after creating it', r;
    END IF;
  END LOOP;
END $$;

-- Verification 4: every prod login below must show can_set_app_runtime = true.
SELECT r.rolname, pg_has_role(r.rolname, 'app_runtime', 'SET') AS can_set_app_runtime
  FROM pg_roles r
 WHERE r.rolname IN ('ngo_main_system_login','ngo_operator_login',
                     'ngo_main_runtime_login','ngo_operator_runtime_login')
 ORDER BY r.rolname;

-- Verification 1: prod roles must show can_connect_prod = true, stage roles false.
SELECT r.rolname, has_database_privilege(r.rolname, 'onengo_prod', 'CONNECT') AS can_connect_prod
  FROM pg_roles r
 WHERE r.rolname IN (
   'ngo_main_system_login','ngo_main_runtime_login','ngo_operator_login','ngo_operator_runtime_login','prod_owner',
   'ngo_main_system_stage_login','ngo_main_runtime_stage_login','ngo_operator_stage_login',
   'ngo_operator_runtime_stage_login','stage_owner')
 ORDER BY r.rolname;

-- Verification 2: owner must be prod_owner, and no datacl entry may start with an equals sign (that would be PUBLIC).
SELECT datname, pg_get_userbyid(datdba) AS owner, datacl FROM pg_database WHERE datname = 'onengo_prod';

-- Verification 3: must return no rows.
SELECT 'table' AS kind, tablename::text AS name, tableowner::text AS owner
  FROM pg_tables WHERE schemaname = 'public' AND tableowner <> 'prod_owner'
UNION ALL
SELECT 'function', p.proname::text, pg_get_userbyid(p.proowner)::text
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace AND pg_get_userbyid(p.proowner) <> 'prod_owner'
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e');