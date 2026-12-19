// Monerem rules: what must always be true of a member's record, checked straight from the data.
// Shared by the nightly "rules" function (real data) and tests/rules.mjs (made-up cases, run before anything goes live).
// Plain JavaScript so Deno and Node both run it. Each rule names the promise it protects.

export const RULES = {
  once: "Every transaction is counted once, in one category",
  real: "Actual never shows anything that didn't really happen",
  missing: "Nothing that really happened is left out of Actual",
  wrongCancel: "Only the bank can cancel a transaction",
  settle: "A pending transaction is replaced by its posted one",
  pending: "Pending money counts right away: in as income, out as spent",
  card: "A linked card is counted once: by paying it, never as income",
  cents: "Every amount is exact, to the cent",
  tithe: "Tithe is never counted automatically",
  start: "Each month starts exactly where the last one ended",
  check: "The bank check explains every dollar",
};

const r2 = (x) => Math.round(x * 100) / 100;
const counted = (e) => e && (e.kind === "ex" || e.kind === "in");
const store = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "").replace(/^(posdebit|pos|debit)/, "").slice(0, 6);
const money = (x) => "$" + Math.abs(x).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/* m = {
     spend: the member's record (spendlog __log),
     tx: bank transactions [{id, account_id, amount_cents, description, status, created_at, transacted_at, dup_of}],
     accounts: [{id, status, subcategory}],
     recon: {__hist, __flags}, carry: {__c2},
     autoAccounts: account ids the member OK'd for automatic adding (bankseen __ok),
     now: ms (defaults to Date.now())
   } → [{rule, level: "fail" | "warn", msg}] */
export function checkMember(m) {
  const out = [], now = m.now || Date.now(), H = 3600000;
  const spend = (m.spend || []).filter((e) => e && e.id), tx = m.tx || [];
  const ym = new Date(now - 5 * H).toISOString().slice(0, 7);   // Monerem's month, Eastern time
  const byTx = {}; tx.forEach((t) => { byTx[t.id] = t; });
  const add = (rule, level, msg) => out.push({ rule, level, msg });
  // a closed month is final: a break there is reported to watch, not to fix
  const lvl = (d) => (String(d || "").slice(0, 7) < ym ? "warn" : "fail");
  const closedNote = (d) => (String(d || "").slice(0, 7) < ym ? " (closed month: left as is)" : "");
  const label = (e) => (e.s || "a transaction") + " " + money(e.a) + (e.d ? " (" + e.d + ")" : "");

  // once: the same transaction counted twice, a pending line still counted next to its posted copy, or a held stand-in
  // still counted after the bank's new charge arrived
  const seen = {};
  spend.filter(counted).forEach((e) => {
    if (seen[e.id]) add("once", "fail", label(e) + " is counted twice."); seen[e.id] = 1;
  });
  spend.filter((e) => counted(e) && e.fromPend).forEach((e) => {
    const old = spend.find((x) => x !== e && x.id === e.fromPend && counted(x));
    if (old) add("once", "fail", label(e) + " is counted on its posted line and again on its pending line.");
  });
  spend.filter((e) => e.held && counted(e)).forEach((e) => {
    const twin = spend.find((x) => x !== e && !x.held && counted(x) && x.src === "bank" && (x.acct || "") === (e.acct || "") &&
      x.dir === e.dir && x.d >= e.d && Math.abs(x.a - e.a) < 0.005 && store(x.raw || x.s) === store(e.raw || e.s));
    if (twin) add("once", "fail", label(e) + " is counted twice: the bank's new charge is in, but the held stand-in wasn't taken back out.");
  });

  // real: counted although the bank says canceled (a held stand-in is the one exception: the bank still has the money)
  spend.filter((e) => counted(e) && e.src === "bank" && !e.held).forEach((e) => {
    const t = byTx[e.id]; if (t && t.status === "void") add("real", lvl(e.d), label(e) + " is counted in Actual, but the bank canceled it." + closedNote(e.d));
  });

  // wrongCancel: marked canceled although the bank still has it
  spend.filter((e) => e.kind === "skip" && e.why === "canceled by the bank").forEach((e) => {
    const live = (e.alt || []).map((id) => byTx[id]).find((x) => x && x.status !== "void");
    if (live) add("wrongCancel", lvl(e.d), label(e) + " was taken out as canceled, but its re-charge is still " + live.status + " at the bank." + closedNote(e.d));
    const t = byTx[e.id]; if (t && t.status !== "void") add("wrongCancel", lvl(e.d), label(e) + " was marked canceled, but the bank shows it as " + t.status + "." + closedNote(e.d));
  });

  // missing: a bank transaction this month that's been in for a day and isn't in the record at all
  const inRec = {}; spend.forEach((e) => { inRec[e.id] = 1; if (e.fromPend) inRec[e.fromPend] = 1; });
  // lines logged by hand (not under a bank ID) stand for the bank transaction of the same amount within 4 days
  const hand = spend.filter((e) => counted(e) && !byTx[e.id]), used = {};
  const byHand = (t) => {
    const a = Math.abs(t.amount_cents) / 100, d = Date.parse(String(t.transacted_at).slice(0, 10) + "T12:00:00Z");
    const h = hand.find((e) => !used[e.id] && Math.abs(e.a - a) < 0.005 && e.d && Math.abs(Date.parse(e.d + "T12:00:00Z") - d) <= 4 * 24 * H);
    if (h) used[h.id] = 1; return !!h;
  };
  // only accounts whose transactions go into the budget automatically (the member OK'd them); others wait for review by design
  const auto = Array.isArray(m.autoAccounts) ? new Set(m.autoAccounts) : null;
  const live = {}; (m.accounts || []).forEach((a) => { if (a.status !== "disconnected" && a.status !== "replaced" && (!auto || auto.has(a.id))) live[a.id] = a; });
  tx.forEach((t) => {
    if (!live[t.account_id] || t.status === "void" || t.dup_of || inRec[t.id]) return;
    if (String(t.transacted_at).slice(0, 7) !== ym || now - Date.parse(t.created_at) < 24 * H || byHand(t)) return;
    add("missing", "fail", (t.description || "A transaction") + " " + money(t.amount_cents / 100) + " (" + String(t.transacted_at).slice(0, 10) + ") came from the bank over a day ago but isn't in the record.");
  });

  // pending: the bank sent it as pending and it's in the record, but it isn't counted (in as income, out as spent)
  // (a store Monerem doesn't know waits for a category; a savings account is on record only; neither is a break)
  spend.filter((e) => e.src === "bank" && e.pend && !counted(e) && !e.sv && !e.unsorted && e.kind !== "skip").forEach((e) => {
    const t = byTx[e.id]; if (!t || t.status !== "pending" || !live[t.account_id]) return;
    add("pending", "fail", label(e) + " is pending at the bank but isn't counted in Actual yet.");
  });
  spend.filter((e) => e.src === "bank" && e.kind === "skip" && e.why !== "canceled by the bank" && !e.sv).forEach((e) => {
    const t = byTx[e.id]; if (!t || t.status !== "pending" || !live[t.account_id] || !/pending|wait/i.test(e.why || "")) return;
    add("pending", "fail", label(e) + " is being held back until it posts; pending money counts right away.");
  });

  // card: a linked card's own transactions stay on record only (the payment from the bank is what counts)
  const cards = {}; (m.accounts || []).forEach((a) => { if (a.category === "credit") cards[a.id] = 1; });
  spend.filter((e) => counted(e) && e.src === "bank" && cards[e.acct]).forEach((e) => {
    add("card", lvl(e.d), label(e) + (e.kind === "in" ? " is a payment or refund on a card, but it was counted as income." : " was bought on a linked card and counted in Actual, so paying the card counts it again.") + closedNote(e.d));
  });

  // settle: still pending in Monerem a day after the bank posted it; a held stand-in waiting over a week
  spend.filter((e) => e.pend && e.src === "bank" && !e.held).forEach((e) => {
    const t = byTx[e.id];
    if (t && t.status === "posted" && now - Date.parse(t.created_at) > 48 * H) add("settle", "warn", label(e) + " posted at the bank but is still pending in Monerem.");
  });
  spend.filter((e) => e.held).forEach((e) => {
    if (e.d && now - Date.parse(e.d + "T12:00:00Z") > 8 * 24 * H) add("settle", "warn", label(e) + " has been held for over a week without the bank's new charge.");
  });

  // cents: a posted bank line whose amount isn't exactly the bank's
  spend.filter((e) => counted(e) && e.src === "bank" && !e.pend).forEach((e) => {
    const t = byTx[e.id];
    if (t && t.status === "posted" && Math.abs(Math.abs(t.amount_cents) / 100 - e.a) > 0.004) add("cents", "fail", label(e) + " doesn't match the bank's " + money(t.amount_cents / 100) + ".");
  });

  // tithe: only what was actually given counts
  spend.filter((e) => e.kind === "ex" && /tithe/i.test(e.cat || "") && e.auto && !e.off).forEach((e) => {
    add("tithe", "fail", label(e) + " was counted as Tithe automatically.");
  });

  // start: the 1st-of-month figure the bank check locked vs. where last month ended
  const lock = (((m.recon || {}).__flags || {}).lock || {})[ym], carry = ((m.carry || {}).__c2 || {})[ym];
  if (typeof lock === "number" && typeof carry === "number" && Math.abs(lock - carry) > 0.004) {
    add("start", "warn", "The bank check has " + money(lock) + " on the 1st, but last month ended at " + money(carry) + " (off by " + money(lock - carry) + ").");
  }

  // check: the latest bank check this month still has dollars it can't explain, 6+ hours later
  const hist = ((m.recon || {}).__hist || []).filter((h) => h && h.m === ym);
  const last = hist[hist.length - 1];
  if (last && Math.abs(last.off || 0) >= 0.005 && now - Date.parse(last.t) > 6 * H) {
    add("check", "fail", "The bank check has " + money(last.off) + " not accounted for (since " + String(last.t).slice(0, 16).replace("T", " ") + " UTC).");
  }
  return out;
}

export function summary(res) {
  const f = res.filter((x) => x.level === "fail").length, w = res.length - f;
  return f ? f + " broken" + (w ? ", " + w + " to watch" : "") : w ? w + " to watch" : "all rules hold";
}
export { r2 };

/* PRIVACY (Dec 18, 2026, David: "don't allow it for me or anyone else to see the information of ANY user").
   Whatever leaves the check (email, saved results, the admin's answer) is ONLY which rule broke, how badly and how many
   times. Never a store, amount, date, description, email or account: not for any member, the admin's own budget included.
   Details stay inside each member's own Monerem. tests/rules.mjs fails (and nothing goes live) if this ever leaks. */
export function redact(res) {
  const n = {};
  (res || []).forEach((x) => { const k = x.rule + "|" + x.level; n[k] = n[k] || { rule: x.rule, level: x.level, count: 0 }; n[k].count++; });
  return Object.values(n);
}

