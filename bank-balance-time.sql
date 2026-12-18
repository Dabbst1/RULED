-- Already applied (Dec 18, 2026). Some banks (Chase) send a balance's date with no time; it arrived stamped noon UTC,
-- hours in the future ("as of 7:00 AM" shown at 5:22 AM). A balance can never be newer than when Monerem received it.
create or replace function public.bank_balance_at_not_future() returns trigger language plpgsql as $$
begin
  if new.balance_at is not null and new.balance_at > now() then
    new.balance_at := coalesce(least(nullif(new.balance->>'bal_try_at','')::timestamptz, now()), now());
  end if;
  return new;
end $$;
drop trigger if exists bank_balance_at_not_future on public.bank_accounts;
create trigger bank_balance_at_not_future before insert or update on public.bank_accounts
  for each row execute function public.bank_balance_at_not_future();

-- Replaced Dec 18, 2026 (8:40 AM): once 7:00 AM passed, Chase's bare-date stamp (12:00:00 UTC) wasn't "in the future"
-- anymore and got through. Now a bare-date stamp, or any time more than 30 minutes after Monerem asked (bal_try_at),
-- is replaced by the time Monerem asked. See migration bank_balance_time_real for the full function.
