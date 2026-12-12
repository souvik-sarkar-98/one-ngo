-- =============================================================================
-- 003_stage_access_refine.sql   (STAGE only, safe to re-run)
-- Connect to: onengo_stage, as avnadmin.  Run the whole file with "Execute script" (Alt+X).
--
-- Result:
--   * stage_owner owns onengo_stage and everything in it.
--   * The four stage serving logins and stage_owner can connect to onengo_stage.
--   * No prod role can connect to onengo_stage, and PUBLIC cannot either.
-- Never touches onengo_prod.
-- =============================================================================

DO $$
BEGIN
  IF current_database() <> 'onengo_stage' THEN
    RAISE EXCEPTION 'Connect to onengo_stage, not %', current_database();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stage_owner') THEN
    CREATE ROLE stage_owner LOGIN;
    RAISE NOTICE 'created stage_owner (set its password separately)';
  END IF;
END $$;

GRANT stage_owner TO avnadmin;

DO $$
BEGIN
  ALTER ROLE stage_owner LOGIN NOCREATEDB;
  BEGIN
    ALTER ROLE stage_owner CREATEROLE;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'CREATEROLE could not be granted. Run migration 001 and the login scripts as avnadmin instead.';
  END;
END $$;

ALTER DATABASE onengo_stage OWNER TO stage_owner;

DO $$
DECLARE
  stage_roles text[] := ARRAY['ngo_main_system_stage_login','ngo_main_runtime_stage_login','ngo_operator_stage_login','ngo_operator_runtime_stage_login','stage_owner'];
  prod_roles  text[] := ARRAY['ngo_main_system_login','ngo_main_runtime_login','ngo_operator_login','ngo_operator_runtime_login','prod_owner'];
  r text;
BEGIN
  EXECUTE 'REVOKE CONNECT, TEMPORARY ON DATABASE onengo_stage FROM PUBLIC';
  EXECUTE 'GRANT CONNECT ON DATABASE onengo_stage TO avnadmin';
  FOREACH r IN ARRAY stage_roles LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT CONNECT ON DATABASE onengo_stage TO %I', r);
    ELSE
      RAISE NOTICE 'role % does not exist yet; run this script again after creating it', r;
    END IF;
  END LOOP;
  FOREACH r IN ARRAY prod_roles LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE CONNECT ON DATABASE onengo_stage FROM %I', r);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  v_owner constant text := 'stage_owner';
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

-- Let the stage system and operator logins run SET ROLE app_runtime (the app's tenant queries need it).
-- INHERIT FALSE: the login only gets app_runtime's privileges while it has explicitly switched to it.
DO $$
DECLARE
  app_logins text[] := ARRAY['ngo_main_system_stage_login','ngo_operator_stage_login'];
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

-- Verification 4: every stage login below must show can_set_app_runtime = true.
SELECT r.rolname, pg_has_role(r.rolname, 'app_runtime', 'SET') AS can_set_app_runtime
  FROM pg_roles r
 WHERE r.rolname IN ('ngo_main_system_stage_login','ngo_operator_stage_login',
                     'ngo_main_runtime_stage_login','ngo_operator_runtime_stage_login')
 ORDER BY r.rolname;

-- Verification 1: stage roles must show can_connect_stage = true, prod roles false.
SELECT r.rolname, has_database_privilege(r.rolname, 'onengo_stage', 'CONNECT') AS can_connect_stage
  FROM pg_roles r
 WHERE r.rolname IN (
   'ngo_main_system_stage_login','ngo_main_runtime_stage_login','ngo_operator_stage_login',
   'ngo_operator_runtime_stage_login','stage_owner',
   'ngo_main_system_login','ngo_main_runtime_login','ngo_operator_login','ngo_operator_runtime_login','prod_owner')
 ORDER BY r.rolname;

-- Verification 2: owner must be stage_owner, and no datacl entry may start with an equals sign (that would be PUBLIC).
SELECT datname, pg_get_userbyid(datdba) AS owner, datacl FROM pg_database WHERE datname = 'onengo_stage';

-- Verification 3: must return no rows.
SELECT 'table' AS kind, tablename::text AS name, tableowner::text AS owner
  FROM pg_tables WHERE schemaname = 'public' AND tableowner <> 'stage_owner'
UNION ALL
SELECT 'function', p.proname::text, pg_get_userbyid(p.proowner)::text
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace AND pg_get_userbyid(p.proowner) <> 'stage_owner'
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e');