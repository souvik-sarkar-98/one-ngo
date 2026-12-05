-- 012_short_lived_data: what retention needs to purge the short-lived tables nothing removed (review finding 5).
--
-- The rules themselves are in retention.ts: the main tick runs applyRetention as ngo_main_system, the console
-- tick runs applyOperatorRetention as ngo_operator. This file gives each role exactly the deletes its rules run:
--
--   - ngo_main_system: passkey challenges, notifications, finished jobs and their items, connector deliveries
--     and finished imports.
--   - ngo_operator: expired sign-in states, step-ups and sessions. A step-up or session the platform audit
--     points at is never deleted (the audit row keeps its foreign key); retention clears an ended session's
--     encrypted provider tokens instead.
--   - organisation_onboarding.input may be null: the request's contents are cleared some time after it ends,
--     and the row stays as the record of who asked and who decided.
--
-- platform_audit stays append-only. app_purge_security_events() deletes only the console's anonymous
-- security events ('security.' actions with no operator account), older than at least the 7 days Home counts
-- refused sign-ins over, and the trigger refuses every other change or delete, the owner's included.
--
-- tenant_bind_key had no sign of life: a process that crashed left its key for ever. A process now records
-- refreshed_at when it registers and again at most hourly while it serves (pg-database.ts), and re-registers
-- if its key has gone. app_purge_tenant_bind_keys() removes keys not refreshed for at least 24 hours. A key
-- registered by a server older than this file has no refreshed_at and is never removed.
--
-- The new indexes support the purge filters on tables that keep growing, and the foreign-key checks a session
-- or step-up delete makes on platform_audit. The migration runs in one transaction, so they cannot be built
-- concurrently here; these tables are small on today's installations. On a large one, build each concurrently
-- with the same name first, and `if not exists` makes it a no-op here. The operator sign-in tables, onboarding
-- and tenant_bind_key stay small once purged, so they get none; passkey_challenge keeps its expiry index (002).
--
-- The column and table changes come last: their locks are held only until the commit that follows.

-- ngo_main_system -------------------------------------------------------------------------------------------

grant delete on passkey_challenge, notification, job, job_item, connector_delivery, record_import to ngo_main_system;

create function app_refresh_tenant_bind_key(p_key_hash text) returns void
language plpgsql volatile security definer set search_path from current as $$
begin
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid tenant bind key hash' using errcode = '22023';
  end if;
  insert into tenant_bind_key (key_hash, refreshed_at) values (p_key_hash, now())
    on conflict (key_hash) do update set refreshed_at = now();
end
$$;

create function app_purge_tenant_bind_keys(p_idle_hours integer) returns integer
language plpgsql volatile security definer set search_path from current as $$
declare
  n integer;
begin
  delete from tenant_bind_key
   where refreshed_at < now() - make_interval(hours => greatest(coalesce(p_idle_hours, 0), 24));
  get diagnostics n = row_count;
  return n;
end
$$;

revoke all on function app_refresh_tenant_bind_key(text), app_purge_tenant_bind_keys(integer) from public;
grant execute on function app_refresh_tenant_bind_key(text) to ngo_main_system, ngo_operator;
grant execute on function app_purge_tenant_bind_keys(integer) to ngo_main_system;

-- ngo_operator ----------------------------------------------------------------------------------------------

grant delete on operator_login_state, operator_session, operator_step_up to ngo_operator;

create or replace function platform_audit_is_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE'
     and current_setting('app.platform_audit_purge', true) = 'security'
     and old.action like 'security.%'
     and old.operator_account_id is null and old.operator_session_id is null and old.step_up_id is null then
    return old;
  end if;
  raise exception 'platform audit entries cannot be changed or deleted' using errcode = 'P0001';
end
$$;

create function app_purge_security_events(p_days integer, p_limit integer) returns integer
language plpgsql volatile security definer set search_path from current as $$
declare
  n integer;
begin
  perform set_config('app.platform_audit_purge', 'security', true);
  delete from platform_audit
   where id in (
     select a.id from platform_audit a
      where a.action like 'security.%' and a.operator_account_id is null
        and a.operator_session_id is null and a.step_up_id is null
        and a.at < now() - make_interval(days => greatest(coalesce(p_days, 0), 7))
      order by a.at
      limit least(greatest(coalesce(p_limit, 1), 1), 10000)
   );
  get diagnostics n = row_count;
  perform set_config('app.platform_audit_purge', '', true);
  return n;
end
$$;
revoke all on function app_purge_security_events(integer, integer) from public;
grant execute on function app_purge_security_events(integer, integer) to ngo_operator;

-- Indexes ---------------------------------------------------------------------------------------------------

create index if not exists notification_created on notification (created_at);
create index if not exists job_finished on job (finished_at) where status in ('done', 'failed', 'cancelled');
create index if not exists record_import_job on record_import (job_id) where job_id is not null;
create index if not exists connector_delivery_created on connector_delivery (created_at);
create index if not exists platform_audit_security_at on platform_audit (at)
  where action like 'security.%' and operator_account_id is null;
create index if not exists platform_audit_session on platform_audit (operator_session_id) where operator_session_id is not null;
create index if not exists platform_audit_step_up on platform_audit (step_up_id) where step_up_id is not null;
-- The console's activity list orders by at, and the operator_tenant_insight view (009) reads each organisation's
-- last export.
create index if not exists platform_audit_at on platform_audit (at desc, id desc);
create index if not exists audit_event_data_exported on audit_event (tenant_id, at) where action = 'data.exported';

-- Column changes --------------------------------------------------------------------------------------------

alter table organisation_onboarding alter column input drop not null;
alter table tenant_bind_key add column refreshed_at timestamptz;

insert into schema_compatibility (schema_level, migration_name, compatibility)
values (12, '012_short_lived_data.sql', 'additive');
