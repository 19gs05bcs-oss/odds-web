import { redirect } from "next/navigation";
import {
  hasActiveRecurringPlan,
  hasMemberAccess,
  isPassPlan,
  passDurationMs,
  type PlanId,
  type ProfileRow,
} from "@/lib/auth/subscription";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

export async function getSessionUser() {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return null;
  return data.user;
}

export async function getProfile(userId: string): Promise<ProfileRow | null> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("profiles")
    .select(
      "id,email,plan_id,subscription_status,is_admin,dodo_customer_id,dodo_subscription_id,dodo_product_id,current_period_end,access_until",
    )
    .eq("id", userId)
    .maybeSingle();
  if (error || !data) return null;
  return data as ProfileRow;
}

export async function requireMember(nextPath?: string) {
  const user = await getSessionUser();
  if (!user) {
    const q = nextPath ? `?next=${encodeURIComponent(nextPath)}` : "";
    redirect(`/login${q}`);
  }
  const profile = await getProfile(user.id);
  if (!hasMemberAccess(profile, user.email)) {
    redirect("/account?upgrade=1");
  }
  return { user, profile };
}

export async function upsertProfileFromWebhook(row: {
  userId: string;
  email?: string | null;
  planId?: string | null;
  subscriptionStatus: string;
  dodoCustomerId?: string | null;
  dodoSubscriptionId?: string | null;
  dodoProductId?: string | null;
  currentPeriodEnd?: string | null;
}) {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("SUPABASE_SERVICE_ROLE_KEY missing");

  const payload = {
    id: row.userId,
    email: row.email ?? null,
    plan_id: row.planId ?? null,
    subscription_status: row.subscriptionStatus,
    dodo_customer_id: row.dodoCustomerId ?? null,
    dodo_subscription_id: row.dodoSubscriptionId ?? null,
    dodo_product_id: row.dodoProductId ?? null,
    current_period_end: row.currentPeriodEnd ?? null,
    updated_at: new Date().toISOString(),
  };

  const { error } = await admin.from("profiles").upsert(payload, { onConflict: "id" });
  if (error) throw new Error(error.message);
}

/**
 * Day / Weekend geçişi: tek seferlik ödeme sonrası erişim süresini yazar.
 * - Aynı payment_id tekrar gelirse (webhook retry) hiçbir şey yapmaz.
 * - Aktif yenilenen aboneliği olan kullanıcının planını ezmez.
 * - Aynı geçişi süresi bitmeden tekrar alırsa süre üstüne eklenir.
 */
export async function grantPassFromPayment(row: {
  userId: string;
  email?: string | null;
  plan: PlanId;
  paymentId: string;
  paidAt: Date;
  dodoCustomerId?: string | null;
  dodoProductId?: string | null;
}): Promise<"granted" | "duplicate" | "skipped_active_subscription"> {
  const admin = getSupabaseAdmin();
  if (!admin) throw new Error("SUPABASE_SERVICE_ROLE_KEY missing");

  const { data: existing, error: readErr } = await admin
    .from("profiles")
    .select("plan_id,subscription_status,dodo_subscription_id,access_until,last_payment_id")
    .eq("id", row.userId)
    .maybeSingle();
  if (readErr) throw new Error(readErr.message);

  if (existing?.last_payment_id === row.paymentId) return "duplicate";

  if (existing && hasActiveRecurringPlan(existing as ProfileRow)) {
    console.warn("[dodo webhook] pass paid but user has active subscription — manual refund?", row.paymentId);
    return "skipped_active_subscription";
  }

  const prevUntil =
    existing && isPassPlan(existing.plan_id) && existing.plan_id === row.plan && existing.access_until
      ? Date.parse(existing.access_until)
      : NaN;
  const base = Number.isFinite(prevUntil) && prevUntil > row.paidAt.getTime() ? prevUntil : row.paidAt.getTime();
  const until = new Date(base + passDurationMs(row.plan)).toISOString();

  const { error } = await admin.from("profiles").upsert(
    {
      id: row.userId,
      email: row.email ?? null,
      plan_id: row.plan,
      subscription_status: "active",
      dodo_customer_id: row.dodoCustomerId ?? null,
      dodo_subscription_id: null,
      dodo_product_id: row.dodoProductId ?? null,
      current_period_end: until,
      access_until: until,
      last_payment_id: row.paymentId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" },
  );
  if (error) throw new Error(error.message);
  return "granted";
}
