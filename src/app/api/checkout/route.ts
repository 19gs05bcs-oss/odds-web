import { NextResponse } from "next/server";
import { hasActiveRecurringPlan, isWeekendPassWindow, type PlanId } from "@/lib/auth/subscription";
import { getProfile, getSessionUser } from "@/lib/auth/session";
import { createCheckout } from "@/lib/dodo-payments/client";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PLANS = new Set<PlanId>(["starter", "pro", "analyst", "day", "weekend"]);

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ ok: false, error: "Sign in required." }, { status: 401 });
  }

  let body: { plan?: string } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const plan = body.plan as PlanId;
  if (!plan || !PLANS.has(plan)) {
    return NextResponse.json({ ok: false, error: "Invalid plan." }, { status: 400 });
  }

  if (plan === "weekend" && !isWeekendPassWindow()) {
    return NextResponse.json(
      { ok: false, error: "Weekend Pass is sold Friday–Sunday (UTC). Try the Day Pass instead." },
      { status: 400 },
    );
  }

  if (plan === "day" || plan === "weekend") {
    const profile = await getProfile(user.id);
    if (hasActiveRecurringPlan(profile)) {
      return NextResponse.json(
        { ok: false, error: "You already have an active subscription — no pass needed." },
        { status: 409 },
      );
    }
  }

  try {
    const url = await createCheckout({
      plan,
      userId: user.id,
      userEmail: user.email || "",
    });
    return NextResponse.json({ ok: true, url });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
