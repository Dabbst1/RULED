// Supabase Edge Function: stripe-webhook
// Stripe calls this whenever a subscription starts, changes, renews, or ends,
// and it keeps the `members` table in sync. Trial members are saved as "trialing".
//
// Plans (Stripe lookup keys -> members.plan):
//   monerem_monthly       -> "monthly"  $9/month, every tool, no bank linking
//   monerem_plus_monthly  -> "plus"     $14/month, every tool + bank linking
//   monerem_annual        -> "annual"   $99/year, every tool, bank linking included
//   monerem_extra_account -> members.extra_accounts (its quantity): $2/month each, one more linked account past the 2
//                            included with bank linking. Only counts while the membership is active.
// When a member's plan stops including bank linking (switched to $9, or the membership ended), Monerem stops
// Stripe's daily transaction updates for their linked accounts, so no bank-data fees keep running.
// (Gift codes turn bank linking on through members.bank_status; that's left alone here.)
//
// Secrets this function needs (Supabase > Edge Functions > Secrets):
//   STRIPE_SECRET_KEY       sk_live_...
//   STRIPE_WEBHOOK_SECRET   whsec_... (Stripe > Developers > Webhooks > your endpoint > Signing secret)
//   STRIPE_BANK_SECRET_KEY  optional, same as the bank function uses
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
//
// IMPORTANT: turn OFF "Verify JWT" (Enforce JWT verification) for this function.
//
// Stripe events to send to this endpoint:
//   checkout.session.completed
//   customer.subscription.created
//   customer.subscription.updated
//   customer.subscription.deleted

import Stripe from "npm:stripe@17";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, { httpClient: Stripe.createFetchHttpClient() });
const bankStripe = new Stripe(Deno.env.get("STRIPE_BANK_SECRET_KEY") || Deno.env.get("STRIPE_SECRET_KEY")!, { httpClient: Stripe.createFetchHttpClient() });
const crypto = Stripe.createSubtleCryptoProvider();
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const on = (s?: string | null) => s === "active" || s === "trialing";

// Newer Stripe API versions moved the period end onto the subscription item.
function periodEnd(sub: Stripe.Subscription): string | null {
  // deno-lint-ignore no-explicit-any
  const s = sub as any;
  const secs = s.current_period_end ?? s.items?.data?.[0]?.current_period_end ?? s.trial_end ?? null;
  return secs ? new Date(secs * 1000).toISOString() : null;
}

const PLAN_OF: Record<string, string> = { monerem_monthly: "monthly", monerem_plus_monthly: "plus", monerem_annual: "annual" };
function planOf(sub: Stripe.Subscription): string | null {
  for (const it of sub.items?.data || []) { const p = PLAN_OF[String(it.price?.lookup_key || "")]; if (p) return p; }
  // a price without a lookup key: tell them apart by how often it bills
  const iv = sub.items?.data?.[0]?.price?.recurring?.interval;
  return iv === "year" ? "annual" : iv === "month" ? "monthly" : null;
}
const hasBank = (plan: string | null, status: string) => on(status) && (plan === "plus" || plan === "annual");
// how many extra linked accounts this subscription pays for ($2/month each)
function extrasOf(sub: Stripe.Subscription): number {
  if (!on(sub.status)) return 0;
  return (sub.items?.data || []).filter((it) => String(it.price?.lookup_key || "") === "monerem_extra_account").reduce((t, it) => t + (it.quantity || 0), 0);
}

// Find which Monerem account a Stripe customer belongs to.
async function userIdFor(customerId: string, hint?: string | null): Promise<string | null> {
  if (hint) return hint;
  const { data } = await admin.from("members").select("user_id").eq("stripe_customer_id", customerId).maybeSingle();
  if (data?.user_id) return data.user_id;
  const customer = await stripe.customers.retrieve(customerId);
  // deno-lint-ignore no-explicit-any
  return (customer as any)?.metadata?.user_id ?? null;
}

// Plan no longer includes bank linking: stop the daily transaction updates (30c per bank per month) on every account this member linked.
async function stopBankData(userId: string) {
  const { data: rows } = await admin.from("bank_accounts").select("id").eq("user_id", userId).not("status", "in", "(disconnected,replaced)");
  for (const r of rows || []) {
    try { await bankStripe.financialConnections.accounts.unsubscribe(r.id, { features: ["transactions"] }); } catch { /* already off */ }
  }
}

async function saveSubscription(sub: Stripe.Subscription) {
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const userId = await userIdFor(customerId, sub.metadata?.user_id);
  if (!userId) { console.warn("No user for customer", customerId); return; }

  const plan = planOf(sub);
  const { data: before } = await admin.from("members").select("plan,status,bank_status,bank_period_end").eq("user_id", userId).maybeSingle();
  // Stripe statuses: trialing, active, past_due, unpaid, canceled, incomplete, incomplete_expired, paused.
  // The app only lets in "active" and "trialing", so everything else locks the tools.
  const { error } = await admin.from("members").upsert(
    {
      user_id: userId,
      stripe_customer_id: customerId,
      status: sub.status,
      current_period_end: periodEnd(sub),
      plan,
      extra_accounts: hasBank(plan, sub.status) ? extrasOf(sub) : 0,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (error) throw error;

  // bank linking no longer included (and no gift covering it): stop the bank data so it costs nothing
  const giftBank = on(before?.bank_status) && (!before?.bank_period_end || new Date(before.bank_period_end) > new Date());
  if (!hasBank(plan, sub.status) && !giftBank) await stopBankData(userId);
}

Deno.serve(async (req) => {
  const signature = req.headers.get("Stripe-Signature");
  if (!signature) return new Response("Missing signature", { status: 400 });

  let event: Stripe.Event;
  try {
    const body = await req.text();
    event = await stripe.webhooks.constructEventAsync(
      body, signature, Deno.env.get("STRIPE_WEBHOOK_SECRET")!, undefined, crypto,
    );
  } catch (err) {
    console.error("Bad signature", err);
    return new Response("Invalid signature", { status: 400 });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const s = event.data.object as Stripe.Checkout.Session;
        if (s.mode === "subscription" && s.subscription) {
          const subId = typeof s.subscription === "string" ? s.subscription : s.subscription.id;
          const sub = await stripe.subscriptions.retrieve(subId);
          if (!sub.metadata?.user_id && s.client_reference_id) sub.metadata = { ...sub.metadata, user_id: s.client_reference_id };
          await saveSubscription(sub);
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        await saveSubscription(event.data.object as Stripe.Subscription);
        break;
      default:
        break; // ignore everything else
    }
    return new Response(JSON.stringify({ received: true }), { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    console.error("Webhook handler failed", err);
    return new Response("Handler error", { status: 500 }); // Stripe will retry
  }
});
