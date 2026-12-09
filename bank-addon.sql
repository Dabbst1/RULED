-- Applied to the MONEREM Supabase project on 2026-12-09 (migration "bank_addon_on_members"). Kept here as a record.
-- Bank Linking add-on (Beta): $5/month (lookup key monerem_bank_monthly) or $50/year (monerem_bank_annual),
-- Stripe product prod_VmK4ptkIiUv9En. The stripe-webhook function keeps these columns in sync.
alter table public.members
  add column if not exists bank_status text,
  add column if not exists bank_period_end timestamptz,
  add column if not exists bank_sub_id text;
