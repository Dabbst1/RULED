// @ts-nocheck
// POST /functions/v1/stripe-portal  -> { url } of the Stripe billing portal (update card, cancel, invoices).
// The portal shows both the membership and the Bank Linking add-on, so either can be canceled there.
import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17";

const ORIGIN = Deno.env.get("ALLOWED_ORIGIN") ?? "*";
const APP_URL = Deno.env.get("APP_URL");
const cors = {
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (s, b) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY"), { apiVersion: "2026-09-30.endive", httpClient: Stripe.createFetchHttpClient() });
const admin = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: u } = await admin.auth.getUser(token);
  if (!u?.user) return json(401, { error: "not_signed_in" });
  const { data: m } = await admin.from("members").select("stripe_customer_id").eq("user_id", u.user.id).maybeSingle();
  if (!m?.stripe_customer_id) return json(404, { error: "no_billing" });
  const s = await stripe.billingPortal.sessions.create({ customer: m.stripe_customer_id, return_url: APP_URL });
  return json(200, { url: s.url });
});
