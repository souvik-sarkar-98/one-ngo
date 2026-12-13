-- Local development seed for the financial framework.
-- npm run dev runs this file after operator. A row that is already stored is skipped and reported.
-- That skip is a notice, not an error. An existing organisation is left unchanged.
-- @password Password@01
-- The block stores the scrypt hash of that password.
-- Sign in as admin@finance.local. If admin@demo.local already exists, that person can open this organisation too.
--
-- Story: Finance Demo Trust keeps a closed prior year and an open current year (April to March).
-- Opening funds 500000 sit in the bank. The prior year then took donations, a membership fee,
-- interest, programme and office costs, moved 10000 to cash, and spent 5000 of that on travel.
-- That year closes with bank 620000, cash 5000, and a surplus of 125000.
-- The current year adds donations (bank and cash), a membership fee, interest, workshop fees,
-- programme, office and travel costs, and a further 3000 moved to cash.
-- As on today the money page shows bank 690700 and cash 9300.
-- The trial balance includes Surplus from earlier years 125000 (credit) and balances at 723700.
-- Income and expenditure for the current year: income 98700, expenditure 23700, surplus 75000.
-- The balance sheet as on today: assets 700000, opening funds 500000, accumulated surplus 200000.
-- Pending, cancelled, expected, draft, submitted, approved and rejected rows are not in the books.
-- Keep the installed versions in step with the module manifests:
-- members 1.22.0, donations 0.15.0, earnings 1.2.3, expenses 1.3.1, statutory-books 0.2.2.
-- @organisation finance
do $seed$
declare
  v_tenant uuid;
  v_user uuid;
  v_admin uuid;
  v_meera_user uuid;
  v_arun_user uuid;
  v_email text;
  v_name text;
  v_role text;
  v_count int;
  v_expected int;
  v_changed boolean := false;
  v_hash text := 'scrypt$16384$8$1$t-HA_-4SNFZ4kKvN$WP-4--bYkmoWxrem4v_S3-O3ZcMhLHaDFfzUKxitmp0';
  v_today date := current_date;
  v_fy_start int;
  v_fy text;
  v_prior_fy text;
  v_fy_start_date date;
  v_prior_period uuid;
  v_current_period uuid;
  v_person record;
  v_mod record;
  v_row record;
  v_donor_schema int;
  v_donation_schema int;
  v_member_schema int;
  v_fee_schema int;
  v_earning_schema int;
  v_expense_schema int;
  v_py_open date;
  v_py_jun18 date;
  v_py_jul01 date;
  v_py_aug12 date;
  v_py_sep30 date;
  v_py_nov03 date;
  v_py_dec04 date;
  v_py_jan20 date;
  v_py_feb11 date;
  v_cy_join date;
  v_cy_apr22 date;
  v_cy_apr30 date;
  v_cy_may09 date;
  v_cy_jun02 date;
  v_cy_jun30 date;
  v_cy_jul14 date;
  v_cy_aug18 date;
  v_cy_sep07 date;
  v_cy_oct12 date;
  v_cy_nov03 date;
  v_data jsonb;
  v_number text;
  v_fy_label text;
  v_entry uuid;
  v_dr uuid;
  v_cr uuid;
  v_bank_money uuid;
  v_cash_money uuid;
  v_issuer jsonb;
  v_receipt uuid;
  v_receipt_seq int := 0;
  v_receipt_series text;
  v_receipt_period text;
  v_prefix text;
  v_bank_bal numeric;
  v_cash_bal numeric;
  v_funds numeric;
  v_prior_surplus numeric;
  v_current_surplus numeric;
  v_meera_mid text;
  v_arun_mid text;
  v_ananya uuid := 'c3000000-0000-4000-8000-000000000011';
  v_lakeside uuid := 'c3000000-0000-4000-8000-000000000012';
  v_ravi uuid := 'c3000000-0000-4000-8000-000000000013';
  v_kiran uuid := 'c3000000-0000-4000-8000-000000000014';
  v_meera uuid := 'c3000000-0000-4000-8000-000000000001';
  v_arun uuid := 'c3000000-0000-4000-8000-000000000002';
begin
  -- Create the organisation. An existing key is left unchanged: this reports
  -- the skip and stops, so the rest of the seed does not write over it.
  v_tenant := null;
  insert into tenant (key, name, legal_name, region)
  values ('finance', 'Finance Demo Trust', 'Finance Demo Trust', 'asia-south1')
  on conflict (key) do nothing
  returning id into v_tenant;
  if v_tenant is null then
    raise notice 'Skipping organisation finance: it already exists.';
    return;
  end if;
  v_changed := true;

  -- Roles the books, claims and statements need. Administrator is customised.
  -- The others match the shipped modules, so a later module update may refresh them.
  insert into role (tenant_id, key, label, permissions, require_two_step, customised)
  values
    (v_tenant, 'admin', 'Administrator', array['*']::text[], false, true),
    (v_tenant, 'finance', 'Donations Manager', array[
      'record:donor:*', 'record:member:read', 'record:donation:*', 'record:donation:transition:*', 'record:donation:action:*',
      'payments:create', 'payments:confirm', 'money:accounts:read', 'money:reconcile', 'ledger:read', 'people:read',
      'report:donationSummary:run', 'report:donationRegister:run'
    ]::text[], false, false),
    (v_tenant, 'expense-approver', 'Expenses Manager', array[
      'record:expenseClaim:*', 'record:expenseClaim:transition:*', 'money:accounts:read', 'report:expenseRegister:run'
    ]::text[], false, false),
    (v_tenant, 'earnings-manager', 'Earnings Manager', array[
      'record:earning:*', 'record:earning:transition:*', 'money:accounts:read', 'report:earningsRegister:run'
    ]::text[], false, false),
    (v_tenant, 'membership-manager', 'Members Manager', array[
      'record:member:read', 'record:member:update', 'record:member:export', 'record:member:transition:*',
      'record:membershipFee:*', 'record:membershipFee:transition:*', 'record:membershipRequest:*',
      'members:manage', 'roles:grant', 'people:read', 'report:memberRegister:run', 'report:membershipFeeRegister:run'
    ]::text[], false, false),
    (v_tenant, 'statutory-viewer', 'Statutory accounts', array['report:balanceSheet:run']::text[], false, false)
  on conflict (tenant_id, key) do nothing;
  get diagnostics v_count = row_count;
  if v_count < 6 then
    raise notice 'Skipping % role(s) for organisation finance: they already exist.', 6 - v_count;
  end if;

  -- Chart the statutory statements read. An existing account code is skipped and reported.
  insert into ledger_account (tenant_id, code, name, type)
  values
    (v_tenant, 'BANK', 'Bank account', 'asset'),
    (v_tenant, 'CASH', 'Cash in hand', 'asset'),
    (v_tenant, 'OPENING_FUNDS', 'Opening funds', 'equity'),
    (v_tenant, 'DONATION_INCOME', 'Donations received', 'income'),
    (v_tenant, 'MEM_FEES', 'Membership fees', 'income'),
    (v_tenant, 'EARN_INTEREST', 'Interest earned', 'income'),
    (v_tenant, 'EARN_SALES', 'Sales income', 'income'),
    (v_tenant, 'EARN_FEES', 'Service fees', 'income'),
    (v_tenant, 'EARN_OTHER', 'Other earnings', 'income'),
    (v_tenant, 'EXP_ADMIN', 'Administration expenses', 'expense'),
    (v_tenant, 'EXP_PROGRAM', 'Programme expenses', 'expense'),
    (v_tenant, 'EXP_TRAVEL', 'Travel expenses', 'expense'),
    (v_tenant, 'EXP_OTHER', 'Other expenses', 'expense')
  on conflict (tenant_id, code) do nothing;
  get diagnostics v_count = row_count;
  if v_count < 13 then
    raise notice 'Skipping % ledger account(s) for organisation finance: they already exist.', 13 - v_count;
  end if;

  -- The bank and the cash box. Each is tied to its own ledger account.
  insert into money_account (tenant_id, key, name, kind, ledger_account_id, upi_id, allow_negative, created_by)
  select v_tenant, 'upi', 'Main bank account', 'bank', a.id, 'financedemo@oksbi', false, 'seed'
    from ledger_account a
   where a.tenant_id = v_tenant and a.code = 'BANK'
  union all
  select v_tenant, 'cash', 'Cash in hand', 'cash', a.id, null, false, 'seed'
    from ledger_account a
   where a.tenant_id = v_tenant and a.code = 'CASH';
  select id into v_bank_money from money_account where tenant_id = v_tenant and key = 'upi';
  select id into v_cash_money from money_account where tenant_id = v_tenant and key = 'cash';
  if v_bank_money is null or v_cash_money is null then
    raise exception 'The bank and cash money accounts were not created.';
  end if;

  insert into receipt_series (tenant_id, key, prefix, label, reset)
  values
    (v_tenant, 'donation-receipt', 'RCPT', 'Donation acknowledgement', 'fiscal_year'),
    (v_tenant, 'membership-receipt', 'MEM', 'Membership fee receipt', 'fiscal_year')
  on conflict (tenant_id, key) do nothing;

  -- Install the modules the statements are built from, and copy each published definition.
  for v_mod in
    select * from (values
      ('members', '1.22.0'),
      ('donations', '0.15.0'),
      ('earnings', '1.2.3'),
      ('expenses', '1.3.1'),
      ('statutory-books', '0.2.2')
    ) as m(key, version)
  loop
    select count(*) into v_expected
      from definition d
     where d.tenant_id is null and d.module_key = v_mod.key and d.status = 'published';
    if v_expected = 0 then
      raise exception 'The % module is not published. Run the deploy step before seeding.', v_mod.key;
    end if;
    insert into tenant_module (tenant_id, module_key, module_version)
    values (v_tenant, v_mod.key, v_mod.version)
    on conflict (tenant_id, module_key) do nothing;
    insert into definition (
      tenant_id, module_key, kind, key, version, base_version, status, body, checksum, created_by, published_by, published_at
    )
    select v_tenant, d.module_key, d.kind, d.key, 1, d.version, 'published', d.body, d.checksum, 'seed', 'seed', now()
      from definition d
     where d.tenant_id is null and d.module_key = v_mod.key and d.status = 'published'
       and not exists (
         select 1 from definition existing
          where existing.tenant_id = v_tenant
            and existing.kind = d.kind
            and existing.key = d.key
            and existing.status = 'published'
       );
  end loop;

  select version into v_donor_schema from definition
   where tenant_id = v_tenant and kind = 'recordType' and key = 'donor' and status = 'published';
  select version into v_donation_schema from definition
   where tenant_id = v_tenant and kind = 'recordType' and key = 'donation' and status = 'published';
  select version into v_member_schema from definition
   where tenant_id = v_tenant and kind = 'recordType' and key = 'member' and status = 'published';
  select version into v_fee_schema from definition
   where tenant_id = v_tenant and kind = 'recordType' and key = 'membershipFee' and status = 'published';
  select version into v_earning_schema from definition
   where tenant_id = v_tenant and kind = 'recordType' and key = 'earning' and status = 'published';
  select version into v_expense_schema from definition
   where tenant_id = v_tenant and kind = 'recordType' and key = 'expenseClaim' and status = 'published';
  if v_donor_schema is null or v_donation_schema is null or v_member_schema is null
     or v_fee_schema is null or v_earning_schema is null or v_expense_schema is null then
    raise exception 'A record type for the financial seed was not published for this organisation.';
  end if;

  -- Financial year starts in April. Open the prior year and the year that holds today.
  insert into tenant_setting (tenant_id, key, value, updated_by)
  values (v_tenant, 'finance.financialYearStartMonth', to_jsonb(4), 'seed')
  on conflict (tenant_id, key) do nothing;

  v_fy_start := case when extract(month from v_today) >= 4 then extract(year from v_today)::int else extract(year from v_today)::int - 1 end;
  v_fy := v_fy_start::text || '-' || lpad(((v_fy_start + 1) % 100)::text, 2, '0');
  v_prior_fy := (v_fy_start - 1)::text || '-' || lpad((v_fy_start % 100)::text, 2, '0');
  v_fy_start_date := make_date(v_fy_start, 4, 1);
  insert into fiscal_period (tenant_id, key, starts_on, ends_on)
  values (v_tenant, v_prior_fy, make_date(v_fy_start - 1, 4, 1), make_date(v_fy_start, 3, 31))
  returning id into v_prior_period;
  insert into fiscal_period (tenant_id, key, starts_on, ends_on)
  values (v_tenant, v_fy, v_fy_start_date, make_date(v_fy_start + 1, 3, 31))
  returning id into v_current_period;

  -- Dates used on the sample rows. Current-year dates are never after today,
  -- so a run early in the year still lands inside the open period.
  v_py_open := make_date(v_fy_start - 1, 4, 1);
  v_py_jun18 := make_date(v_fy_start - 1, 6, 18);
  v_py_jul01 := make_date(v_fy_start - 1, 7, 1);
  v_py_aug12 := make_date(v_fy_start - 1, 8, 12);
  v_py_sep30 := make_date(v_fy_start - 1, 9, 30);
  v_py_nov03 := make_date(v_fy_start - 1, 11, 3);
  v_py_dec04 := make_date(v_fy_start - 1, 12, 4);
  v_py_jan20 := make_date(v_fy_start, 1, 20);
  v_py_feb11 := make_date(v_fy_start, 2, 11);
  v_cy_join := least(v_today, make_date(v_fy_start, 4, 2));
  v_cy_apr22 := least(v_today, make_date(v_fy_start, 4, 22));
  v_cy_apr30 := least(v_today, make_date(v_fy_start, 4, 30));
  v_cy_may09 := least(v_today, make_date(v_fy_start, 5, 9));
  v_cy_jun02 := least(v_today, make_date(v_fy_start, 6, 2));
  v_cy_jun30 := least(v_today, make_date(v_fy_start, 6, 30));
  v_cy_jul14 := least(v_today, make_date(v_fy_start, 7, 14));
  v_cy_aug18 := least(v_today, make_date(v_fy_start, 8, 18));
  v_cy_sep07 := least(v_today, make_date(v_fy_start, 9, 7));
  v_cy_oct12 := least(v_today, make_date(v_fy_start, 10, 12));
  v_cy_nov03 := least(v_today, make_date(v_fy_start, 11, 3));
  v_meera_mid := 'NM' || to_char(v_py_open, 'YYMM') || 'MS001';
  v_arun_mid := 'NM' || to_char(v_cy_join, 'YYMM') || 'AD001';

  -- People who can sign in. Meera and Arun are the members on the fee records.
  -- The account is shared by every organisation, so an existing email is kept.
  for v_person in
    select * from (values
      ('admin@finance.local', 'Finance Admin'),
      ('meera@finance.local', 'Meera Shah'),
      ('arun@finance.local', 'Arun Desai')
    ) as m(email, display_name)
  loop
    v_email := v_person.email;
    v_name := v_person.display_name;
    insert into app_user (email, display_name, password_hash)
    values (v_email, v_name, v_hash)
    on conflict ((lower(email))) do nothing;
    get diagnostics v_count = row_count;
    if v_count = 0 then
      raise notice 'Skipping user %: it already exists.', v_email;
    end if;
    select id into v_user from app_user where lower(email) = lower(v_email);
    insert into tenant_member (tenant_id, user_id, display_name)
    values (v_tenant, v_user, v_name)
    on conflict (tenant_id, user_id) do nothing;
  end loop;

  select id into v_admin from app_user where lower(email) = 'admin@finance.local';
  select id into v_meera_user from app_user where lower(email) = 'meera@finance.local';
  select id into v_arun_user from app_user where lower(email) = 'arun@finance.local';
  if v_admin is null or v_meera_user is null or v_arun_user is null then
    raise exception 'A sample person for organisation finance was not created.';
  end if;

  -- The administrator can approve a claim and open every financial screen.
  -- Approval steps look for the role itself, not only the administrator permission.
  for v_role in
    select unnest(array['admin', 'finance', 'expense-approver', 'earnings-manager', 'membership-manager', 'statutory-viewer'])
  loop
    insert into role_assignment (tenant_id, user_id, role_key, assigned_by)
    values (v_tenant, v_admin, v_role, 'seed')
    on conflict (tenant_id, user_id, role_key) do nothing;
  end loop;

  -- Someone who already signs in to Demo Foundation can open this organisation as well.
  select id into v_user from app_user where lower(email) = 'admin@demo.local';
  if v_user is not null then
    insert into tenant_member (tenant_id, user_id, display_name)
    values (v_tenant, v_user, 'Demo Admin')
    on conflict (tenant_id, user_id) do nothing;
    for v_role in
      select unnest(array['admin', 'finance', 'expense-approver', 'earnings-manager', 'membership-manager', 'statutory-viewer'])
    loop
      insert into role_assignment (tenant_id, user_id, role_key, assigned_by)
      values (v_tenant, v_user, v_role, 'seed')
      on conflict (tenant_id, user_id, role_key) do nothing;
    end loop;
  end if;

  -- Donors. Totals count paid donations only, which is what the donor page rolls up.
  insert into record (id, tenant_id, type_key, schema_version, number, data, search_text, created_by)
  values
    (
      v_ananya, v_tenant, 'donor', v_donor_schema, 'DNR/00001',
      jsonb_build_object(
        'donorType', 'individual', 'name', 'Ananya Deshpande', 'email', 'ananya@donor.example',
        'phone', '+91 98450 11001', 'pan', 'ANANY1234A', 'city', 'Pune',
        'totalGiven', 145000, 'donationCount', 2
      ),
      lower('DNR/00001 Ananya Deshpande ananya@donor.example'),
      'seed'
    ),
    (
      v_lakeside, v_tenant, 'donor', v_donor_schema, 'DNR/00002',
      jsonb_build_object(
        'donorType', 'organisation', 'name', 'Lakeside School', 'contactPerson', 'Head of accounts',
        'email', 'accounts@lakeside.example', 'city', 'Pune',
        'totalGiven', 80000, 'donationCount', 1
      ),
      lower('DNR/00002 Lakeside School accounts@lakeside.example'),
      'seed'
    ),
    (
      v_ravi, v_tenant, 'donor', v_donor_schema, 'DNR/00003',
      jsonb_build_object(
        'donorType', 'individual', 'name', 'Ravi Menon', 'email', 'ravi@donor.example',
        'phone', '+91 98450 11002', 'pan', 'RAVIK1234B', 'city', 'Pune',
        'totalGiven', 50000, 'donationCount', 1
      ),
      lower('DNR/00003 Ravi Menon ravi@donor.example'),
      'seed'
    ),
    (
      v_kiran, v_tenant, 'donor', v_donor_schema, 'DNR/00004',
      jsonb_build_object(
        'donorType', 'individual', 'name', 'Kiran Rao', 'email', 'kiran@donor.example',
        'phone', '+91 98450 11003', 'city', 'Pune',
        'totalGiven', 2500, 'donationCount', 1
      ),
      lower('DNR/00004 Kiran Rao kiran@donor.example'),
      'seed'
    );

  -- Members whose fees are in the books. The login is their person id.
  insert into record (id, tenant_id, type_key, schema_version, number, status, data, workflow_key, search_text, created_by)
  values
    (
      v_meera, v_tenant, 'member', v_member_schema, 'MBR/00001', 'active',
      jsonb_build_object(
        'login', v_meera_user::text, 'memberId', v_meera_mid, 'name', 'Meera Shah',
        'firstName', 'Meera', 'lastName', 'Shah', 'designation', 'Treasurer',
        'joinedOn', to_char(v_py_open, 'YYYY-MM-DD'), 'email', 'meera@finance.local',
        'phone', '+91 98220 22001', 'city', 'Pune', 'state', 'Maharashtra', 'country', 'India',
        'joiningFee', 20000, 'createDonor', false, 'pan', 'MEERA1234C',
        'feesPaid', 1, 'feesTotal', 20000
      ),
      'memberStatus',
      lower('MBR/00001 Meera Shah meera@finance.local'),
      'seed'
    ),
    (
      v_arun, v_tenant, 'member', v_member_schema, 'MBR/00002', 'active',
      jsonb_build_object(
        'login', v_arun_user::text, 'memberId', v_arun_mid, 'name', 'Arun Desai',
        'firstName', 'Arun', 'lastName', 'Desai', 'designation', 'Member',
        'joinedOn', to_char(v_cy_join, 'YYYY-MM-DD'), 'email', 'arun@finance.local',
        'phone', '+91 98220 22002', 'city', 'Pune', 'state', 'Maharashtra', 'country', 'India',
        'joiningFee', 5000, 'createDonor', false,
        'feesPaid', 1, 'feesTotal', 5000
      ),
      'memberStatus',
      lower('MBR/00002 Arun Desai arun@finance.local'),
      'seed'
    );

  -- Donations. Paid rows are posted below. Pending and cancelled are not.
  for v_row in
    select * from (values
      ('c3000000-0000-4000-8000-000000000021'::uuid, 'prior', 1, v_ananya, 'Ananya Deshpande'::text, 'ananya@donor.example'::text, 'individual'::text, 'ANANY1234A'::text, 120000::numeric, 'paid'::text, 'upi'::text, 'BANK'::text, v_py_jun18, 'UPI-AN-0618'::text),
      ('c3000000-0000-4000-8000-000000000022'::uuid, 'prior', 2, v_lakeside, 'Lakeside School', 'accounts@lakeside.example', 'organisation', null::text, 80000, 'paid', 'bank_transfer', 'BANK', v_py_nov03, 'NEFT-LS-1103'),
      ('c3000000-0000-4000-8000-000000000023'::uuid, 'current', 1, v_ravi, 'Ravi Menon', 'ravi@donor.example', 'individual', 'RAVIK1234B', 50000, 'paid', 'upi', 'BANK', v_cy_apr22, 'UPI-RM-0422'),
      ('c3000000-0000-4000-8000-000000000024'::uuid, 'current', 2, v_ananya, 'Ananya Deshpande', 'ananya@donor.example', 'individual', 'ANANY1234A', 25000, 'paid', 'bank_transfer', 'BANK', v_cy_jul14, 'NEFT-AN-0714'),
      ('c3000000-0000-4000-8000-000000000025'::uuid, 'current', 3, v_kiran, 'Kiran Rao', 'kiran@donor.example', 'individual', null::text, 2500, 'paid', 'cash', 'CASH', v_cy_may09, null::text),
      ('c3000000-0000-4000-8000-000000000026'::uuid, 'current', 4, v_ravi, 'Ravi Menon', 'ravi@donor.example', 'individual', 'RAVIK1234B', 10000, 'pending', null::text, null::text, null::date, null::text),
      ('c3000000-0000-4000-8000-000000000027'::uuid, 'current', 5, v_kiran, 'Kiran Rao', 'kiran@donor.example', 'individual', null::text, 1000, 'cancelled', null::text, null::text, null::date, null::text)
    ) as d(id, period_key, seq, donor_id, donor_name, donor_email, donor_type, donor_pan, amount, status, method, received_in, paid_on, reference)
  loop
    v_fy_label := case when v_row.period_key = 'prior' then v_prior_fy else v_fy end;
    v_number := 'DON/' || v_fy_label || '/' || lpad(v_row.seq::text, 5, '0');
    v_data := jsonb_build_object(
      'donor', v_row.donor_id, 'donorType', v_row.donor_type, 'donorName', v_row.donor_name,
      'donorEmail', v_row.donor_email, 'amount', v_row.amount, 'donationType', 'onetime',
      'fee', 0, 'netAmount', v_row.amount
    );
    if v_row.donor_pan is not null then
      v_data := v_data || jsonb_build_object('donorPan', v_row.donor_pan);
    end if;
    if v_row.status = 'paid' then
      v_data := v_data || jsonb_build_object(
        'method', v_row.method,
        'paidOn', to_char(v_row.paid_on, 'YYYY-MM-DD'),
        'receivedIn', v_row.received_in
      );
      if v_row.reference is not null then
        v_data := v_data || jsonb_build_object('reference', v_row.reference);
      end if;
    end if;
    insert into record (id, tenant_id, type_key, schema_version, number, status, data, workflow_key, search_text, created_by)
    values (
      v_row.id, v_tenant, 'donation', v_donation_schema, v_number, v_row.status, v_data, 'donation',
      lower(v_number || ' ' || v_row.donor_name || ' ' || v_row.amount::text),
      'seed'
    );
  end loop;

  -- Membership fees, both paid into the bank.
  for v_row in
    select * from (values
      ('c3000000-0000-4000-8000-000000000031'::uuid, 'prior', 1, v_meera, 'Meera Shah'::text, 'meera@finance.local'::text, 20000::numeric, 'bank_transfer'::text, 'BANK'::text, v_py_jul01, 'NEFT-MEM-0701'::text),
      ('c3000000-0000-4000-8000-000000000032'::uuid, 'current', 1, v_arun, 'Arun Desai', 'arun@finance.local', 5000, 'upi', 'BANK', v_cy_jun02, 'UPI-AD-0602')
    ) as f(id, period_key, seq, member_id, member_name, member_email, amount, method, paid_to, paid_on, reference)
  loop
    v_fy_label := case when v_row.period_key = 'prior' then v_prior_fy else v_fy end;
    v_number := 'MFEE/' || v_fy_label || '/' || lpad(v_row.seq::text, 5, '0');
    insert into record (id, tenant_id, type_key, schema_version, number, status, data, workflow_key, search_text, created_by)
    values (
      v_row.id, v_tenant, 'membershipFee', v_fee_schema, v_number, 'paid',
      jsonb_build_object(
        'member', v_row.member_id, 'memberName', v_row.member_name, 'memberEmail', v_row.member_email,
        'amount', v_row.amount, 'paidTo', v_row.paid_to, 'method', v_row.method,
        'paidOn', to_char(v_row.paid_on, 'YYYY-MM-DD'), 'reference', v_row.reference
      ),
      'membershipFee',
      lower(v_number || ' ' || v_row.member_name || ' ' || v_row.amount::text),
      'seed'
    );
  end loop;

  -- Earnings other than donations and fees. The book stall is expected and is not posted.
  for v_row in
    select * from (values
      ('c3000000-0000-4000-8000-000000000041'::uuid, 'prior', 1, 'Savings account interest'::text, 'interest'::text, 'State Bank of India'::text, 5000::numeric, 'received'::text, 'BANK'::text, v_py_sep30),
      ('c3000000-0000-4000-8000-000000000042'::uuid, 'current', 1, 'Savings account interest', 'interest', 'State Bank of India', 1200, 'received', 'BANK', v_cy_jun30),
      ('c3000000-0000-4000-8000-000000000043'::uuid, 'current', 2, 'Workshop fees', 'fees', 'Community workshop', 15000, 'received', 'BANK', v_cy_aug18),
      ('c3000000-0000-4000-8000-000000000044'::uuid, 'current', 3, 'Book stall sales', 'sales', 'Annual fair', 8000, 'expected', null::text, null::date)
    ) as g(id, period_key, seq, title, category, source, amount, status, received_in, received_on)
  loop
    v_fy_label := case when v_row.period_key = 'prior' then v_prior_fy else v_fy end;
    v_number := 'ERN/' || v_fy_label || '/' || lpad(v_row.seq::text, 5, '0');
    v_data := jsonb_build_object(
      'title', v_row.title, 'category', v_row.category, 'source', v_row.source, 'amount', v_row.amount
    );
    if v_row.status = 'received' then
      v_data := v_data || jsonb_build_object(
        'receivedIn', v_row.received_in,
        'receivedOn', to_char(v_row.received_on, 'YYYY-MM-DD')
      );
    end if;
    insert into record (id, tenant_id, type_key, schema_version, number, status, data, workflow_key, search_text, created_by)
    values (
      v_row.id, v_tenant, 'earning', v_earning_schema, v_number, v_row.status, v_data, 'earning',
      lower(v_number || ' ' || v_row.title || ' ' || v_row.amount::text),
      'seed'
    );
  end loop;

  -- Expense claims. Only paid claims are posted. The others exercise the workflow.
  for v_row in
    select * from (values
      ('c3000000-0000-4000-8000-000000000051'::uuid, 'prior', 1, 'School kit purchase'::text, 'programme'::text, 80000::numeric, 'paid'::text, 'BANK'::text, v_py_aug12, 'NEFT-EXP-0812'::text, null::text),
      ('c3000000-0000-4000-8000-000000000052'::uuid, 'prior', 2, 'Office rent', 'admin', 15000, 'paid', 'BANK', v_py_dec04, 'NEFT-EXP-1204', null::text),
      ('c3000000-0000-4000-8000-000000000053'::uuid, 'prior', 3, 'Field visit to partner schools', 'travel', 5000, 'paid', 'CASH', v_py_feb11, null::text, null::text),
      ('c3000000-0000-4000-8000-000000000054'::uuid, 'current', 1, 'School supplies for the term', 'programme', 18000, 'paid', 'BANK', v_cy_sep07, 'NEFT-EXP-0907', null::text),
      ('c3000000-0000-4000-8000-000000000055'::uuid, 'current', 2, 'Printer and stationery', 'admin', 4500, 'paid', 'BANK', v_cy_oct12, 'NEFT-EXP-1012', null::text),
      ('c3000000-0000-4000-8000-000000000056'::uuid, 'current', 3, 'Visit to the community centre', 'travel', 1200, 'paid', 'CASH', v_cy_nov03, null::text, null::text),
      ('c3000000-0000-4000-8000-000000000057'::uuid, 'current', 4, 'Banner printing', 'admin', 3000, 'draft', null::text, v_today, null::text, null::text),
      ('c3000000-0000-4000-8000-000000000058'::uuid, 'current', 5, 'Community lunch', 'programme', 6000, 'submitted', null::text, v_today, null::text, null::text),
      ('c3000000-0000-4000-8000-000000000059'::uuid, 'current', 6, 'Hall hire', 'other', 2000, 'approved', null::text, v_today, null::text, null::text),
      ('c3000000-0000-4000-8000-00000000005a'::uuid, 'current', 7, 'Personal taxi', 'travel', 1500, 'rejected', null::text, v_today, null::text, 'The bill is for a personal trip, so the claim is not an organisation expense.'::text)
    ) as c(id, period_key, seq, title, category, amount, status, paid_from, spent_on, reference, notes)
  loop
    v_fy_label := case when v_row.period_key = 'prior' then v_prior_fy else v_fy end;
    v_number := 'EXP/' || v_fy_label || '/' || lpad(v_row.seq::text, 5, '0');
    v_data := jsonb_build_object(
      'title', v_row.title, 'category', v_row.category, 'amount', v_row.amount,
      'claimedOn', to_char(v_row.spent_on, 'YYYY-MM-DD')
    );
    if v_row.notes is not null then
      v_data := v_data || jsonb_build_object('notes', v_row.notes);
    end if;
    if v_row.status = 'paid' then
      v_data := v_data || jsonb_build_object(
        'paidFrom', v_row.paid_from,
        'paidOn', to_char(v_row.spent_on, 'YYYY-MM-DD')
      );
      if v_row.reference is not null then
        v_data := v_data || jsonb_build_object('reference', v_row.reference);
      end if;
    end if;
    insert into record (id, tenant_id, type_key, schema_version, number, status, data, workflow_key, search_text, created_by)
    values (
      v_row.id, v_tenant, 'expenseClaim', v_expense_schema, v_number, v_row.status, v_data, 'expenseClaim',
      lower(v_number || ' ' || v_row.title || ' ' || v_row.amount::text),
      'seed'
    );
  end loop;

  -- Post the books from the rows above, plus opening funds and two transfers to cash.
  -- Lines are written in this same statement, which is what the ledger requires.
  -- Transfers are ordered before same-day spending so the cash box does not go through zero.
  for v_row in
    select * from (
      select
        1 as ord,
        null::uuid as record_id,
        v_prior_period as period_id,
        v_py_open as entry_date,
        'Opening funds brought into the bank'::text as memo,
        null::text as rule,
        'BANK'::text as dr_code,
        500000::numeric as amount,
        'OPENING_FUNDS'::text as cr_code
      union all
      select 2, null, v_prior_period, v_py_jan20, 'Transfer to cash in hand', null, 'CASH', 10000, 'BANK'
      union all
      select 3, null, v_current_period, v_cy_apr30, 'Transfer to cash in hand', null, 'CASH', 3000, 'BANK'
      union all
      select
        10, r.id,
        case when (r.data->>'paidOn')::date < v_fy_start_date then v_prior_period else v_current_period end,
        (r.data->>'paidOn')::date,
        'Donation ' || r.number || ' from ' || (r.data->>'donorName'),
        'donationPaid',
        r.data->>'receivedIn',
        (r.data->>'amount')::numeric,
        'DONATION_INCOME'
      from record r
      where r.tenant_id = v_tenant and r.type_key = 'donation' and r.status = 'paid'
      union all
      select
        20, r.id,
        case when (r.data->>'paidOn')::date < v_fy_start_date then v_prior_period else v_current_period end,
        (r.data->>'paidOn')::date,
        'Membership fee ' || r.number || ' from ' || (r.data->>'memberName'),
        'membershipFeePaid',
        r.data->>'paidTo',
        (r.data->>'amount')::numeric,
        'MEM_FEES'
      from record r
      where r.tenant_id = v_tenant and r.type_key = 'membershipFee' and r.status = 'paid'
      union all
      select
        30, r.id,
        case when (r.data->>'receivedOn')::date < v_fy_start_date then v_prior_period else v_current_period end,
        (r.data->>'receivedOn')::date,
        'Earning ' || r.number || ' ' || (r.data->>'title'),
        'earningReceived',
        r.data->>'receivedIn',
        (r.data->>'amount')::numeric,
        case r.data->>'category'
          when 'interest' then 'EARN_INTEREST'
          when 'sales' then 'EARN_SALES'
          when 'fees' then 'EARN_FEES'
          else 'EARN_OTHER'
        end
      from record r
      where r.tenant_id = v_tenant and r.type_key = 'earning' and r.status = 'received'
      union all
      select
        40, r.id,
        case when (r.data->>'paidOn')::date < v_fy_start_date then v_prior_period else v_current_period end,
        (r.data->>'paidOn')::date,
        'Expense ' || r.number || ' ' || (r.data->>'title'),
        'expenseClaimPaid',
        case r.data->>'category'
          when 'travel' then 'EXP_TRAVEL'
          when 'programme' then 'EXP_PROGRAM'
          when 'admin' then 'EXP_ADMIN'
          else 'EXP_OTHER'
        end,
        (r.data->>'amount')::numeric,
        r.data->>'paidFrom'
      from record r
      where r.tenant_id = v_tenant and r.type_key = 'expenseClaim' and r.status = 'paid'
    ) posted
    order by entry_date, ord
  loop
    select id into v_dr from ledger_account where tenant_id = v_tenant and code = v_row.dr_code;
    select id into v_cr from ledger_account where tenant_id = v_tenant and code = v_row.cr_code;
    if v_dr is null or v_cr is null then
      raise exception 'No ledger account % or % for "%".', v_row.dr_code, v_row.cr_code, v_row.memo;
    end if;
    insert into journal_entry (tenant_id, period_id, entry_date, memo, source_record_id, source_rule, created_by)
    values (v_tenant, v_row.period_id, v_row.entry_date, v_row.memo, v_row.record_id, v_row.rule, 'seed')
    returning id into v_entry;
    insert into journal_line (tenant_id, entry_id, account_id, debit, credit)
    values (v_tenant, v_entry, v_dr, v_row.amount, 0);
    insert into journal_line (tenant_id, entry_id, account_id, debit, credit)
    values (v_tenant, v_entry, v_cr, 0, v_row.amount);
    if v_row.rule is null and v_row.dr_code = 'CASH' and v_row.cr_code = 'BANK' then
      insert into transfer (tenant_id, from_account_id, to_account_id, amount, transfer_date, reference, journal_entry_id, created_by)
      values (
        v_tenant, v_bank_money, v_cash_money, v_row.amount, v_row.entry_date,
        'TRF/' || to_char(v_row.entry_date, 'YYYYMMDD'), v_entry, 'seed'
      );
    end if;
  end loop;

  -- The prior year is finished. Further postings into it are refused.
  update fiscal_period
     set status = 'closed', closed_at = now()
   where id = v_prior_period and tenant_id = v_tenant;

  -- Receipts for paid donations and membership fees, numbered within each series and year.
  v_issuer := jsonb_build_object(
    'displayName', 'Finance Demo Trust',
    'legalName', 'Finance Demo Trust',
    'contact', jsonb_build_object('email', 'admin@finance.local', 'phone', null, 'website', null),
    'address', null,
    'registrations', '[]'::jsonb,
    'logo', null,
    'signatory', null
  );
  for v_row in
    select
      r.id,
      (r.data->>'amount')::numeric as amount,
      (r.data->>'paidOn')::date as paid_on,
      case when r.type_key = 'donation' then 'donation-receipt' else 'membership-receipt' end as series,
      case when (r.data->>'paidOn')::date < v_fy_start_date then v_prior_fy else v_fy end as period
    from record r
    where r.tenant_id = v_tenant
      and r.type_key in ('donation', 'membershipFee')
      and r.status = 'paid'
    order by 4, 5, 3, r.number
  loop
    if v_receipt_series is distinct from v_row.series or v_receipt_period is distinct from v_row.period then
      v_receipt_seq := 0;
      v_receipt_series := v_row.series;
      v_receipt_period := v_row.period;
    end if;
    v_receipt_seq := v_receipt_seq + 1;
    v_prefix := case when v_row.series = 'donation-receipt' then 'RCPT' else 'MEM' end;
    insert into receipt (tenant_id, series_key, period, seq, number, record_id, amount, receipt_date, issued_by)
    values (
      v_tenant, v_row.series, v_row.period, v_receipt_seq,
      v_prefix || '/' || v_row.period || '/' || lpad(v_receipt_seq::text, 5, '0'),
      v_row.id, v_row.amount, v_row.paid_on, 'seed'
    )
    returning id into v_receipt;
    insert into receipt_issuer (receipt_id, tenant_id, issuer)
    values (v_receipt, v_tenant, v_issuer);
  end loop;

  -- Next numbers, past the sample rows. Donor and member numbers do not restart each year.
  insert into sequence_counter (tenant_id, key, period, next_value)
  select v_tenant,
         'record:' || r.type_key,
         case when r.type_key in ('donor', 'member') then 'all' else split_part(r.number, '/', 2) end,
         count(*) + 1
    from record r
   where r.tenant_id = v_tenant
   group by r.type_key,
            case when r.type_key in ('donor', 'member') then 'all' else split_part(r.number, '/', 2) end;
  insert into sequence_counter (tenant_id, key, period, next_value)
  select v_tenant, 'receipt:' || series_key, period, max(seq) + 1
    from receipt
   where tenant_id = v_tenant
   group by series_key, period;

  -- The figures in the header are the contract for this seed. A mismatch rolls the whole load back.
  select coalesce(sum(l.debit - l.credit), 0) into v_bank_bal
    from journal_line l
    join ledger_account a on a.id = l.account_id
   where a.tenant_id = v_tenant and a.code = 'BANK';
  select coalesce(sum(l.debit - l.credit), 0) into v_cash_bal
    from journal_line l
    join ledger_account a on a.id = l.account_id
   where a.tenant_id = v_tenant and a.code = 'CASH';
  select coalesce(sum(l.credit - l.debit), 0) into v_funds
    from journal_line l
    join ledger_account a on a.id = l.account_id
   where a.tenant_id = v_tenant and a.code = 'OPENING_FUNDS';
  select coalesce(sum(l.credit - l.debit), 0) into v_prior_surplus
    from journal_line l
    join journal_entry e on e.id = l.entry_id
    join ledger_account a on a.id = l.account_id
   where l.tenant_id = v_tenant
     and a.type in ('income', 'expense')
     and e.entry_date < v_fy_start_date;
  select coalesce(sum(l.credit - l.debit), 0) into v_current_surplus
    from journal_line l
    join journal_entry e on e.id = l.entry_id
    join ledger_account a on a.id = l.account_id
   where l.tenant_id = v_tenant
     and a.type in ('income', 'expense')
     and e.entry_date >= v_fy_start_date;
  if v_bank_bal <> 690700 or v_cash_bal <> 9300 or v_funds <> 500000
     or v_prior_surplus <> 125000 or v_current_surplus <> 75000 then
    raise exception
      'Finance seed balances are bank %, cash %, funds %, prior surplus %, current surplus %.',
      v_bank_bal, v_cash_bal, v_funds, v_prior_surplus, v_current_surplus;
  end if;
  if (select count(*) from journal_entry where tenant_id = v_tenant) <> 19 then
    raise exception 'Finance seed posted % journals; expected 19.', (select count(*) from journal_entry where tenant_id = v_tenant);
  end if;
  if (select status from fiscal_period where id = v_prior_period) <> 'closed'
     or (select status from fiscal_period where id = v_current_period) <> 'open' then
    raise exception 'Finance seed periods are not closed-then-open.';
  end if;

  if v_changed then
    update tenant set config_version = config_version + 1 where id = v_tenant;
  end if;

  raise notice 'Finance Demo Trust is ready (%). Sign in as admin@finance.local. Bank %, cash %. Prior year % is closed.', v_fy, v_bank_bal, v_cash_bal, v_prior_fy;
end
$seed$;
