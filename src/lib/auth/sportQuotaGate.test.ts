import test from "node:test";
import assert from "node:assert/strict";
import { createSportQuotaGate, type QuotaResult } from "./sportQuotaGate";

/** Sahte "search_usage": kullanıcı başına gün sayacı, gerçek consumeSearchQuota gibi davranır. */
function makeEnv(opts: { plan?: string; admin?: boolean; limits?: Record<string, number> } = {}) {
  const counts = new Map<string, number>();
  let consumeCalls = 0;
  let planCalls = 0;
  const limits = opts.limits ?? { day: 15, starter: 20, pro: 100 };
  let day = "2026-12-04";
  const user = { id: "u1", email: opts.admin ? "boss@example.com" : "u1@example.com" };
  const gate = createSportQuotaGate({
    getUser: async () => user,
    isAdmin: (e) => e === "boss@example.com",
    getPlan: async () => {
      planCalls++;
      return opts.plan ?? "day";
    },
    limitForPlan: (p) => limits[p ?? "starter"] ?? 20,
    consume: async (id, limit): Promise<QuotaResult> => {
      consumeCalls++;
      await new Promise((r) => setTimeout(r, 5)); // gerçek DB gecikmesi
      const k = `${id}|${day}`;
      const used = counts.get(k) ?? 0;
      if (used >= limit) return { allowed: false, used, limit, remaining: 0 };
      counts.set(k, used + 1);
      return { allowed: true, used: used + 1, limit, remaining: limit - used - 1 };
    },
    today: () => day,
  });
  return { gate, counts, calls: () => ({ consumeCalls, planCalls }), setDay: (d: string) => (day = d) };
}

test("ilk analiz 1 hak düşer; aynı maç tekrar/başka bookmaker ek hak düşmez", async () => {
  const e = makeEnv();
  assert.equal(await e.gate("handball", "m1"), null);
  for (let i = 0; i < 10; i++) assert.equal(await e.gate("handball", "m1"), null);
  assert.equal(e.counts.get("u1|2026-12-04"), 1);
  assert.equal(e.calls().consumeCalls, 1); // sonraki istekler DB'ye bile gitmedi
});

test("aynı anda gelen 3 bookmaker isteği yalnızca 1 hak düşer (yarış durumu yok)", async () => {
  const e = makeEnv();
  const r = await Promise.all([e.gate("tennis", "m9"), e.gate("tennis", "m9"), e.gate("tennis", "m9")]);
  assert.deepEqual(r, [null, null, null]);
  assert.equal(e.counts.get("u1|2026-12-04"), 1);
});

test("her farklı maç 1 hak; Day pass 15. maça kadar serbest, 16. maç 429", async () => {
  const e = makeEnv({ plan: "day" });
  for (let i = 1; i <= 15; i++) assert.equal(await e.gate("basketball", `m${i}`), null, `maç ${i}`);
  const denied = await e.gate("basketball", "m16");
  assert.equal(denied?.status, 429);
  assert.equal((denied as { body: { code: string } }).body.code, "DAILY_LIMIT");
  assert.match((denied as { body: { error: string } }).body.error, /15\/15/);
  // zaten analiz ettiği maçlar limit dolsa da açılmaya devam eder
  assert.equal(await e.gate("basketball", "m3"), null);
});

test("sayaç sporlar arasında ORTAK (futbol analyze ile aynı search_usage)", async () => {
  const e = makeEnv({ plan: "day" });
  e.counts.set("u1|2026-12-04", 13); // futbolda 13 arama yapmış
  assert.equal(await e.gate("volleyball", "a"), null); // 14
  assert.equal(await e.gate("handball", "b"), null); // 15
  assert.equal((await e.gate("tennis", "c"))?.status, 429);
});

test("reddedilen maç 'ödenmiş' sayılmaz; hak gelirse (ör. yeni gün) geçer", async () => {
  const e = makeEnv({ plan: "day", limits: { day: 1 } });
  assert.equal(await e.gate("handball", "m1"), null);
  assert.equal((await e.gate("handball", "m2"))?.status, 429);
  assert.equal((await e.gate("handball", "m2"))?.status, 429); // tekrar denemek sayaç şişirmez
  assert.equal(e.counts.get("u1|2026-12-04"), 1);
  e.setDay("2026-12-05"); // UTC gün değişti: sayaç sıfırlandı
  assert.equal(await e.gate("handball", "m2"), null);
  assert.equal(e.counts.get("u1|2026-12-05"), 1);
  // dünkü karar yeni güne taşınmaz: m1 yeni günde yeniden 1 hak sayar, limit (1) dolu olduğu için 429
  assert.equal((await e.gate("handball", "m1"))?.status, 429);
});

test("admin muaf; Pro planın limiti 100", async () => {
  const a = makeEnv({ admin: true, limits: { day: 1 } });
  for (let i = 0; i < 50; i++) assert.equal(await a.gate("tennis", `m${i}`), null);
  assert.equal(a.calls().consumeCalls, 0);
  const p = makeEnv({ plan: "pro" });
  for (let i = 0; i < 100; i++) assert.equal(await p.gate("tennis", `m${i}`), null);
  assert.equal((await p.gate("tennis", "m100"))?.status, 429);
});

test("geçici DB hatası maçı kalıcı reddetmez; sonraki istek yeniden dener", async () => {
  let fail = true;
  const gate = createSportQuotaGate({
    getUser: async () => ({ id: "u", email: "u@x.com" }),
    isAdmin: () => false,
    getPlan: async () => "day",
    limitForPlan: () => 15,
    consume: async () => {
      if (fail) throw new Error("db down");
      return { allowed: true, used: 1, limit: 15, remaining: 14 };
    },
  });
  await assert.rejects(() => gate("tennis", "m1"), /db down/);
  fail = false;
  assert.equal(await gate("tennis", "m1"), null);
});

test("girişsiz kullanıcı 401", async () => {
  const gate = createSportQuotaGate({
    getUser: async () => null,
    isAdmin: () => false,
    getPlan: async () => null,
    limitForPlan: () => 1,
    consume: async () => ({ allowed: true, used: 1, limit: 1, remaining: 0 }),
  });
  assert.equal((await gate("tennis", "m1"))?.status, 401);
});
