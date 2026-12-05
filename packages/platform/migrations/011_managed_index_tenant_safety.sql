-- 011_managed_index_tenant_safety: one organisation's managed indexes can no longer break or constrain another's.
--
-- A managed record index is shared by every organisation that uses its record type key, but each organisation
-- defines its own fields. Two things leaked across organisations:
--
--   - A ::numeric (or location lat/lng) index built because one organisation's field holds numbers made every
--     insert or update of another organisation storing text in that field fail with 22P02, or made the build fail.
--   - A unique index enforced one organisation's unique field on every organisation using the type key.
--
-- So:
--
--   - app_try_numeric() is the number a text holds, or null when it holds none. It never raises, so an index or
--     query over a field that is text in one organisation and a number in another cannot fail a write.
--     index-expressions.ts writes it for numeric, lat and lng, for the list query and the index alike.
--   - app_record_clause_ok() accepts it. A unique field is no longer a unique index: the save checks it within
--     the organisation (runtime/records/save/unique.ts), helped by a plain index on the same expression.
--   - app_managed_index_ddl() only drops. It cannot build concurrently (PostgreSQL refuses that inside a
--     function), and the plain build 008 allowed takes a lock that blocks every write to record, for every
--     organisation, until it finishes. A login that owns nothing now leaves the index pending, and the owner
--     builds it concurrently: the deploy step after the migrations, and its run between deploys.
--   - managed_index loses unique (type_key, field, cast_as, kind). The new expression has a new index name, and
--     the old index's row must stay beside it until maintenance drops that index.
--   - The old numeric, lat, lng and unique indexes stay until the index now named for the same field and
--     comparison is ready; maintenance (index-manager.ts) then drops them, so no query loses its index.

create function app_try_numeric(p_value text) returns numeric
language sql immutable strict parallel safe as $$
  -- Only plain decimal text, short enough that the cast can never overflow, reaches the cast.
  select case
    when length(p_value) <= 1000 and p_value ~ '^ *[-+]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][-+]?[0-9]{1,4})? *$'
    then p_value::numeric
  end
$$;
revoke all on function app_try_numeric(text) from public;
-- Writes to record evaluate the index expressions as the writing role; the query functions run as the owner.
grant execute on function app_try_numeric(text) to app_runtime;

create or replace function app_record_clause_ok(clause text, part text) returns boolean language plpgsql immutable as $$
declare
  c text := clause;
  depth integer := 0;
  op text;
  bound constant text := 'array\(select jsonb_array_elements_text\(\$1->[0-9]+\)\)';
begin
  if c is null or length(c) > 20000 or part is null or part not in ('where', 'order', 'select') then return false; end if;
  if c ~ '(;|--|/\*|\*/|\\|")' then return false; end if;

  if part = 'where' then
    c := regexp_replace(c,
      'exists \(select 1 from record_share s where s\.tenant_id = app_tenant\(\) and s\.record_id = r\.id'
      || ' and \(s\.expires_at is null or s\.expires_at > now\(\)\)'
      || ' and \(\(s\.principal_kind = ''user'' and s\.principal = \(\$1->>[0-9]+\)\)'
      || ' or \(s\.principal_kind = ''role'' and s\.principal = any\(' || bound || '\)\)\)\)',
      ' true ', 'g');
    c := regexp_replace(c,
      'exists \(select 1 from approval_request a where a\.tenant_id = app_tenant\(\) and a\.record_id = r\.id'
      || ' and a\.status = ''pending'' and a\.transition_key = any\(' || bound || '\)\)',
      ' true ', 'g');
    c := regexp_replace(c, bound, ' true ', 'g');
    c := regexp_replace(c, 'array\(select x::numeric from jsonb_array_elements_text\(\$1->[0-9]+\) x\)', ' true ', 'g');
    c := regexp_replace(c, '\mis distinct from\M', ' = ', 'g');
  end if;

  c := regexp_replace(c, '''(?:[a-z][a-zA-Z0-9_-]{0,62}|YYYY-MM-DD|YYYY-MM|YYYY|YY|-|Asia/Kolkata|[0-9]{1,2} months)''', ' true ', 'g');
  if strpos(c, '''') > 0 then return false; end if;

  for i in 1 .. length(c) loop
    if substr(c, i, 1) = '(' then depth := depth + 1;
    elsif substr(c, i, 1) = ')' then
      depth := depth - 1;
      if depth < 0 then return false; end if;
    end if;
  end loop;
  if depth <> 0 then return false; end if;

  for op in select m[1] from regexp_matches(c, '([-+*/<>=~!@#%^&|`?]+)', 'g') as m loop
    if op not in ('->>', '->', '?|', '>=', '<=', '<>', '||', '=', '<', '>', '*', '/', '+', '-') then return false; end if;
  end loop;

  c := replace(c, '::', ' ');
  c := regexp_replace(c, '\$1(?![0-9])', ' ', 'g');
  c := regexp_replace(c,
    '\m(?:and|or|not|is|null|true|false|any|between|ilike|asc|desc|nulls|last|as|at|time|zone|interval'
    || '|r|id|type_key|deleted_at|status|owner_id|created_by|created_at|updated_at|workflow_key|workflow_state|data|search_text|number'
    || '|text|numeric|uuid|date'
    || '|lower|coalesce|sum|count|asin|sqrt|least|power|sin|cos|radians|to_char|date_trunc|app_try_numeric'
    || '|k|v|s[0-9]+)\M',
    ' ', 'g');
  c := regexp_replace(c, '\m[0-9]+\M', ' ', 'g');
  c := regexp_replace(c, '->>|->|\?\||>=|<=|<>|\|\||[-=<>*/+(),.]', ' ', 'g');
  return c ~ '^\s*$';
end
$$;

create or replace function app_managed_index_ddl(p_statement text) returns void
language plpgsql volatile security definer set search_path from current as $$
begin
  if p_statement ~ '^drop index (concurrently )?(if exists )?rx_[0-9a-f]{20}$' then
    execute p_statement;
  else
    raise exception 'app_managed_index_ddl runs managed index statements only' using errcode = '42501';
  end if;
end
$$;

alter table managed_index drop constraint managed_index_type_key_field_cast_as_kind_key;

insert into schema_compatibility (schema_level, migration_name, compatibility)
values (11, '011_managed_index_tenant_safety.sql', 'additive');
