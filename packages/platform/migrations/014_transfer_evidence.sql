-- 014_transfer_evidence: a money transfer can hold its evidence file (a receipt, a bank screenshot). A file link
-- gains a transfer owner, so the file stays with its transfer and is read by anyone who may read money accounts.
--
-- Breaking: a server that predates this migration reads a transfer's link as a money account link with no owner,
-- so every server must be at 14 before transfers take evidence files.

alter table file_link add column transfer_id uuid references transfer(id);
alter table file_link drop constraint file_link_check;
alter table file_link add constraint file_link_check check (num_nonnulls(record_id, member_user_id, money_account_id, transfer_id) = 1);
alter table file_link drop constraint file_link_unique;
alter table file_link add constraint file_link_unique unique nulls not distinct (file_id, record_id, member_user_id, money_account_id, transfer_id, field_key);
create index file_link_transfer on file_link (tenant_id, transfer_id) where transfer_id is not null;

insert into schema_compatibility (schema_level, migration_name, compatibility)
values (14, '014_transfer_evidence.sql', 'breaking');
