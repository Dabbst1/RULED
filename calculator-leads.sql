-- People who asked for their 50/30/20 plan by email. Their income is never stored: it only goes in the email.
-- No policies on purpose: only the calc-plan function (service role) can read or write this table.
create table if not exists public.calculator_leads (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  tips boolean not null default false,
  tips_at timestamptz,
  unsubscribed_at timestamptz,
  source text,
  sends int not null default 0,
  last_sent_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.calculator_leads enable row level security;
revoke all on public.calculator_leads from anon, authenticated;
