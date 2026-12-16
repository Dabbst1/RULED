-- Kept here as a record of what's in the MONEREM Supabase project.
-- 2026-12-16 "bank_member_monthly_limit": bank linking costs at most $5.00 a month PER MEMBER (all accounts together):
--   at most 2 different banks a month (30c each = 60c) and 44 balance checks a month (10c each = $4.40).
--   bank_customers.usage = {"m": "YYYY-MM", "bal": checks used, "banks": [bank names]}; counted by the "bank" function.
alter table public.bank_customers add column if not exists usage jsonb not null default '{}'::jsonb;

create or replace function public.bank_take_balance(p_user uuid, p_month text, p_limit int)
returns boolean language plpgsql as $$
declare u jsonb; n int;
begin
  p_limit := least(p_limit, 44);
  select usage into u from public.bank_customers where user_id = p_user for update;
  if not found then return false; end if;
  if coalesce(u->>'m', '') <> p_month then u := jsonb_build_object('m', p_month, 'bal', 0, 'banks', '[]'::jsonb); end if;
  n := coalesce((u->>'bal')::int, 0);
  if n >= p_limit then return false; end if;
  update public.bank_customers set usage = jsonb_set(u, '{bal}', to_jsonb(n + 1)) where user_id = p_user;
  return true;
end $$;

create or replace function public.bank_add_bank(p_user uuid, p_month text, p_inst text, p_active text[], p_max int)
returns boolean language plpgsql as $$
declare u jsonb; banks jsonb;
begin
  p_max := least(p_max, 2);
  select usage into u from public.bank_customers where user_id = p_user for update;
  if not found then return false; end if;
  if coalesce(u->>'m', '') <> p_month then u := jsonb_build_object('m', p_month, 'bal', 0, 'banks', '[]'::jsonb); end if;
  select coalesce(jsonb_agg(distinct x), '[]'::jsonb) into banks
    from (select jsonb_array_elements_text(coalesce(u->'banks', '[]'::jsonb)) as x
          union select unnest(coalesce(p_active, '{}'::text[]))) s where x is not null and x <> '';
  if banks ? p_inst then
    update public.bank_customers set usage = jsonb_set(u, '{banks}', banks) where user_id = p_user; return true;
  end if;
  if jsonb_array_length(banks) >= p_max then
    update public.bank_customers set usage = jsonb_set(u, '{banks}', banks) where user_id = p_user; return false;
  end if;
  update public.bank_customers set usage = jsonb_set(u, '{banks}', banks || to_jsonb(p_inst)) where user_id = p_user;
  return true;
end $$;

revoke all on function public.bank_take_balance(uuid, text, int) from public, anon, authenticated;
revoke all on function public.bank_add_bank(uuid, text, text, text[], int) from public, anon, authenticated;
grant execute on function public.bank_take_balance(uuid, text, int) to service_role;
grant execute on function public.bank_add_bank(uuid, text, text, text[], int) to service_role;
