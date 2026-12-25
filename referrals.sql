-- Applied to the MONEREM Supabase project on 2026-12-22 (migration "referrals").
-- Refer friends: every 3 friends who join with a member's link and make their FIRST PAYMENT earn that member 1 month free,
-- on whatever plan they're on. Repeats every 3 (was 10 friends for 2 months until Dec 25, 2026). Members only ever see counts, never who joined.
-- Flow: monerem.com/?ref=CODE -> visit.js keeps the code -> sign-up sends it -> the trigger below saves who referred them
--       -> Stripe "invoice.paid" (stripe-webhook) marks the friend paid, creates a reward at 3, 6, 9... and applies it.
create table if not exists public.referral_codes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  code text not null unique,
  created_at timestamptz not null default now()
);
create table if not exists public.referrals (
  referred_user_id uuid primary key references auth.users(id) on delete cascade,
  referrer_user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index if not exists referrals_referrer on public.referrals (referrer_user_id);
create table if not exists public.referral_rewards (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  n int not null,                       -- 1 = first 3 friends, 2 = 6 friends...
  months int not null default 1,
  status text not null default 'pending' check (status in ('pending','applying','applied')),
  target_end timestamptz,               -- free until this date (saved before Stripe is asked, so a retry never adds it twice)
  claimed_at timestamptz,
  applied_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, n)
);
-- only one reward per member is ever being applied at a time
create unique index if not exists referral_rewards_one_applying on public.referral_rewards (user_id) where status = 'applying';

-- no direct access from the app: members go through my_referral(), the webhook uses the service role
alter table public.referral_codes enable row level security;
alter table public.referrals enable row level security;
alter table public.referral_rewards enable row level security;
revoke all on public.referral_codes, public.referrals, public.referral_rewards from anon, authenticated;

-- a new account made through a referral link. Never allowed to stop a sign-up.
create or replace function public.save_referral() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare c text := upper(trim(coalesce(new.raw_user_meta_data->>'ref', ''))); r uuid;
begin
  if c <> '' then
    select user_id into r from public.referral_codes where code = c;
    if r is not null and r <> new.id then
      insert into public.referrals (referred_user_id, referrer_user_id) values (new.id, r) on conflict do nothing;
    end if;
  end if;
  return new;
exception when others then
  return new;
end $$;
create or replace trigger save_referral after insert on auth.users for each row execute function public.save_referral();

-- the signed-in member's own link code and counts (makes the code the first time)
create or replace function public.my_referral() returns jsonb
language plpgsql security definer set search_path to 'public' as $$
declare uid uuid := auth.uid(); c text; abc text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  select code into c from public.referral_codes where user_id = uid;
  while c is null loop
    select string_agg(substr(abc, 1 + floor(random() * length(abc))::int, 1), '') into c from generate_series(1, 7);
    insert into public.referral_codes (user_id, code) values (uid, c) on conflict do nothing;
    select code into c from public.referral_codes where user_id = uid;
  end loop;
  return jsonb_build_object('code', c,
    'joined', (select count(*) from public.referrals where referrer_user_id = uid),
    'paid', (select count(*) from public.referrals where referrer_user_id = uid and paid_at is not null),
    'months_added', (select coalesce(sum(months), 0) from public.referral_rewards where user_id = uid and status = 'applied'),
    'months_waiting', (select coalesce(sum(months), 0) from public.referral_rewards where user_id = uid and status <> 'applied'));
end $$;
revoke execute on function public.my_referral() from public, anon;
grant execute on function public.my_referral() to authenticated;

-- webhook only: this member made a payment. Returns who referred them (or null). Safe to call again and again.
create or replace function public.referral_paid(p_user uuid) returns uuid
language plpgsql security definer set search_path to 'public' as $$
declare r uuid; k int;
begin
  select referrer_user_id into r from public.referrals where referred_user_id = p_user;
  if r is null then return null; end if;
  perform 1 from public.referral_codes where user_id = r for update;   -- two friends paying at once are counted one after the other
  update public.referrals set paid_at = now() where referred_user_id = p_user and paid_at is null;
  select count(*) / 3 into k from public.referrals where referrer_user_id = r and paid_at is not null;
  insert into public.referral_rewards (user_id, n) select r, g from generate_series(1, k) g on conflict (user_id, n) do nothing;
  return r;
end $$;

-- webhook only: take the next reward to apply (one at a time; one left half-done for 10 minutes is picked up again)
create or replace function public.referral_claim(p_user uuid) returns setof public.referral_rewards
language plpgsql security definer set search_path to 'public' as $$
begin
  perform 1 from public.referral_codes where user_id = p_user for update;
  if exists (select 1 from public.referral_rewards where user_id = p_user and status = 'applying' and claimed_at > now() - interval '10 minutes') then return; end if;
  return query update public.referral_rewards set status = 'applying', claimed_at = now()
    where id = (select id from public.referral_rewards where user_id = p_user and status <> 'applied' order by (status = 'applying') desc, n limit 1)
    returning *;
end $$;
revoke execute on function public.save_referral(), public.referral_paid(uuid), public.referral_claim(uuid) from public, anon, authenticated;
grant execute on function public.referral_paid(uuid), public.referral_claim(uuid) to service_role;
