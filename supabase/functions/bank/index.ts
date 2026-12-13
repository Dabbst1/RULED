// Supabase Edge Function: bank
// Lets members link bank and credit card accounts with Stripe Financial Connections (read-only:
// balances + transactions), then review transactions before adding them to their budget.
//
// Deploy as a new function named exactly "bank". Leave "Verify JWT" ON.
// Secret: STRIPE_BANK_SECRET_KEY (or falls back to STRIPE_SECRET_KEY). Test key = test banks, live key = real banks.
// Needs the tables from bank-tables.sql.

import Stripe from "npm:stripe@17";
import { createClient } from "npm:@supabase/supabase-js@2";

// Uses STRIPE_BANK_SECRET_KEY if you set one (so bank linking can use a different key than checkout), otherwise STRIPE_SECRET_KEY.
// It MUST come from the same Stripe account/sandbox and mode as the publishable key in app.html (pk_test_51UVYB6...).
const stripe = new Stripe(Deno.env.get("STRIPE_BANK_SECRET_KEY") || Deno.env.get("STRIPE_SECRET_KEY")!, { httpClient: Stripe.createFetchHttpClient() });
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const MAX_ACCOUNTS = 2;             // per member: keeps every plan profitable (each linked account costs up to $3.30 a month)
const MAX_ACCOUNTS_BETA = 1;        // gift-code beta testers (no paid bank plan): one account, to keep the beta's cost down
/* Bank checks. Bank linking (Beta) comes with two plans: Monerem + Bank ($14/month) and Annual ($99/year).
   The $9/month plan has no bank linking. Gift codes and admins also get it.
   Balance: ONCE a day per account (10c each), the first time the member opens Monerem that day (a "day" runs
   5 AM to 5 AM in their own time zone). No backup checks, no Refresh button. Between checks the app adds every
   transaction since. Worst case per account: about $3.00 a month in balance checks.
   Transactions: as often as Stripe allows (it says when the next check can run: next_refresh_available_at), at most once
   every 5 minutes per account, whenever the member has Monerem open, plus Stripe's own daily update.
   Stripe bills transactions per bank per month (30c), not per check, so these cost nothing extra.
   Members whose plan doesn't include it can still see, sort and unlink what's already here, but nothing new
   is asked of the bank, and Stripe's daily transaction updates are switched off for their accounts. */
const ADMINS = (Deno.env.get("ADMIN_EMAILS") || "").split(",").map((s) => s.trim().toLowerCase().replace(/^["']|["']$/g, "")).filter(Boolean);
function dayKey(tzMin: number, at = Date.now()) {
  return new Date(at + tzMin * 60000 - 5 * 3600000).toISOString().slice(0, 10);
}
// four transaction checks a day, in the member's own time: 5-11 AM, 11 AM-5 PM, 5-11 PM, 11 PM-5 AM
function windowKey(tzMin: number, at = Date.now()) {
  const local = new Date(at + tzMin * 60000 - 5 * 3600000);   // shift so a "day" runs 5 AM to 5 AM local
  return local.toISOString().slice(0, 10) + "ABCD".charAt(Math.floor(local.getUTCHours() / 6));
}

// deno-lint-ignore no-explicit-any
type Any = any;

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

// Pull new transactions + balances for every linked account, then return what the member should see.
async function sync(userId: string, force = false, verify = false, tzMin = -300) {
  const { data: rows } = await admin.from("bank_accounts").select("id,tx_cursor,balance,balance_at,status").eq("user_id", userId);
  let loading = false, refreshing = false;
  const cutoff = new Date(); cutoff.setDate(1); cutoff.setMonth(cutoff.getMonth() - 1); cutoff.setHours(0, 0, 0, 0);   // start of last month
  for (const row of rows || []) {
    if (row.status === "disconnected") continue;
    let acct: Any;
    try { acct = await stripe.financialConnections.accounts.retrieve(row.id); } catch { continue; }
    const upd: Any = { ...cleanAccount(acct), updated_at: new Date().toISOString() };
    const prev = row.balance || {};
    if (prev.tx_new_at) upd.balance.tx_new_at = prev.tx_new_at;   // when new transactions last came in (kept between syncs)
    if (prev.bal_try_at) upd.balance.bal_try_at = prev.bal_try_at;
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
    // new transactions: as soon as Stripe allows another check (it costs nothing extra: transactions are billed per month),
    // never more than once every 5 minutes per account (Stripe's own limit, which Monerem always waits for, keeps banks from being pestered)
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
      // rows that match one we already had are saved on their own (with the earlier state), so the rest keep theirs
      const dups = batch.filter((b) => b.dup_of), plain = batch.filter((b) => !b.dup_of);
      for (let i = 0; i < plain.length; i += 500) await admin.from("bank_transactions").upsert(plain.slice(i, i + 500), { onConflict: "id", defaultToNull: false });
      for (let i = 0; i < dups.length; i += 500) await admin.from("bank_transactions").upsert(dups.slice(i, i + 500), { onConflict: "id", defaultToNull: false });
      upd.tx_cursor = tr.id;
      if (batch.length) upd.balance.tx_new_at = new Date().toISOString();   // new or changed transactions just came in
    }
    /* balances: once a day (10c each); between checks the app adds every transaction since. */
    const balAt = upd.balance_at || row.balance_at, age = balAt ? (Date.now() - new Date(balAt).getTime()) / 36e5 : 999;
    const br = acct.balance_refresh, triedAt = Math.max(br?.last_attempted_at ? br.last_attempted_at * 1000 : 0, upd.balance.bal_try_at ? new Date(upd.balance.bal_try_at).getTime() : 0);
    upd.balance.bal_state = br?.status || "";
    if (br?.status === "pending") refreshing = true;
    const day = dayKey(tzMin), due = prev.bal_day !== day;
    void verify; void age; void triedAt;   // the old backup check is gone: one balance check a day, never more
    if (br?.status === "pending") { /* already asked */ }
    else if (acct.status === "active" && due) {
      upd.balance.bal_day = day;   // marked even if the bank refuses, so a refusal never turns into repeated asks
      try {
        await stripe.financialConnections.accounts.refresh(row.id, { features: ["balance"] });
        refreshing = true; upd.balance.bal_try_at = new Date().toISOString(); upd.balance.bal_state = "pending";
        upd.balance.bal_err = "";
      } catch (err) { upd.balance.bal_err = String((err as Any)?.message || err).slice(0, 160); }
    }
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
       canceled. The app settles its pending lines from this, never by guessing: a charge the bank POSTED under the same ID
       flips to posted, one the bank canceled comes out, and one the bank still holds stays pending however long it takes.
       Without it the app never heard that a charge posted, kept it "pending" (counted as on hold) and the bank check came
       out off by exactly that amount. */
    admin.from("bank_transactions").select("id,account_id,amount_cents,description,transacted_at,status,created_at").eq("user_id", userId).neq("state", "new").gte("transacted_at", since45).order("transacted_at", { ascending: false }).limit(1500),
  ]);
  /* For each account, the transactions the bank stamped AFTER the time of its balance. The bank's balance can't include
     those yet (e.g. a second $50 transfer made after Chase last sent its balance), so the app adds them on top of that
     balance to show exactly what's in the account now. Canceled (void) ones never count. */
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
    // Bank linking: on the Plus ($14/month) and Annual plans, with a gift code, and for admins
    const { data: bm } = await admin.from("members").select("plan,bank_status,bank_period_end,stripe_customer_id").eq("user_id", user.id).maybeSingle();
    const gift = !!bm && (bm.bank_status === "active" || bm.bank_status === "trialing") && (!bm.bank_period_end || new Date(bm.bank_period_end) > new Date());
    const isAdmin = ADMINS.includes(String(user.email || "").toLowerCase()), paidBank = bm?.plan === "plus" || bm?.plan === "annual";
    const addon = isAdmin || gift || paidBank;
    const maxAccts = gift && !isAdmin && !paidBank ? MAX_ACCOUNTS_BETA : MAX_ACCOUNTS;   // beta testers on a gift: 1; everyone else: 2
    // which plan the app should offer: "plus" (switch $9 -> $14) when they pay monthly, otherwise "choose"
    const offer = addon ? null : (bm?.plan === "monthly" && bm?.stripe_customer_id ? "plus" : "choose");
    const reply = (b: Any, status = 200) => json({ ...b, addon, plan: bm?.plan || null, offer }, status);

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");

    // 1. start linking: a short-lived session the Stripe pop-up uses
    if ((action === "session" || action === "relink" || action === "save") && !addon) return reply({ error: "bank_addon_needed" }, 402);
    if (action === "session") {
      const { count } = await admin.from("bank_accounts").select("id", { count: "exact", head: true }).eq("user_id", user.id).neq("status", "disconnected");
      if ((count || 0) >= maxAccts) return json({ error: "too_many_accounts", max: maxAccts }, 409);
      const customer = await customerFor(user);
      const s = await stripe.financialConnections.sessions.create({
        account_holder: { type: "customer", customer },
        permissions: ["balances", "transactions"],
        prefetch: ["balances", "transactions"],
        filters: { countries: ["US"] },
      });
      return json({ clientSecret: s.client_secret, session: s.id });   // the id lets the app save accounts even if the phone loses signal at the end
    }

    // 1b. reconnect an account the bank stopped sharing (inactive): sign in again for the same connection.
    //     If Stripe can't reopen that exact connection, open a normal bank sign-in instead; the account that comes
    //     back replaces the old one, and transactions we already have aren't counted again (see carryOver).
    if (action === "relink") {
      const id = String(body.account || "");
      const { data: row } = await admin.from("bank_accounts").select("id").eq("id", id).eq("user_id", user.id).maybeSingle();
      if (!row) return json({ error: "not_found" }, 404);
      const customer = await customerFor(user);
      const base: Any = { account_holder: { type: "customer", customer }, permissions: ["balances", "transactions"], prefetch: ["balances", "transactions"], filters: { countries: ["US"] } };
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
      // the Stripe pop-up lets someone pick several accounts at once: keep only as many as the limit allows.
      // An account that replaces one they already had (signed in again) doesn't use up a new spot.
      const { data: have } = await admin.from("bank_accounts").select("id,institution,last4,subcategory").eq("user_id", user.id).not("status", "in", "(disconnected,replaced)");
      const same = (h: Any, a: Any) => { const c = cleanAccount(a); return h.id === a.id || (!!c.last4 && h.institution === c.institution && h.last4 === c.last4 && (h.subcategory || "") === (c.subcategory || "")); };
      const others = (have || []).filter((h: Any) => !accounts.some((a: Any) => same(h, a))).length;
      const room = Math.max(0, maxAccts - others);
      const dropped = accounts.slice(room);
      accounts = accounts.slice(0, room);
      for (const a of dropped) { try { await stripe.financialConnections.accounts.disconnect(a.id); } catch { /* already off */ } }   // never billed for
      const tzS = Number.isFinite(Number(body.tz)) ? Math.max(-720, Math.min(840, Number(body.tz))) : -300;
      for (const a of accounts) {
        const c0 = cleanAccount(a); (c0.balance as Any).bal_day = dayKey(tzS);   // linking already fetched today's balance: no second check today
        await admin.from("bank_accounts").upsert({ id: a.id, user_id: user.id, ...c0, updated_at: new Date().toISOString() }, { onConflict: "id" });
        try { await stripe.financialConnections.accounts.subscribe(a.id, { features: ["transactions"] }); } catch { /* prefetch already started */ }
        const c = cleanAccount(a);
        if (c.last4) await admin.from("bank_accounts").update({ status: "replaced", updated_at: new Date().toISOString() })
          .eq("user_id", user.id).neq("id", a.id).eq("institution", c.institution).eq("last4", c.last4).eq("subcategory", c.subcategory || "").neq("status", "active");
      }
      return reply({ linked: accounts.length, dropped: dropped.length, max: maxAccts, ...(await sync(user.id, true, false, tzS)) });
    }

    // 2b. spending history for "Build it from my spending history": what the bank already sent (about the last 4 months).
    //     Read-only, asks the bank for nothing new, costs nothing. Works on any plan for what's already stored.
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