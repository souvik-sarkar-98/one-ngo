/*
 * =============================================================================
 *  CREATE THE FIRST ORGANISATION (single-customer install, once per database)
 * =============================================================================
 *
 *  File     : utilities/access/create-first-organisation.sql
 *  Replaces : the console's "Onboard organisation" step, for an install that
 *             serves one customer and has no console. Use it instead of the
 *             console, not as well as it.
 *
 *  What this script does
 *    As one DO block (one statement, so it is atomic) it creates what
 *    OrganisationOnboardingService.run() creates for the donations module:
 *      1.  the tenant (organisation), already active
 *      2.  the organisation profile (contact and address)
 *      3.  the donations module: tenant_module row, and every published
 *          definition copied from the shipped base layer (checksums are kept,
 *          so the app sees the same definitions it would after an enable)
 *      4.  the ledger accounts, money accounts and receipt series from the
 *          donations module's setup section
 *      5.  the roles: admin (all permissions), finance and viewer
 *      6.  the financial year start month and the current open financial year
 *      7.  the first administrator: account, membership, admin role
 *      8.  a one-use invitation link for that administrator, valid 7 days
 *      9.  a platform_audit row, "organisation.created"
 *    Then it checks the same things the app checks before it opens an
 *    organisation (readiness). A failed check raises an error and the whole
 *    block is rolled back, so you never get a half-built organisation.
 *
 *  Before you run it
 *    1. The app has been deployed at least once. The deploy step runs the
 *       migrations and publishes the donations module to the base layer.
 *       This script stops if that base layer is missing.
 *    2. The database is empty of organisations. This script is for the first
 *       and only organisation. The guard below stops it otherwise.
 *    3. You connect as the OWNER login (the one that ran the migrations),
 *       never a serving login. The owner connection string is a secret.
 *
 *  Limits (read these)
 *    - Only the donations module is set up here. Its setup data (accounts,
 *      roles, receipt series) is copied from packages/product/modules/
 *      donations/module.json, version 0.4.6. If that file changes, update
 *      the matching section below, or the setup will not match the app.
 *    - The organisation gets no organisation_onboarding row, so the console
 *      cannot show its onboarding history. Nothing in the app depends on it
 *      for the organisation to work.
 *    - The app's input rules are repeated here in SQL, but not all of them.
 *      For example, the full list of supported languages is not checked.
 *      Enter the values carefully.
 *    - The invitation link is printed in the output. It is a secret until it
 *      is used or expires. Give it to the administrator directly, and do not
 *      paste it into a ticket or a chat.
 *
 *  How to run (any SQL client: pgAdmin, DBeaver, Azure Data Studio, psql)
 *    1. In the DECLARE block below, replace every PASTE_..._HERE value.
 *       Keep the single quotes. Leave the other values unless you need them.
 *    2. Run the whole file as one statement. Nothing is changed unless every
 *       check passes. A message near the top of the output says what happened.
 *    3. Copy the link from the NOTICE output. Open it at the public address of
 *       the app:  <PUBLIC_BASE_URL>/reset-password?...  (the path is shown).
 *
 *  Afterwards
 *    The administrator opens the link once, sets a password, and signs in.
 *    Then they add the rest of the staff in the app. Check the result with
 *    the queries at the end of this file.
 * =============================================================================
 */

DO $$
DECLARE
  -- ---------------------------------------------------------------------------
  -- Replace the PASTE values. Keep the single quotes.
  -- ---------------------------------------------------------------------------
  v_code            text    := 'PASTE_CODE_HERE';            -- lowercase, 3-40 letters, digits and single dashes, starts with a letter, e.g. 'hope-trust'
  v_display         text    := 'PASTE_DISPLAY_NAME_HERE';    -- name shown in the app, up to 120 characters
  v_legal           text    := 'PASTE_LEGAL_NAME_HERE';      -- registered legal name, up to 200 characters
  v_email           text    := 'PASTE_ORG_EMAIL_HERE';       -- the organisation's public email
  v_addr1           text    := 'PASTE_ADDRESS_LINE1_HERE';
  v_addr2           text    := NULL;                         -- or 'Line 2', or leave NULL
  v_city            text    := 'PASTE_CITY_HERE';
  v_state           text    := NULL;                         -- or the state, or leave NULL
  v_postal          text    := 'PASTE_POSTAL_CODE_HERE';
  v_country         text    := 'IN';                         -- two capital letters, ISO 3166
  v_phone           text    := NULL;                         -- or the phone number, or leave NULL
  v_website         text    := NULL;                         -- or the website, or leave NULL
  v_tz              text    := 'Asia/Kolkata';               -- an IANA time zone
  v_region          text    := 'asia-south1';                -- the hosting region, as deployed
  v_locale          text    := 'en';                         -- the default language, e.g. 'en'
  v_fy_month        integer := 4;                            -- financial year start month: 4 = April
  v_receipt_prefix  text    := 'RCPT';                       -- receipt number prefix, up to 12 capitals, digits or dashes
  v_admin_name      text    := 'PASTE_ADMIN_NAME_HERE';      -- full name of the first administrator
  v_admin_email     text    := 'PASTE_ADMIN_EMAIL_HERE';     -- the first administrator's email (the sign-in name)

  -- Working variables. Do not change these.
  v_tenant          uuid;
  v_user            uuid;
  v_token           text;
  v_fy_start_year   integer;
  v_fy_key          text;
  v_fy_starts       date;
  v_fy_ends         date;
  v_reserved        text[] := ARRAY['admin', 'api', 'app', 'internal', 'onengo', 'operator', 'sign-in', 'support', 'www'];
  v_permission_finance text[] := ARRAY[
      'record:donor:*', 'record:donation:*', 'record:donation:transition:*', 'record:donation:action:*',
      'payments:create', 'payments:confirm', 'money:accounts:read', 'money:reconcile', 'ledger:read',
      'people:read', 'report:donationSummary:run', 'report:donationRegister:run'];
  v_permission_viewer  text[] := ARRAY['record:donor:read', 'record:donation:read', 'people:read'];
BEGIN
  -- ---------------------------------------------------------------------------
  -- GUARD 1: placeholders are replaced.
  -- ---------------------------------------------------------------------------
  IF v_code LIKE 'PASTE%' OR v_display LIKE 'PASTE%' OR v_legal LIKE 'PASTE%'
     OR v_email LIKE 'PASTE%' OR v_addr1 LIKE 'PASTE%' OR v_city LIKE 'PASTE%'
     OR v_postal LIKE 'PASTE%' OR v_admin_name LIKE 'PASTE%' OR v_admin_email LIKE 'PASTE%' THEN
    RAISE EXCEPTION 'Nothing was changed. Replace the PASTE_..._HERE values in the DECLARE block first.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- GUARD 2: the values are usable. Same rules the app applies.
  -- ---------------------------------------------------------------------------
  v_code        := lower(trim(v_code));
  v_display     := trim(v_display);
  v_legal       := trim(v_legal);
  v_admin_name  := trim(v_admin_name);
  v_admin_email := lower(trim(v_admin_email));
  v_email       := trim(v_email);

  IF v_code !~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$' OR v_code LIKE '%--%' OR v_code = ANY (v_reserved) THEN
    RAISE EXCEPTION 'Nothing was changed. The organisation code must be 3 to 40 lowercase letters, digits or single dashes, start with a letter, and not be a reserved word (admin, api, app, internal, onengo, operator, sign-in, support, www).';
  END IF;
  IF length(v_display) NOT BETWEEN 1 AND 120 OR length(v_legal) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Nothing was changed. The display name is 1 to 120 characters and the legal name is 1 to 200.';
  END IF;
  IF v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR v_admin_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'Nothing was changed. The organisation email and the administrator email must be valid email addresses.';
  END IF;
  IF length(trim(v_admin_name)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'Nothing was changed. The administrator name is 1 to 120 characters.';
  END IF;
  IF v_addr1 IS NULL OR trim(v_addr1) = '' OR v_city IS NULL OR trim(v_city) = '' OR v_postal IS NULL OR trim(v_postal) = '' THEN
    RAISE EXCEPTION 'Nothing was changed. Address line 1, city and postal code are required.';
  END IF;
  IF v_country !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION 'Nothing was changed. The country must be two capital letters, for example IN.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_tz) THEN
    RAISE EXCEPTION 'Nothing was changed. The time zone % is not known. Use a name such as Asia/Kolkata.', v_tz;
  END IF;
  IF v_region !~ '^[a-z][a-z0-9-]{1,39}$' THEN
    RAISE EXCEPTION 'Nothing was changed. The region must look like asia-south1.';
  END IF;
  IF v_locale !~ '^[a-z]{2}(-[A-Z]{2})?$' THEN
    RAISE EXCEPTION 'Nothing was changed. The default language must look like en or en-IN.';
  END IF;
  IF v_fy_month IS NULL OR v_fy_month NOT BETWEEN 1 AND 12 THEN
    RAISE EXCEPTION 'Nothing was changed. The financial year start month must be 1 to 12.';
  END IF;
  IF v_receipt_prefix !~ '^[A-Z0-9][A-Z0-9-]{0,11}$' THEN
    RAISE EXCEPTION 'Nothing was changed. The receipt prefix is up to 12 capital letters, digits or dashes, starting with a letter or digit.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- GUARD 3: one organisation only, and the app has been deployed.
  -- ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM tenant) THEN
    RAISE EXCEPTION 'Nothing was changed. This database already has an organisation. This script is for the first and only organisation.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM definition
     WHERE tenant_id IS NULL AND module_key = 'donations' AND status = 'published'
  ) THEN
    RAISE EXCEPTION 'Nothing was changed. The donations module is not in the base layer yet. Deploy the app once (migrations and shipped modules), then run this script again.';
  END IF;
  IF EXISTS (SELECT 1 FROM app_user WHERE lower(email) = v_admin_email AND password_hash IS NOT NULL) THEN
    RAISE EXCEPTION 'Nothing was changed. The administrator email already has an account with a password. Use a different email, or ask that person to sign in.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- THE ORGANISATION
  -- ---------------------------------------------------------------------------
  INSERT INTO tenant (key, name, legal_name, region, default_locale, status, status_changed_at)
  VALUES (v_code, v_display, v_legal, v_region, v_locale, 'active', now())
  RETURNING id INTO v_tenant;

  INSERT INTO organisation_profile (tenant_id, email, phone, website, address_line1, address_line2,
                                    city, state, postal_code, country, timezone, updated_by)
  VALUES (v_tenant, v_email, v_phone, v_website, v_addr1, v_addr2,
          v_city, v_state, v_postal, v_country, v_tz, current_user);

  -- ---------------------------------------------------------------------------
  -- ROLES (donations module setup, plus the administrator role)
  -- ---------------------------------------------------------------------------
  INSERT INTO role (tenant_id, key, label, permissions, require_two_step, customised) VALUES
    (v_tenant, 'admin',   'Organisation administrator', ARRAY['*'],                    false, false),
    (v_tenant, 'finance', 'Finance',                    v_permission_finance,          false, false),
    (v_tenant, 'viewer',  'Viewer',                     v_permission_viewer,           false, false);

  -- ---------------------------------------------------------------------------
  -- DONATIONS MODULE: ledger accounts, money accounts, receipt series
  -- ---------------------------------------------------------------------------
  INSERT INTO ledger_account (tenant_id, code, name, type) VALUES
    (v_tenant, 'BANK',            'Bank account',        'asset'),
    (v_tenant, 'CASH',            'Cash in hand',        'asset'),
    (v_tenant, 'DONATION_INCOME', 'Donations received',  'income'),
    (v_tenant, 'OPENING_FUNDS',   'Opening funds',       'equity');

  INSERT INTO money_account (tenant_id, key, name, kind, ledger_account_id, allow_negative, created_by)
  SELECT v_tenant, m.k, m.name, m.kind, a.id, false, 'module:donations'
    FROM (VALUES ('upi', 'Main bank account', 'bank', 'BANK'),
                 ('cash', 'Cash in hand', 'cash', 'CASH')) AS m (k, name, kind, ledger_code)
    JOIN ledger_account a ON a.tenant_id = v_tenant AND a.code = m.ledger_code AND a.type = 'asset';

  INSERT INTO receipt_series (tenant_id, key, prefix, label, reset)
  VALUES (v_tenant, 'donation-receipt', v_receipt_prefix, 'Donation acknowledgement', 'fiscal_year');

  -- ---------------------------------------------------------------------------
  -- DONATIONS MODULE: the module row and its definitions, copied from the base layer.
  -- Every base definition of the module, with its checksum, as version 1 for this organisation.
  -- ---------------------------------------------------------------------------
  INSERT INTO tenant_module (tenant_id, module_key, module_version, enabled)
  VALUES (v_tenant, 'donations', '0.4.6', true);

  INSERT INTO definition (tenant_id, module_key, kind, key, version, base_version, status, body, checksum,
                          created_by, published_by, published_at)
  SELECT v_tenant, b.module_key, b.kind, b.key, 1, b.version, 'published', b.body, b.checksum,
         'sql-bootstrap', 'sql-bootstrap', now()
    FROM definition b
   WHERE b.tenant_id IS NULL AND b.module_key = 'donations' AND b.status = 'published';

  -- ---------------------------------------------------------------------------
  -- FINANCIAL YEAR: the start month, then the year that contains today.
  -- Same rule as shared/finance/fiscal-year.ts: a year starting in the start month.
  -- ---------------------------------------------------------------------------
  INSERT INTO tenant_setting (tenant_id, key, value, updated_by)
  VALUES (v_tenant, 'finance.financialYearStartMonth', to_jsonb(v_fy_month), current_user);

  v_fy_start_year := CASE WHEN extract(month FROM current_date)::integer >= v_fy_month
                          THEN extract(year FROM current_date)::integer
                          ELSE extract(year FROM current_date)::integer - 1 END;
  v_fy_key := CASE WHEN v_fy_month = 1 THEN v_fy_start_year::text
                   ELSE v_fy_start_year::text || '-' || lpad(((v_fy_start_year + 1) % 100)::text, 2, '0') END;
  v_fy_starts := make_date(v_fy_start_year, v_fy_month, 1);
  v_fy_ends   := (v_fy_starts + interval '1 year' - interval '1 day')::date;

  INSERT INTO fiscal_period (tenant_id, key, starts_on, ends_on, status)
  VALUES (v_tenant, v_fy_key, v_fy_starts, v_fy_ends, 'open');

  -- ---------------------------------------------------------------------------
  -- THE FIRST ADMINISTRATOR: account, membership, admin role.
  -- Reuses an account with this email if one exists and has no password yet.
  -- ---------------------------------------------------------------------------
  SELECT id INTO v_user FROM app_user WHERE lower(email) = v_admin_email;
  IF v_user IS NULL THEN
    INSERT INTO app_user (email, display_name)
    VALUES (v_admin_email, v_admin_name)
    RETURNING id INTO v_user;
  END IF;

  INSERT INTO tenant_member (tenant_id, user_id, status, display_name)
  VALUES (v_tenant, v_user, 'active', v_admin_name);

  INSERT INTO role_assignment (tenant_id, user_id, role_key, assigned_by)
  VALUES (v_tenant, v_user, 'admin', current_user);

  -- ---------------------------------------------------------------------------
  -- THE INVITATION LINK: one use, 7 days. Only the SHA-256 of the token is stored,
  -- the same way the app stores it. The raw token is shown once, below.
  -- ---------------------------------------------------------------------------
  v_token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  INSERT INTO password_token (user_id, tenant_id, purpose, token_hash, expires_at, created_by)
  VALUES (v_user, v_tenant, 'invite', encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
          now() + interval '7 days', current_user);

  -- ---------------------------------------------------------------------------
  -- AUDIT: one row in the platform audit. It records what was made, never the link.
  -- ---------------------------------------------------------------------------
  INSERT INTO platform_audit (operator, action, tenant_id, issuer, subject, display_snapshot, detail)
  VALUES (current_user, 'organisation.created', v_tenant, NULL, NULL, current_user,
          jsonb_build_object('how', 'utilities/access/create-first-organisation.sql',
                             'code', v_code,
                             'modules', jsonb_build_array('donations'),
                             'database_user', current_user));

  -- ---------------------------------------------------------------------------
  -- READINESS: the same checks the app makes before it opens an organisation.
  -- A failure here rolls back everything above.
  -- ---------------------------------------------------------------------------
  IF NOT EXISTS (SELECT 1 FROM tenant WHERE id = v_tenant AND name IS NOT NULL AND legal_name IS NOT NULL AND status = 'active') THEN
    RAISE EXCEPTION 'Rolled back: the organisation identity is not complete.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM organisation_profile
                  WHERE tenant_id = v_tenant AND email IS NOT NULL AND address_line1 IS NOT NULL
                    AND city IS NOT NULL AND postal_code IS NOT NULL AND country IS NOT NULL AND timezone IS NOT NULL) THEN
    RAISE EXCEPTION 'Rolled back: the organisation profile is not complete.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM role WHERE tenant_id = v_tenant AND key = 'admin' AND '*' = ANY (permissions)) THEN
    RAISE EXCEPTION 'Rolled back: the administrator role is missing.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tenant_member m
                   JOIN role_assignment ra ON ra.tenant_id = m.tenant_id AND ra.user_id = m.user_id AND ra.role_key = 'admin'
                  WHERE m.tenant_id = v_tenant AND m.user_id = v_user AND m.status = 'active') THEN
    RAISE EXCEPTION 'Rolled back: the administrator is not an active member with the admin role.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tenant_module WHERE tenant_id = v_tenant AND module_key = 'donations' AND enabled) THEN
    RAISE EXCEPTION 'Rolled back: the donations module is not enabled.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM receipt_series WHERE tenant_id = v_tenant AND key = 'donation-receipt') THEN
    RAISE EXCEPTION 'Rolled back: the donation receipt series is missing.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fiscal_period WHERE tenant_id = v_tenant AND key = v_fy_key AND status = 'open') THEN
    RAISE EXCEPTION 'Rolled back: the financial year % is not open.', v_fy_key;
  END IF;

  -- ---------------------------------------------------------------------------
  -- DONE. The invitation link is printed here once. Give it to the administrator
  -- directly. Replace <PUBLIC_BASE_URL> with the app's public address.
  -- ---------------------------------------------------------------------------
  RAISE NOTICE 'Organisation % (%) was created and is active. Financial year % is open.', v_display, v_code, v_fy_key;
  RAISE NOTICE 'Administrator: % <%>. Give them this one-use link (valid 7 days): <PUBLIC_BASE_URL>/reset-password?token=%&org=%&kind=invite', v_admin_name, v_admin_email, v_token, v_code;
END
$$;


-- =============================================================================
-- CHECK THE RESULT (read-only, run any time)
-- =============================================================================
--   SELECT t.key, t.name, t.status, t.region, p.email, p.city, p.country
--     FROM tenant t LEFT JOIN organisation_profile p ON p.tenant_id = t.id;
--
--   SELECT module_key, module_version, enabled FROM tenant_module;
--
--   SELECT kind, key, version, base_version, status FROM definition
--    WHERE tenant_id IS NOT NULL ORDER BY kind, key;
--
--   SELECT u.email, m.status, string_agg(ra.role_key, ', ') AS roles
--     FROM tenant_member m
--     JOIN app_user u ON u.id = m.user_id
--     LEFT JOIN role_assignment ra ON ra.tenant_id = m.tenant_id AND ra.user_id = m.user_id
--    GROUP BY u.email, m.status;
--
--   SELECT key, starts_on, ends_on, status FROM fiscal_period;
--
--   SELECT at, operator, action FROM platform_audit
--    WHERE action = 'organisation.created' ORDER BY id DESC;
