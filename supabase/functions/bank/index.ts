// Supabase Edge Function: bank
// Lets members link bank and credit card accounts with Stripe Financial Connections (read-only:
// balances + transactions), then review transactions before adding them to their budget.
//
// Deploy as a new function named exactly "bank". Leave "Verify JWT" ON.
// Secret: STRIPE_BANK_SECRET_KEY (or falls back to STRIPE_SECRET_KEY). Test key = test banks, live key = real banks.
// Needs the tables from bank-tables.sql and the functions from bank-member-limit.sql.

import Stripe from "npm:stripe@17";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_BANK_SECRET_KEY") || Deno.env.get("STRIPE_SECRET_KEY")!, { httpClient: Stripe.createFetchHttpClient() });
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const MAX_ACCOUNTS = 2;             // per member: keeps every plan profitable
const MAX_ACCOUNTS_BETA = 1;        // gift-code beta testers (no paid bank plan): one account
/* COST CEILING (Dec 18, 2026): at most $4.20 a month PER MEMBER, across ALL their linked accounts (keeps $9+ of the $14
   plan after Stripe's card fee). Was $2.60 with weekly balances; the rationed balances left Monerem working the balance
   out instead of reading it, and that's where Dec 17's errors came from.
   Stripe bills transactions at 30c per bank per member per month, and balances at 10c per check.
   - Banks: at most 2 different banks a calendar month per member = 60c. A 3rd different bank in the same month is
     turned away before any data is pulled from it (no prefetch), and can be added from the 1st.
   - Balance checks: ONE shared allowance of 36 a month per member, across all accounts = $3.60. Every balance check
     (daily, drift, catch-up, and the one when an account is first linked) is counted in the database
     (bank_take_balance), which refuses anything past 20. Weekly and extra checks are paced through the month, so a
     member never runs out early, and the account with the oldest balance goes first.
   Worst case: 60c + $3.60 = $4.20 a month per member.
   The BUDGET never depends on these: every Actual number comes from transactions, which still come in as often as
   Stripe allows (at most every 5 minutes per account; billed per bank per month, not per check). Only the bank
   balance shown is affected, and the app keeps it current by adding every transaction since the bank's last balance.
   Balance checks:
   - Daily: one fresh balance per account per day (the member's own day), the first time Monerem syncs that day.
     One account: every day plus 6 extras fits the 36. Two accounts share it, oldest balance first.
   - Drift: one extra check ONLY when something could make the bank's own balance differ from "last balance + every
     transaction since": a pending charge posts at a different amount or is canceled, or a deposit lands (banks can hold
     deposits before they count as available).
   - Catch-up: when the app asks (verify: true), which it does only when Monerem and the bank disagree.
   Drift and catch-up checks wait at least 60 minutes after the previous balance request, at most 2 a day and 6 a month
   per account.
   (Dec 17, 2026) Drift and catch-up checks skip the month's pacing and only stop at the monthly cap: pacing refused
   one when Amazon canceled and re-charged $229.74, and Monerem kept showing $402.55 while Chase had $172.81.
   Members whose plan doesn't include it can still see, sort and unlink what's already here, but nothing new
   is asked of the bank. */
const CATCHUP_GAP_MIN = 60, CATCHUP_MAX_PER_DAY = 2, CATCHUP_MAX_PER_MONTH = 6;
const MEMBER_BANKS_PER_MONTH = 2, MEMBER_BAL_PER_MONTH = 36;
/* EXTRA ACCOUNTS (Dec 18, 2026): Monerem + Bank members can pay $2/month per extra linked account (members.extra_accounts,
   up to 4: 6 accounts at most). Each extra adds one more bank a month (30c) and 6 more balance checks (60c) to the cap, so
   it costs at most 90c against its $2. Gift-code beta testers never get extras.
   Cards (and other credit accounts) get a fresh balance once a WEEK, not daily: their balance owed already moves with every
   purchase and payment from their transactions. Checking and savings stay daily. */
const MAX_EXTRA = 4, EXTRA_BAL = 6, WEEK_MS = 7 * 24 * 3600000;
async function extrasFor(userId: string) {
  const { data } = await admin.from("members").select("plan,extra_accounts").eq("user_id", userId).maybeSingle();
  return data?.plan === "plus" ? Math.max(0, Math.min(MAX_EXTRA, Number(data?.extra_accounts) || 0)) : 0;
}
const balCap = (extra: number) => MEMBER_BAL_PER_MONTH + EXTRA_BAL * extra;
const bankCap = (extra: number) => MEMBER_BANKS_PER_MONTH + extra;
const ADMINS = (Deno.env.get("ADMIN_EMAILS") || "").split(",").map((s) => s.trim().toLowerCase().replace(/^["']|["']$/g, "")).filter(Boolean);
function dayKey(tzMin: number, at = Date.now()) {
  return new Date(at + tzMin * 60000 - 5 * 3600000).toISOString().slice(0, 10);
}
// four transaction checks a day, in the member's own time: 5-11 AM, 11 AM-5 PM, 5-11 PM, 11 PM-5 AM
function windowKey(tzMin: number, at = Date.now()) {
  const local = new Date(at + tzMin * 60000 - 5 * 3600000);
  return local.toISOString().slice(0, 10) + "ABCD".charAt(Math.floor(local.getUTCHours() / 6));
}

// deno-lint-ignore no-explicit-any
type Any = any;

// Stripe bills Financial Connections by calendar month, so the member's allowance follows the same month (UTC)
const monthKey = () => new Date().toISOString().slice(0, 7);
// how much of the month's 36 balance checks may be used by today, so they last the whole month
// (+4 head start, so both accounts get their first checks and an early deposit check fits in the first days)
function pacedLimit(cap = MEMBER_BAL_PER_MONTH) {
  const n = new Date();
  const days = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 0)).getUTCDate();
  return Math.min(cap, Math.ceil(cap * n.getUTCDate() / days) + 4);
}
// count one balance check against the member's monthly allowance; false = don't ask the bank
async function takeBalance(userId: string, limit: number) {
  const { data, error } = await admin.rpc("bank_take_balance", { p_user: userId, p_month: monthKey(), p_limit: limit });
  if (error) { console.error("bank_take_balance", error.message); return false; }   // can't count it, so don't spend it
  return data === true;
}
// the banks a member still has linked (each is billed 30c this month)
async function activeBanks(userId: string) {
  const { data } = await admin.from("bank_accounts").select("institution,status,balance").eq("user_id", userId).not("status", "in", "(disconnected,replaced)");
  return [...new Set((data || []).filter((r: Any) => !(r.balance || {}).paused).map((r: Any) => String(r.institution || "")).filter(Boolean))];
}
// record a bank against the member's month; false = it would be a 3rd different bank this month
async function addBank(userId: string, institution: string) {
  const { data, error } = await admin.rpc("bank_add_bank", { p_user: userId, p_month: monthKey(), p_inst: institution, p_active: await activeBanks(userId), p_max: bankCap(await extrasFor(userId)) });
  if (error) { console.error("bank_add_bank", error.message); return false; }
  return data === true;
}
async function banksThisMonth(userId: string) {
  const { data } = await admin.from("bank_customers").select("usage").eq("user_id", userId).maybeSingle();
  const u = (data?.usage || {}) as Any;
  const used = u.m === monthKey() && Array.isArray(u.banks) ? u.banks.map(String) : [];
  return [...new Set([...used, ...(await activeBanks(userId))])];
}

function cleanAccount(a: Any) {
  const b = a.balance || {};
  const cur = b.current?.usd ?? null;
  const avail = b.cash?.available?.usd ?? null;
  const used = b.credit?.used?.usd ?? null;
  const isCredit = a.category === "credit" || b.type === "credit";
  return {
    institution: a.institution_name || "Bank",
    name: a.display_name || a.subcategory || "Account",
    last4: a.last4 || "",
    category: a.category || "other",
    subcategory: a.subcategory || "",
    status: a.status || "active",
    // why it stopped and whether signing in again fixes it (e.g. "relink_required")
    status_action: a.status === "inactive" ? (a.status_details?.inactive?.action || "relink_required") : "",
    balance: {
      kind: isCredit ? "credit" : a.category === "cash" ? "cash" : "other",
      current: cur === null ? null : cur / 100,
      available: avail === null ? null : avail / 100,
      owed: isCredit ? (used !== null ? used / 100 : cur !== null ? Math.abs(cur) / 100 : null) : null,
    },
    balance_at: b.as_of ? new Date(b.as_of * 1000).toISOString() : null,
  };
}

async function customerFor(user: Any) {
  const { data } = await admin.from("bank_customers").select("customer").eq("user_id", user.id).maybeSingle();
  if (data?.customer) {
    // the saved customer may belong to another Stripe account or mode (e.g. after switching keys); if so, make a new one
    try { const c: Any = await stripe.customers.retrieve(data.customer); if (!c.deleted) return data.customer as string; }
    catch (e: Any) { if (e?.code !== "resource_missing" && e?.statusCode !== 404) throw e; }
  }
  const c = await stripe.customers.create({ email: user.email || undefined, metadata: { user_id: user.id, purpose: "bank_linking" } });
  await admin.from("bank_customers").upsert({ user_id: user.id, customer: c.id });
  return c.id;
}

/* Does this batch hold anything that can make the bank's own balance differ from "last balance + every transaction
   since"? A pending charge that posted at a different amount or was canceled (gas holds, tips), or a deposit coming
   in (banks can hold deposits before they count as available). */
async function driftIn(accountId: string, batch: Any[], isCash: boolean) {
  if (!batch.length) return "";
  const { data: had } = await admin.from("bank_transactions").select("id,amount_cents,status").eq("account_id", accountId).in("id", batch.map((b) => b.id));
  const old: Record<string, Any> = {}; for (const h of had || []) old[h.id] = h;
  for (const b of batch) {
    const o = old[b.id];
    if (o && o.status === "pending" && b.status === "void") return "canceled";
    // first seen already canceled (Amazon cancels a hold and charges again): the bank may still have it taken out
    if (!o && b.status === "void" && Number(b.amount_cents) < 0) return "canceled";
    if (o && o.status === "pending" && b.status === "posted" && Number(o.amount_cents) !== Number(b.amount_cents)) return "changed";
    if (!o && isCash && Number(b.amount_cents) > 0 && !b.dup_of) return "deposit";
  }
  return "";
}

// Pull new transactions + balances for every linked account, then return what the member should see.
async function sync(userId: string, force = false, verify = false, tzMin = -300) {
  // oldest balance first, so when the shared allowance only covers one account today, the stalest one gets it
  const { data: rows } = await admin.from("bank_accounts").select("id,tx_cursor,balance,balance_at,status").eq("user_id", userId)
    .order("balance_at", { ascending: true, nullsFirst: true });
  let loading = false, refreshing = false;
  const extraN = await extrasFor(userId), CAP = balCap(extraN);
  const cutoff = new Date(); cutoff.setDate(1); cutoff.setMonth(cutoff.getMonth() - 1); cutoff.setHours(0, 0, 0, 0);   // start of last month
  for (const row of rows || []) {
    if (row.status === "disconnected") continue;
    let acct: Any;
    try { acct = await stripe.financialConnections.accounts.retrieve(row.id); } catch { continue; }
    const upd: Any = { ...cleanAccount(acct), updated_at: new Date().toISOString() };
    const prev = row.balance || {};
    if (prev.tx_new_at) upd.balance.tx_new_at = prev.tx_new_at;   // when new transactions last came in (kept between syncs)
    if (prev.bal_try_at) upd.balance.bal_try_at = prev.bal_try_at;
    if (prev.bal_extra) upd.balance.bal_extra = prev.bal_extra;   // extra (drift / catch-up) balance checks used today
    if (prev.bal_extra_m) upd.balance.bal_extra_m = prev.bal_extra_m;   // ...and this month
    if (prev.bal_drift) upd.balance.bal_drift = prev.bal_drift;   // something came in that can move the bank's balance
    if (prev.tx_win) upd.balance.tx_win = prev.tx_win;
    if (prev.tx_ask_at) upd.balance.tx_ask_at = prev.tx_ask_at;
    if (Array.isArray(prev.tx_log)) upd.balance.tx_log = prev.tx_log;
    if (prev.bal_day) upd.balance.bal_day = prev.bal_day;
    const win = windowKey(tzMin);
    const tr0 = acct.transaction_refresh;
    if (tr0?.last_attempted_at) upd.balance = { ...upd.balance, tx_at: new Date(tr0.last_attempted_at * 1000).toISOString() };   // when we last checked with the bank
    // make sure the daily automatic transaction updates are switched on
    if (acct.status === "active" && !(acct.subscriptions || []).includes("transactions")) {
      try { await stripe.financialConnections.accounts.subscribe(row.id, { features: ["transactions"] }); } catch { /* try again next time */ }
    }
    // new transactions: as soon as Stripe allows another check, never more than once every 5 minutes per account
    const nra = tr0 ? tr0.next_refresh_available_at : undefined;
    const nextOk = nra === undefined ? 0 : nra === null ? null : nra * 1000;   // null = Stripe says not now; missing = no limit given
    const lastAsk = prev.tx_ask_at ? Date.parse(prev.tx_ask_at) : 0;
    void win;
    // record when Stripe allows the next check, so we can see how often each bank really lets Monerem look (last 40 changes)
    upd.balance.tx_next_at = nra ? new Date(nra * 1000).toISOString() : nra === null ? "not now" : "";
    if (tr0 && tr0.id && !(upd.balance.tx_log || []).some((x: Any) => x.r === tr0.id)) {
      upd.balance.tx_log = [...(upd.balance.tx_log || []), { r: tr0.id, s: tr0.status, at: tr0.last_attempted_at ? new Date(tr0.last_attempted_at * 1000).toISOString() : null, next: upd.balance.tx_next_at }].slice(-40);
    } else if (tr0 && tr0.id) {
      upd.balance.tx_log = (upd.balance.tx_log || []).map((x: Any) => x.r === tr0.id ? { ...x, s: tr0.status, next: upd.balance.tx_next_at } : x);
    }
    if (acct.status === "active" && tr0?.status !== "pending" && nextOk !== null && Date.now() >= nextOk && Date.now() - lastAsk >= 5 * 60000) {
      upd.balance.tx_ask_at = new Date().toISOString();   // marked even if the bank refuses, so a refusal never turns into repeated asks
      try { await stripe.financialConnections.accounts.refresh(row.id, { features: ["transactions"] }); refreshing = true; upd.balance.tx_err = ""; }
      catch (err) { upd.balance.tx_err = String((err as Any)?.message || err).slice(0, 160); }   // shown on the Bank tab, so a refused check is never silent
    }
    // transactions
    const tr = acct.transaction_refresh;
    if (!tr || tr.status === "pending") { loading = true; if (tr) refreshing = true; }
    if (tr && tr.status === "succeeded" && tr.id !== row.tx_cursor) {
      const params: Any = { account: row.id, limit: 100 };
      if (row.tx_cursor) params.transaction_refresh = { after: row.tx_cursor };
      const batch: Any[] = [];
      for await (const t of stripe.financialConnections.transactions.list(params)) {
        batch.push({
          id: t.id, user_id: userId, account_id: row.id, amount_cents: t.amount, description: t.description || "",
          transacted_at: new Date(t.transacted_at * 1000).toISOString(), status: t.status,
        });
        if (batch.length >= 2000) break;
      }
      await carryOver(userId, row.id, batch);
      // the first batch after linking is history, not news: it never asks for an extra balance
      if (row.tx_cursor) {
        const why = await driftIn(row.id, batch, upd.balance.kind === "cash");
        if (why) upd.balance.bal_drift = { why, at: new Date().toISOString() };
      }
      // rows that match one we already had are saved on their own (with the earlier state), so the rest keep theirs
      const dups = batch.filter((b) => b.dup_of), plain = batch.filter((b) => !b.dup_of);
      for (let i = 0; i < plain.length; i += 500) await admin.from("bank_transactions").upsert(plain.slice(i, i + 500), { onConflict: "id", defaultToNull: false });
      for (let i = 0; i < dups.length; i += 500) await admin.from("bank_transactions").upsert(dups.slice(i, i + 500), { onConflict: "id", defaultToNull: false });
      upd.tx_cursor = tr.id;
      if (batch.length) upd.balance.tx_new_at = new Date().toISOString();   // new or changed transactions just came in
    }
    /* balances: once a day per account, plus an extra check ONLY when something could move the bank's balance (drift: a pending
       charge changed or was canceled, or a deposit came in) or when the app asks (verify: true, Monerem and the bank
       disagree). Extras are 60+ minutes apart, at most 2 a day and 6 a month per account. Every check is counted
       against the member's shared 36-a-month allowance (paced through the month). */
    const br = acct.balance_refresh;
    upd.balance.bal_state = br?.status || "";
    if (br?.status === "pending") refreshing = true;
    const day = dayKey(tzMin), month = day.slice(0, 7);
    const triedMs = Math.max(br?.last_attempted_at ? br.last_attempted_at * 1000 : 0, upd.balance.bal_try_at ? Date.parse(upd.balance.bal_try_at) : 0);
    const isCard = upd.balance.kind === "credit";
    const due = !triedMs || (isCard ? Date.now() - triedMs >= WEEK_MS : dayKey(tzMin, triedMs) !== day);   // checking daily, cards weekly
    const extra = prev.bal_extra && prev.bal_extra.day === day ? Number(prev.bal_extra.n) || 0 : 0;
    const extraM = prev.bal_extra_m && prev.bal_extra_m.m === month ? Number(prev.bal_extra_m.n) || 0 : 0;
    const wantExtra = verify === true || !!upd.balance.bal_drift;
    const catchUp = !due && wantExtra && Date.now() - triedMs >= CATCHUP_GAP_MIN * 60000 && extra < CATCHUP_MAX_PER_DAY && extraM < CATCHUP_MAX_PER_MONTH;
    if (br?.status === "pending") { /* already asked */ }
    else if (acct.status === "active" && (due || catchUp) && await takeBalance(userId, due ? pacedLimit(CAP) : CAP)) {
      upd.balance.bal_day = day;   // marked even if the bank refuses, so a refusal never turns into repeated asks
      if (!due) { upd.balance.bal_extra = { day, n: extra + 1 }; upd.balance.bal_extra_m = { m: month, n: extraM + 1 }; }
      else if (prev.bal_extra && prev.bal_extra.day !== day) delete upd.balance.bal_extra;
      delete upd.balance.bal_drift;   // this check covers whatever came in
      try {
        await stripe.financialConnections.accounts.refresh(row.id, { features: ["balance"] });
        refreshing = true; upd.balance.bal_try_at = new Date().toISOString(); upd.balance.bal_state = "pending";
        upd.balance.bal_err = "";
      } catch (err) { upd.balance.bal_err = String((err as Any)?.message || err).slice(0, 160); }
    } else if (upd.balance.bal_drift && extraM >= CATCHUP_MAX_PER_MONTH) delete upd.balance.bal_drift;   // out of extras: tomorrow's daily check covers it
    await admin.from("bank_accounts").update(upd).eq("id", row.id).eq("user_id", userId);
  }
  // keep the review list short: old history and voided charges aren't asked about
  await admin.from("bank_transactions").update({ state: "old" }).eq("user_id", userId).eq("state", "new").lt("transacted_at", cutoff.toISOString());
  await admin.from("bank_transactions").update({ state: "void" }).eq("user_id", userId).eq("state", "new").eq("status", "void");
  return { ...(await view(userId, loading)), refreshing };
}

// After Chase (or any bank) is reconnected as a brand-new account, the same transactions arrive again with new IDs.
// Anything that matches one we already had on the old account (same day, amount and description) keeps the old one's
// state, so it isn't reviewed or added a second time. New transactions on the same account are never touched.
async function carryOver(userId: string, accountId: string, batch: Any[]) {
  const { data: me } = await admin.from("bank_accounts").select("institution,last4,subcategory,created_at").eq("id", accountId).maybeSingle();
  if (!me || !me.last4) return;
  const { data: twins } = await admin.from("bank_accounts").select("id").eq("user_id", userId).neq("id", accountId)
    .eq("institution", me.institution).eq("last4", me.last4).eq("subcategory", me.subcategory || "");
  const ids = (twins || []).map((t: Any) => t.id); if (!ids.length) return;
  const { data: old } = await admin.from("bank_transactions").select("id,amount_cents,description,transacted_at,state").eq("user_id", userId).in("account_id", ids);
  if (!old || !old.length) return;
  const key = (t: Any) => t.amount_cents + "|" + String(t.transacted_at).slice(0, 10) + "|" + String(t.description || "").trim().toLowerCase();
  const pool: Record<string, Any[]> = {};
  for (const o of old) (pool[key(o)] = pool[key(o)] || []).push(o);
  const { data: mine } = await admin.from("bank_transactions").select("id").in("id", batch.map((b) => b.id));
  const have = new Set((mine || []).map((m: Any) => m.id));
  for (const b of batch) {
    if (have.has(b.id)) continue;                       // already stored: leave its state alone
    const list = pool[key(b)]; if (!list || !list.length) continue;
    const o = list.shift();                             // one-for-one, so two real same-day charges still both count
    b.state = o.state === "new" ? "new" : o.state; b.dup_of = o.id;
  }
}

// No add-on: switch off Stripe's daily transaction updates (once), so a member who stopped paying costs nothing.
async function pause(userId: string) {
  const { data: rows } = await admin.from("bank_accounts").select("id,balance,status").eq("user_id", userId);
  for (const r of rows || []) {
    if (r.status === "disconnected" || r.status === "replaced" || (r.balance || {}).paused) continue;
    try { await stripe.financialConnections.accounts.unsubscribe(r.id, { features: ["transactions"] }); } catch { /* already off */ }
    await admin.from("bank_accounts").update({ balance: { ...(r.balance || {}), paused: true } }).eq("id", r.id).eq("user_id", userId);
  }
  return await view(userId);
}

async function view(userId: string, loading = false) {
  const since45 = new Date(Date.now() - 45 * 864e5).toISOString();
  const [{ data: accts }, { data: tx }, { data: done }] = await Promise.all([
    admin.from("bank_accounts").select("id,institution,name,last4,category,subcategory,status,status_action,balance,balance_at,updated_at").eq("user_id", userId).neq("status", "replaced").order("created_at"),
    admin.from("bank_transactions").select("id,account_id,amount_cents,description,transacted_at,status,dup_of,created_at").eq("user_id", userId).eq("state", "new").order("transacted_at", { ascending: false }).limit(300),
    /* The bank's CURRENT status of every transaction already in the member's record (last 45 days): pending, posted or
       canceled. The app settles its pending lines from this, never by guessing. */
    admin.from("bank_transactions").select("id,account_id,amount_cents,description,transacted_at,status,created_at").eq("user_id", userId).neq("state", "new").gte("transacted_at", since45).order("transacted_at", { ascending: false }).limit(1500),
  ]);
  /* For each account, the transactions the bank stamped AFTER the time of its balance. The bank's balance can't include
     those yet, so the app adds them on top of that balance. Canceled (void) ones never count. */
  for (const a of (accts || []) as Any[]) {
    a.since = [];
    if (!a.balance_at || a.status === "disconnected") continue;
    const { data: after } = await admin.from("bank_transactions").select("id,amount_cents,transacted_at,status,dup_of")
      .eq("user_id", userId).eq("account_id", a.id).gt("transacted_at", a.balance_at).neq("status", "void").limit(500);
    a.since = (after || []).filter((t: Any) => !t.dup_of).map((t: Any) => ({ id: t.id, amount: t.amount_cents / 100, at: t.transacted_at, status: t.status }));
  }
  return {
    accounts: accts || [],
    review: (tx || []).filter((t: Any) => (accts || []).some((a: Any) => a.id === t.account_id)).map((t: Any) => ({ id: t.id, account: t.account_id, amount: t.amount_cents / 100, description: t.description, date: t.transacted_at, status: t.status, dup_of: t.dup_of || null, added: t.created_at })),
    settled: (done || []).map((t: Any) => ({ id: t.id, account: t.account_id, amount: t.amount_cents / 100, description: t.description, date: t.transacted_at, status: t.status, added: t.created_at })),   // added: when Monerem received it from the bank
    loading,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const userClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") || "" } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "not_signed_in" }, 401);
    const { data: m } = await admin.from("members").select("status,current_period_end").eq("user_id", user.id).maybeSingle();
    const on = m && (m.status === "active" || m.status === "trialing") && (!m.current_period_end || new Date(m.current_period_end) > new Date());
    if (!on) return json({ error: "membership_inactive" }, 403);
    // Bank linking: on the Plus ($14/month) plan, with a gift code, and for admins
    const { data: bm } = await admin.from("members").select("plan,bank_status,bank_period_end,stripe_customer_id,extra_accounts").eq("user_id", user.id).maybeSingle();
    const gift = !!bm && (bm.bank_status === "active" || bm.bank_status === "trialing") && (!bm.bank_period_end || new Date(bm.bank_period_end) > new Date());
    const isAdmin = ADMINS.includes(String(user.email || "").toLowerCase()), paidBank = bm?.plan === "plus" || bm?.plan === "annual";
    const addon = isAdmin || gift || paidBank;
    // beta testers on a gift: 1, never extras; Monerem + Bank: 2 plus any extras they pay $2/month for
    const extra = bm?.plan === "plus" ? Math.max(0, Math.min(MAX_EXTRA, Number(bm?.extra_accounts) || 0)) : 0;
    const maxAccts = gift && !isAdmin && !paidBank ? MAX_ACCOUNTS_BETA : MAX_ACCOUNTS + extra;
    // which plan the app should offer: "plus" (switch $9 -> $14) when they pay monthly, otherwise "choose"
    const offer = addon ? null : (bm?.plan === "monthly" && bm?.stripe_customer_id ? "plus" : "choose");
    const reply = (b: Any, status = 200) => json({ ...b, addon, plan: bm?.plan || null, offer, maxAccts, extra, canAddExtra: bm?.plan === "plus" && extra < MAX_EXTRA }, status);

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");

    // 1. start linking: a short-lived session the Stripe pop-up uses
    if ((action === "session" || action === "relink" || action === "save") && !addon) return reply({ error: "bank_addon_needed" }, 402);
    if (action === "session") {
      const { count } = await admin.from("bank_accounts").select("id", { count: "exact", head: true }).eq("user_id", user.id).neq("status", "disconnected");
      if ((count || 0) >= maxAccts) return json({ error: "too_many_accounts", max: maxAccts, canAddExtra: bm?.plan === "plus" && extra < MAX_EXTRA }, 409);
      const customer = await customerFor(user);
      /* No balance prefetch: the first balance is asked for (and counted) after the member's accounts are saved.
         Transactions are prefetched only while the member has room for another bank this month; otherwise nothing is
         pulled until save confirms it's a bank they already have (a 3rd different bank is turned away unbilled). */
      const room = (await banksThisMonth(user.id)).length < bankCap(extra);
      const s = await stripe.financialConnections.sessions.create({
        account_holder: { type: "customer", customer },
        permissions: ["balances", "transactions"],
        ...(room ? { prefetch: ["transactions"] } : {}),
        filters: { countries: ["US"] },
      } as Any);
      return json({ clientSecret: s.client_secret, session: s.id });   // the id lets the app save accounts even if the phone loses signal at the end
    }

    // 1b. reconnect an account the bank stopped sharing (inactive): sign in again for the same connection (same bank).
    if (action === "relink") {
      const id = String(body.account || "");
      const { data: row } = await admin.from("bank_accounts").select("id").eq("id", id).eq("user_id", user.id).maybeSingle();
      if (!row) return json({ error: "not_found" }, 404);
      const customer = await customerFor(user);
      const base: Any = { account_holder: { type: "customer", customer }, permissions: ["balances", "transactions"], prefetch: ["transactions"], filters: { countries: ["US"] } };
      let why = "";
      try {
        const acct: Any = await stripe.financialConnections.accounts.retrieve(id, {}, { apiVersion: "2026-01-28.clover" } as Any);
        const auth = typeof acct.authorization === "string" ? acct.authorization : acct.authorization?.id;
        if (auth) {
          const s: Any = await stripe.financialConnections.sessions.create({ ...base, relink_options: { authorization: auth } } as Any, { apiVersion: "2026-01-28.clover" } as Any);
          return json({ clientSecret: s.client_secret, mode: "relink" });
        }
        why = "no_authorization_on_account";
      } catch (e) { why = String((e as Any)?.message || e).slice(0, 200); console.error("relink", why); }
      const s = await stripe.financialConnections.sessions.create(base);
      return json({ clientSecret: s.client_secret, mode: "fresh", why });
    }

    // 2. after the pop-up: save the accounts the member chose
    if (action === "save") {
      const customer = await customerFor(user);
      const s: Any = await stripe.financialConnections.sessions.retrieve(String(body.session || ""));
      if (s.account_holder?.customer !== customer) return json({ error: "not_your_session" }, 403);
      let accounts: Any[] = s.accounts?.data || [];
      const { data: have } = await admin.from("bank_accounts").select("id,institution,last4,subcategory").eq("user_id", user.id).not("status", "in", "(disconnected,replaced)");
      const same = (h: Any, a: Any) => { const c = cleanAccount(a); return h.id === a.id || (!!c.last4 && h.institution === c.institution && h.last4 === c.last4 && (h.subcategory || "") === (c.subcategory || "")); };
      const others = (have || []).filter((h: Any) => !accounts.some((a: Any) => same(h, a))).length;
      const room = Math.max(0, maxAccts - others);
      const dropped = accounts.slice(room);
      accounts = accounts.slice(0, room);
      // at most 2 different banks a month per member (30c each): a 3rd is turned away before anything is pulled from it
      const insts = [...new Set(accounts.map((a: Any) => cleanAccount(a).institution))];
      for (const inst of insts) {
        if (!(await addBank(user.id, inst))) {
          for (const a of [...accounts, ...dropped]) { if (!(have || []).some((h: Any) => h.id === a.id)) { try { await stripe.financialConnections.accounts.disconnect(a.id); } catch { /* already off */ } } }
          return reply({ error: "bank_month_limit", max_banks: bankCap(extra) }, 409);
        }
      }
      for (const a of dropped) { try { await stripe.financialConnections.accounts.disconnect(a.id); } catch { /* already off */ } }   // never billed for
      const tzS = Number.isFinite(Number(body.tz)) ? Math.max(-720, Math.min(840, Number(body.tz))) : -300;
      for (const a of accounts) {
        const c0 = cleanAccount(a);
        try { await stripe.financialConnections.accounts.subscribe(a.id, { features: ["transactions"] }); } catch { /* prefetch already started */ }
        // the first balance, counted against the member's 36 a month (not paced: they just linked it)
        if (a.status === "active" && await takeBalance(user.id, balCap(extra))) {
          (c0.balance as Any).bal_day = dayKey(tzS);
          try {
            await stripe.financialConnections.accounts.refresh(a.id, { features: ["balance"] });
            Object.assign(c0.balance as Any, { bal_try_at: new Date().toISOString(), bal_state: "pending", bal_err: "" });
          } catch (err) { (c0.balance as Any).bal_err = String((err as Any)?.message || err).slice(0, 160); }
        }
        await admin.from("bank_accounts").upsert({ id: a.id, user_id: user.id, ...c0, updated_at: new Date().toISOString() }, { onConflict: "id" });
        if (c0.last4) await admin.from("bank_accounts").update({ status: "replaced", updated_at: new Date().toISOString() })
          .eq("user_id", user.id).neq("id", a.id).eq("institution", c0.institution).eq("last4", c0.last4).eq("subcategory", c0.subcategory || "").neq("status", "active");
      }
      return reply({ linked: accounts.length, dropped: dropped.length, max: maxAccts, ...(await sync(user.id, true, false, tzS)) });
    }

    // 2b. spending history for "Build it from my spending history": what the bank already sent (about the last 4 months).
    if (action === "history") {
      const since = new Date(); since.setDate(1); since.setMonth(since.getMonth() - 4); since.setHours(0, 0, 0, 0);
      const { data: accts } = await admin.from("bank_accounts").select("id,institution,name,last4,category,status,created_at").eq("user_id", user.id).neq("status", "replaced");
      const ids = (accts || []).map((a: Any) => a.id);
      const tx: Any[] = [];
      for (let from = 0; ids.length && from < 20000; from += 1000) {
        const { data: page } = await admin.from("bank_transactions").select("id,account_id,amount_cents,description,transacted_at,status")
          .eq("user_id", user.id).in("account_id", ids).gte("transacted_at", since.toISOString()).neq("status", "void")
          .order("transacted_at", { ascending: true }).range(from, from + 999);
        if (!page || !page.length) break;
        tx.push(...page);
        if (page.length < 1000) break;
      }
      return reply({
        accounts: (accts || []).map((a: Any) => ({ id: a.id, institution: a.institution, name: a.name, last4: a.last4, card: a.category === "credit", linked: a.created_at })),
        tx: tx.map((t: Any) => ({ account: t.account_id, cents: t.amount_cents, description: t.description || "", date: t.transacted_at })),
      });
    }

    if (action === "list") return reply(await view(user.id));
    if (action === "sync" && !addon) return reply({ ...(await pause(user.id)), refreshing: false });
    if (action === "sync") return reply(await sync(user.id, body.force === true, body.verify === true, Number.isFinite(Number(body.tz)) ? Math.max(-720, Math.min(840, Number(body.tz))) : -300));

    // 3. the member reviewed transactions: mark them added or skipped
    if (action === "mark") {
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 500);
      const state = body.state === "imported" ? "imported" : "skipped";
      if (ids.length) await admin.from("bank_transactions").update({ state }).eq("user_id", user.id).in("id", ids);
      return json({ ok: true });
    }

    // 4. unlink: stop Stripe's access and delete everything we stored for that account
    if (action === "unlink") {
      const id = String(body.account || "");
      const { data: row } = await admin.from("bank_accounts").select("id").eq("id", id).eq("user_id", user.id).maybeSingle();
      if (!row) return json({ error: "not_found" }, 404);
      try { await stripe.financialConnections.accounts.disconnect(id); } catch { /* already disconnected */ }
      await admin.from("bank_accounts").delete().eq("id", id).eq("user_id", user.id);   // transactions are deleted with it
      return reply({ ok: true, ...(await view(user.id)) });
    }

    return json({ error: "unknown_action" }, 400);
  } catch (err) {
    console.error(err);
    return json({ error: err instanceof Error ? err.message : "bank_failed" }, 500);
  }
});

