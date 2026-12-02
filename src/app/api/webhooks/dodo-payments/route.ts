import { NextResponse } from "next/server";
import { Webhook } from "standardwebhooks";
import { isPassPlan, mapDodoStatus, planFromProductId } from "@/lib/auth/subscription";
import { grantPassFromPayment, upsertProfileFromWebhook } from "@/lib/auth/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type DodoSubscriptionPayload = {
  subscription_id?: string;
  customer?: { customer_id?: string; email?: string };
  product_id?: string;
  status?: string;
  next_billing_date?: string | null;
  cancelled_at?: string | null;
  metadata?: { user_id?: string };
};

type DodoPaymentPayload = {
  payment_id?: string;
  subscription_id?: string | null;
  created_at?: string;
  customer?: { customer_id?: string; email?: string };
  product_cart?: { product_id?: string }[];
  metadata?: { user_id?: string };
};

type DodoWebhook = {
  type?: string;
  data?: DodoSubscriptionPayload & DodoPaymentPayload;
};

/** Tek seferlik Day / Weekend ödemesi. Abonelik tahsilatları (subscription_id dolu) burada işlenmez. */
async function handlePaymentSucceeded(payload: DodoWebhook) {
  const data = payload.data;
  if (!data || data.subscription_id) return;

  const plan = (data.product_cart ?? [])
    .map((i) => planFromProductId(i.product_id))
    .find((p) => isPassPlan(p));
  if (!plan) return; // pass ürünü değil

  const userId = data.metadata?.user_id;
  if (!userId || !data.payment_id) {
    console.warn("[dodo webhook] pass payment missing user_id/payment_id", data.payment_id);
    return;
  }

  const created = data.created_at ? new Date(data.created_at) : new Date();
  const result = await grantPassFromPayment({
    userId,
    email: data.customer?.email ?? null,
    plan,
    paymentId: data.payment_id,
    paidAt: Number.isNaN(created.getTime()) ? new Date() : created,
    dodoCustomerId: data.customer?.customer_id ?? null,
    dodoProductId: data.product_cart?.[0]?.product_id ?? null,
  });
  console.log("[dodo webhook] pass", plan, result, data.payment_id);
}

async function handleSubscriptionEvent(payload: DodoWebhook) {
  const data = payload.data;
  if (!data) return;

  const userId = data.metadata?.user_id;
  if (!userId) {
    console.warn("[dodo webhook] missing metadata.user_id", payload.type);
    return;
  }

  const eventName = payload.type || "";
  const status =
    eventName === "subscription.cancelled" || eventName === "subscription.canceled"
      ? "cancelled"
      : eventName === "subscription.expired"
        ? "expired"
        : mapDodoStatus(data.status || "active");

  await upsertProfileFromWebhook({
    userId,
    email: data.customer?.email ?? null,
    planId: planFromProductId(data.product_id),
    subscriptionStatus: status,
    dodoCustomerId: data.customer?.customer_id != null ? String(data.customer.customer_id) : null,
    dodoSubscriptionId: data.subscription_id != null ? String(data.subscription_id) : null,
    dodoProductId: data.product_id != null ? String(data.product_id) : null,
    currentPeriodEnd: data.next_billing_date || data.cancelled_at || null,
  });
}

export async function POST(request: Request) {
  const rawBody = await request.text();
  const secret = process.env.DODO_PAYMENTS_WEBHOOK_KEY?.trim();
  if (!secret) {
    console.error("[dodo webhook] DODO_PAYMENTS_WEBHOOK_KEY missing");
    return NextResponse.json({ error: "Webhook not configured" }, { status: 500 });
  }

  let payload: DodoWebhook;
  try {
    const headers = {
      "webhook-id": request.headers.get("webhook-id") || "",
      "webhook-signature": request.headers.get("webhook-signature") || "",
      "webhook-timestamp": request.headers.get("webhook-timestamp") || "",
    };
    payload = (await new Webhook(secret).verify(rawBody, headers)) as DodoWebhook;
  } catch (e) {
    console.error("[dodo webhook] signature verification failed", e);
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  const eventName = payload.type || "";

  try {
    switch (eventName) {
      case "payment.succeeded":
        await handlePaymentSucceeded(payload);
        break;
      case "subscription.active":
      case "subscription.renewed":
      case "subscription.updated":
      case "subscription.on_hold":
      case "subscription.cancelled":
      case "subscription.canceled":
      case "subscription.expired":
      case "subscription.failed":
        await handleSubscriptionEvent(payload);
        break;
      default:
        break;
    }
  } catch (e) {
    console.error("[dodo webhook]", eventName, e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Webhook handler failed" },
      { status: 500 },
    );
  }

  return NextResponse.json({ received: true });
}
