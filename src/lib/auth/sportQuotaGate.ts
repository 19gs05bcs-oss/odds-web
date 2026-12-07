/**
 * Spor analizleri (handball / basketball / volleyball / icehockey / tennis) için günlük arama kotası.
 * Futbol /api/analyze ile AYNI sayaç (search_usage) ve AYNI plan limitleri kullanılır.
 *
 * Bir "kullanım" = bir kullanıcının bir günde bir maçı (spor + maç id) ilk analiz etmesi.
 * Aynı maç için başka bookmaker seçmek / yeniden tıklamak / k değiştirmek ek hak DÜŞMEZ.
 * Eşzamanlı istekler (3 bookmaker aynı anda) tek karar paylaşır, yalnızca 1 hak düşer.
 *
 * Bu dosya server-only içermez ki bağımlılıklar enjekte edilip test edilebilsin.
 */

export type GateUser = { id: string; email?: string | null };
export type QuotaResult = { allowed: boolean; used: number; limit: number; remaining: number };

export type GateDeps = {
  getUser: () => Promise<GateUser | null>;
  isAdmin: (email: string) => boolean;
  getPlan: (userId: string) => Promise<string | null>;
  limitForPlan: (plan: string | null) => number;
  consume: (userId: string, limit: number) => Promise<QuotaResult>;
  today?: () => string; // test için
};

export type GateDenied =
  | { status: 401; body: { ok: false; error: string; message: string } }
  | { status: 429; body: { ok: false; error: string; code: "DAILY_LIMIT"; message: string; limit: number; used: number } };

export function createSportQuotaGate(deps: GateDeps) {
  const today = deps.today ?? (() => new Date().toISOString().slice(0, 10));
  const decisions = new Map<string, { day: string; p: Promise<QuotaResult> }>();

  function sweep(day: string) {
    if (decisions.size < 5000) return;
    for (const [k, v] of decisions) if (v.day !== day) decisions.delete(k);
  }

  /** null = devam et, aksi halde dönülecek hata. */
  return async function check(sport: string, matchId: string): Promise<GateDenied | null> {
    const user = await deps.getUser();
    if (!user) {
      return { status: 401, body: { ok: false, error: "unauthorized", message: "Sign in required." } };
    }
    if (user.email && deps.isAdmin(user.email)) return null;

    const day = today();
    sweep(day);
    const key = `${user.id}|${sport}|${matchId}`;

    let entry = decisions.get(key);
    if (!entry || entry.day !== day) {
      const p = (async () => {
        const plan = await deps.getPlan(user.id);
        return deps.consume(user.id, deps.limitForPlan(plan));
      })();
      entry = { day, p };
      decisions.set(key, entry);
    }

    let quota: QuotaResult;
    try {
      quota = await entry.p;
    } catch (e) {
      decisions.delete(key); // geçici DB hatası: sonraki istek yeniden denesin
      throw e;
    }
    if (!quota.allowed) {
      decisions.delete(key); // reddedilen maç "ödenmiş" sayılmasın
      const message = `Daily search limit reached (${quota.used}/${quota.limit}). It resets at 00:00 UTC, or upgrade your plan.`;
      return {
        status: 429,
        body: {
          ok: false,
          error: message, // paneller j.error'u gösteriyor: okunabilir metin olsun
          code: "DAILY_LIMIT",
          message,
          limit: quota.limit,
          used: quota.used,
        },
      };
    }
    return null;
  };
}
