-- 008_system_access: the table privileges the two control-plane roles need.
--
-- ngo_main_system and ngo_operator back asSystem(), the connection every owner
-- store in infrastructure/postgres/stores/owner uses for work outside one
-- organisation: sign-in lookups, sessions, the scheduler, the outbox, retention,
-- exports and the operator's onboarding and lifecycle. Those stores run ordinary
-- SELECT, INSERT, UPDATE and DELETE statements, but 001 to 007 granted these
-- roles only a few functions, so every one of those statements failed with
-- "permission denied for table ...".
--
-- Each role gets exactly the operations its stores run, and nothing else:
--
--   - ngo_main_system: no operator_* table, no organisation_onboarding, no
--     platform_audit, no tenant_bind_key or tenant_seal_key, and no INSERT on
--     tenant (organisations are created by the operator or the owner).
--   - ngo_operator: no sign-in throttle, email codes, passkeys, jobs, outbox or
--     record data.
--   - Neither role can change a table's structure, and neither owns anything.
--
-- Row-level security stays on. The tenant_isolation policies bind app_runtime,
-- so a role with no policy of its own sees no rows even with a grant. Each
-- table that has row-level security enabled therefore gets one policy for the
-- role that is granted it. The grants above decide what the role may do with
-- those rows.
--
-- Creating or dropping an index needs ownership, which no serving role has, yet
-- the managed record-field indexes are built while serving, and the unique ones
-- are what enforce a unique field. app_managed_index_ddl() runs exactly the two
-- statements the index manager writes (index-expressions.ts) as the owner, and
-- refuses anything else: the name is rx_ and 20 hex digits, the table is record,
-- and every key is a quoted definition key, so no other text can reach the
-- statement. It cannot build concurrently (PostgreSQL refuses that inside a
-- function), so the caller falls back to the plain form, which blocks writes to
-- record while it builds.

create function app_managed_index_ddl(p_statement text) returns void
language plpgsql volatile security definer set search_path from current as $$
declare
  k constant text := '''[a-z][a-zA-Z0-9_-]{0,62}''';
  expr constant text := '(\(data->>' || k || '\)|\(\(data->>' || k || '\)::numeric\)|lower\(data->>' || k || '\)'
    || '|\(\(data->' || k || '->>''lat''\)::numeric\)|\(\(data->' || k || '->>''lng''\)::numeric\)'
    || '|\(workflow_state->>' || k || '\)|\(blind_index->>' || k || '\))';
  ix constant text := 'rx_[0-9a-f]{20}';
begin
  if p_statement ~ ('^create (unique )?index (concurrently )?(if not exists )?' || ix
      || ' on record \(tenant_id, ' || expr || '\) where type_key = ' || k || ' and deleted_at is null$')
     or p_statement ~ ('^drop index (concurrently )?(if exists )?' || ix || '$') then
    execute p_statement;
  else
    raise exception 'app_managed_index_ddl runs managed index statements only' using errcode = '42501';
  end if;
end
$$;
revoke all on function app_managed_index_ddl(text) from public;
grant execute on function app_managed_index_ddl(text) to ngo_main_system;

do $$
declare
  g record;
  t text;
  v_policy text;
begin
  for g in
    select * from (values
      -- ngo_main_system -------------------------------------------------------
      -- Organisations: the directory, scheduler tick, identity edits.
      ('ngo_main_system', 'select, update', array['tenant', 'tenant_member', 'api_key', 'outbox_event']),
      -- Accounts, sign-in and base definitions.
      ('ngo_main_system', 'select, insert, update', array[
        'app_user', 'password_token', 'tenant_auth_policy', 'tenant_auth_provider', 'definition',
        'passkey_credential', 'passkey_challenge', 'user_identity', 'job', 'job_item',
        'public_form_link', 'receipt_link'
      ]),
      ('ngo_main_system', 'select', array['role', 'role_assignment', 'tenant_setting']),
      ('ngo_main_system', 'select, insert, delete', array['tenant_auth_email_template']),
      -- Short-lived state that retention also deletes.
      ('ngo_main_system', 'select, insert, update, delete', array[
        'refresh_token', 'email_code', 'oidc_login', 'connector_oauth_state', 'auth_throttle',
        'rate_limit', 'idempotency_key', 'managed_index'
      ]),
      -- Retention deletes processed events, run history and archived audit rows.
      ('ngo_main_system', 'select, delete', array['automation_run', 'script_run', 'audit_event']),
      ('ngo_main_system', 'delete', array['password_token', 'outbox_event']),
      -- Read-only: the organisation export (tenant-export.ts), the retention and
      -- file scans, and the public receipt and form-link lookups.
      ('ngo_main_system', 'select', array[
        'tenant_module', 'extension_patch', 'organisation_profile', 'organisation_registration',
        'organisation_signatory', 'organisation_signatory_use', 'record', 'record_link', 'sequence_counter',
        'ledger_account', 'fiscal_period', 'journal_entry', 'journal_line', 'money_account',
        'bank_statement_line', 'bank_reconciliation', 'transfer', 'receipt_series', 'receipt',
        'payment_intent', 'payment_event', 'approval_request', 'approval_decision', 'notification',
        'automation_state', 'connector', 'connector_delivery', 'member_pin', 'file_object', 'tenant_asset',
        'receipt_issuer', 'receipt_signatory_file', 'receipt_content', 'record_import', 'migration_profile',
        'migration_source', 'migration_key', 'migration_person_key', 'migration_attachment', 'record_share',
        'consent_event', 'erasure_request', 'published_report_signatory'
      ]),

      -- ngo_operator ----------------------------------------------------------
      -- Onboarding and lifecycle: organisations, their sign-in policy, their
      -- first administrator, and the audit trail of both.
      ('ngo_operator', 'select, insert, update', array[
        'tenant', 'app_user', 'password_token', 'tenant_auth_policy', 'tenant_auth_provider'
      ]),
      ('ngo_operator', 'select, update', array['tenant_member', 'refresh_token']),
      ('ngo_operator', 'select', array['definition', 'role', 'role_assignment', 'tenant_setting']),
      ('ngo_operator', 'select, insert, delete', array['tenant_auth_email_template']),
      ('ngo_operator', 'select, insert', array['audit_event'])
    ) as v(role_name, privileges, tables)
  loop
    -- Every serving login's group role must already exist.
    if not exists (select 1 from pg_roles where rolname = g.role_name) then
      raise exception '008_system_access: role % does not exist', g.role_name;
    end if;
    v_policy := case g.role_name when 'ngo_main_system' then 'system_access' else 'operator_access' end;

    foreach t in array g.tables loop
      if to_regclass(t) is null then
        raise exception '008_system_access: table % does not exist', t;
      end if;
      execute format('grant %s on %I to %I', g.privileges, t, g.role_name);

      -- A table with row-level security shows a role nothing until a policy names it.
      if exists (select 1 from pg_class c where c.oid = to_regclass(t) and c.relrowsecurity)
         and not exists (
           select 1 from pg_policies p
            where p.schemaname = current_schema() and p.tablename = t and p.policyname = v_policy
         ) then
        execute format('create policy %I on %I to %I using (true) with check (true)', v_policy, t, g.role_name);
      end if;
    end loop;
  end loop;
end
$$;

insert into schema_compatibility (schema_level, migration_name, compatibility)
values (8, '008_system_access.sql', 'additive');
