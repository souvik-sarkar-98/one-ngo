-- 013_file_link: one stored file can be linked to many owners: record fields, login accounts (tenant
-- members) and money accounts. Links made before this migration stay in file_object.record_id and
-- field_key, which the platform still reads. New links are written here only.
--
-- Breaking: a server that predates this migration reads only the old columns. It would take a shared
-- file for unlinked and clear its bytes, so those servers must be stopped before this migration runs.
--
-- The old columns are not dropped here. Copying their links into this table is a data write, which the
-- deploy path does not run; a later migration drops the columns once the copy has been done.

create table file_link (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant(id),
  file_id uuid not null references file_object(id),
  record_id uuid references record(id),
  member_user_id uuid,
  money_account_id uuid references money_account(id),
  field_key text not null check (length(field_key) between 1 and 100),
  created_by text not null,
  created_at timestamptz not null default now(),
  check (num_nonnulls(record_id, member_user_id, money_account_id) = 1),
  foreign key (tenant_id, member_user_id) references tenant_member(tenant_id, user_id),
  constraint file_link_unique unique nulls not distinct (file_id, record_id, member_user_id, money_account_id, field_key)
);
create index file_link_file on file_link (file_id);
create index file_link_record on file_link (tenant_id, record_id) where record_id is not null;
create index file_link_member on file_link (tenant_id, member_user_id) where member_user_id is not null;
create index file_link_money on file_link (tenant_id, money_account_id) where money_account_id is not null;

alter table file_link enable row level security;
create policy tenant_isolation on file_link
  using (tenant_id = (select app_tenant())) with check (tenant_id = (select app_tenant()));
grant select, insert, delete on file_link to app_runtime;
-- The main system role reads links for the retention scan and the organisation export (as 008 does for its tables).
grant select on file_link to ngo_main_system;
create policy system_access on file_link to ngo_main_system using (true) with check (true);

insert into schema_compatibility (schema_level, migration_name, compatibility)
values (13, '013_file_link.sql', 'breaking');
