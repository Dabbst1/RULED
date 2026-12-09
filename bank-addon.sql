-- Kept here as a record of what's in the MONEREM Supabase project.
-- 2026-12-09 "bank_addon_on_members": members.bank_status / bank_period_end / bank_sub_id.
--   Now used only by gift codes (redeem_gift turns bank linking on for the gift's dates).
-- 2026-12-09 "members_plan_tier": members.plan, set by stripe-webhook from the Stripe price lookup key:
--   monthly = $9/month (monerem_monthly), no bank linking
--   plus    = $14/month (monerem_plus_monthly, product "Monerem + Bank Linking"), bank linking
--   annual  = $99/year (monerem_annual), bank linking included
-- The old $5/$50 Bank Linking add-on prices are archived in Stripe (no one bought them).
alter table public.members add column if not exists bank_status text, add column if not exists bank_period_end timestamptz, add column if not exists bank_sub_id text;
alter table public.members add column if not exists plan text;
