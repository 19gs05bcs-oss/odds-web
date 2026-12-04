/**
 * Hafif, bellek içi (tek süreç) hız sınırlayıcı — middleware'de kullanılır.
 * Railway'de tek instance çalıştığı sürece yeterli; deploy/yeniden başlatmada sayaçlar sıfırlanır.
 * Edge-safe: Node'a özgü API kullanmaz.
 */

type Hits = number[];

const windows = new Map<string, Hits>();
const dateSeen = new Map<string, Map<string, number>>();
let lastSweep = 0;

function sweep(now: number) {
  if (now - lastSweep < 5 * 60_000) return;
  lastSweep = now;
  for (const [k, hits] of windows) {
    if (!hits.length || now - hits[hits.length - 1] > 10 * 60_000) windows.delete(k);
  }
  for (const [k, m] of dateSeen) {
    for (const [d, ts] of m) if (now - ts > 3600_000) m.delete(d);
    if (!m.size) dateSeen.delete(k);
  }
}

export type LimitResult = { allowed: boolean; retryAfterSec: number };

/** Kayan pencere: `windowMs` içinde en fazla `max` istek. */
export function hit(key: string, max: number, windowMs: number): LimitResult {
  const now = Date.now();
  sweep(now);
  const arr = (windows.get(key) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    windows.set(key, arr);
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) };
  }
  arr.push(now);
  windows.set(key, arr);
  return { allowed: true, retryAfterSec: 0 };
}

/**
 * Bir kullanıcının son 1 saatte istediği FARKLI tarih sayısını sınırlar.
 * Aynı tarihi tekrar çağırmak (sayfa yenileme, odds parçaları) sayılmaz.
 */
export function distinctDate(userId: string, date: string, maxPerHour: number): LimitResult {
  const now = Date.now();
  sweep(now);
  let m = dateSeen.get(userId);
  if (!m) {
    m = new Map();
    dateSeen.set(userId, m);
  }
  for (const [d, ts] of m) if (now - ts > 3600_000) m.delete(d);
  if (m.has(date)) {
    m.set(date, now);
    return { allowed: true, retryAfterSec: 0 };
  }
  if (m.size >= maxPerHour) {
    const oldest = Math.min(...m.values());
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((3600_000 - (now - oldest)) / 1000)) };
  }
  m.set(date, now);
  return { allowed: true, retryAfterSec: 0 };
}

const lastLog = new Map<string, number>();

/** Aynı anahtar için logu dakikada en fazla 1 kez bastırır (log modunda konsolu doldurmasın). */
export function shouldLog(key: string): boolean {
  const now = Date.now();
  const prev = lastLog.get(key) ?? 0;
  if (now - prev < 60_000) return false;
  lastLog.set(key, now);
  if (lastLog.size > 5000) lastLog.clear();
  return true;
}
