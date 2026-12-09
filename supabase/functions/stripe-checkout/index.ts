// Supabase Edge Function: stripe-checkout
// Opens a Stripe Checkout page for the signed-in member.
// Monthly plan ($9) gets a 14-day free trial, once per customer. Annual ($99) has no trial.
//
// Prices are found in Stripe by their lookup keys, so changing a price only needs Stripe:
//   monerem_monthly   the $9/month price
//   monerem_annual    the $99/year price
// (To change a price later: make the new price in Stripe and move the lookup key to it.)
// If a lookup key isn't found, the older secrets STRIPE_PRICE_MONTHLY / STRIPE_PRICE_ANNUAL are used.
//
// Secrets this function needs (Supabase > Edge Functions > Secrets):
//   STRIPE_SECRET_KEY      sk_live_...
//   SITE_URL               https://dabbst1.github.io/RULED
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.

import Stripe from "npm:stripe@17";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, { httpClient: Stripe.createFetchHttpClient() });
const SITE = (Deno.env.get("SITE_URL") || "https://dabbst1.github.io/RULED").replace(/\/$/, "");
const LOOKUP: Record<string, string> = { monthly: "monerem_monthly", annual: "monerem_annual" };
const FALLBACK: Record<string, string | undefined> = {
  monthly: Deno.env.get("STRIPE_PRICE_MONTHLY"),
  annual: Deno.env.get("STRIPE_PRICE_ANNUAL"),
};
const TRIAL_DAYS = 14;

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

    // 2. Which plan?
    const { plan } = await req.json().catch(() => ({ plan: "" }));
    const price = await priceFor(plan);
    if (!price) return json({ error: "unknown_plan" }, 400);

    // 3. Look up their member row (service role can read every row)
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: member } = await admin
      .from("members")
      .select("status, current_period_end, stripe_customer_id")
      .eq("user_id", user.id)
      .maybeSingle();

    const isActive =
      member && (member.status === "active" || member.status === "trialing") &&
      (!member.current_period_end || new Date(member.current_period_end) > new Date());
    if (isActive) return json({ error: "already_member" }, 409);

    // 4. Reuse their Stripe customer if they've subscribed before, otherwise create one
    let customerId: string | null = member?.stripe_customer_id ?? null;
    const returning = !!customerId;
    if (!customerId) {
      const customer = await stripe.customers.create({ email: user.email, metadata: { user_id: user.id } });
      customerId = customer.id;
      await admin.from("members").upsert(
        { user_id: user.id, stripe_customer_id: customerId, status: member?.status ?? "incomplete", updated_at: new Date().toISOString() },
        { onConflict: "user_id" },
      );
    }

    // 5. Free trial: monthly plan only, and only for people who have never subscribed
    let giveTrial = plan === "monthly" && !returning;
    if (giveTrial && customerId) {
      const past = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 1 });
      if (past.data.length) giveTrial = false;
    }

    // 6. Build the Checkout page
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId!,
      client_reference_id: user.id,
      line_items: [{ price, quantity: 1 }],
      allow_promotion_codes: true,
      subscription_data: {
        metadata: { user_id: user.id, plan },
        ...(giveTrial ? { trial_period_days: TRIAL_DAYS } : {}),
      },
      metadata: { user_id: user.id, plan },
      success_url: `${SITE}/app.html?checkout=success`,
      cancel_url: `${SITE}/app.html?checkout=cancelled`,
    });

    return json({ url: session.url });
  } catch (err) {
    console.error(err);
    return json({ error: err instanceof Error ? err.message : "checkout_failed" }, 500);
  }
});
