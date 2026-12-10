// Supabase Edge Function: stripe-checkout
// Opens a Stripe Checkout page for the signed-in member, or switches a member between the two monthly plans.
//
// Plans (prices are found in Stripe by their lookup keys, so changing a price only needs Stripe):
//   monthly  monerem_monthly       $9/month   every tool, no bank linking          14-day free trial
//   plus     monerem_plus_monthly  $14/month  every tool + bank linking (Beta)     14-day free trial
//   annual   monerem_annual        $99/year   every tool, bank linking included    no trial
// (To change a price later: make the new price in Stripe and move the lookup key to it.)
// The free trial is once per customer: anyone who has had a Monerem plan before doesn't get another.
//
// Body:
//   { plan: "monthly" | "plus" | "annual" }   -> { url } of a Stripe Checkout page (new or returning members)
//   { switchTo: "plus" | "monthly" }          -> switches a member's existing monthly subscription right away.
//      Up to $14: the difference for the rest of this month is charged now (nothing during a free trial).
//      Back to $9: the unused part of $14 comes off the next bill. Returns { url } back into the app.
//
// Secrets this function needs (Supabase > Edge Functions > Secrets):
//   STRIPE_SECRET_KEY      sk_live_...
//   SITE_URL               https://dabbst1.github.io/RULED
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.

import Stripe from "npm:stripe@17";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, { httpClient: Stripe.createFetchHttpClient() });
const SITE = (Deno.env.get("SITE_URL") || "https://dabbst1.github.io/RULED").replace(/\/$/, "");
const LOOKUP: Record<string, string> = { monthly: "monerem_monthly", plus: "monerem_plus_monthly", annual: "monerem_annual" };
const FALLBACK: Record<string, string | undefined> = {
  monthly: Deno.env.get("STRIPE_PRICE_MONTHLY"),
  annual: Deno.env.get("STRIPE_PRICE_ANNUAL"),
};
const TRIAL_DAYS = 14;
const TRIAL_PLANS = ["monthly", "plus"];
const MONTHLY_KEYS = ["monerem_monthly", "monerem_plus_monthly"];

async function priceFor(plan: string): Promise<string | undefined> {
  const key = LOOKUP[plan]; if (!key) return undefined;
  try {
    const found = await stripe.prices.list({ lookup_keys: [key], active: true, limit: 1 });
    if (found.data[0]) return found.data[0].id;
  } catch { /* fall back below */ }
  return FALLBACK[plan];
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    // 1. Who is asking?
    const auth = req.headers.get("Authorization") || "";
    const userClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: auth } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "not_signed_in" }, 401);

    const body = await req.json().catch(() => ({}));
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: member } = await admin
      .from("members")
      .select("status, current_period_end, stripe_customer_id, plan")
      .eq("user_id", user.id)
      .maybeSingle();
    const isActive =
      member && (member.status === "active" || member.status === "trialing") &&
      (!member.current_period_end || new Date(member.current_period_end) > new Date());

    // 2. Switch between $9 and $14 on the subscription they already have
    if (body.switchTo === "plus" || body.switchTo === "monthly") {
      const to = String(body.switchTo);
      if (!isActive || !member?.stripe_customer_id) return json({ error: "no_paid_plan" }, 409);
      const newPrice = await priceFor(to); if (!newPrice) return json({ error: "unknown_plan" }, 400);
      const subs = await stripe.subscriptions.list({ customer: member.stripe_customer_id, status: "all", limit: 10 });
      const live = subs.data.filter((s) => s.status === "active" || s.status === "trialing");
      const sub = live.find((s) => (s.items?.data || []).some((i) => MONTHLY_KEYS.includes(String(i.price?.lookup_key || ""))));
      if (!sub) return json({ error: live.length ? "annual_includes_bank" : "no_paid_plan" }, 409);
      const item = sub.items.data[0];
      if (item.price.id === newPrice) return json({ url: `${SITE}/app.html#bank` });
      await stripe.subscriptions.update(sub.id, {
        items: [{ id: item.id, price: newPrice }],
        proration_behavior: to === "plus" ? "always_invoice" : "create_prorations",
        metadata: { ...sub.metadata, user_id: user.id, plan: to },
      });
      return json({ url: to === "plus" ? `${SITE}/app.html?bank=added#bank` : `${SITE}/app.html#account` });
    }

    // 3. Checkout for a plan
    const plan = String(body.plan || "");
    const price = await priceFor(plan);
    if (!price) return json({ error: "unknown_plan" }, 400);
    if (isActive) return json({ error: "already_member" }, 409);

    // 4. Reuse their Stripe customer if they've subscribed before, otherwise create one
    let customerId: string | null = member?.stripe_customer_id ?? null;
    if (!customerId) {
      const customer = await stripe.customers.create({ email: user.email, metadata: { user_id: user.id } });
      customerId = customer.id;
      await admin.from("members").upsert(
        { user_id: user.id, stripe_customer_id: customerId, status: member?.status ?? "incomplete", updated_at: new Date().toISOString() },
        { onConflict: "user_id" },
      );
    }

    // 5. Free trial: monthly plans only, and only for people who have never had a Monerem plan
    let giveTrial = TRIAL_PLANS.includes(plan);
    if (giveTrial && customerId) {
      const past = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 1 });
      if (past.data.length) giveTrial = false;
    }
    const meta: Record<string, string> = { user_id: user.id, plan };

    // 6. Build the Checkout page
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId!,
      client_reference_id: user.id,
      line_items: [{ price, quantity: 1 }],
      allow_promotion_codes: true,
      subscription_data: {
        metadata: meta,
        ...(giveTrial ? { trial_period_days: TRIAL_DAYS } : {}),
      },
      metadata: meta,
      success_url: `${SITE}/app.html?checkout=success`,
      cancel_url: `${SITE}/app.html?checkout=cancelled`,
    // deno-lint-ignore no-explicit-any
    } as any, { apiVersion: "2026-01-28.clover" } as any);   // Managed Payments (on for this Stripe account) needs a 2025-03-31 or newer API version

    return json({ url: session.url });
  } catch (err) {
    console.error(err);
    return json({ error: err instanceof Error ? err.message : "checkout_failed" }, 500);
  }
});
