-- 009_console_extensions: what the operator console keeps beyond onboarding and the audit.
--
-- Everything here belongs to the console and is reachable only by ngo_operator (and the owner). Row-level
-- security has no policy for any other role, so neither app_runtime nor the main server sees these rows.
--
--   - organisation_close_request: closing an organisation needs a second operator; this is the request, its
--     decision and what closing would have ended when it was asked.
--   - operator_invitation: an operator is invited by email address and takes the invitation by signing in with
--     a provider that has verified that address. Nothing is sent from here.
--   - organisation_note, organisation_tag: what support knows about an organisation.
--   - organisation_schedule: a suspend or reactivate that runs later, as the operator who scheduled it.
--
-- The three views give the console a narrow read of organisation tables it must not read whole: the numbers on
-- an organisation's page, its first administrator, and whether each own sign-in provider can be used. A view
-- runs with its owner's rights, so granting the view does not grant the tables underneath.

create table organisation_close_request (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant(id),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'cancelled', 'expired')),
  reason text not null check (length(trim(reason)) between 1 and 500),
  export_choice text not null check (export_choice in ('exported', 'not_needed', 'declined')),
  impact jsonb not null default '{}'::jsonb,
  requested_by uuid not null references operator_account(id),
  requested_by_name text not null,
  requested_at timestamptz not null default now(),
  request_step_up_id uuid references operator_step_up(id),
  expires_at timestamptz not null,
  decided_by uuid references operator_account(id),
  decided_by_name text,
  decided_at timestamptz,
  decision_reason text check (decision_reason is null or length(trim(decision_reason)) between 1 and 500),
  check (expires_at > requested_at),
  check (status = 'pending' or decided_at is not null),
  -- The second person is a different person: this is what the table exists to guarantee.
  check (status not in ('approved', 'rejected') or (decided_by is not null and decided_by <> requested_by))
);
create unique index organisation_close_request_pending on organisation_close_request (tenant_id) where status = 'pending';
create index organisation_close_request_requested on organisation_close_request (requested_at desc);

create table operator_invitation (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email = lower(email) and length(email) between 3 and 254),
  display_name text not null check (length(trim(display_name)) between 1 and 200),
  actions text[] not null check (
    actions <@ array['onboard', 'status', 'retry', 'suspend', 'reactivate', 'close', 'sign_in', 'operators', 'audit']::text[]
  ),
  created_by uuid not null references operator_account(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_operator_id uuid references operator_account(id),
  revoked_at timestamptz,
  revoked_by uuid references operator_account(id),
  check (expires_at > created_at),
  check ((accepted_at is null) = (accepted_operator_id is null)),
  check ((revoked_at is null) = (revoked_by is null)),
  check (accepted_at is null or revoked_at is null)
);
-- One open invitation per address.
create unique index operator_invitation_open on operator_invitation (email) where accepted_at is null and revoked_at is null;

create table organisation_note (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant(id),
  body text not null check (length(trim(body)) between 1 and 1000),
  author_id uuid not null references operator_account(id),
  author_name text not null,
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  removed_by uuid references operator_account(id),
  check ((removed_at is null) = (removed_by is null))
);
create index organisation_note_tenant on organisation_note (tenant_id, created_at desc);

create table organisation_tag (
  tenant_id uuid not null references tenant(id),
  tag text not null check (tag ~ '^[a-z0-9][a-z0-9 _-]{0,29}$'),
  added_by uuid references operator_account(id),
  added_at timestamptz not null default now(),
  primary key (tenant_id, tag)
);

-- `evidence` is the verified identity of the operator who scheduled the change (provider, subject, sign-in time,
-- methods, session and step-up), so the run is audited as that operator's, not as nobody.
create table organisation_schedule (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant(id),
  action text not null check (action in ('suspend', 'reactivate')),
  run_at timestamptz not null,
  reason text not null check (length(trim(reason)) between 1 and 500),
  status text not null default 'scheduled' check (status in ('scheduled', 'done', 'failed', 'cancelled')),
  scheduled_by uuid not null references operator_account(id),
  scheduled_by_name text not null,
  scheduled_at timestamptz not null default now(),
  evidence jsonb not null,
  ran_at timestamptz,
  failure text,
  cancelled_by uuid references operator_account(id),
  check (status not in ('done', 'failed') or ran_at is not null),
  check ((status = 'cancelled') = (cancelled_by is not null))
);
create index organisation_schedule_due on organisation_schedule (run_at) where status = 'scheduled';
create index organisation_schedule_tenant on organisation_schedule (tenant_id, run_at);

create view operator_tenant_insight as
select t.id as tenant_id,
       (select count(*)::int from tenant_member m where m.tenant_id = t.id) as members,
       (select count(*)::int from tenant_member m where m.tenant_id = t.id and m.status = 'active') as active_members,
       (select max(m.last_signed_in_at) from tenant_member m where m.tenant_id = t.id) as last_member_sign_in_at,
       coalesce((select array_agg(x.module_key order by x.module_key) from tenant_module x where x.tenant_id = t.id and x.enabled), '{}'::text[]) as modules,
       (select count(*)::int from api_key k where k.tenant_id = t.id and k.revoked_at is null) as active_api_keys,
       (select count(distinct r.family_id)::int from refresh_token r where r.tenant_id = t.id and r.revoked_at is null and r.expires_at > now()) as open_sessions,
       (select max(a.at) from audit_event a where a.tenant_id = t.id) as last_activity_at,
       (select max(a.at) from audit_event a where a.tenant_id = t.id and a.action = 'data.exported') as last_export_at
  from tenant t;

-- The person onboarding made the administrator, or the earliest active holder of the administrator role.
create view operator_tenant_administrator as
select distinct on (a.tenant_id) a.tenant_id, coalesce(m.display_name, u.display_name) as name, u.email
  from role_assignment a
  join app_user u on u.id = a.user_id
  join tenant_member m on m.tenant_id = a.tenant_id and m.user_id = a.user_id
 where a.role_key = 'admin' and m.status = 'active'
 order by a.tenant_id, a.assigned_at, u.id;

-- An own sign-in provider that is switched on for sign-in. It is used only with a stored secret and at least
-- one allowed email domain; without either, sign-in skips it without a word.
create view operator_oidc_health as
select c.tenant_id, c.key as provider_key, coalesce(c.config->>'label', c.key) as label,
       (c.secret_enc is not null) as secret_set,
       coalesce(jsonb_array_length(case when jsonb_typeof(c.config->'allowedDomains') = 'array' then c.config->'allowedDomains' end), 0) as domain_count
  from connector c
 where c.type = 'oidc' and c.enabled
   and exists (select 1 from tenant_auth_provider p where p.tenant_id = c.tenant_id and p.provider_id = c.key and p.enabled);

alter table organisation_close_request enable row level security;
alter table operator_invitation enable row level security;
alter table organisation_note enable row level security;
alter table organisation_tag enable row level security;
alter table organisation_schedule enable row level security;

create policy operator_access on organisation_close_request to ngo_operator using (true) with check (true);
create policy operator_access on operator_invitation to ngo_operator using (true) with check (true);
create policy operator_access on organisation_note to ngo_operator using (true) with check (true);
create policy operator_access on organisation_tag to ngo_operator using (true) with check (true);
create policy operator_access on organisation_schedule to ngo_operator using (true) with check (true);

grant select, insert, update on organisation_close_request, operator_invitation, organisation_note, organisation_schedule to ngo_operator;
grant select, insert, delete on organisation_tag to ngo_operator;
grant select on operator_tenant_insight, operator_tenant_administrator, operator_oidc_health to ngo_operator;

insert into schema_compatibility (schema_level, migration_name, compatibility)
values (9, '009_console_extensions.sql', 'additive');
