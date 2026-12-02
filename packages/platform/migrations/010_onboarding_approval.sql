-- 010_onboarding_approval: a new organisation can wait for a second operator before it is created.
--
-- Once two or more operators can onboard, a request is first recorded as awaiting_approval and nothing is
-- created. A different operator approves it, and approving is what starts provisioning. The request keeps who
-- asked, who decided, when and why, in the same row, so the audit and the console read one place.
--
--   - organisation_onboarding.state gains awaiting_approval, rejected, cancelled and expired.
--   - approval_expires_at: how long the request may wait. The console shows a request past this time as expired
--     without writing; it is recorded as expired the next time someone tries to decide it.
--   - approval_decision, decided_by, decided_by_operator_id, decided_at, decision_reason: the outcome.
--   - operator_step_up.action gains onboard, because approving needs the same one-use step-up as a close.
--
-- Existing rows have none of the new values and are unchanged. A rejected, cancelled or expired request keeps
-- its organisation code, so the code is not handed to someone else without a trace.

alter table organisation_onboarding drop constraint organisation_onboarding_state_check;
alter table organisation_onboarding add constraint organisation_onboarding_state_check
  check (state in ('awaiting_approval', 'provisioning', 'provisioning_failed', 'active', 'rejected', 'cancelled', 'expired'));

alter table organisation_onboarding
  add column approval_expires_at timestamptz,
  add column approval_decision text check (approval_decision in ('approved', 'rejected', 'cancelled', 'expired')),
  add column decided_by text,
  add column decided_by_operator_id uuid references operator_account(id),
  add column decided_at timestamptz,
  add column decision_reason text check (decision_reason is null or length(trim(decision_reason)) between 1 and 500);

alter table organisation_onboarding add constraint organisation_onboarding_waiting
  check (state <> 'awaiting_approval' or (approval_expires_at is not null and approval_decision is null));
alter table organisation_onboarding add constraint organisation_onboarding_decided
  check (approval_decision is null or decided_at is not null);
-- The second person is a different person: this is what the columns exist to guarantee. A request made without
-- a verified operator account (a deployment script) has no account id to compare, so the console's own check applies.
alter table organisation_onboarding add constraint organisation_onboarding_second_person
  check (approval_decision not in ('approved', 'rejected')
         or requested_by_operator_id is null
         or decided_by_operator_id is null
         or decided_by_operator_id <> requested_by_operator_id);

alter table operator_step_up drop constraint operator_step_up_action_check;
alter table operator_step_up add constraint operator_step_up_action_check
  check (action in ('suspend', 'reactivate', 'close', 'sign_in', 'operators', 'onboard'));

insert into schema_compatibility (schema_level, migration_name, compatibility)
values (10, '010_onboarding_approval.sql', 'additive');
