/*
 * =============================================================================
 *  CREATE THE FIRST OPERATOR (production, once per database)
 * =============================================================================
 *
 *  File     : utilities/access/create-first-operator.sql
 *  Follows  : docs/developer.html#first-operator
 *
 *  Why this exists
 *    Operators are added from the console, on Operators. But the console only
 *    lets in someone who is already an operator, so a new installation has
 *    nobody who can add the first one. A database administrator creates that
 *    first operator once, with this script. Everyone after that is added in the
 *    console.
 *
 *  What this script does
 *    As one DO block (one statement, so it is atomic) it:
 *      1. stops if ANY operator account already exists. It is for the first
 *         operator only, so re-running it is safe,
 *      2. creates one active TEMPORARY operator account, which may sign in once,
 *      3. links it to one identity (provider issuer + subject),
 *      4. grants all nine console actions, including "operators" (Manage
 *         operators), so this person can add the others,
 *      5. writes one platform_audit row, "operator.bootstrap".
 *    Any failed check raises an error, and the whole block is rolled back.
 *    It creates no password. Operators have no local password: the identity
 *    provider signs them in, and it must show multi-factor authentication.
 *
 *  Get the two identity values from the console itself
 *    1. Deploy the console.
 *    2. The person opens the console, chooses Continue, and signs in at the
 *       identity provider.
 *    3. The console refuses ("This login is not an operator on this console")
 *       and shows two values, Provider and Subject. Those are the exact values
 *       the console will look for. Copy them. Do not type them.
 *
 *  How to run (any SQL client: pgAdmin, DBeaver, Azure Data Studio, psql)
 *    1. Connect as the OWNER login, the one that ran the migrations. Never use
 *       a serving login. The owner connection string is a secret: do not paste
 *       it into a ticket, a chat or a file.
 *    2. In the DECLARE block below, replace the three PASTE_..._HERE values
 *       with the Provider, the Subject and the full name. Keep the quotes.
 *    3. Run the whole file as one statement. Nothing is changed unless every
 *       check passes. A message near the top of the output says what happened.
 *
 *  Afterwards (temporary account)
 *    The person signs in ONCE. That session lasts 8 hours and cannot be renewed.
 *    Inside it they add the permanent operators on Operators and grant them the
 *    actions they need. Each change asks for a fresh sign-in (step-up), which
 *    does not count as a second use. When the session ends, this account can no
 *    longer sign in. Do not end the session before a permanent operator exists:
 *    nobody could then sign in to add one, and the database administrator would
 *    have to repair the account.
 *    Check the result with the queries at the end of this file.
 * =============================================================================
 */

DO $$
DECLARE
  -- Replace the three values. Keep the single quotes.
  v_issuer  text := 'PASTE_ISSUER_HERE';    -- the Provider shown on the sign-in page, starts with https://
  v_subject text := 'PASTE_SUBJECT_HERE';   -- the Subject shown on the sign-in page
  v_name    text := 'PASTE_NAME_HERE';      -- full name of the operator
  v_id      uuid;
BEGIN
  -- ---------------------------------------------------------------------------
  -- GUARD 1: the placeholders are replaced and the values are usable.
  -- ---------------------------------------------------------------------------
  IF v_issuer LIKE 'PASTE%' OR v_subject LIKE 'PASTE%' OR v_name LIKE 'PASTE%' THEN
    RAISE EXCEPTION 'Nothing was changed. Replace the PASTE_..._HERE values in the DECLARE block first.';
  END IF;

  v_subject := trim(v_subject);
  v_name    := trim(v_name);

  IF v_issuer !~ '^https://\S+$'
     OR length(v_subject) NOT BETWEEN 1 AND 200
     OR length(v_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Nothing was changed. The issuer must start with https://, and the subject and the name must be 1 to 200 characters. Copy the issuer and subject from the console sign-in page instead of typing them.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- GUARD 2: first operator only.
  -- ---------------------------------------------------------------------------
  IF EXISTS (SELECT 1 FROM operator_account) THEN
    RAISE EXCEPTION 'Nothing was changed. An operator account already exists. Add more operators in the console, on Operators.';
  END IF;

  -- ---------------------------------------------------------------------------
  -- CREATE THE OPERATOR
  -- ---------------------------------------------------------------------------
  INSERT INTO operator_account (display_name, temporary)
  VALUES (v_name, true)
  RETURNING id INTO v_id;

  INSERT INTO operator_identity (operator_id, issuer, subject, linked_by)
  VALUES (v_id, v_issuer, v_subject, v_id);

  INSERT INTO operator_grant (operator_id, action, granted_by)
  SELECT v_id, a.action, v_id
    FROM unnest(ARRAY['onboard', 'status', 'retry', 'suspend', 'reactivate', 'close',
                      'sign_in', 'operators', 'audit']) AS a (action);

  INSERT INTO platform_audit (operator, action, issuer, subject, display_snapshot,
                              operator_account_id, detail)
  VALUES (v_name, 'operator.bootstrap', v_issuer, v_subject, v_name,
          v_id,
          jsonb_build_object('how', 'utilities/access/create-first-operator.sql',
                             'database_user', current_user,
                             'temporary', true));

  -- ---------------------------------------------------------------------------
  -- CHECKS. A failure here rolls back everything above.
  -- ---------------------------------------------------------------------------
  IF (SELECT count(*) FROM operator_account) <> 1 THEN
    RAISE EXCEPTION 'Rolled back: expected exactly one operator account.';
  END IF;
  IF (SELECT count(*) FROM operator_identity) <> 1 THEN
    RAISE EXCEPTION 'Rolled back: expected exactly one linked identity.';
  END IF;
  IF (SELECT count(*) FROM operator_grant WHERE revoked_at IS NULL) <> 9 THEN
    RAISE EXCEPTION 'Rolled back: expected nine active grants.';
  END IF;
  IF (SELECT temporary IS TRUE AND first_signed_in_at IS NULL FROM operator_account) IS NOT TRUE THEN
    RAISE EXCEPTION 'Rolled back: expected a temporary operator that has not signed in yet.';
  END IF;

  RAISE NOTICE 'The temporary first operator was created: %. Ask them to sign in now and add the permanent operators on Operators before the session ends (8 hours).', v_id;
END
$$;


-- =============================================================================
-- CHECK THE RESULT (read-only, run any time)
-- =============================================================================
--   SELECT a.id, a.display_name, a.status, a.temporary, a.first_signed_in_at,
--          i.issuer, i.subject,
--          count(g.action) FILTER (WHERE g.revoked_at IS NULL) AS active_actions
--   FROM operator_account a
--   JOIN operator_identity i ON i.operator_id = a.id
--   LEFT JOIN operator_grant g ON g.operator_id = a.id
--   GROUP BY a.id, a.display_name, a.status, a.temporary, a.first_signed_in_at,
--            i.issuer, i.subject;
--
--   SELECT at, operator, action FROM platform_audit
--   WHERE action = 'operator.bootstrap' ORDER BY id DESC;
