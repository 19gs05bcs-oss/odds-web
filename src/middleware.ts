import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import {
  hasMemberAccess,
  hasSmartAnalysisAccess,
  isAdminEmail,
} from "@/lib/auth/subscription";
import { distinctDate, hit, shouldLog } from "@/lib/rateLimit";

const MEMBER_PAGES = ["/analyze", "/matches"];
const SMART_PAGES = ["/smart-analysis"];
const MEMBER_API = ["/api/fixtures", "/api/fixtureh", "/api/handball", "/api/fixtureb", "/api/basketball", "/api/fixturev", "/api/volleyball", "/api/fixtureih", "/api/icehockey", "/api/fixturet", "/api/analyze", "/api/archive-table", "/api/tennis"];
const SMART_API = ["/api/smart-analysis"];

// Üye API'lerinde kullanıcı başına sınırlar (UI normalde bunların çok altında kalır).
// RATE_LIMIT_MODE: "off" = kapalı, "log" (varsayılan) = engellemez, sadece Railway loguna yazar,
// "enforce" = gerçekten 429 döner. Önce log modunda gerçek kullanımı gözle, sonra enforce'a geç.
const API_MAX_PER_MIN = 600; // tüm üye/Smart API istekleri, dakikada
const DATE_FETCH_PREFIXES = ["/api/fixtures", "/api/fixtureh", "/api/fixtureb", "/api/fixturev", "/api/fixtureih", "/api/fixturet"];
const MAX_DISTINCT_DATES_PER_HOUR = 60; // saatte farklı bülten günü sayısı

function tooMany(retryAfterSec: number, msg: string) {
  return NextResponse.json(
    { ok: false, error: msg },
    { status: 429, headers: { "Retry-After": String(retryAfterSec) } },
  );
}

/**
 * İstek sitenin kendi sayfasından (tarayıcıdaki fetch) mi geliyor?
 * Tarayıcılar same-origin fetch'lerde Sec-Fetch-Site: same-origin gönderir; curl/Python/Node
 * scriptleri göndermez. Sec-Fetch-* yoksa (çok eski tarayıcı) Origin/Referer host'u site host'una eşit olmalı.
 * NOT: kararlı biri başlıkları taklit edebilir; bu önlem sıradan scriptleri durdurur.
 */
function isFromOwnSite(request: NextRequest): boolean {
  const sfs = request.headers.get("sec-fetch-site");
  if (sfs) return sfs === "same-origin";

  const hosts = new Set<string>();
  const add = (h: string | null | undefined) => {
    if (h) hosts.add(h.split(",")[0].trim().toLowerCase());
  };
  add(request.headers.get("x-forwarded-host"));
  add(request.headers.get("host"));
  add(request.nextUrl.host);
  try {
    add(new URL(process.env.NEXT_PUBLIC_APP_URL || "").host);
  } catch {}

  for (const name of ["origin", "referer"]) {
    const v = request.headers.get(name);
    if (!v) continue;
    try {
      return hosts.has(new URL(v).host.toLowerCase());
    } catch {
      return false;
    }
  }
  return false;
}

function matchesPrefix(pathname: string, paths: string[]): boolean {
  return paths.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  let response = NextResponse.next({ request });

  // 1. Googlebot ziyareti geldiğinde Railway konsoluna log bas
  const userAgent = request.headers.get("user-agent") || "";
  if (userAgent.includes("Googlebot")) {
    console.log(`[GOOGLEBOT HIT] ${request.method} ${pathname} - IP: ${request.ip ?? "unknown"}`);
  }

  const isMemberRoute =
    matchesPrefix(pathname, MEMBER_PAGES) || matchesPrefix(pathname, MEMBER_API);
  const isSmartRoute =
    matchesPrefix(pathname, SMART_PAGES) || matchesPrefix(pathname, SMART_API);

  // Üye sayfası değilse (ör. /free-tips) Supabase sorgusu yapmadan doğrudan devam et
  if (!isMemberRoute && !isSmartRoute) {
    return response;
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !key) return response;

  const supabase = createServerClient(url, key, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
        cookiesToSet.forEach(({ name, value, options }) => {
          request.cookies.set(name, value);
          response.cookies.set(name, value, options);
        });
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ ok: false, error: "Sign in required." }, { status: 401 });
    }
    const login = new URL("/login", request.url);
    login.searchParams.set("next", pathname);
    return NextResponse.redirect(login);
  }

  if (isAdminEmail(user.email ?? "")) {
    return response;
  }

  const { data: profile, error } = await supabase
    .from("profiles")
    .select("subscription_status,is_admin,plan_id,access_until")
    .eq("id", user.id)
    .maybeSingle();

  if (error) {
    console.error("[middleware] profiles", error.message);
  }

  if (!hasMemberAccess(profile, user.email)) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { ok: false, error: "Active subscription required." },
        { status: 403 },
      );
    }
    const account = new URL("/account", request.url);
    account.searchParams.set("upgrade", "1");
    return NextResponse.redirect(account);
  }

  if (isSmartRoute && !hasSmartAnalysisAccess(profile, user.email)) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { ok: false, error: "Smart Analysis requires an active plan or pass." },
        { status: 403 },
      );
    }
    const account = new URL("/account", request.url);
    account.searchParams.set("upgrade", "smart");
    return NextResponse.redirect(account);
  }

  // --- Toplu veri çekmeyi zorlaştıran korumalar (adminler yukarıda zaten muaf) ---
  if (pathname.startsWith("/api/")) {
    // UI'ın kullanmadığı / tanılama rotaları: sadece admin.
    if (
      pathname === "/api/archive-table" ||
      pathname.startsWith("/api/tennis/debug") ||
      /^\/api\/(handball|basketball|volleyball|icehockey|tennis)\/(search|match)\/?$/.test(pathname) ||
      /^\/api\/smart-analysis\/(match|market-detect)\/?$/.test(pathname)
    ) {
      return NextResponse.json({ ok: false, error: "Not found." }, { status: 404 });
    }

    // Site dışından (curl, script vb.) API çağrısı: API_ORIGIN_MODE = off | log (varsayılan) | enforce
    const originMode = (process.env.API_ORIGIN_MODE || "log").trim().toLowerCase();
    if (originMode !== "off" && !isFromOwnSite(request)) {
      if (originMode === "enforce") {
        if (shouldLog(`origin:${user.id}`)) {
          console.warn(`[API-ORIGIN BLOCK] user=${user.id} path=${pathname}`);
        }
        return NextResponse.json(
          { ok: false, error: "API access is only available through the OddsVig website." },
          { status: 403 },
        );
      }
      if (shouldLog(`origin:${user.id}`)) {
        console.warn(`[API-ORIGIN would-block] user=${user.id} path=${pathname} ua=${(request.headers.get("user-agent") || "").slice(0, 60)}`);
      }
    }

    const mode = (process.env.RATE_LIMIT_MODE || "log").trim().toLowerCase();
    if (mode !== "off") {
      const enforce = mode === "enforce";
      const violation = (kind: string, retryAfterSec: number, msg: string) => {
        if (shouldLog(`${kind}:${user.id}`)) {
          console.warn(
            `[RATE-LIMIT ${enforce ? "BLOCK" : "would-block"}] ${kind} user=${user.id} path=${pathname}`,
          );
        }
        return enforce ? tooMany(retryAfterSec, msg) : null;
      };

      const perMin = hit(`api:${user.id}`, API_MAX_PER_MIN, 60_000);
      if (!perMin.allowed) {
        const r = violation("per-minute", perMin.retryAfterSec, "Too many requests. Slow down and try again shortly.");
        if (r) return r;
      }

      // Bülten tarihlerini döngüyle gezerek tüm geçmişi çekmeyi sınırla.
      const date = request.nextUrl.searchParams.get("date")?.trim();
      if (date && matchesPrefix(pathname, DATE_FETCH_PREFIXES)) {
        const d = distinctDate(user.id, date, MAX_DISTINCT_DATES_PER_HOUR);
        if (!d.allowed) {
          const r = violation(
            "distinct-dates",
            d.retryAfterSec,
            "Hourly limit for browsing different match days reached. Try again later.",
          );
          if (r) return r;
        }
      }
    }
  }

  return response;
}

export const config = {
  matcher: [
    "/free-tips/:path*", // Googlebot takibi için eklendi
    "/analyze/:path*",
    "/matches/:path*",
    "/smart-analysis/:path*",
    "/api/fixtures/:path*",
    "/api/fixtureh/:path*",
    "/api/handball/:path*",
    "/api/fixtureb/:path*",
    "/api/basketball/:path*",
    "/api/fixturev/:path*",
    "/api/volleyball/:path*",
    "/api/fixtureih/:path*",
    "/api/icehockey/:path*",
    "/api/fixturet/:path*",
    "/api/analyze/:path*",
    "/api/archive-table/:path*",
    "/api/tennis/:path*",
    "/api/smart-analysis/:path*",
    "/login",
    "/account",
    "/auth/:path*",
  ],
};
