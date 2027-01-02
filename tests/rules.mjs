// Monerem rules check: runs before anything goes live (GitHub: push to "staging" → this passes → main, the live site).
// Run it yourself with:  node tests/rules.mjs
// Uses made-up data only (this repo is public): never put a real member's transactions in here.
import fs from "node:fs";
import vm from "node:vm";
import { execSync } from "node:child_process";
import { checkMember } from "../supabase/functions/rules/core.js";
import { rewardEnd } from "../supabase/functions/stripe-webhook/referral.js";

const root = new URL("..", import.meta.url).pathname;
let fails = 0, passes = 0;
const ok = (name) => { passes++; console.log("  ✓ " + name); };
const bad = (name, why) => { fails++; console.log("  ✗ " + name + "\n      " + why); };
const test = (name, fn) => { try { const r = fn(); if (r === true || r === undefined) ok(name); else bad(name, String(r)); } catch (e) { bad(name, e.message); } };

/* 1. The site's code loads: every script in every page parses */
console.log("\nCode loads");
for (const f of fs.readdirSync(root).filter((f) => f.endsWith(".html"))) {
  const html = fs.readFileSync(root + f, "utf8");
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim() && !/^\s*\{/.test(s));
  test(f + " scripts parse", () => { blocks.forEach((b, i) => { try { new vm.Script(b); } catch (e) { throw new Error("script " + (i + 1) + ": " + e.message); } }); });
}
for (const f of fs.readdirSync(root).filter((f) => f.endsWith(".js") && !/supabase-\d/.test(f))) {
  test(f + " parses", () => { new vm.Script(fs.readFileSync(root + f, "utf8")); });
}

/* 2. Phones get every change: when the site changes, the app's offline copy (sw.js) gets a new version */
console.log("\nPhones get the update");
test("sw.js version changes with the site", () => {
  let base = process.env.RULES_BASE || "";
  if (!base) { try { base = execSync("git rev-parse --verify -q origin/main", { cwd: root }).toString().trim(); } catch { return true; } }
  const changed = execSync("git diff --name-only " + base + " HEAD", { cwd: root }).toString().split("\n").filter(Boolean);
  const site = changed.filter((f) => !f.startsWith("supabase/") && !f.startsWith("tests/") && !f.startsWith(".github/") && !f.endsWith(".sql") && f !== "sw.js" && !f.startsWith("social/"));
  if (!site.length) return true;
  const ver = (src) => (/VERSION\s*=\s*"([^"]+)"/.exec(src) || [])[1];
  let before = ""; try { before = ver(execSync("git show " + base + ":sw.js", { cwd: root }).toString()); } catch { return true; }
  const now = ver(fs.readFileSync(root + "sw.js", "utf8"));
  return now !== before || "changed " + site.join(", ") + " but sw.js is still " + now + " (phones would keep the old copy)";
});

/* 2a. Calendar: phones show real amounts (not just dots), and a day opens from its own block */
console.log("\nCalendar");
test("phones show exact amounts, and a tapped day opens in place with came in and went out", () => {
  const ap = fs.readFileSync(root + "app.html", "utf8");
  if (/#calendarView \.(cpill|cspend)[^{}]*\{display:none\}|class="cdots"/.test(ap)) return "the calendar hides its details on phones again";
  return /<dialog id="calPop"/.test(ap) && /head\("Came in"/.test(ap) && /head\("Went out"/.test(ap) && /if \(k\) \{ calShow\(k, true\); return; \}/.test(ap) || "tapping a day no longer opens it in place";
});

/* 2b. Refer friends: free months go on the end of what's paid for, and are never added twice */
console.log("\nRefer friends");
const day = (d) => new Date(d).toISOString().slice(0, 10), refNow = Date.parse("2026-12-22T12:00:00Z");
test("2 months go on the end of the paid period", () => day(rewardEnd("2027-01-10T12:00:00Z", 2, null, refNow).end) === "2027-03-10");
test("3 friends = 1 free month, and the app, terms and database all say so", () => {
  const R = (f) => fs.readFileSync(root + f, "utf8"), ap = R("app.html"), te = R("terms.html"), sq = R("referrals.sql");
  return /REF_NEED = 3;/.test(ap) && /count\(\*\) \/ 3 into k/.test(sq) && /months int not null default 1,/.test(sq) && /every 3 friends who create/.test(te) && /1 free month to your plan/.test(te) && !/10 friends|2 free months/.test(ap + te);
});
test("1 month goes on the end of the paid period", () => day(rewardEnd("2027-01-10T12:00:00Z", 1, null, refNow).end) === "2027-02-10");
test("short months use their last day", () => day(rewardEnd("2026-12-31T12:00:00Z", 2, null, refNow).end) === "2027-02-28");
test("a retry after it went through adds nothing", () => rewardEnd("2027-03-10T12:00:00Z", 2, "2027-03-10T12:00:00Z", refNow).done === true);
test("a retry after it failed still adds the months", () => { const r = rewardEnd("2027-01-10T12:00:00Z", 2, "2027-03-10T12:00:00Z", refNow); return !r.done && day(r.end) === "2027-03-10"; });

/* 2c. After checkout: the app recognizes the exact link Stripe sends people back to (or they'd be asked to pick a plan again) */
test("the app recognizes Stripe's after-checkout link", () => {
  const back = /success_url:[^\n]*app\.html(\?[^`]+)`/.exec(fs.readFileSync(root + "supabase/functions/stripe-checkout/index.ts", "utf8"));
  const re = /var paid = \/(.+?)\/\.test\(location\.search\)/.exec(fs.readFileSync(root + "app.html", "utf8"));
  if (!back || !re) return "couldn't find the link or the check";
  return new RegExp(re[1]).test(back[1]) || "app.html doesn't recognize " + back[1];
});

/* 2c. Build it from my spending history: kept apart from Undo, months counted right, recorded money never lost */
console.log("\nBuild it from my spending history");
{
  const src = fs.readFileSync(root + "app.html", "utf8");
  const part = src.slice(src.indexOf("function histOpen()"), src.indexOf("function goHome()"));
  test("it never touches the Undo list", () => part.length > 5000 && !/(?<![\w."-])hist(?![\w-])/.test(part.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/"[^"\n]*"/g, '""')));
  test("an account rarely used doesn't cost a month its bank did send", () => /wh\.first\[k\] = start\[bankOf\(k\)\]/.test(part));
  const b = src.slice(src.indexOf("function buildFromWizard("), src.indexOf("function buildFromWizard(") + 6500);
  test("money already recorded this month comes along, Tithe included", () => /had\[g\]\.push/.test(b) && /had\.calc\[k\] = d\[k\]/.test(b) && /doc\[k\] = had\.calc\[k\]/.test(b));
}

/* 3. Pending → posted / canceled is decided only by the bank (the app's own pendAct, run as is) */
console.log("\nOnly the bank decides");
const app = fs.readFileSync(root + "app.html", "utf8");
function grab(name) {
  const i = app.indexOf("function " + name + "("); if (i < 0) throw new Error(name + " not found in app.html");
  let d = 0, j = app.indexOf("{", i);
  for (let k = j; k < app.length; k++) { if (app[k] === "{") d++; else if (app[k] === "}" && --d === 0) return app.slice(i, k + 1); }
  throw new Error(name + " has no end");
}
const ctx = vm.createContext({}); vm.runInContext(grab("parseD") + "\n" + grab("pendAct"), ctx);
const pendAct = ctx.pendAct, e0 = { a: 47.3, d: "2026-12-16" }, now0 = Date.parse("2026-12-18T12:00:00Z");
test("posted under the same ID: posted at the bank's amount", () => { const r = pendAct(e0, { status: "posted", amount: -47.5 }, null, false, true, true, now0); return r && r.post === true && r.na === 47.5 || JSON.stringify(r); });
test("still pending: stays pending (no guessing)", () => pendAct(e0, { status: "pending", amount: -47.3 }, null, false, true, true, now0) === null);
test("canceled by the bank: canceled", () => { const r = pendAct(e0, { status: "void" }, null, false, true, true, now0); return r && r.v === true || JSON.stringify(r); });
test("canceled but its posted copy is here: one line, never canceled", () => { const tw = { id: "x" }; const r = pendAct(e0, { status: "void" }, tw, false, true, true, now0); return r && r.twin === tw || JSON.stringify(r); });
test("bank has no record, only 2 days: never canceled on a guess", () => pendAct(e0, undefined, null, false, true, true, now0) === null);
test("bank has no record and no full status list: never canceled", () => pendAct({ a: 5, d: "2026-11-01" }, undefined, null, false, true, false, now0) === null);

/* 4. The data rules catch every break we've had (made-up copies of each), and pass a clean record */
console.log("\nThe rules catch real breaks");
const NOW = Date.parse("2026-12-18T15:00:00Z"), A = "acct_chk";
const tx = (id, c, st, d, extra) => Object.assign({ id, account_id: A, amount_cents: c, description: "STORE " + id, status: st, transacted_at: d + "T12:00:00Z", created_at: d + "T13:00:00Z" }, extra || {});
const line = (id, a, d, extra) => Object.assign({ id, a, d, s: "Store " + id, raw: "STORE " + id, src: "bank", acct: A, dir: "out", kind: "ex", cat: "Gifts", pend: false }, extra || {});
const base = () => ({
  now: NOW, accounts: [{ id: A, status: "active" }],
  tx: [tx("t1", -2500, "posted", "2026-12-10"), tx("t2", -4730, "pending", "2026-12-16")],
  spend: [line("t1", 25, "2026-12-10"), line("t2", 47.3, "2026-12-16", { pend: true })],
  recon: { __flags: { lock: { "2026-12": 828.56 } }, __hist: [{ m: "2026-12", t: "2026-12-18T10:00:00Z", off: 0 }] },
  carry: { __c2: { "2026-12": 828.56 } },
});
const rulesOf = (m) => checkMember(m).filter((x) => x.level === "fail" || x.rule === "start").map((x) => x.rule);
const expect = (name, mutate, rule) => test(name, () => { const m = base(); mutate(m); const got = rulesOf(m); return got.includes(rule) || "expected the '" + rule + "' rule to catch it; got [" + got.join(", ") + "]"; });
test("a clean record passes every rule", () => { const r = checkMember(base()); return !r.length || r.map((x) => x.rule + ": " + x.msg).join("; "); });
expect("Dec 17: Dec 1 figure locked $99.51 off where November ended", (m) => { m.recon.__flags.lock["2026-12"] = 928.07; }, "start");
expect("Dec 17: bank check off and never explained", (m) => { m.recon.__hist.push({ m: "2026-12", t: "2026-12-18T03:00:00Z", off: 99.51 }); }, "check");
expect("Dec 18: Amazon charge the bank still held, left out of Actual", (m) => { m.tx.push(tx("t3", -22974, "pending", "2026-12-16")); }, "missing");
expect("held stand-in not taken out when the bank's new charge came in", (m) => {
  m.spend.push(line("old", 229.74, "2026-12-16", { held: 1, pend: true, s: "Amazon", raw: "AMAZON MKTPLACE" }), line("new", 229.74, "2026-12-18", { pend: true, s: "Amazon", raw: "AMAZON MKTPLACE" }));
  m.tx.push(tx("old", -22974, "void", "2026-12-16"), tx("new", -22974, "pending", "2026-12-18"));
}, "once");
expect("a canceled charge still counted in Actual", (m) => { m.tx[1].status = "void"; }, "real");
expect("a charge marked canceled that the bank posted", (m) => { m.spend[1] = line("t2", 47.3, "2026-12-16", { kind: "skip", cat: "", why: "canceled by the bank" }); m.tx[1].status = "posted"; }, "wrongCancel");
expect("Dec 19: re-charge merged into a canceled charge, taken out of Actual ($272.53 short)", (m) => {
  m.spend.push(line("first", 229.74, "2026-12-18", { kind: "skip", cat: "", why: "canceled by the bank", wasKind: "ex", wasCat: "Gifts", alt: ["again"] }));
  m.tx.push(tx("first", -22974, "void", "2026-12-18"), tx("again", -22974, "pending", "2026-12-18"));
}, "wrongCancel");
test("Dec 19: the app keeps a merged re-charge when the first charge is canceled, and heals ones taken out", () => {
  const src = fs.readFileSync(root + "app.html", "utf8");
  return (/liveAlt\(e\)\) \{ var la = liveAlt\(e\)/.test(src) && /act\.revive/.test(src) && /!revive\[e\.id\]/.test(src)) || "the re-charge (alt) handling in settlePending is missing";
});
expect("Dec 29: re-charges of canceled tolls merged into a different pending toll (Tolls $40 short)", (m) => {
  m.spend.push(line("ar1", 10, "2026-12-01", { kind: "skip", cat: "", why: "canceled by the bank", wasKind: "ex", wasCat: "Tolls", s: "Cfx - E-Pass A/R" }),
    line("retail", 10, "2026-12-01", { pend: true, cat: "Tolls", s: "Cfx -E-Pass Retail", alt: ["ar1b"] }));
  m.tx.push(tx("ar1", -1000, "void", "2026-12-01"), tx("retail", -1000, "pending", "2026-12-01"), tx("ar1b", -1000, "pending", "2026-12-03"));
  m.recon.__hist.push({ m: "2026-12", t: "2026-12-18T03:00:00Z", off: -10 });
}, "missing");
await (async (name) => { try { const r = await (async () => {
  const mkSpend = () => [
    { id: "ar1", a: 10, d: "2026-12-27", s: "Cfx - E-Pass A/R", raw: "POS DEBIT CFX - E-PASS A/R ORLANDO FL", src: "bank", acct: "c", dir: "out", kind: "skip", cat: "", why: "canceled by the bank", wasKind: "ex", wasCat: "Tolls", key: "monthly-budget:2026-12" },
    { id: "ar2", a: 10, d: "2026-12-27", s: "Cfx - E-Pass A/R", raw: "POS DEBIT CFX - E-PASS A/R ORLANDO FL", src: "bank", acct: "c", dir: "out", kind: "skip", cat: "", why: "canceled by the bank", wasKind: "ex", wasCat: "Tolls", key: "monthly-budget:2026-12" },
    { id: "ret", a: 10, d: "2026-12-27", s: "Cfx -E-Pass Retail", raw: "POS DEBIT CFX -E-PASS RETAIL ORLANDO FL", src: "bank", acct: "c", dir: "out", kind: "ex", cat: "Tolls", pend: true, key: "monthly-budget:2026-12" }];
  const T = (id, desc, date, added, status) => ({ id, account: "c", amount: -10, description: desc, date, status: status || "pending", added });
  const bank = [T("ar1", "POS DEBIT CFX - E-PASS A/R ORLANDO FL", "2026-12-27T12:00:00Z", "2026-12-28T06:18:00Z", "void"), T("ar2", "POS DEBIT CFX - E-PASS A/R ORLANDO FL", "2026-12-27T12:00:00Z", "2026-12-28T06:18:00Z", "void"),
    T("ret", "POS DEBIT CFX -E-PASS RETAIL ORLANDO FL", "2026-12-27T12:00:00Z", "2026-12-28T06:18:00Z"),
    T("n1", "POS DEBIT CFX - E-PASS A/R ORLANDO FL", "2026-12-29T12:00:00Z", "2026-12-29T16:08:00Z"), T("n2", "POS DEBIT CFX - E-PASS A/R ORLANDO FL", "2026-12-29T12:00:00Z", "2026-12-29T16:08:00Z")];
  const runMerge = async (spend) => {
    const Tm = Date.parse("2026-12-29T18:00:00"); class D extends Date { constructor(...a) { if (a.length) super(...a); else super(Tm); } static now() { return Tm; } }
    const c = vm.createContext({ Date: D, Promise, spend, bankData: { settled: bank.slice(0, 3), review: bank.slice(2) }, HOLD: /^\b$/, US_ST: /^(FL|SC)$/, pad: (n) => String(n).padStart(2, "0"),
      rcMonthState: () => Promise.resolve({ key: "monthly-budget:2026-12", doc: {} }), entryApply: () => true, doSave: () => Promise.resolve(), spendSave: () => Promise.resolve(), refreshOpenMonth: () => {} });
    vm.runInContext(["nk", "iso", "txDay", "achName", "cleanStore", "monthKeyOf", "reauthMerge"].map(grab).join("\n") + "\nthis.get = function () { return spend; };", c);
    await c.reauthMerge(bank.slice(2)); return c.get();
  };
  // re-charges of canceled charges, already lines of their own: never merged into the other pending charge
  const s1 = mkSpend().concat(["n1", "n2"].map((id) => ({ id, a: 10, d: "2026-12-29", s: "Cfx - E-Pass A/R", raw: "POS DEBIT CFX - E-PASS A/R ORLANDO FL", src: "bank", acct: "c", dir: "out", kind: "ex", cat: "Tolls", pend: true, key: "monthly-budget:2026-12" })));
  const a = await runMerge(s1);
  if (a.filter((e) => e.kind === "ex").length !== 3 || (a.find((e) => e.id === "ret").alt || []).length) return "re-charges were merged away: " + JSON.stringify(a.map((e) => e.id + ":" + (e.alt || [])));
  // ones merged before the fix come off the other line, so the import adds them back
  const s2 = mkSpend(); s2[2].alt = ["n1", "n2"]; const b = await runMerge(s2);
  if ((b.find((e) => e.id === "ret").alt || []).length) return "merged re-charges weren't healed: " + JSON.stringify(b.find((e) => e.id === "ret"));
  // a real re-authorization (no canceled charge behind it) is still counted once
  const s3 = [mkSpend()[2], { id: "n1", a: 10, d: "2026-12-29", s: "Cfx -E-Pass Retail", raw: "POS DEBIT CFX -E-PASS RETAIL ORLANDO FL", src: "bank", acct: "c", dir: "out", kind: "ex", cat: "Tolls", pend: true, key: "monthly-budget:2026-12" }];
  const c3 = await runMerge(s3);
  return (c3.length === 1 && (c3[0].alt || []).join() === "n1") || "a re-authorization wasn't merged: " + JSON.stringify(c3);
})(); if (r === true) ok(name); else bad(name, String(r)); } catch (e) { bad(name, e.stack); } })("Dec 29: the app never merges a canceled charge's re-charge into another pending charge, and heals ones it did");
expect("Dec 31: canceled tolls' re-charges still merged into another toll, bank check off since", (m) => {
  m.spend.push(line("ar9", 10, "2026-12-14", { kind: "skip", cat: "", why: "canceled by the bank", wasKind: "ex", wasCat: "Tolls", s: "Toll A/R" }),
    line("ret9", 10, "2026-12-14", { pend: true, cat: "Tolls", s: "Toll Retail", alt: ["ar9b"] }));
  m.tx.push(tx("ar9", -1000, "void", "2026-12-14"), tx("ret9", -1000, "pending", "2026-12-14"), tx("ar9b", -1000, "pending", "2026-12-16"));
}, "missing");
expect("Dec 31: bank check off by a charge that came in after the bank's balance, 6+ hours later", (m) => { m.recon.__hist.push({ m: "2026-12", t: "2026-12-18T06:00:00Z", off: 25.27 }); }, "check");
await (async (name) => { try { const r = await (async () => {
  // made-up copy: a re-charge merged into another pending toll in December; the app is opened on Jan 1
  const spend = [
    { id: "c1", a: 10, d: "2026-12-27", s: "Toll A/R", raw: "POS DEBIT TOLL A/R ORLANDO FL", src: "bank", acct: "c", dir: "out", kind: "skip", cat: "", why: "canceled by the bank", wasKind: "ex", wasCat: "Tolls", key: "monthly-budget:2026-12" },
    { id: "h1", a: 10, d: "2026-12-27", s: "Toll Retail", raw: "POS DEBIT TOLL RETAIL ORLANDO FL", src: "bank", acct: "c", dir: "out", kind: "ex", cat: "Tolls", pend: true, key: "monthly-budget:2026-12", alt: ["r1"] }];
  const T = (id, desc, date, added, status) => ({ id, account: "c", amount: -10, description: desc, date, status: status || "pending", added });
  const bank = [T("c1", "POS DEBIT TOLL A/R ORLANDO FL", "2026-12-27T12:00:00Z", "2026-12-28T06:18:00Z", "void"), T("h1", "POS DEBIT TOLL RETAIL ORLANDO FL", "2026-12-27T12:00:00Z", "2026-12-28T06:18:00Z"),
    T("r1", "POS DEBIT TOLL A/R ORLANDO FL", "2026-12-29T12:00:00Z", "2026-12-29T16:08:00Z")];
  const Tm = new Date(2027, 0, 1, 9).getTime(); class D extends Date { constructor(...a) { if (a.length) super(...a); else super(Tm); } static now() { return Tm; } }
  const c = vm.createContext({ Date: D, Promise, spend, bankData: { settled: bank.slice(0, 1), review: bank.slice(1) }, HOLD: /^\b$/, US_ST: /^(FL|SC)$/, pad: (n) => String(n).padStart(2, "0"),
    rcMonthState: () => Promise.resolve({ key: "monthly-budget:2027-01", doc: {} }), entryApply: () => true, doSave: () => Promise.resolve(), spendSave: () => Promise.resolve(), refreshOpenMonth: () => {} });
  vm.runInContext(["nk", "iso", "txDay", "achName", "cleanStore", "monthKeyOf", "reauthMerge"].map(grab).join("\n") + "\nthis.get = function () { return spend; };", c);
  await c.reauthMerge(bank.slice(1));
  return !(c.get().find((e) => e.id === "h1").alt || []).length || "last month's merged re-charge wasn't healed after the month changed";
})(); if (r === true) ok(name); else bad(name, String(r)); } catch (e) { bad(name, e.stack); } })("Dec 31: a re-charge merged away last month still comes back after the month changes");
expect("pending and posted copies both counted",(m) => { m.spend.push(line("t2p", 47.3, "2026-12-17", { fromPend: "t2" })); m.tx.push(tx("t2p", -4730, "posted", "2026-12-17")); }, "once");
expect("an amount off by cents", (m) => { m.spend[0].a = 25.0 + 0.4; }, "cents");
expect("tithe counted automatically", (m) => { m.spend.push(line("k1", 50, "2026-12-13", { cat: "Tithe", auto: true, off: false })); m.tx.push(tx("k1", -5000, "posted", "2026-12-13")); }, "tithe");
test("a hand-logged line stands for its bank transaction (not 'missing')", () => { const m = base(); m.spend.push(line("hand1", 33.68, "2026-12-08", { src: "hand" })); m.tx.push(tx("hb", -3368, "posted", "2026-12-07")); return !rulesOf(m).includes("missing") || "flagged a hand-logged charge as missing"; });
expect("Dec 18 rule: a pending paycheck held back from Actual", (m) => { m.spend.push(line("pay", 635.63, "2026-12-18", { dir: "in", kind: "none", cat: "", pend: true })); m.tx.push(tx("pay", 63563, "pending", "2026-12-18")); }, "pending");
expect("Dec 18 rule: a pending charge waiting to post before it counts", (m) => { m.spend.push(line("p2", 12, "2026-12-18", { kind: "skip", cat: "", why: "waiting until it posts", pend: true })); m.tx.push(tx("p2", -1200, "pending", "2026-12-18")); }, "pending");
expect("Dec 24: a pending paycheck the background check never brought in", (m) => { m.tx.push(tx("pay3", 120000, "pending", "2026-12-16")); }, "missing");
await (async (name) => { try { const r = await (async () => {
  const runs = [], c = vm.createContext({ session: {}, CFG: {}, quietBusy: false, noBank: false, quietAt: 0, bankData: null, bankQ: Promise.resolve(), tool: null, Date, JSON, Promise, setTimeout,
    bankCall: () => Promise.resolve({ accounts: [{ id: "a" }], review: [{ id: "pay", status: "pending", amount: 1200 }], settled: [] }),
    autoImport: (list) => { runs.push(list.length); return Promise.resolve(); }, deadAccts: () => [], orphanSweep: () => {}, renderBank: () => {}, $: () => ({ hidden: true }), openTool: () => {} });
  ["guessUndo", "holdUndo", "fixBadIncome", "depositRescue", "xferRescue", "unZelle", "rentRescue", "countWaiting", "keepInSync", "holdRelease"].forEach((f) => { c[f] = () => new Promise((r) => setTimeout(r, 5)); });
  vm.runInContext(grab("inBankQ") + "\n" + grab("quietBankImport"), c);
  c.quietBankImport(true); await new Promise((r) => setTimeout(r, 200));
  return runs.length === 1 || "the new transactions were never imported (autoImport ran " + runs.length + " times)";
})(); if (r === true) ok(name); else bad(name, String(r)); } catch (e) { bad(name, e.message); } })("Dec 24: opening the app brings new transactions in (the background check never skips them)");
test("pending in and out, both counted: passes", () => { const m = base(); m.spend.push(line("pay", 635.63, "2026-12-18", { dir: "in", kind: "in", cat: "Paycheck", pend: true })); m.tx.push(tx("pay", 63563, "pending", "2026-12-18")); return !rulesOf(m).length || rulesOf(m).join(","); });
expect("linked card: a payment onto the card counted as income", (m) => { m.accounts.push({ id: "card1", status: "active", category: "credit" }); m.spend.push(line("cp", 300, "2026-12-14", { acct: "card1", dir: "in", kind: "in", cat: "Paycheck" })); m.tx.push(tx("cp", 30000, "posted", "2026-12-14", { account_id: "card1" })); }, "card");
expect("linked card: a card purchase counted in Actual (counted again when paid)", (m) => { m.accounts.push({ id: "card1", status: "active", category: "credit" }); m.spend.push(line("cb", 54.1, "2026-12-14", { acct: "card1", cat: "Groceries" })); m.tx.push(tx("cb", -5410, "posted", "2026-12-14", { account_id: "card1" })); }, "card");
test("linked card on record only: passes", () => { const m = base(); m.accounts.push({ id: "card1", status: "active", category: "credit" }); m.spend.push(line("cb", 54.1, "2026-12-14", { acct: "card1", kind: "skip", cat: "", card: 1 })); m.tx.push(tx("cb", -5410, "posted", "2026-12-14", { account_id: "card1" })); return !rulesOf(m).length || rulesOf(m).join(","); });
test("an account the member hasn't OK'd for automatic adding waits for review (not 'missing')", () => { const m = base(); m.autoAccounts = []; m.tx.push(tx("w1", -1200, "posted", "2026-12-12")); return !rulesOf(m).includes("missing") || "flagged a transaction waiting for review"; });
test("a held stand-in (bank still holds it) is not 'didn't happen'", () => { const m = base(); m.spend.push(line("h1", 229.74, "2026-12-16", { held: 1, pend: true })); m.tx.push(tx("h1", -22974, "void", "2026-12-16")); return !rulesOf(m).includes("real") || "flagged the held stand-in"; });
test("a closed month's break is reported to watch, never 'fix'", () => { const m = base(); m.spend.push(line("n1", 44.71, "2026-11-15")); m.tx.push(tx("n1", -4471, "void", "2026-11-15")); const r = checkMember(m).filter((x) => x.rule === "real"); return r.length === 1 && r[0].level === "warn" || JSON.stringify(r); });

/* 4b. Closed months and real money survive every sync (Dec 23, 2026: projecting January 2027 deleted categories, with their
   real spending, from every 2026 month, which moved the carry-over and hid what had been spent) */
console.log("\nSyncing never touches real money or closed months");
{
  const names = ["nk", "hasName", "addGone", "unGone", "goneAfterCopy", "dropByName", "rowObj", "rowGroups", "rowInputs", "colKey", "inAddrs", "activeEntries", "autoRows", "adoptNames", "orderOf", "applyOrder", "monthlyFromAnnual", "monthActuals", "pushAnnual", "monthToAnnual", "prevYM", "carryFor"];
  const Lm = JSON.parse(fs.readFileSync(root + "monthly-budget.layout.json", "utf8")), La = JSON.parse(fs.readFileSync(root + "yearly-projection.layout.json", "utf8"));
  const cutFn = (n) => { const i = app.indexOf("\n  function " + n + "("); if (i < 0) return ""; const nl = app.indexOf("\n", i + 1), one = app.slice(i + 1, nl); try { new vm.Script(one); return one; } catch { return app.slice(i + 1, app.indexOf("\n  }", i) + 4); } };
  const world = (today, saved) => {
    const saves = [], T = Date.parse(today);
    class D extends Date { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }
    const ctx = { Date: D, console, Promise, COLS12: "BCDEFGHIJKLM", MONTHS: "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" "), CFG: {}, setup: null, layout: Lm, carryKnown: {}, grow: { roll: true }, loadGrowth: () => Promise.resolve(),
      pad: (n) => String(n).padStart(2, "0"), numericOf: (d) => Object.fromEntries(Object.entries(d).filter(([, v]) => typeof v === "number")),
      fetch: (u) => Promise.resolve({ json: () => Promise.resolve(/monthly/.test(u) ? Lm : La) }), loadSaved: (k) => Promise.resolve(saved[k] ? structuredClone(saved[k]) : null),
      doSave: (k, v) => { saves.push(k); saved[k] = structuredClone(v); return Promise.resolve(); }, annualSnapshot: () => Promise.resolve(saved.__snap),
      carryDocs: () => { const docs = {}; for (const k in saved) { const m = /^monthly-budget:(\d{4})-(\d{2})$/.exec(k); if (m) docs[+m[1] * 12 + +m[2] - 1] = saved[k]; } return Promise.resolve({ docs, Lm }); } };
    vm.createContext(ctx); vm.runInContext(names.map(cutFn).join("\n"), ctx); return { ctx, saves, saved };
  };
  const first = (g) => { const w = world("2026-12-23T12:00:00", {}); return vm.runInContext("activeEntries(layout,{labels:{},custom:[],removed:[]})." + g, w.ctx); };
  const pay = first("income")[0], spent = first("expense")[0], unplanned = first("expense")[1], idle = first("expense")[2];
  const month = (inc, exp) => ({ ["a:" + pay.addrs[0]]: inc, ["a:" + spent.addrs[0]]: exp, [spent.addrs[0]]: 200, ["a:" + unplanned.addrs[0]]: 30, [idle.addrs[0]]: 50, __meta: { labels: {}, custom: [], hidden: [], removed: [], gone: [] } });
  const setUp = () => world("2026-12-23T12:00:00", { "monthly-budget:2026-11": month(1000, 171.44), "monthly-budget:2026-12": month(500, 200), "yearly-projection": { __meta: {} },
    __snap: { rows: [{ name: "Something New", group: "expense", vals: { M: 0 } }], gone: [spent.name, unplanned.name, idle.name] } });
  const atest = async (name, fn) => { try { const r = await fn(); if (r === true) ok(name); else bad(name, String(r)); } catch (e) { bad(name, e.stack); } };
  await atest("a synced deletion keeps every category that has real money, and still removes empty ones", async () => {
    const w = setUp(), was = structuredClone(w.saved["monthly-budget:2026-12"]); await w.ctx.pushAnnual(); const d = w.saved["monthly-budget:2026-12"];
    for (const k in was) if (k.startsWith("a:") && d[k] !== was[k]) return k + " went from " + was[k] + " to " + d[k];
    const left = JSON.stringify([d.__meta.removed, d.__meta.labels]);
    return d.__meta.removed.includes(idle.row) && !d.__meta.removed.includes(spent.row) && !d.__meta.removed.includes(unplanned.row) && !d.__meta.labels[unplanned.row] || left;
  });
  await atest("a sync never saves a month that's over", async () => { const w = setUp(); await w.ctx.pushAnnual(); return !w.saves.includes("monthly-budget:2026-11") || "November was changed"; });
  await atest("next year's plan never reaches this year's budget", async () => { const w = setUp(); const plan = { [spent.addrs[0]]: 321, __meta: { gone: [idle.name] } };
    await w.ctx.monthToAnnual("monthly-budget:2027-01", plan, Lm, true); if (w.saves.length) return "saved " + w.saves.join(", ");
    await w.ctx.monthToAnnual("monthly-budget:2026-12", plan, Lm, true); return w.saves.includes("yearly-projection") || "this year's own plan no longer reaches the Annual budget"; });
  await atest("copying a month brings every category it uses, even ones on an old deleted list", async () => {
    const w = setUp(), src = w.saved["monthly-budget:2026-12"], g = w.ctx.goneAfterCopy(Lm, src, [[spent.name], [unplanned.name, idle.name], ["Never Used"]]);
    return g.length === 1 && g[0] === "Never Used" || JSON.stringify(g);
  });
  await atest("a category planned this month comes back to the Annual budget, even after an old delete", async () => {
    const w = setUp(); w.saved["yearly-projection"] = { __meta: { gone: [spent.name] } };
    await w.ctx.monthToAnnual("monthly-budget:2026-12", w.saved["monthly-budget:2026-12"], Lm, false);
    return !w.saved["yearly-projection"].__meta.gone.includes(spent.name) || "still on the deleted list";
  });
  await atest("a carry-over that matched the bank is kept for good", async () => {
    const w = setUp(); w.saved.recon = { __flags: { lock: { "2026-12": 798.56 }, lockOk: { "2026-12": 1 } } };
    const a = await w.ctx.carryFor(2026, 11); w.saved["monthly-budget:2026-11"]["a:" + spent.addrs[0]] = 0; const b = await w.ctx.carryFor(2026, 11);
    return a.amt === 798.56 && b.amt === 798.56 || a.amt + " then " + b.amt;
  });
  await atest("a carry-over that never matched the bank isn't locked", async () => { const w = setUp(); w.saved.recon = { __flags: { lock: { "2026-12": 5 }, lockOk: { "2026-12": 1 } } }; await w.ctx.carryFor(2026, 11); return !w.saves.includes("carry") || "locked a wrong figure"; });
}

/* 5. Privacy: no report ever shows any member's information, the admin's own budget included */
console.log("\nNobody sees anyone's information");
const { redact } = await import("../supabase/functions/rules/core.js");
test("a rules report holds only rule names and counts", () => {
  const m = base(); m.tx[1].status = "void"; m.spend.push(line("leak", 123.45, "2026-12-10", { s: "SECRET STORE", raw: "SECRET STORE" })); m.tx.push(tx("leak", -12345, "void", "2026-12-10"));
  const out = JSON.stringify(redact(checkMember(m)));
  return !/SECRET|123\.45|47\.30|2026-12|msg|\$|@/.test(out) || "the report leaks details: " + out;
});
test("the nightly function only sends, saves and returns redacted results", () => {
  const src = fs.readFileSync(root + "supabase/functions/rules/index.ts", "utf8");
  const bad = [];
  if (!/\(await runAll\(\)\)\.map\(privateView\)/.test(src)) bad.push("results aren't redacted before use");
  if (/\.msg\b/.test(src)) bad.push("it reads a rule's detail message");
  if (/getUserById|\.email\b(?!s)/.test(src.replace(/user\.email/g, ""))) bad.push("it looks up members' emails");
  if (/description|amount_cents/.test(src.split("function privateView")[1] || "")) bad.push("it uses transaction fields after redacting");
  return !bad.length || bad.join("; ");
});

/* 6. Weekly updates save themselves, never lose old ones, and missed weeks come from the record only (Dec 25, 2026) */
console.log("\nWeekly updates");
{
  const mk = (saved, over = {}) => {
    const T = Date.parse("2026-12-25T21:00:00Z"); class D extends Date { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }
    const st = { saves: [] }, P = () => Promise.resolve();
    const c = vm.createContext({ Date: D, Promise, console, setTimeout, CFG: {}, session: { user: { id: "u", created_at: "2026-10-23T00:00:00Z" } }, quietBusy: false, bankQ: P(), wsKey: (k) => k, weekly: [], weeklyLoaded: true,
      wkAutoAt: 0, wkAutoDay: "", wkAutoBusy: false, pad: (n) => String(n).padStart(2, "0"), iso: (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"),
      money: new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }), nk: (x) => x.toLowerCase(), detailOf: (x) => x.toLowerCase(), SECTION_OF: { rent: "bills" }, BUCKET: { savings: "save" }, goneByBank: (e) => e.why === "canceled by the bank",
      loadBills: P, loadGoals: P, loadDebts: P, loadGrowth: P, loadPlaced: P, spendLoad: P, carryFor: () => Promise.resolve({ amt: 0 }), monthDoc: () => Promise.resolve({ Lm: {}, doc: {} }), monthActuals: () => ({ inc: 500, planInc: 1000, net: 300 }), safeData: () => ({ mBillsDue: 0, mSaveDue: 0 }), addCarry: () => {},
      weeklySnap: () => ({ wk: "2026-12-21", inc: 1000, incGot: 500, repTot: 5, wkSpend: { n: 1, to: "2026-12-25" } }),
      supa: { from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve(over.fail ? { error: new Error("offline") } : { data: { inputs: { __w: structuredClone(saved) } } }) }) }) }) }) },
      doSave: (k, v) => { st.saves.push(structuredClone(v.__w)); return P(); },
      spend: [{ d: "2026-12-14", a: 20.25, kind: "ex", cat: "Groceries" }, { d: "2026-12-20", a: 30.5, kind: "ex", cat: "Gasoline" }, { d: "2026-12-16", a: 400, kind: "ex", cat: "Rent" }, { d: "2026-12-17", a: 99, kind: "ex", cat: "Groceries", why: "canceled by the bank" }, { d: "2026-12-18", a: 635.63, kind: "in", dir: "in", cat: "Paycheck" }, { d: "2026-12-10", a: 12, kind: "ex", cat: "Groceries" }] });
    vm.runInContext(["parseD", "weekStart", "wkM", "inBankQ", "weeklyFresh", "makeWeekly", "autoWeekly", "weekSpending", "weekWarns", "weeklyMissed"].map(grab).join("\n"), c); return { c, st };
  };
  const old = [{ wk: "2026-11-30", safe: 1, wkSpend: { n: 1, to: "2026-12-06" } }, { wk: "2026-12-07", safe: 534, wkSpend: { n: 1, spent: 3, to: "2026-12-07" } }];
  const at = async (name, fn) => { try { const r = await fn(); if (r === true) ok(name); else bad(name, String(r)); } catch (e) { bad(name, e.stack); } };
  await at("opening the app saves this week and the missed week, and keeps every old update", async () => { const { c, st } = mk(old); await c.autoWeekly(); const w = st.saves[0]; return w && w.map((x) => x.wk).join() === "2026-11-30,2026-12-07,2026-12-14,2026-12-21" && w[1].safe === 534 && w[1].wkSpend.spent === 3 && w[1].all.spent === 12 || JSON.stringify(st.saves); });
  await at("a missed week shows only what the record has, to the cent, with no Safe to spend", async () => { const { c, st } = mk(old); await c.autoWeekly(); const w = st.saves[0].find((x) => x.wk === "2026-12-14"); return w.wkSpend.spent === 50.75 && w.wkSpend.bills === 400 && w.incWeek === 635.63 && !("safe" in w) || JSON.stringify(w); });
  await at("a missed week is added once and never changes after", async () => { const { c, st } = mk(old); await c.autoWeekly(); const { c: c2, st: s2 } = mk(st.saves[0]); c2.spend.push({ d: "2026-12-15", a: 5, kind: "ex", cat: "Groceries" }); await c2.autoWeekly(); return JSON.stringify(s2.saves[0].slice(0, 3)) === JSON.stringify(st.saves[0].slice(0, 3)) || JSON.stringify(s2.saves); });
  await at("past updates that couldn't be read are never saved over", async () => { const { c, st } = mk(old, { fail: true }); await c.autoWeekly(); return !st.saves.length || "saved " + JSON.stringify(st.saves); });
}

/* 7. Best time to pay: paydays learned from deposits, every bill on a payday before it's due, never on money that isn't there */
console.log("\nBest time to pay");
{
  const c = vm.createContext({}); vm.runInContext(["ppDay", "ppIso", "ppR", "ppLearn", "ppPlan"].map(grab).join("\n"), c);
  const L = (ds, a) => ds.map((d, i) => ({ d, a: Array.isArray(a) ? a[i] : a })), days = (r) => r && r.pays.map((p) => p.d).join();
  const plan = (o) => c.ppPlan(Object.assign({ today: "2026-12-26", to: "2027-01-30", everyday: () => 0 }, o)), it = (k, due, a) => ({ k, due, a });
  const wk = ["2027-01-01", "2027-01-08", "2027-01-15"].map((d) => ({ d, a: 600 }));
  test("weekly pay is learned, at the smallest of the last 3", () => { const r = c.ppLearn(L(["2026-12-04", "2026-12-11", "2026-12-18", "2026-12-24"], [700, 640, 612.5, 630]), "2026-12-26", "2027-01-10"); return days(r) === "2027-01-01,2027-01-08" && r.pays[0].a === 612.5 || JSON.stringify(r); });
  test("every-2-weeks pay is learned", () => days(c.ppLearn(L(["2026-11-20", "2026-12-04", "2026-12-18"], 900), "2026-12-26", "2027-01-20")) === "2027-01-01,2027-01-15");
  test("1st and 15th pay is learned", () => { const r = c.ppLearn(L(["2026-11-01", "2026-11-15", "2026-12-01", "2026-12-15"], 900), "2026-12-26", "2027-01-20"); return days(r) === "2027-01-01,2027-01-15" || JSON.stringify(r); });
  test("once-a-month pay is learned", () => { const r = c.ppLearn(L(["2026-10-31", "2026-11-30", "2026-12-31"], 900), "2027-01-05", "2027-02-10"); return days(r) === "2027-01-31" || JSON.stringify(r); });
  test("uneven or stopped pay is never guessed", () => c.ppLearn(L(["2026-12-01", "2026-12-04", "2026-12-20"], 50), "2026-12-26", "2027-01-20") === null && c.ppLearn(L(["2026-10-02", "2026-10-09", "2026-10-16"], 50), "2026-12-26", "2027-01-20") === null);
  test("a late paycheck isn't counted as money you have", () => { const r = c.ppLearn(L(["2026-12-04", "2026-12-11", "2026-12-18"], 600), "2026-12-26", "2026-12-31"); return r.pays[0].d === "2026-12-27" && r.pays[0].late || JSON.stringify(r); });
  test("a bill is paid from the last payday at least a day before it's due", () => { const r = plan({ cash: 500, pays: wk, items: [it("a", "2027-01-08", 100), it("b", "2027-01-12", 100), it("c", "2026-12-27", 50)] }); return r.on.a.d === "2027-01-01" && r.on.b.d === "2027-01-08" && r.on.c.today && !r.short || JSON.stringify(r.on); });
  test("a crowded paycheck hands a bill to the one before, only if the money is there", () => {
    const items = [it("rent", "2027-01-12", 550), it("ins", "2027-01-13", 120)], a = plan({ cash: 200, pays: wk, items }), b = plan({ cash: 0, pays: [{ d: "2027-01-01", a: 50 }, wk[1]], items });
    return a.on.ins.d === "2027-01-01" && a.on.ins.why === "early" && a.on.rent.d === "2027-01-08" && !a.short && b.on.ins.d === "2027-01-08" && b.short === 20 || JSON.stringify([a.on, b]);
  });
  test("money for everything else is kept back, and the totals hold to the cent", () => { const r = plan({ cash: 300.1, pays: wk, items: [it("a", "2026-12-28", 100.35)], everyday: () => 10 }); return r.groups[0].keep === 60 && r.groups[0].left === 139.75 || JSON.stringify(r.groups[0]); });
  test("short on bills vs. short only on everyday spending are told apart", () => { const x = [it("a", "2026-12-28", 100)]; const a = plan({ cash: 120, pays: wk, items: x, everyday: () => 10 }), b = plan({ cash: 80, pays: wk, items: x }); return a.billsFit && a.canSpend === 20 && a.short === 40 && !b.billsFit && b.short === 20 || JSON.stringify([a, b]); });
  test("short, with a bill due on payday itself: it's paid that day, never called a shortfall", () => { const r = plan({ cash: 100, pays: wk, items: [it("a", "2027-01-01", 300), it("b", "2026-12-28", 80)] }); return r.on.a.d === "2027-01-01" && r.on.a.why === "sameday" && r.on.b.today && !r.short || JSON.stringify(r); });
  test("it only looks ahead: nothing in it writes to the budget or the spending record", () => { const p = app.slice(app.indexOf("function ppDay("), app.indexOf("function renderBills()")); return !/doSave\(|spendPut|rcApply|spendSave/.test(p); });
}

/* 8. Bills are marked paid from the transaction record: the right bill, the right month, each payment once, and Undo wins */
console.log("\nBills marked paid from transactions");
{
  const mk = (bills, spend, today = "2026-12-26", txh = []) => {
    const T = Date.parse(today + "T12:00:00"); class D extends Date { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }
    const toasts = [], c = vm.createContext({ Date: D, bills, spend, txh, spendLoaded: true, txhLoaded: true, payOwner: {}, toasts, toast: (h) => toasts.push(h), esc: String, saveBills: () => {}, goneByBank: (e) => e.why === "canceled by the bank",
      money: new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }), pad: (n) => String(n).padStart(2, "0"), dpIsDebtCat: (x) => /card|loan/i.test(x || ""), detailOf: (x) => String(x || "").toLowerCase(), SECTION_OF: { utilities: "bills", rent: "bills" },
      RENT_PAY: /livab?le/i, GENERIC_PAY: /^(paypal|zelle|venmo|bank|payment)\b/, achName: () => "" });
    vm.runInContext(["nk", "iso", "parseD", "todayD", "dim", "occ", "nextDue", "splitParts", "billIsRent", "merchantKey", "payeeKey", "billHit", "billPays", "billPaysAll", "billCover", "payOwners", "billLearn", "billAmt", "billMonth", "splitSync", "paySeen", "billUndo"].map(grab).join("\n"), c); return c;
  };
  const B = (id, name, amount, date, x) => Object.assign({ id, name, amount, date, freq: "monthly", paidThrough: null }, x), E = (id, d, a, raw, cat, x) => Object.assign({ id, d, a, raw, s: raw, cat, dir: "out", kind: "ex", src: "bank", key: "monthly-budget:" + d.slice(0, 7) }, x);
  const run = (bills, spend, today, txh) => { const c = mk(bills, spend, today, txh); c.splitSync(); return c; }, thru = (c) => c.bills.map((b) => b.paidThrough).join();
  test("a payment on record marks its bill paid", () => thru(run([B("a", "Duke Energy", 135.6, "2026-12-28")], [E("1", "2026-12-26", 135.6, "DUKE ENERGY FL", "Utilities")])) === "2026-12-28");
  test("the power bill came to a different amount: still paid; a small part of it isn't", () => thru(run([B("a", "Duke Energy", 135.6, "2026-12-28")], [E("1", "2026-12-26", 121.17, "DUKE ENERGY FL", "Utilities")])) === "2026-12-28" && thru(run([B("a", "Duke Energy", 135.6, "2026-12-28")], [E("1", "2026-12-26", 40, "DUKE ENERGY FL", "Utilities")])) === "");
  test("a late payment counts for the bill it was late on, never the next one", () => { const c = run([B("a", "Duke Energy", 100, "2026-11-28", { paidThrough: "2026-11-28" })], [E("1", "2027-01-02", 100, "DUKE ENERGY", "Utilities")], "2027-01-02"); return thru(c) === "2026-12-28" && (thru(run([B("a", "Duke Energy", 100, "2026-11-28", { paidThrough: "2026-11-28" })], [E("1", "2027-01-02", 100, "DUKE ENERGY", "Utilities")], "2027-01-06")) === "2026-11-28") || thru(c); });
  test("paid at the end of the month for the 1st: next month's bill is paid", () => thru(run([B("a", "Duke Energy", 100, "2026-12-01", { paidThrough: "2026-12-01" })], [E("0", "2026-12-01", 100, "DUKE ENERGY", "Utilities"), E("1", "2026-12-30", 100, "DUKE ENERGY", "Utilities")], "2026-12-30")) === "2027-01-01");
  test("a canceled payment never marks a bill, and one canceled later puts it back to unpaid", () => { const c = run([B("a", "Duke Energy", 100, "2026-12-28")], [E("1", "2026-12-26", 100, "DUKE ENERGY", "Utilities")]); if (thru(c) !== "2026-12-28") return "not marked"; Object.assign(c.spend[0], { kind: "skip", why: "canceled by the bank" }); c.splitSync(); return thru(c) === "" || thru(c); });
  test("a pending payment that posts under a new ID keeps the bill paid, without telling you twice", () => { const c = run([B("a", "Duke Energy", 100, "2026-12-28")], [E("1", "2026-12-26", 100, "DUKE ENERGY", "Utilities")]); Object.assign(c.spend[0], { id: "2", fromPend: "1" }); c.splitSync(); return thru(c) === "2026-12-28" && c.toasts.length === 1 || thru(c) + c.toasts.length; });
  test("Undo sticks: that payment is never matched to the bill again", () => { const c = run([B("a", "Duke Energy", 100, "2026-12-28")], [E("1", "2026-12-26", 100, "DUKE ENERGY", "Utilities")]); c.billUndo(c.bills[0]); c.splitSync(); return !c.bills[0].paidThrough || thru(c); });
  test("two bills with one company: one payment marks only the bill it fits", () => thru(run([B("a", "State Farm Car", 162.3, "2026-12-28", { payee: "state farm" }), B("b", "State Farm Home", 80, "2026-12-28", { payee: "state farm" })], [E("1", "2026-12-26", 162.3, "STATE FARM INS", "Utilities")])) === "2026-12-28,");
  test("a bill named differently is matched only by its exact amount near its due date, and only if it's the one possibility", () => { const e = [E("1", "2026-12-26", 135.6, "DUKE ENERGY", "Utilities")]; const c = run([B("a", "Electric", 135.6, "2026-12-28")], e); return thru(c) === "2026-12-28" && c.bills[0].payee === "duke energy" && thru(run([B("a", "Electric", 135.6, "2026-12-28"), B("b", "Hydro", 135.6, "2026-12-27")], e)) === "," && thru(run([B("a", "Electric", 135.61, "2026-12-28")], e)) === ""; });
  test("a bill paid with a linked credit card is paid", () => thru(run([B("a", "Netflix", 19.99, "2026-12-28")], [E("1", "2026-12-26", 19.99, "NETFLIX.COM", "", { kind: "skip", card: 1 })])) === "2026-12-28");
  const rent = (x) => B("r", "Rent", 1200, "2027-01-01", Object.assign({ split: 4 }, x)), man = (id, d, a, seen) => ({ id: "man-" + id, d, a, seen: seen || [] });
  test("split rent: a payment you marked is replaced by the bank's own line, once, in the month you marked", () => { const c = mk([rent({ manual: { "2027-01": [man(1, "2026-12-30", 300)] } })], [E("1", "2026-12-31", 304.15, "LIVABLE RENT", "Rent")], "2026-12-31"); const p = c.billPays(c.bills[0]); return p.length === 1 && p[0].a === 304.15 && p[0].mon === "2027-01" || JSON.stringify(p); });
  test("split rent: marking the next payment never swallows one the bank already brought in", () => { const c = mk([rent()], [E("1", "2027-01-05", 300, "LIVABLE RENT", "Rent")], "2027-01-08"); c.bills[0].manual = { "2027-01": [man(1, "2027-01-08", 300, c.paySeen(c.bills[0]))] }; return c.billMonth(c.bills[0], "2027-01").paid === 600 || c.billMonth(c.bills[0], "2027-01").paid; });
  test("split rent: paid only when every payment is in, and undoing one reopens it", () => { const m = [1, 2, 3].map((i) => man(i, "2027-01-0" + i, 300)), c = mk([rent({ manual: { "2027-01": m } })], [E("x", "2027-01-02", 5, "STORE", "Gifts")], "2027-01-08"); c.splitSync(); if (thru(c)) return "too soon"; m.push(man(4, "2027-01-08", 300)); c.splitSync(); if (thru(c) !== "2027-01-01") return "not full: " + thru(c); c.billUndo(c.bills[0]); c.splitSync(); return !c.bills[0].paidThrough && c.billMonth(c.bills[0], "2027-01").paid === 900 || thru(c); });
  test("split rent: once a month is paid in full, the next one's first payment counts ahead", () => { const e = ["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22", "2026-12-29"].map((d, i) => E("" + i, d, 300, "LIVABLE RENT", "Rent")), c = mk([rent({ date: "2026-12-01" })], e, "2026-12-30"); return c.billMonth(c.bills[0], "2026-12").paid === 1200 && c.billMonth(c.bills[0], "2027-01").paid === 300; });
}

/* Dark mode: a light background marked !important needs a dark version that is also !important, or the box stays light with light text (Dec 28, 2026) */
console.log("\nDark mode");
const stuckLight = (html) => {
  const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
  const light = (v) => { const h = (v.match(/#([0-9a-f]{6}|[0-9a-f]{3})\b/i) || [])[1]; if (!h) return /\bwhite\b/.test(v); const f = h.length === 3 ? h.replace(/./g, "$&$&") : h; return [0, 2, 4].every((i) => parseInt(f.slice(i, i + 2), 16) > 200); };
  const need = new Set(), have = new Set();
  for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const bg = [...body.matchAll(/(?:^|;)\s*background(?:-color)?\s*:([^;]*)!important/g)].map((m) => m[1]); if (!bg.length) continue;
    for (const one of sel.split(/,(?![^(]*\))/).map((x) => x.trim().replace(/^html\.lite\[data-theme="dark"\] /, ':root[data-theme="dark"] html.lite '))) {
      if (/^:root\[data-theme="dark"\] /.test(one)) { if (!bg.some(light)) have.add(one.replace(/^:root\[data-theme="dark"\] /, "")); }
      else if (!/data-theme|data-look/.test(one) && bg.some(light)) need.add(one);
    }
  }
  return [...need].filter((x) => !have.has(x));
};
test("no box can stay light in dark mode", () => { const bad = stuckLight(app); return !bad.length || "no strong enough dark version for: " + bad.join(" | "); });
test("the dark mode check itself catches a stuck light box", () => stuckLight('<style>td.x{background:#FCF4F4!important}:root[data-theme="dark"] td.x{background:#16213A}</style>').length === 1);

/* 8. Bank check over a month change (Jan 1, 2027): the real check code, run on made-up numbers */
console.log("\nBank check across a month change");
{
  const A = (o) => Object.assign({ src: "bank", kind: "ex", dir: "out", acct: "a1", raw: "STORE", s: "Store", cat: "Shopping" }, o);
  const run = async (o) => {
    const T = Date.parse("2027-01-01T18:00:00Z"); class D extends Date { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }
    const p2 = (n) => String(n).padStart(2, "0"), R0 = { doc: { "a:E1": o.jan }, st: {}, Lm: { rows: [] }, cats: [{ name: "Shopping", row: 1, addrs: ["E1"] }] };
    const c = vm.createContext({ Date: D, Promise, console, MONTHS: "January February March April May June July August September October November December".split(" "), pad: p2, iso: (d) => d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()),
      money: new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }), nk: (x) => String(x || "").toLowerCase(), esc: (x) => x, dayLbl: (x) => x, testWs: () => false, BANK_AS_IS: true, TWIN_WHY: "twin", WAIT_WHY: "wait", bankStatusOf: null, bankStatusFor: null,
      reconStart: {}, reconHist: [], reconOk: true, reconLastYm: "", heldBusy: false, spendLoaded: true, staleAsk: 0, spend: o.spend, reconFlags: { fresh: {}, thru: {}, out: {}, lock: o.lock === undefined ? {} : { "2027-01": o.lock }, lockOk: o.lock === undefined ? {} : { "2027-01": 1 } },
      bankData: { accounts: [{ id: "a1", status: "active", category: "cash", balance_at: "2027-01-01T17:34:03Z", balance: { kind: "cash", current: o.current, available: o.available } }], settled: o.spend.map((e) => ({ id: e.id, account: "a1", amount: -e.a, status: e.pend ? "pending" : "posted", added: e.added || "2026-12-31T00:00:00Z" })), review: [] },
      rcMonthState: () => Promise.resolve(R0), autoRows: () => [], calcMonthly: () => Promise.resolve({ D35: 0 }), actualAdjust: (v) => v, activeEntries: () => ({ income: [] }), monthActuals: () => ({ net: -o.jan }), carryFor: () => Promise.resolve({ amt: o.carry }),
      savAcctIds: () => ({}), isSavAcct: () => false, suggFor: () => null, doSave: () => Promise.resolve(), refreshOpenMonth: () => {}, spendSave: () => Promise.resolve(), bankCall: () => new Promise(() => {}), loadSaved: () => Promise.resolve(null), setTimeout: () => 0 });
    vm.runInContext(["parseD", "monthKeyOf", "bankKey", "keyShift", "keyMonth", "goneByBank", "bankPend", "isCashChk", "r2c", "afterBal", "afterBalItem", "waitTxt", "heldName", "heldRestore", "spendFind", "feedLeftOut", "balStale", "balStaleWait", "reconSave", "reconLog", "reconWhy", "reconCalc0", "lockStart", "reconCalc", "niGap", "realGap"].map(grab).join("\n"), c);
    const R = await c.reconCalc(), g = await c.niGap(R); return { R, g, real: c.realGap(R, g), lock: c.reconFlags.lock["2027-01"], why: c.reconWhy(R) };
  };
  const decPend = A({ id: "d1", d: "2026-12-31", key: "monthly-budget:2026-12", a: 15.25, pend: true }), jan = A({ id: "j1", d: "2027-01-01", key: "monthly-budget:2027-01", a: 30, pend: true, added: "2027-01-01T17:34:10Z" });
  const say = (r) => JSON.stringify({ start: r.R.start, rest: r.R.rest, gap: r.g.gap, real: r.real, lock: r.lock });
  const at = async (name, fn) => { try { const r = await fn(); if (r === true) ok(name); else bad(name, String(r)); } catch (e) { bad(name, e.stack); } };
  const base1 = { spend: [decPend, jan], jan: 30, carry: 484.75, current: 500, available: 454.75 };
  await at("a charge from last month still pending is known, not 'not accounted for'", async () => { const r = await run(base1); return r.R.start === 484.75 && r.R.rest === 0 && r.real === 0 || say(r); });
  await at("a 1st-of-month figure locked too high by it puts itself right", async () => { const r = await run({ ...base1, lock: 500 }); return r.lock === 484.75 && r.R.rest === 0 && r.real === 0 || say(r); });
  await at("it stays right after that charge posts", async () => { const r = await run({ ...base1, spend: [{ ...decPend, pend: false }, jan], current: 484.75, lock: 484.75 }); return r.R.rest === 0 && r.real === 0 && r.lock === 484.75 || say(r); });
  await at("a real difference is still caught, and never locked in", async () => { const r = await run({ ...base1, available: 444.75, lock: 484.75 }); return Math.abs(r.real) >= 0.005 && Math.abs(r.R.rest) >= 0.005 && r.lock === 484.75 || say(r); });
  await at("a hold nobody named never changes a locked figure", async () => { const r = await run({ ...base1, spend: [jan], lock: 484.75 }); return r.lock === 484.75 && r.real === 0 || say(r); });
  await at("when the amount matches a counted charge, the check names it", async () => { const r = await run({ ...base1, available: 439.5, lock: 484.75 }); return Math.abs(r.R.rest) === 15.25 && /Store/.test(r.why[0].txt) || say(r) + JSON.stringify(r.why); });
}

console.log("\n" + passes + " passed, " + fails + " failed");
if (fails) { console.log("\nNot going live: fix what failed above."); process.exit(1); }
console.log("All rules hold. OK to go live.");
