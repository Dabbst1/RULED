// Supabase Edge Function: rules
// Checks Monerem's rules against every member's real record (read-only: it never changes anyone's data).
//  - Every morning from the schedule (header x-cron-key = REMINDER_SECRET): checks everyone, saves the results in
//    rule_checks, and emails the admins only when a rule is broken.
//  - An admin can run it any time (signed in, POST): returns the results right away.
// Deploy with "Verify JWT" OFF (the schedule has no login; admins are checked here).
// Secrets used: RESEND_API_KEY, REMINDER_SECRET, ADMIN_EMAILS (already set for the other functions).
import { createClient } from "npm:@supabase/supabase-js@2";
import { checkMember, summary, RULES } from "./core.js";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const SECRET = (Deno.env.get("REMINDER_SECRET") || "").trim().replace(/^["']|["']$/g, "");
const ADMINS = (Deno.env.get("ADMIN_EMAILS") || "").split(",").map((s) => s.trim().toLowerCase().replace(/^["']|["']$/g, "")).filter(Boolean);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-cron-key", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
// deno-lint-ignore no-explicit-any
type Any = any;
const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

async function docs(uid: string, ids: string[]) {
  const { data } = await db.from("member_inputs").select("sheet_id,inputs").eq("user_id", uid).in("sheet_id", ids);
  const o: Record<string, Any> = {}; (data || []).forEach((r: Any) => { o[r.sheet_id] = r.inputs; }); return o;
}

async function runAll() {
  const { data: rows } = await db.from("member_inputs").select("user_id").eq("sheet_id", "spendlog");
  const users = [...new Set((rows || []).map((r: Any) => r.user_id as string))];
  const since = new Date(Date.now() - 62 * 864e5).toISOString();
  const out: Any[] = [];
  for (const uid of users) {
    try {
      const d = await docs(uid, ["spendlog", "recon", "carry", "bankseen"]);
      const [{ data: accounts }, { data: tx }] = await Promise.all([
        db.from("bank_accounts").select("id,status,subcategory,category").eq("user_id", uid),
        db.from("bank_transactions").select("id,account_id,amount_cents,description,status,created_at,transacted_at,dup_of").eq("user_id", uid).gte("transacted_at", since).limit(5000),
      ]);
      const res = checkMember({ spend: (d.spendlog || {}).__log || [], recon: d.recon || {}, carry: d.carry || {}, accounts: accounts || [], tx: tx || [], autoAccounts: (d.bankseen || {}).__ok || [] });
      const u = await db.auth.admin.getUserById(uid);
      out.push({ user: uid, email: u.data?.user?.email || "", res });
    } catch (e) { out.push({ user: uid, email: "", res: [{ rule: "run", level: "fail", msg: "Couldn't check this member: " + String((e as Any)?.message || e) }] }); }
  }
  return out;
}

/* Privacy (Dec 18, 2026): other members' transactions, stores and amounts are never emailed, saved or returned. Only an
   admin's own budget keeps its details; everyone else is reduced to which rule broke and how many times. */
const own = (m: Any) => ADMINS.includes(String(m.email).toLowerCase());
function privateView(m: Any) {
  if (own(m)) return m;
  const n: Record<string, Any> = {};
  m.res.forEach((x: Any) => { const k = x.rule + "|" + x.level; n[k] = n[k] || { rule: x.rule, level: x.level, count: 0 }; n[k].count++; });
  return { user: m.user, email: "", res: Object.values(n) };
}
const line = (x: Any) => x.msg ? x.msg : ((RULES as Any)[x.rule] || x.rule) + (x.count > 1 ? " (" + x.count + " times)" : "");

function mail(out: Any[]) {
  const broken = out.filter((m) => m.res.some((x: Any) => x.level === "fail"));
  const who = (m: Any) => m.email ? "Your budget" : "A member's budget (details kept private)";
  const rows = broken.map((m) => "<h3 style=\"margin:18px 0 6px\">" + esc(who(m)) + "</h3><ul style=\"margin:0;padding-left:18px\">" +
    m.res.filter((x: Any) => x.level === "fail").map((x: Any) => "<li>" + (x.msg ? "<b>" + esc((RULES as Any)[x.rule] || x.rule) + ":</b> " + esc(x.msg) : esc(line(x))) + "</li>").join("") + "</ul>").join("");
  const n = broken.reduce((t: number, m: Any) => t + m.res.filter((x: Any) => x.level === "fail").reduce((a: number, x: Any) => a + (x.count || 1), 0), 0);
  return {
    subject: "Monerem rules check: " + n + " broken",
    html: "<div style=\"font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;max-width:600px\"><h2 style=\"margin:0 0 8px\">" + n + " rule" + (n === 1 ? "" : "s") + " broken this morning</h2>" +
      "<p style=\"color:#475569;margin:0\">Checked " + out.length + " budgets. Nothing was changed; this is what needs a fix.</p>" + rows + "</div>",
    text: out.length + " budgets checked. " + n + " broken.\n" + broken.map((m) => who(m) + ":\n" + m.res.filter((x: Any) => x.level === "fail").map((x: Any) => " - " + line(x)).join("\n")).join("\n"),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const cron = !!SECRET && (req.headers.get("x-cron-key") || "").trim() === SECRET;
  let admin = false;
  if (!cron) {
    const userClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
    const { data: { user } } = await userClient.auth.getUser();
    admin = !!user && ADMINS.includes(String(user.email || "").toLowerCase());
    if (!admin) return json({ error: "not_allowed" }, 403);
  }
  const out = (await runAll()).map(privateView);
  const cnt = (m: Any, f: boolean) => m.res.filter((x: Any) => (x.level === "fail") === f).reduce((a: number, x: Any) => a + (x.count || 1), 0);
  const fails = out.reduce((t, m) => t + cnt(m, true), 0);
  const warns = out.reduce((t, m) => t + cnt(m, false), 0);
  await db.from("rule_checks").insert({ fails, warns, members: out.length, results: out.map((m) => ({ user: m.user, res: m.res })) });
  let emailed = false;
  if (cron && fails && ADMINS.length) {
    const m = mail(out);
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + Deno.env.get("RESEND_API_KEY"), "Content-Type": "application/json" },
      body: JSON.stringify({ from: "Monerem <reminders@monerem.com>", to: ADMINS, subject: m.subject, html: m.html, text: m.text }),
    });
    emailed = r.ok; if (!r.ok) console.error("resend", r.status, await r.text());
  }
  return json({ fails, warns, members: out.length, emailed, summary: out.map((m) => ({ user: m.email ? "you" : "member", says: summary(m.res) })), ...(admin ? { results: out.map((m) => ({ user: m.email ? "you" : "member", res: m.res })) } : {}) });
});
