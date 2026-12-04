export type PlanId = "starter" | "pro" | "analyst" | "team" | "day" | "weekend";

/** Tek seferlik (yenilenmeyen) süreli geçişler. */
export const PASS_PLANS: ReadonlySet<PlanId> = new Set<PlanId>(["day", "weekend"]);

export function isPassPlan(plan: string | null | undefined): boolean {
  return plan != null && PASS_PLANS.has(plan as PlanId);
}

/** Geçiş süresi: Day = 24 saat, Weekend = 48 saat (satın alma anından itibaren). */
export function passDurationMs(plan: PlanId): number {
  return plan === "weekend" ? 48 * 3600_000 : 24 * 3600_000;
}

/** Weekend Pass sadece Cuma–Pazar (UTC) satılır. */
export function isWeekendPassWindow(now: Date = new Date()): boolean {
  const d = now.getUTCDay(); // 0=Paz, 5=Cum, 6=Cmt
  return d === 5 || d === 6 || d === 0;
}

export type ProfileRow = {
  id: string;
  email: string | null;
  plan_id: PlanId | null;
  subscription_status: string;
  is_admin?: boolean | null;
  dodo_customer_id: string | null;
  dodo_subscription_id: string | null;
  dodo_product_id: string | null;
  current_period_end: string | null;
  /** Sadece Day/Weekend geçişleri için: erişimin bittiği an. */
  access_until?: string | null;
  last_payment_id?: string | null;
};

/** Dodo Payments statuses that grant product access. */
const ACTIVE_STATUSES = new Set([
  "active",
  "on_hold",
]);

export function adminEmails(): Set<string> {
  const raw = process.env.ADMIN_EMAILS || "bcsezgin1@gmail.com";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return adminEmails().has(email.toLowerCase());
}

export function hasMemberAccess(
  profile:
    | (Pick<ProfileRow, "subscription_status" | "is_admin"> &
        Partial<Pick<ProfileRow, "plan_id" | "access_until">>)
    | null
    | undefined,
  email?: string | null,
): boolean {
  if (email && isAdminEmail(email)) return true;
  if (!profile) return false;
  if (profile.is_admin) return true;
  if (!ACTIVE_STATUSES.has(profile.subscription_status)) return false;
  // Day/Weekend: bitiş için webhook gelmez, süreyi istek anında kontrol et.
  if (isPassPlan(profile.plan_id)) {
    const until = profile.access_until ? Date.parse(profile.access_until) : NaN;
    return Number.isFinite(until) && until > Date.now();
  }
  return true;
}

/** Aktif yenilenen abonelik (Starter/Pro/Analyst/Team) var mı? */
export function hasActiveRecurringPlan(
  p: Pick<ProfileRow, "plan_id" | "subscription_status" | "dodo_subscription_id"> | null | undefined,
): boolean {
  return (
    !!p &&
    !!p.dodo_subscription_id &&
    !isPassPlan(p.plan_id) &&
    ACTIVE_STATUSES.has(p.subscription_status)
  );
}

const PLAN_RANK: Record<PlanId, number> = {
  day: 1,
  weekend: 1,
  starter: 1,
  pro: 2,
  analyst: 3,
  team: 4,
};

export function planRank(plan: PlanId | null | undefined): number {
  if (!plan) return 0;
  return PLAN_RANK[plan] ?? 0;
}

/** Minimum plan tier (starter < pro < analyst < team). */
export function hasPlanAccess(
  profile:
    | (Pick<ProfileRow, "subscription_status" | "is_admin" | "plan_id"> &
        Partial<Pick<ProfileRow, "access_until">>)
    | null
    | undefined,
  email: string | null | undefined,
  minPlan: PlanId,
): boolean {
  if (email && isAdminEmail(email)) return true;
  if (!hasMemberAccess(profile, email)) return false;
  if (profile?.is_admin) return true;
  return planRank(profile?.plan_id) >= planRank(minPlan);
}

/** Any active member (Starter, Day/Weekend pass, Pro, Analyst, Team) or admin. */
export function hasSmartAnalysisAccess(
  profile:
    | (Pick<ProfileRow, "subscription_status" | "is_admin" | "plan_id"> &
        Partial<Pick<ProfileRow, "access_until">>)
    | null
    | undefined,
  email?: string | null,
): boolean {
  return hasPlanAccess(profile, email ?? null, "starter");
}

/** @deprecated use hasMemberAccess */
export function hasActiveSubscription(
  profile: Pick<ProfileRow, "subscription_status" | "is_admin"> | null | undefined,
): boolean {
  return hasMemberAccess(profile);
}

export function mapDodoStatus(status: string): string {
  const s = status.toLowerCase();
  if (s === "cancelled" || s === "canceled") return "cancelled";
  if (s === "expired") return "expired";
  if (s === "failed") return "failed";
  if (s === "on_hold") return "on_hold";
  if (s === "pending") return "pending";
  return "active";
}

export function planFromProductId(productId: string | number | null | undefined): PlanId | null {
  if (productId == null) return null;
  const v = String(productId);
  const starter = process.env.DODO_PRODUCT_STARTER?.trim();
  const pro = process.env.DODO_PRODUCT_PRO?.trim();
  const analyst = process.env.DODO_PRODUCT_ANALYST?.trim();
  const day = process.env.DODO_PRODUCT_DAY?.trim();
  const weekend = process.env.DODO_PRODUCT_WEEKEND?.trim();
  if (day && v === day) return "day";
  if (weekend && v === weekend) return "weekend";
  if (starter && v === starter) return "starter";
  if (pro && v === pro) return "pro";
  if (analyst && v === analyst) return "analyst";
  return null;
}
