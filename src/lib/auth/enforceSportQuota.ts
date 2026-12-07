import "server-only";
import { NextResponse } from "next/server";
import { getSessionUser, getProfile } from "@/lib/auth/session";
import { isAdminEmail } from "@/lib/auth/subscription";
import { dailySearchLimitForPlan } from "@/lib/auth/planLimits";
import { consumeSearchQuota } from "@/lib/searchUsage";
import { createSportQuotaGate } from "@/lib/auth/sportQuotaGate";
import type { PlanId } from "@/lib/auth/subscription";

const gate = createSportQuotaGate({
  getUser: async () => {
    const u = await getSessionUser();
    return u ? { id: u.id, email: u.email } : null;
  },
  isAdmin: (email) => isAdminEmail(email),
  getPlan: async (userId) => (await getProfile(userId))?.plan_id ?? null,
  limitForPlan: (plan) => dailySearchLimitForPlan(plan as PlanId | null),
  consume: consumeSearchQuota,
});

/** Spor similar rotalarının başında çağır: `const denied = await enforceSportQuota("handball", id); if (denied) return denied;` */
export async function enforceSportQuota(sport: "handball" | "basketball" | "volleyball" | "icehockey" | "tennis" | "smart", matchId: string) {
  const denied = await gate(sport, matchId);
  return denied ? NextResponse.json(denied.body, { status: denied.status }) : null;
}
