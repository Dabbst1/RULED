-- Already applied (Dec 18, 2026). Extra linked accounts: $2/month each (Stripe lookup key monerem_extra_account).
alter table public.members add column if not exists extra_accounts int not null default 0;
-- bank_take_balance hard ceiling raised 44 -> 60 (36 + 6 per extra, up to 4 extras)
-- bank_add_bank hard ceiling raised 2 -> 6 banks a month (2 + 1 per extra)
-- (full function bodies are in the Supabase migrations bank_take_balance_ceiling_extras and bank_add_bank_ceiling_extras)
