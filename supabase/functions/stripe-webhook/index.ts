// Supabase Edge Function: stripe-webhook
// Stripe calls this whenever a subscription starts, changes, renews, or ends,
// and it keeps the `members` table in sync. Trial members are saved as "trialing".
//
// Two kinds of subscription:
//   Membership ($9/month or $99/year)      -> members.status / current_period_end
//   Bank Linking add-on ($5/month, $50/yr) -> members.bank_status / bank_period_end / bank_sub_id
//     (prices with lookup keys starting "monerem_bank_"). The add-on never touches the membership columns.
// When the add-on ends, Monerem stops Stripe's daily transaction updates for that member's linked accounts,
// so no bank-data fees keep running. When the membership ends, any add-on still running is canceled too.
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

function isBankAddon(sub: Stripe.Subscription): boolean {
  if (sub.metadata?.kind === "bank_addon") return true;
  return (sub.items?.data || []).some((it) => String(it.price?.lookup_key || "").startsWith("monerem_bank_"));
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

// Add-on ended: stop the daily transaction updates (30c per bank per month) on every account this member linked.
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

  if (isBankAddon(sub)) {
    const { data: cur } = await admin.from("members").select("bank_sub_id,bank_status").eq("user_id", userId).maybeSingle();
    // an older, ended add-on must not overwrite a newer running one
    if (cur?.bank_sub_id && cur.bank_sub_id !== sub.id && on(cur.bank_status) && !on(sub.status)) return;
    const { error } = await admin.from("members").update({
      bank_status: sub.status, bank_period_end: periodEnd(sub), bank_sub_id: sub.id, updated_at: new Date().toISOString(),
    }).eq("user_id", userId);
    if (error) throw error;
    if (!on(sub.status)) await stopBankData(userId);
    return;
  }

  // Stripe statuses: trialing, active, past_due, unpaid, canceled, incomplete, incomplete_expired, paused.
  // The app only lets in "active" and "trialing", so everything else locks the tools.
  const { error } = await admin.from("members").upsert(
    {
      user_id: userId,
      stripe_customer_id: customerId,
      status: sub.status,
      current_period_end: periodEnd(sub),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (error) throw error;

  // membership over: cancel a bank add-on that's still billing
  if (sub.status === "canceled" || sub.status === "incomplete_expired" || sub.status === "unpaid") {
    const { data: m } = await admin.from("members").select("bank_sub_id,bank_status").eq("user_id", userId).maybeSingle();
    if (m?.bank_sub_id && on(m.bank_status)) {
      try { await stripe.subscriptions.cancel(m.bank_sub_id); } catch (e) { console.error("cancel add-on", e); }
    }
  }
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
