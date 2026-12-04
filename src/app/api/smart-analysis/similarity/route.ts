import { NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { enforceSportQuota } from "@/lib/auth/enforceSportQuota";
import {
  explainFamily,
  findSimilarForBookmaker,
  readBoard,
  type FixtureOddsRow,
  type SimilarityFamily,
} from "@/lib/analysis/similarityEngine";
import { fetchQuoteRowsByEventIds } from "@/lib/analysis/marketQuotes";
import { eventsMetaAndQuotesToTableRows, PREFERRED_BM_NAME } from "@/lib/analysis/tableRows";
import type { CompactOddsRow } from "@/lib/archiveCache";

// ÖNEMLİ: bu route bilerek match/route.ts'ten AYRI. Gerçek çalışma süresi
// ~159sn (bkz. test-similarity-real-engine.ts çıktısı, index sonrası).
// match/route.ts'in 150sn'lik bütçesine bunu sığdırmaya çalışmak, ana
// analiz sonucunu da timeout'a sürüklüyordu (bkz. önceki "Unexpected end
// of JSON input" hatası). Bu yüzden:
//   - Kendi (daha uzun) maxDuration'ı var, ana rapor akışını etkilemiyor
//   - Sonuç similarity_cache tablosuna yazılıyor — aynı event_id+bookmaker
//     tekrar istendiğinde ~159sn değil, anında döner
//   - Sayfada OTOMATİK tetiklenmiyor, kullanıcı "Hesapla" butonuna basınca
//     çağrılıyor (her sayfa görüntülemede bu maliyeti göze almamak için)
//
// GEREKSİNİM: similarity_cache tablosu yoksa önce çalıştırın:
//   npx tsx scripts/create-similarity-cache-table.ts
//
// Vercel plan'ınızda bu route için yeterli function timeout'u (>160sn)
// olduğundan emin olun — Hobby planda maxDuration'ı aşan her şey (plan ne
// derse desin) 10sn'de kesilir.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 280;

type Body = {
  eventId?: string;
  bookmaker?: string;
  bookmakerId?: number; // referans bookmaker'ın numeric id'si — fixture.odds ÇOK bookmaker'lı
  // (CompactOddsRow[0] = bookmakerId) bir dizi olduğu için fixtureOdds'u BUNA göre
  // filtrelemek şart. Eksikse (eski client) hiç filtrelenmez -> YANLIŞ bookmaker'ın
  // satırı seçilebilir (bkz. aşağıdaki fixtureOdds inşası).
  force?: boolean;
  odds?: CompactOddsRow[];
};

type CachedRow = {
  matched_count: number;
  used_codes: string[];
  samples: { event_id: string; score: number }[];
  duration_ms: number | null;
  computed_at: string;
};

export async function POST(req: Request) {
  let body: Body = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const eventId = body.eventId;
  const bookmaker = body.bookmaker || PREFERRED_BM_NAME;
  if (!eventId) {
    return NextResponse.json({ ok: false, error: "eventId is required." }, { status: 400 });
  }

  // Günlük arama kotası: (kullanıcı, maç, gün) başına 1 hak. Aynı maç için birden fazla
  // bookmaker / "yeniden hesapla" / cache-hit ek hak düşmez (bkz. sportQuotaGate.ts).
  // Cache kontrolünden ÖNCE çalışmalı: cache'ten dönen sonuç da kullanıcıya değer teslim eder.
  const denied = await enforceSportQuota("smart", eventId);
  if (denied) return denied;

  // YENİ: fixtureOdds inşası artık cache kontrolünden ÖNCE yapılıyor. Sebebi: cache-hit
  // durumunda tam benzerlik araması (regimes) tekrar koşulmuyor ama CS 3:3 / CS 0:0 / favori
  // drift sinyalleri (readBoard) sadece bu maçın kendi oranlarına bakıyor — regime'e ihtiyaç
  // duymuyor. Böylece cache'ten dönen sonuçlarda da uyarılar kayıp gitmiyor.
  const fixtureOdds: FixtureOddsRow[] = Array.isArray(body.odds)
    ? body.odds
        .filter((row) => row[5] != null)
        .filter((row) => body.bookmakerId == null || row[0] === body.bookmakerId)
        .map((row) => ({
          market: `${row[1]}:${row[2]}`,
          selection: row[3],
          odds: row[5] as number,
          opening: row[4],
        }))
    : [];

  if (!body.force) {
    try {
      const cached = (await sql.unsafe(
        `SELECT matched_count, used_codes, samples, duration_ms, computed_at
         FROM similarity_cache WHERE event_id = $1 AND bookmaker = $2`,
        [eventId, bookmaker] as never[],
      )) as CachedRow[];
      if (cached.length) {
        const c = cached[0];
        const tableRows = await buildTableRows(c.samples, bookmaker);
        const family = familyFromCodes(c.used_codes);
        const copy = explainFamily(family);
        return NextResponse.json({
          ok: true,
          cached: true,
          computedAt: c.computed_at,
          matchedCount: c.matched_count,
          usedCodes: c.used_codes,
          durationMs: c.duration_ms,
          family,
          familyTitle: copy.title,
          familyNote: copy.note,
          board: fixtureOdds.length ? readBoard({ fixtureOdds }) : null,
          tableRows,
        });
      }
    } catch (e) {
      // similarity_cache tablosu henüz yoksa (migration çalıştırılmadıysa)
      // sessizce hesaplamaya devam et — cache'e yazarken tekrar hata verirse
      // orada raporlanır.
      console.error("similarity_cache okunamadı (tablo yok olabilir):", e);
    }
  }

  if (!fixtureOdds.length) {
    return NextResponse.json(
      { ok: false, error: "odds is required (selected fixture's own odds, from the bulletin)." },
      { status: 400 },
    );
  }

  if (body.bookmakerId == null) {
    console.error(
      "similarity route: bookmakerId gönderilmedi, fixtureOdds TÜM bookmaker'lardan " +
        "karışık kalabilir — client'ın SmartAnalysisClient.tsx güncellemesi eksik olabilir.",
    );
  }

  const t0 = Date.now();
  let result: Awaited<ReturnType<typeof findSimilarForBookmaker>>;
  try {
    result = await findSimilarForBookmaker({ eventId, bookmaker, fixtureOdds });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
  const durationMs = Date.now() - t0;

  try {
    await sql.unsafe(
      `INSERT INTO similarity_cache (event_id, bookmaker, matched_count, used_codes, samples, duration_ms, computed_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (event_id, bookmaker) DO UPDATE
         SET matched_count = EXCLUDED.matched_count,
             used_codes = EXCLUDED.used_codes,
             samples = EXCLUDED.samples,
             duration_ms = EXCLUDED.duration_ms,
             computed_at = now()`,
      [
        eventId,
        bookmaker,
        result.matchedCount,
        JSON.stringify(result.usedCodes),
        JSON.stringify(result.samples),
        durationMs,
      ] as never[],
    );
  } catch (e) {
    // Cache yazımı başarısız olsa bile (ör. tablo yok) sonucu kullanıcıya
    // dön — sadece bir sonraki istekte tekrar hesaplanacak.
    console.error("similarity_cache yazılamadı:", e);
  }

  const tableRows = await buildTableRows(result.samples, bookmaker);

  const family = result.family ?? familyFromCodes(result.usedCodes);
  const copy = explainFamily(family);
  return NextResponse.json({
    ok: true,
    cached: false,
    computedAt: new Date().toISOString(),
    matchedCount: result.matchedCount,
    usedCodes: result.usedCodes,
    durationMs,
    family,
    familyTitle: copy.title,
    familyNote: copy.note,
    prediction: result.prediction ?? null,
    board: result.board ?? null,
    tableRows,
  });
}

function familyFromCodes(codes: string[] | string | null | undefined): SimilarityFamily {
  const list = Array.isArray(codes) ? codes : typeof codes === "string" ? (() => { try { return JSON.parse(codes) as string[]; } catch { return [] as string[]; } })() : [];
  const raw = list.find((c) => typeof c === "string" && c.startsWith("FAMILY:"));
  const name = raw?.slice("FAMILY:".length) as SimilarityFamily | undefined;
  const known: SimilarityFamily[] = [
    "CLEAN_AWAY",
    "AWAY_SHUTOUT",
    "HOME_BURST",
    "HOME_NUDGE",
    "OPEN_GAME",
    "OPEN_DRAW",
    "BASE",
  ];
  return name && known.includes(name) ? name : "BASE";
}

async function buildTableRows(samples: { event_id: string; score: number }[], bookmaker: string) {
  const ids = samples.slice(0, 60).map((s) => s.event_id);
  if (!ids.length) return [];
  const quoteRows = await fetchQuoteRowsByEventIds(ids, bookmaker);
  const rowsById = eventsMetaAndQuotesToTableRows(quoteRows, bookmaker);
  const scoreById = new Map(samples.map((s) => [s.event_id, s.score]));
  // Sunucu, samples sırasını (= benzerlik skoruna göre artan, en benzer önce)
  // olduğu gibi döner. Tarih/benzerlik sıralaması client'ta (SmartAnalysisClient)
  // toggle ile yapılıyor — ikisi arasında geçiş için ham similarityScore burada
  // her satıra ekleniyor.
  return ids
    .map((id) => rowsById.get(id))
    .filter((r): r is NonNullable<typeof r> => Boolean(r))
    .map((r) => ({ ...r, similarityScore: scoreById.get(r.id) }));
}

export type { CachedRow as SimilarityCachedRow };
