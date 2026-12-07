"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AnalyzeTable } from "@/components/AnalyzeTable";
import { FixtureMatchStrip } from "@/components/FixtureMatchStrip";
import { HandballPanel } from "@/components/HandballPanel";
import { BasketballPanel } from "@/components/BasketballPanel";
import { VolleyballPanel } from "@/components/VolleyballPanel";
import { IceHockeyPanel } from "@/components/IceHockeyPanel";
import { TennisPanel } from "@/components/TennisPanel";
import { SportSelect, type Sport } from "@/components/SportSelect";
import { HtftEnginePanel } from "@/components/HtftEnginePanel";
import { PREFERRED_BM, fixtureToTableRow } from "@/lib/analysis/tableRows";
import type { TableRow } from "@/lib/analysis/tableRows";
import type { BoardCall } from "@/lib/analysis/similarityEngine";
import { computeHtftEngine } from "@/lib/analysis/htftEngine";
import { computeAnatomyEngine } from "@/lib/analysis/anatomyEngine";
import { AnatomyEnginePanel } from "@/components/AnatomyEnginePanel";
import { computeScoreConsensus } from "@/lib/analysis/scoreConsensusEngine";
import { ScoreConsensusPanel } from "@/components/ScoreConsensusPanel";
// import bloğuna eklendi
import { computeGoalEngine } from "@/lib/analysis/goalEngine";
import { GoalEnginePanel } from "@/components/GoalEnginePanel";

type SimilarityCardState = {
  status: "idle" | "loading" | "done" | "error";
  matchedCount?: number;
  usedCodes?: string[];
  tableRows?: (TableRow & { similarityScore?: number })[];
  cached?: boolean;
  computedAt?: string;
  durationMs?: number;
  family?: string;
  familyTitle?: string;
  familyNote?: string;
  prediction?: { primary: string; backup: string; reason: string } | null;
  // YENİ: CS 3:3 / CS 0:0 / favori drift gibi kural-tabanlı uyarılar bu maçın kendi
  // oranlarından hesaplanıyor (bkz. similarityEngine.ts readBoard). Cache'ten dönen
  // sonuçlarda da doluyor çünkü bu sinyaller regime aramasına ihtiyaç duymuyor.
  board?: BoardCall | null;
  error?: string;
};
import type { BookmakerOption } from "@/lib/types";
import type { FixtureRow } from "@/lib/fixtures";
import { DISPLAY_TZ } from "@/lib/time";
import filterStyles from "./AnalyzeFilters.module.css";
import styles from "./SmartAnalysisClient.module.css";

type Props = {
  bookmakers: BookmakerOption[];
  fixtureDates: string[];
  initialBulletinDate: string;
};

function LoadingBanner({
  title,
  subtitle,
  long,
}: {
  title: string;
  subtitle?: string;
  long?: boolean;
}) {
  return (
    <div
      className={long ? `${styles.loadingBanner} ${styles.loadingBannerLong}` : styles.loadingBanner}
      role="status"
      aria-live="polite"
    >
      <span className={styles.spinner} aria-hidden="true" />
      <div className={styles.loadingText}>
        <p className={styles.loadingTitle}>
          {title}
          <span className={styles.loadingDots} aria-hidden="true">
            <span>.</span>
            <span>.</span>
            <span>.</span>
          </span>
        </p>
        {subtitle ? <p className={styles.loadingSub}>{subtitle}</p> : null}
        {long ? (
          <div className={styles.progressTrack}>
            <div className={styles.progressBar} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** meta.yil/ay/gun/saat zaten sıfır-dolgulu (kickoffParts) — string birleştirip
 *  karşılaştırmak doğru kronolojik sırayı verir. meta.tarih (gg.ay.yy) sadece
 *  görüntü içindir, gün başta olduğu için string-sort ile kronolojik olmaz. */
function dateKey(r: TableRow): string {
  return `${r.meta.yil}${r.meta.ay}${r.meta.gun}${r.meta.saat}`;
}

type ArchiveSortMode = "date" | "similarity";

export function SmartAnalysisClient({
  bookmakers,
  fixtureDates,
  initialBulletinDate,
}: Props) {
  const [sport, setSport] = useState<Sport>("football");
  const [archiveSort, setArchiveSort] = useState<ArchiveSortMode>("date");
  const [bulletinDate, setBulletinDate] = useState(initialBulletinDate);
  const [fixtures, setFixtures] = useState<FixtureRow[]>([]);
  const [fixturesLoading, setFixturesLoading] = useState(!!initialBulletinDate);
  const [oddsLoading, setOddsLoading] = useState(false);
  const [selectedFixtureId, setSelectedFixtureId] = useState<string | null>(null);
  // Çoklu referans BM: kullanıcının tıklama sırası korunur, sıralı (ardı ardına)
  // hesaplama ve gösterim bu sırayla yapılır.
  const [referenceBms, setReferenceBms] = useState<string[]>([String(PREFERRED_BM)]);
  const [error, setError] = useState<string | undefined>();
  // Her referans BM için ayrı sonuç kartı — bm id -> durum.
  const [simResults, setSimResults] = useState<Record<string, SimilarityCardState>>({});

  const toggleBm = useCallback((id: string) => {
    setReferenceBms((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  const primaryBm = referenceBms[0] ?? String(PREFERRED_BM);
  const bmNum = Number(primaryBm) || PREFERRED_BM;
  const selectedFixture = useMemo(
    () => fixtures.find((f) => f.match_id === selectedFixtureId) ?? null,
    [fixtures, selectedFixtureId],
  );

  // Similarity aramasına gitmeden ÖNCE gösterilecek HT/FT matris motoru —
  // bu maçın kendi FH/SH/FT 1X2, O/U ve BTTS oranlarından, saf client-side
  // hesaplama, ek bir API isteği gerektirmiyor. Eskiden burada piyasa
  // sinyalleri (dispersion/arbitraj/margin skew) gösteriliyordu; HT/FT
  // motoru lehine kaldırıldı.
  const htftResult = useMemo(
    () => computeHtftEngine(selectedFixture?.odds),
    [selectedFixture?.odds],
  );

  // htftResult ile AYNI kaynaktan (bu maçın kendi odds satırları) ama farklı
  // bir okuma: FT 1X2 + FT/İY O/U + Correct Score'dan 4 sabit anatomi
  // modelinden (Blowout / Defensive Lock / İY Kilit / Fake Favorite Trap)
  // birine uyup uymadığını kontrol eder. Ek API isteği yok, saf client-side.
  const anatomyResult = useMemo(
    () =>
      computeAnatomyEngine(selectedFixture?.odds, {
        league: selectedFixture?.league ?? null,
        leagueCountry: selectedFixture?.league_country ?? null,
        homeName: selectedFixture?.home_name ?? null,
        awayName: selectedFixture?.away_name ?? null,
        homeScore: selectedFixture?.home_score ?? null,
        awayScore: selectedFixture?.away_score ?? null,
        homeHtScore: selectedFixture?.home_ht_score ?? null,
        awayHtScore: selectedFixture?.away_ht_score ?? null,
      }),
    [
      selectedFixture?.odds,
      selectedFixture?.league,
      selectedFixture?.league_country,
      selectedFixture?.home_name,
      selectedFixture?.away_name,
      selectedFixture?.home_score,
      selectedFixture?.away_score,
      selectedFixture?.home_ht_score,
      selectedFixture?.away_ht_score,
    ],
  );

  // htftResult ile AYNI mantık: similarity aramasına gitmeden önce, seçilen
  // maçın kendi CORRECT_SCORE + Over/Under 2.5 oranlarından hacim-uyumlu bir
  // skor sıralaması — ek API isteği yok, saf client-side hesap.
  const scoreConsensus = useMemo(
    () =>
      computeScoreConsensus(
        selectedFixture?.odds,
        selectedFixture?.bookmakers,
        selectedFixture?.home_score,
        selectedFixture?.away_score,
      ),
    [
      selectedFixture?.odds,
      selectedFixture?.bookmakers,
      selectedFixture?.home_score,
      selectedFixture?.away_score,
    ],
  );

  // scoreConsensus useMemo'sundan hemen sonra
const goalEngine = useMemo(
  () => computeGoalEngine(selectedFixture?.odds),
  [selectedFixture?.odds],
);

  // Sunucudan gelen sıra = benzerlik skoruna göre artan (en benzer önce; bkz.
  // similarityEngine.ts ranked.sort). "date" seçilince tarihe göre (eski→yeni)
  // yeniden sıralıyoruz; "similarity" seçilince sunucudan geldiği sırayı koruyoruz.
  const sortRows = useCallback(
    (rows: (TableRow & { similarityScore?: number })[] | undefined) => {
      if (!rows?.length) return rows;
      if (archiveSort === "similarity") return rows;
      return [...rows].sort((a, b) => dateKey(a).localeCompare(dateKey(b)));
    },
    [archiveSort],
  );

  async function applyOddsPatches(
    patches: Array<Pick<FixtureRow, "match_id" | "odds" | "bookmakers" | "odds_count">>,
  ) {
    if (!patches.length) return;
    const patch = new Map(patches.map((r) => [r.match_id, r] as const));
    setFixtures((prev) =>
      prev.map((f) => {
        const o = patch.get(f.match_id);
        return o
          ? { ...f, odds: o.odds, bookmakers: o.bookmakers, odds_count: o.odds_count ?? f.odds_count }
          : f;
      }),
    );
  }

  async function loadOddsShards(meta: FixtureRow[]) {
  const ids = meta.map((f) => f.match_id);
  const SIZE = 12;
  const slices: string[][] = [];
  for (let i = 0; i < ids.length; i += SIZE) slices.push(ids.slice(i, i + SIZE));

  async function fetchSlice(slice: string[], tries = 3): Promise<void> {
    let pending = slice;
    for (let t = 0; t < tries && pending.length; t++) {
      try {
        const res = await fetch(
          `/api/fixtures?phase=odds&ids=${encodeURIComponent(pending.join(","))}`,
          { cache: "no-store" },
        );
        if (res.ok) {
          const j = (await res.json()) as { fixtures?: Array<Pick<FixtureRow, "match_id" | "odds" | "bookmakers" | "odds_count">> };
          const got = j.fixtures ?? [];
          await applyOddsPatches(got);
          const gotIds = new Set(got.map((g) => g.match_id));
          pending = pending.filter((id) => !gotIds.has(id));
          if (!pending.length) return;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 400 * (t + 1)));
    }
  }

  // 4 istek paralel
  for (let i = 0; i < slices.length; i += 4) {
    await Promise.all(slices.slice(i, i + 4).map((s) => fetchSlice(s)));
  }
}

  async function loadFixturesForDate(date: string) {
    setFixturesLoading(true);
    setOddsLoading(false);
    setSelectedFixtureId(null);
    setError(undefined);
    try {
      const metaRes = await fetch(`/api/fixtures?phase=meta&date=${encodeURIComponent(date)}`, {
        cache: "no-store",
      });
      const metaJson = (await metaRes.json()) as { fixtures?: FixtureRow[]; error?: string };
      if (!metaRes.ok) throw new Error(metaJson.error || metaRes.statusText);
      const meta = metaJson.fixtures ?? [];
      setFixtures(meta);
      setFixturesLoading(false);
      if (!meta.length) return;
      setOddsLoading(true);
      await loadOddsShards(meta);
    } catch (e) {
      setFixtures([]);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setFixturesLoading(false);
      setOddsLoading(false);
    }
  }

  useEffect(() => {
    if (!bulletinDate) return;
    void loadFixturesForDate(bulletinDate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulletinDate]);

  const runSimilarityForBm = useCallback(
    async (bmId: string, force = false) => {
      const bmNameStr = bookmakers.find((b) => b.id === bmId)?.name;
      if (!selectedFixture?.match_id || !selectedFixture.odds?.length || !bmNameStr) return;
      setSimResults((prev) => ({ ...prev, [bmId]: { status: "loading" } }));
      try {
        const res = await fetch("/api/smart-analysis/similarity", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            eventId: selectedFixture.match_id,
            bookmaker: bmNameStr,
            bookmakerId: Number(bmId) || PREFERRED_BM,
            odds: selectedFixture.odds,
            force,
          }),
        });
        const j = (await res.json()) as {
          ok?: boolean;
          error?: string;
          cached?: boolean;
          computedAt?: string;
          matchedCount?: number;
          usedCodes?: string[];
          durationMs?: number;
          tableRows?: (TableRow & { similarityScore?: number })[];
          family?: string;
          familyTitle?: string;
          familyNote?: string;
          prediction?: { primary: string; backup: string; reason: string } | null;
          board?: BoardCall | null;
        };
        if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
        setSimResults((prev) => ({
          ...prev,
          [bmId]: {
            status: "done",
            matchedCount: j.matchedCount,
            usedCodes: j.usedCodes,
            tableRows: j.tableRows,
            cached: j.cached,
            computedAt: j.computedAt,
            durationMs: j.durationMs,
            family: j.family,
            familyTitle: j.familyTitle,
            familyNote: j.familyNote,
            prediction: j.prediction ?? null,
            board: j.board ?? null,
          },
        }));
      } catch (e) {
        setSimResults((prev) => ({
          ...prev,
          [bmId]: { status: "error", error: e instanceof Error ? e.message : String(e) },
        }));
      }
    },
    [selectedFixture?.match_id, selectedFixture?.odds, bookmakers],
  );

  // Maç veya seçili referans BM listesi değişince, seçilen bookmaker'ları
  // TEK TEK, sırayla (ardı ardına) hesaplıyoruz: her biri kendi kartında
  // "loading" gösterip bitince sıradakine geçiyoruz — hepsi aynı anda
  // paralel patlamıyor, kullanıcı sonuçları bet365 → altına bir sonraki →
  // şeklinde akarken izleyebiliyor.
  const bmsKey = referenceBms.join(",");
  useEffect(() => {
    if (!selectedFixture?.odds?.length || !referenceBms.length) {
      setSimResults({});
      return;
    }
    let cancelled = false;
    (async () => {
      for (const bmId of referenceBms) {
        if (cancelled) return;
        const bmNameStr = bookmakers.find((b) => b.id === bmId)?.name;
        if (!bmNameStr) continue;
        setSimResults((prev) => ({ ...prev, [bmId]: { status: "loading" } }));
        try {
          const res = await fetch("/api/smart-analysis/similarity", {
            method: "POST",
            headers: { "content-type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              eventId: selectedFixture.match_id,
              bookmaker: bmNameStr,
              bookmakerId: Number(bmId) || PREFERRED_BM,
              odds: selectedFixture.odds,
              force: false,
            }),
          });
          const j = (await res.json()) as {
            ok?: boolean;
            error?: string;
            cached?: boolean;
            computedAt?: string;
            matchedCount?: number;
            usedCodes?: string[];
            durationMs?: number;
            tableRows?: (TableRow & { similarityScore?: number })[];
            family?: string;
            familyTitle?: string;
            familyNote?: string;
            prediction?: { primary: string; backup: string; reason: string } | null;
            board?: BoardCall | null;
          };
          if (cancelled) return;
          if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
          setSimResults((prev) => ({
            ...prev,
            [bmId]: {
              status: "done",
              matchedCount: j.matchedCount,
              usedCodes: j.usedCodes,
              tableRows: j.tableRows,
              cached: j.cached,
              computedAt: j.computedAt,
              durationMs: j.durationMs,
              family: j.family,
              familyTitle: j.familyTitle,
              familyNote: j.familyNote,
              prediction: j.prediction ?? null,
              board: j.board ?? null,
            },
          }));
        } catch (e) {
          if (cancelled) return;
          setSimResults((prev) => ({
            ...prev,
            [bmId]: { status: "error", error: e instanceof Error ? e.message : String(e) },
          }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFixtureId, bmsKey, selectedFixture?.odds?.length]);

  if (sport === "handball") {
    return (
      <div className={styles.wrap}>
        <header className={styles.hero}>
          <p className={styles.kicker}>Smart Analysis · Pro</p>
          <h1 className={styles.title}>Select match → similar matches</h1>
        </header>
        <HandballPanel sport={sport} onSportChange={setSport} bookmakers={bookmakers} />
      </div>
    );
  }

  if (sport === "basketball") {
    return (
      <div className={styles.wrap}>
        <header className={styles.hero}>
          <p className={styles.kicker}>Smart Analysis · Pro</p>
          <h1 className={styles.title}>Select match → similar matches</h1>
        </header>
        <BasketballPanel sport={sport} onSportChange={setSport} bookmakers={bookmakers} />
      </div>
    );
  }

  if (sport === "volleyball") {
    return (
      <div className={styles.wrap}>
        <header className={styles.hero}>
          <p className={styles.kicker}>Smart Analysis · Pro</p>
          <h1 className={styles.title}>Select match → similar matches</h1>
        </header>
        <VolleyballPanel sport={sport} onSportChange={setSport} bookmakers={bookmakers} />
      </div>
    );
  }

  if (sport === "icehockey") {
    return (
      <div className={styles.wrap}>
        <header className={styles.hero}>
          <p className={styles.kicker}>Smart Analysis · Pro</p>
          <h1 className={styles.title}>Select match → similar matches</h1>
        </header>
        <IceHockeyPanel sport={sport} onSportChange={setSport} bookmakers={bookmakers} />
      </div>
    );
  }

  if (sport === "tennis") {
    return (
      <div className={styles.wrap}>
        <header className={styles.hero}>
          <p className={styles.kicker}>Smart Analysis · Pro</p>
          <h1 className={styles.title}>Select match → similar matches</h1>
        </header>
        <TennisPanel sport={sport} onSportChange={setSport} bookmakers={bookmakers} />
      </div>
    );
  }

  return (
    <div className={styles.wrap}>
      <header className={styles.hero}>
        <p className={styles.kicker}>Smart Analysis · Pro</p>
        <h1 className={styles.title}>Select match → similar matches</h1>
        <p className={styles.lead}>
          Select a match from the bulletin to compute weighted multi-market similarity against
          the historical archive.
        </p>
      </header>

      <div className={filterStyles.wrap}>
        <div className={filterStyles.topBar}>
          <div className={filterStyles.topBarRow}>
            <SportSelect value={sport} onChange={setSport} />
            <label className={filterStyles.field}>
              <span>Day</span>
              <select
                value={bulletinDate}
                onChange={(e) => setBulletinDate(e.target.value)}
                disabled={fixturesLoading}
              >
                {fixtureDates.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>

            <FixtureMatchStrip
              fixtures={fixtures}
              selectedId={selectedFixtureId}
              bookmakerId={bmNum}
              loading={fixturesLoading}
              oddsLoading={oddsLoading}
              onSelect={setSelectedFixtureId}
            />
          </div>
        </div>

        <div className={filterStyles.filterSection}>
          <p className={filterStyles.filterSectionTitle}>
            Reference BMs ({referenceBms.length} selected)
          </p>
          <p className={filterStyles.hint}>
            Select one or more bookmakers — each runs one after another and its result appears
            in its own section below, in the order you picked them.
          </p>
          <div className={styles.tabs}>
            {bookmakers.map((b) => (
              <button
                key={b.id}
                type="button"
                className={referenceBms.includes(b.id) ? styles.tabActive : styles.tab}
                onClick={() => toggleBm(b.id)}
              >
                {b.name}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error ? <p className={styles.error}>{error}</p> : null}

      {!selectedFixture && !fixturesLoading ? (
        <p className={styles.empty}>Select a match from the bulletin.</p>
      ) : null}

      {selectedFixture ? (
        <>
          {oddsLoading ? (
            <p className={styles.empty}>Oranlar yükleniyor…</p>
          ) : (
            <>
              <AnatomyEnginePanel result={anatomyResult} />
              <HtftEnginePanel result={htftResult} />
              <GoalEnginePanel metrics={goalEngine} actualScore={scoreConsensus?.actualScore ?? null} />
              <ScoreConsensusPanel consensus={scoreConsensus} />
            </>
          )}

          {referenceBms.length ? (
            <div className={filterStyles.field} role="group" aria-label="Archive sort">
              <span>Sort</span>
              <select
                value={archiveSort}
                onChange={(e) => setArchiveSort(e.target.value as ArchiveSortMode)}
              >
                <option value="date">Date (oldest → newest)</option>
                <option value="similarity">Similarity (best match first)</option>
              </select>
            </div>
          ) : null}

          {referenceBms.length === 0 ? (
            <p className={styles.empty}>Pick at least one reference bookmaker above.</p>
          ) : null}

          {referenceBms.map((bmId) => {
            const bmNameStr = bookmakers.find((b) => b.id === bmId)?.name || bmId;
            const simState: SimilarityCardState = simResults[bmId] ?? { status: "idle" };
            const rows = sortRows(simState.tableRows);
            // Her BM kendi açtığı oranı gösterir — eskiden tek bir global
            // satır (hep ilk seçili BM'in oranı, pratikte hep bet365) tüm
            // kartların üstünde tekrarlanıyordu. Artık her kart kendi
            // bookmakerId'siyle hesaplanmış satırını gösteriyor.
            const bmRow = fixtureToTableRow(selectedFixture, Number(bmId) || PREFERRED_BM);
            return (
              <section key={bmId} className={styles.card}>
                <h3>{bmNameStr} — similar matches (multi-market)</h3>
                {bmRow ? (
                  <div className={styles.bmOpenedOdds}>
                    <p className={styles.cardLead}>{bmNameStr} — odds for this match</p>
                    <AnalyzeTable rows={[bmRow]} mode="bulletin" compact />
                  </div>
                ) : null}
                <p className={styles.cardLead}>
                  Weighted similarity across every market {bmNameStr} quotes for this match (1X2,
                  O/U, AH, BTTS, HT/FT, DC).
                </p>

                {simState.status === "idle" ? (
                  <p className={styles.empty}>Waiting for this match&rsquo;s odds to load…</p>
                ) : null}

                {simState.status === "loading" ? (
                  <LoadingBanner
                    title={`Loading ${bmNameStr}`}
                    subtitle="Please wait — computing similarity across all markets."
                    long
                  />
                ) : null}

                {simState.status === "error" ? (
                  <>
                    <p className={styles.error}>{simState.error}</p>
                    <button
                      type="button"
                      className={styles.primaryButton}
                      onClick={() => void runSimilarityForBm(bmId, false)}
                    >
                      Retry
                    </button>
                  </>
                ) : null}

                {simState.status === "done" ? (
                  <>
                    <p className={styles.cardLead}>
                      <strong>{simState.matchedCount}</strong> matched ·{" "}
                      {simState.usedCodes?.length ?? 0} active codes
                      {simState.durationMs != null
                        ? ` · ${(simState.durationMs / 1000).toFixed(1)}s`
                        : ""}
                      {simState.cached ? " · cached" : ""}
                      {simState.computedAt ? (
                        <span className={styles.muted}>
                          {" "}
                          · computed {new Date(simState.computedAt).toLocaleString("en-GB", { timeZone: DISPLAY_TZ })}
                        </span>
                      ) : null}
                    </p>
                    {simState.familyTitle ? (
                      <div
                        className={
                          simState.family === "BASE"
                            ? `${styles.familyNote} ${styles.familyNoteBase}`
                            : styles.familyNote
                        }
                        role="status"
                      >
                        <p className={styles.familyTitle}>{simState.familyTitle}</p>
                        <p className={styles.familyBody}>{simState.familyNote}</p>
                        {simState.prediction?.primary ? (
                          <p className={styles.familyCall}>
                            Distance call <strong>{simState.prediction.primary}</strong>
                            {simState.prediction.backup ? (
                              <>
                                {" "}
                                · alt <strong>{simState.prediction.backup}</strong>
                              </>
                            ) : null}
                            {simState.prediction.reason ? (
                              <span className={styles.muted}> — {simState.prediction.reason}</span>
                            ) : null}
                          </p>
                        ) : null}
                      </div>
                    ) : null}

                    {simState.board?.alerts?.length ? (
                      <div className={styles.steamAlerts} role="alert">
                        {simState.board.alerts.map((a, i) => {
                          const detail =
                            a.includes("3:3")
                              ? simState.board?.cs33Signal?.note
                              : a.includes("0:0")
                                ? simState.board?.cs00Signal?.note
                                : a.includes("Favori")
                                  ? simState.board?.favDriftSignal?.note
                                  : undefined;
                          return (
                            <p key={i} className={styles.steamAlertItem} title={detail}>
                              <span className={styles.steamAlertIcon} aria-hidden="true">
                                ⚠
                              </span>
                              {a}
                            </p>
                          );
                        })}
                      </div>
                    ) : null}
                    {rows?.length ? (
                      <AnalyzeTable rows={rows} mode="archive" compact />
                    ) : (
                      <p className={styles.empty}>No matches under the similarity threshold.</p>
                    )}
                    <button
                      type="button"
                      className={styles.secondaryButton}
                      onClick={() => void runSimilarityForBm(bmId, true)}
                    >
                      Recompute
                    </button>
                  </>
                ) : null}
              </section>
            );
          })}
        </>
      ) : null}
    </div>
  );
}
