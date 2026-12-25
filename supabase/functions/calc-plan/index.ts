// Monerem "Email me my plan" for the 50/30/20 calculator.
//  - POST {email, pay, freq, tips, source} emails the plan that person asked for. Income is never stored.
//  - POST {preview:true, pay, freq} returns the email without sending it.
//  - GET/POST ?a=off&t=... turns budgeting tips off (one-click unsubscribe).
// Secrets: RESEND_API_KEY, REMINDER_SECRET, ADMIN_EMAILS. Deploy with "Verify JWT" OFF (visitors have no login).
import { createClient } from "jsr:@supabase/supabase-js@2";

const TEST_ONLY = false;     // true = only sends to Monerem's own admin emails. Set to false to open it to visitors.
const DAILY_CAP = 40;        // most plans sent in 24 hours, so bill reminders always have room to send
const SITE = "https://monerem.com", REPLY_TO = "monerembudgeting@gmail.com";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const SECRET = (Deno.env.get("REMINDER_SECRET") || "").trim().replace(/^["']|["']$/g, "");
const ADMINS = ((Deno.env.get("ADMIN_EMAILS") || "") + "," + REPLY_TO).toLowerCase().split(/[\s,;]+/).filter(Boolean);
const CORS = { "Access-Control-Allow-Origin": SITE, "Access-Control-Allow-Headers": "content-type, apikey, authorization", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const reply = (o: unknown, status = 200) => Response.json(o, { status, headers: CORS });

async function mac(id: string) {
  const e = new TextEncoder(), k = await crypto.subtle.importKey("raw", e.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, e.encode("calc-tips-off:" + id)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const money = (cents: number) => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function split(pay: number, freq: number) {      // whole cents; the three parts always add up to the month exactly
  const month = Math.round(Math.round(pay * 100) * freq / 12), needs = Math.round(month * 0.5), wants = Math.round(month * 0.3);
  return { month, needs, wants, save: month - needs - wants };
}
function build(p: ReturnType<typeof split>, off: string, tips: boolean) {
  const go = SITE + "/app.html?utm_source=calculator&utm_medium=email&utm_campaign=my-plan#signup";
  const rows = [["Needs", "50%", p.needs, "Rent, groceries, utilities, minimum debt payments", "#1D4ED8"], ["Wants", "30%", p.wants, "Eating out, subscriptions, fun", "#0EA5E9"], ["Savings", "20%", p.save, "Emergency fund and extra debt payoff", "#16A34A"]] as const;
  const foot = tips ? "You asked for this plan and for budgeting tips at monerem.com." : "You asked for this plan at monerem.com. This is a one-time email.";
  const html = `<!doctype html><html><body style="margin:0;background:#EEF4FF;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0B1F4D">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EEF4FF;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #D6E3F8;border-radius:16px">
<tr><td style="padding:18px 24px;border-bottom:1px solid #E4ECFA;font-size:22px;font-weight:800">Monerem<span style="color:#1D4ED8">.</span></td></tr>
<tr><td style="padding:22px 24px">
<p style="margin:0 0 6px;font-size:20px;font-weight:800">Your monthly plan</p>
<p style="margin:0 0 18px;font-size:15px;line-height:1.6">You bring home <b>${money(p.month)}</b> a month. Here’s a simple place to start:</p>
${rows.map((r) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #D6E3F8;border-radius:12px;margin-bottom:12px"><tr><td style="padding:14px 16px"><div style="font-size:16px;font-weight:700"><span style="color:${r[4]}">${r[1]}</span> ${r[0]}</div><div style="font-size:13px;color:#3F5586;margin-top:2px">${r[3]}</div></td><td align="right" style="padding:14px 16px;font-size:20px;font-weight:800;white-space:nowrap">${money(r[2])}</td></tr></table>`).join("")}
<p style="margin:6px 0 18px;font-size:15px;line-height:1.6"><b>Do this first:</b> on your next payday, cover your needs, then move your savings before you spend on wants. If needs run over 50%, that’s common. Start where you are.</p>
<a href="${go}" style="display:inline-block;background:#1D4ED8;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:11px 18px;border-radius:99px">Track this plan free for 14 days</a>
<p style="margin:10px 0 0;font-size:13px;color:#3F5586">Then $9/month. Cancel anytime.</p>
</td></tr>
<tr><td style="padding:14px 24px;border-top:1px solid #E4ECFA;font-size:12px;color:#6B7FA8;line-height:1.6">${foot} <a href="${off}" style="color:#6B7FA8">Unsubscribe</a><br>Monerem · ${REPLY_TO}</td></tr>
</table></td></tr></table></body></html>`;
  const text = `Your monthly plan\n\nYou bring home ${money(p.month)} a month.\n\n${rows.map((r) => `${r[1]} ${r[0]}: ${money(r[2])}`).join("\n")}\n\nDo this first: on your next payday, cover your needs, then move your savings before you spend on wants.\n\nTrack this plan free for 14 days, then $9/month: ${go}\n\n${foot}\nUnsubscribe: ${off}\n`;
  return { subject: "Your 50/30/20 plan", html, text };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const url = new URL(req.url);
  if (url.searchParams.get("a") === "off") {
    const [id, sig] = (url.searchParams.get("t") || "").split(".");
    let ok = false;
    if (SECRET && id && sig && sig === await mac(id)) {
      const r = await db.from("calculator_leads").update({ tips: false, unsubscribed_at: new Date().toISOString() }).eq("id", id); ok = !r.error;
    }
    return req.method === "POST" ? new Response(ok ? "ok" : "error", { status: ok ? 200 : 400 }) : Response.redirect(SITE + "/reminder.html?r=" + (ok ? "tips" : "tipsbad"), 302);
  }
  if (req.method !== "POST") return new Response("ok");
  let b: any; try { b = await req.json(); } catch { return reply({ error: "bad_request" }, 400); }
  const pay = Number(b?.pay), freq = Number(b?.freq);
  if (!(pay > 0 && pay <= 1e7) || ![52, 26, 24, 12, 1].includes(freq)) return reply({ error: "bad_income" }, 400);
  const plan = split(pay, freq);
  if (b.preview === true) return reply(build(plan, "#", b.tips === true));
  const email = String(b.email || "").trim().toLowerCase(), tips = b.tips === true;
  if (email.length > 254 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(email)) return reply({ error: "bad_email" }, 400);
  if (TEST_ONLY && !ADMINS.includes(email)) return reply({ error: "testing_only" }, 403);
  if (!SECRET) return reply({ error: "send_failed" }, 500);
  try {
    const now = new Date(), day = new Date(now.getTime() - 864e5).toISOString();
    const c = await db.from("calculator_leads").select("id", { count: "exact", head: true }).gte("last_sent_at", day); if (c.error) throw c.error;
    if ((c.count || 0) >= DAILY_CAP) return reply({ error: "busy" }, 429);
    const old = await db.from("calculator_leads").select("id,sends,last_sent_at").eq("email", email).maybeSingle(); if (old.error) throw old.error;
    if (old.data?.last_sent_at && now.getTime() - Date.parse(old.data.last_sent_at) < (old.data.sends >= 5 ? 864e5 : 12e4)) return reply({ error: "wait" }, 429);
    const row: Record<string, unknown> = { email, sends: (old.data?.sends || 0) + 1, last_sent_at: now.toISOString() };
    if (tips) Object.assign(row, { tips: true, tips_at: now.toISOString(), unsubscribed_at: null });
    if (!old.data) row.source = String(b.source || "").toLowerCase().replace(/[^a-z0-9._\- ]/g, "").slice(0, 60) || null;
    const s = await db.from("calculator_leads").upsert(row, { onConflict: "email" }).select("id").single(); if (s.error) throw s.error;
    const off = Deno.env.get("SUPABASE_URL") + "/functions/v1/calc-plan?a=off&t=" + s.data.id + "." + await mac(s.data.id);
    const m = build(plan, off, tips);
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + Deno.env.get("RESEND_API_KEY"), "Content-Type": "application/json" },
      body: JSON.stringify({ from: "Monerem <plan@monerem.com>", to: [email], reply_to: REPLY_TO, ...m, headers: { "List-Unsubscribe": `<${off}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } }) });
    if (!r.ok) { console.error("resend", r.status); await db.from("calculator_leads").update({ last_sent_at: null }).eq("id", s.data.id); return reply({ error: "send_failed" }, 502); }
    return reply({ ok: true });
  } catch (e) { console.error("calc-plan", (e as any)?.code || "error"); return reply({ error: "send_failed" }, 500); }
});
