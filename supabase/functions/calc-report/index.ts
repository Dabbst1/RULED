// Monerem back office: what the 50/30/20 calculator and its emailed plan bring in. Totals only, never a name, email or budget.
// Admin logins only (ADMIN_EMAILS). The function checks the login itself, so deploy with "Verify JWT" OFF, same as admin.
import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const ADMINS = (Deno.env.get("ADMIN_EMAILS") || "").split(",").map((s) => s.trim().toLowerCase().replace(/^["']|["']$/g, "")).filter(Boolean);
const ORIGINS = ["https://monerem.com", "https://www.monerem.com", "https://dabbst1.github.io"];

/* ---------- the math ---------- */
function summarize(people: number, emailed: number, users: any[], members: any[], since: string, admins: string[], now: number) {
  const mem = Object.fromEntries(members.map((m) => [m.user_id, m]));
  const row = () => ({ signups: 0, trial: 0, paying: 0 });
  const steps: Record<string, ReturnType<typeof row>> = { calculator: row(), "plan-email": row() }, paths: Record<string, ReturnType<typeof row>> = {};
  users.forEach((u) => {
    const em = String(u.email || "").toLowerCase(), last = String(u.user_metadata?.signup_last || "");
    if (!em || /@monerem\.test$/.test(em) || admins.includes(em) || u.created_at < since || !steps[last]) return;
    const m = mem[u.id], open = !!m?.stripe_customer_id && (!m.current_period_end || Date.parse(m.current_period_end) > now);
    const first = String(u.user_metadata?.signup_source || "direct").toLowerCase().replace(/[^a-z0-9._\- ]/g, "").slice(0, 60) || "direct";
    [steps[last], (paths[first + "|" + last] ||= row())].forEach((x) => {
      x.signups++; if (open && m.status === "trialing") x.trial++; if (open && (m.status === "active" || m.status === "past_due")) x.paying++;
    });
  });
  return { people, emailed, button: steps.calculator, email: steps["plan-email"],
    paths: Object.entries(paths).map(([k, x]) => ({ first: k.split("|")[0], last: k.split("|")[1], ...x })).sort((a, b) => b.signups - a.signups) };
}

/* ---------- data ---------- */
async function pages(get: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: unknown }>) {
  const out: any[] = [];
  for (let from = 0; from < 200000; from += 1000) {
    const { data, error } = await get(from, from + 999); if (error) throw error;
    out.push(...(data || [])); if (!data || data.length < 1000) break;
  }
  return out;
}
async function report(days: number) {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const visits = await pages((a, b) => db.from("site_visits").select("visitor").eq("page", "50-30-20-calculator").gte("created_at", since).order("created_at").range(a, b));
  const leads = await pages((a, b) => db.from("calculator_leads").select("email").gt("sends", 0).gte("last_sent_at", since).order("id").range(a, b));
  const members = await pages((a, b) => db.from("members").select("user_id,status,current_period_end,stripe_customer_id").order("user_id").range(a, b));
  const users: any[] = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 }); if (error) throw error;
    users.push(...data.users); if (data.users.length < 1000) break;
  }
  const emailed = leads.filter((l) => !ADMINS.includes(String(l.email).toLowerCase())).length;
  return { days, ...summarize(new Set(visits.map((v) => v.visitor)).size, emailed, users, members, since, ADMINS, Date.now()) };
}

Deno.serve(async (req) => {
  const o = req.headers.get("origin") || "";
  const headers = { "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0], "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", Vary: "Origin" };
  const reply = (b: unknown, status = 200) => Response.json(b, { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply({ error: "post_only" }, 405);
  try {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return reply({ error: "not_logged_in" }, 401);
    const { data, error } = await db.auth.getUser(token), email = data?.user?.email?.toLowerCase();
    if (error || !email) return reply({ error: "not_logged_in" }, 401);
    if (!ADMINS.includes(email)) return reply({ error: "not_admin" }, 403);
    let b: any = {}; try { b = await req.json(); } catch { /* empty body */ }
    return reply(await report([7, 30, 90].includes(Number(b?.days)) ? Number(b.days) : 30));
  } catch (e) { console.error("calc-report", (e as any)?.code || "error"); return reply({ error: "server_error" }, 500); }
});
