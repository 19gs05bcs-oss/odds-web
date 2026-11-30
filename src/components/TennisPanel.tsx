"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FixtureMatchStrip } from "@/components/FixtureMatchStrip";
import { SportSelect, type Sport } from "@/components/SportSelect";
import type { FixtureRow } from "@/lib/archiveCache";
import { bmHasCore, defaultBookmaker, marketSnapshot, type CompactOddsRow } from "@/lib/tennisOdds";
import { buildSortedBmList } from "@/lib/bmList";
import { formatOdds } from "@/lib/format";
import { clockInTz, dayKeyInTz, todayInTz } from "@/lib/time";
import filterStyles from "@/components/AnalyzeFilters.module.css";
import saStyles from "./SmartAnalysisClient.module.css";
import styles from "./HandballPanel.module.css";

/** Tenis: fixturet'ten günlük maç + bookmaker bazlı ML / AH (oyun) / OU (oyun) oranları.
 *  Arşiv (benzer maç) henüz yok; arşiv eklenince Volleyball/Basketball paneli gibi alt bölüm eklenir. */
type TFixture = FixtureRow & {
  tour?: string | null;
  state?: string | null;
  status?: string | null;
  home_periods?: string | null;
  away_periods?: string | null;
  home_tb?: string | null;
  away_tb?: string | null;
};

type BmOption = { id: string; name: string };

const fmtOdd = (v: number | null | undefined) =>
  v == null || !Number.isFinite(v) || v < 1.01 ? "—" : formatOdds(v);

const fmtLine = (v: number | null | undefined) => (v == null ? "—" : v > 0 ? `+${v}` : String(v));

const STATUS: Record<string, string> = { "8": "RET", "9": "WO" };


const CONSENSUS = "all";
const MAX_SETS = 5;

type Similar = {
  id: string;
  season: string;
  league?: string;
  ts: number;
  home: string;
  away: string;
  hs: string | null;
  as: string | null;
  distance: number;
  date?: string;
  time?: string;
  ft?: string;
  ftRes?: string;
  periods?: string | null;
  total?: number | null;
  ptsH?: number | null;
  ptsA?: number | null;
  o1?: number | null;
  c1?: number | null;
  o2?: number | null;
  c2?: number | null;
  ahLine?: number | null;
  ahH_o?: number | null;
  ahH_c?: number | null;
  ahA_o?: number | null;
  ahA_c?: number | null;
  ouLine?: number | null;
  ouO_o?: number | null;
  ouO_c?: number | null;
  ouU_o?: number | null;
  ouU_c?: number | null;
  bmUsed?: string;
  tol?: number | null;
  ouLineTol?: number | null;
};

type SimState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; rows: Similar[] }
  | { status: "error"; message: string };

type Outcome = "hit" | "miss" | "void" | null;

const oddClass = (oc: Outcome) =>
  oc === "hit" ? styles.outcomeWin : oc === "miss" ? styles.outcomeLose : oc === "void" ? styles.outcomeVoid : "";

const settleMl = (side: "H" | "A", hs: number | null, as_: number | null): Outcome =>
  hs == null || as_ == null || hs === as_ ? null : (hs > as_ ? "H" : "A") === side ? "hit" : "miss";

const settleOu = (side: "O" | "U", total: number | null, line: number | null): Outcome => {
  if (total == null || line == null) return null;
  if (total === line) return "void";
  return side === "O" ? (total > line ? "hit" : "miss") : total > line ? "miss" : "hit";
};

const settleAh = (side: "H" | "A", hs: number | null, as_: number | null, line: number | null): Outcome => {
  if (hs == null || as_ == null || line == null) return null;
  const adj = hs + line - as_;
  if (adj === 0) return "void";
  return side === "H" ? (adj > 0 ? "hit" : "miss") : adj < 0 ? "hit" : "miss";
};

/** "6-1, 6-2" veya "6-1 6-2" -> ev/deplasman toplam oyun. Tenis AH çizgisi (ör. -6.5) OYUN farkıdır. */
function gamesFromPeriods(periods: string | null | undefined): { h: number; a: number } | null {
  const parts = String(periods ?? "").split(/[,\s]+/).filter(Boolean);
  if (!parts.length) return null;
  let h = 0;
  let a = 0;
  for (const p of parts) {
    const m = /^(\d+)-(\d+)$/.exec(p);
    if (!m) return null;
    h += Number(m[1]);
    a += Number(m[2]);
  }
  return { h, a };
}

function setCellsFromString(periods: string | null | undefined): (string | null)[] {
  const parts = String(periods ?? "").split(/[,\s]+/).filter(Boolean);
  return Array.from({ length: MAX_SETS }, (_, i) => parts[i] ?? null);
}

function oddCell(v: number | null | undefined, oc: Outcome) {
  return <td className={`${styles.num} ${oddClass(oc)}`.trim()}>{fmtOdd(v)}</td>;
}

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function setCells(h: unknown, a: unknown): (string | null)[] {
  const hs = String(h ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const as_ = String(a ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const ok = hs.length > 0 && hs.length === as_.length;
  return Array.from({ length: MAX_SETS }, (_, i) => (ok && i < hs.length ? `${hs[i]}-${as_[i]}` : null));
}

/** Toplam oyun sayısı (tüm setlerin oyunları toplamı). */
function totalGames(fx: TFixture): number | null {
  const parse = (v: unknown) =>
    String(v ?? "").split(",").map((x) => x.trim()).filter((x) => x !== "").map(Number).filter((x) => Number.isFinite(x));
  const h = parse(fx.home_periods);
  const a = parse(fx.away_periods);
  if (!h.length || h.length !== a.length) return null;
  return [...h, ...a].reduce((p, c) => p + c, 0);
}

/** Fikstür maçı: toplam oyunlar (home/away). Sadece bitmiş maçta dolu, aksi halde null. */
function finishedGames(fx: TFixture): { h: number | null; a: number | null } {
  if (fx.state !== "finished") return { h: null, a: null };
  const parse = (v: unknown) =>
    String(v ?? "").split(",").map((x) => x.trim()).filter((x) => x !== "").map(Number);
  const h = parse(fx.home_periods);
  const a = parse(fx.away_periods);
  if (!h.length || h.length !== a.length || [...h, ...a].some((x) => !Number.isFinite(x))) return { h: null, a: null };
  return { h: h.reduce((p, c) => p + c, 0), a: a.reduce((p, c) => p + c, 0) };
}

function ftResult(hs: unknown, as_: unknown): "Home" | "Away" | "" {
  const h = num(hs);
  const a = num(as_);
  if (h == null || a == null || h === a) return "";
  return h > a ? "Home" : "Away";
}

function totalClass(total: number | null, line: number | null): string {
  if (total == null || line == null) return "";
  if (total === line) return styles.totalPush;
  return total > line ? styles.totalOver : styles.totalUnder;
}

/** Maçta ana marketleri (ML + AH/OU) veren bookmaker'lar. */
function bmOptionsFromFixture(fx: TFixture | null | undefined): BmOption[] {
  const odds = fx?.odds as CompactOddsRow[] | null | undefined;
  if (!odds?.length) return [];
  const names = (fx?.bookmakers ?? {}) as Record<string, string>;
  const counts = new Map<number, number>();
  for (const row of odds) {
    const bid = Number(row[0]);
    if (Number.isFinite(bid)) counts.set(bid, (counts.get(bid) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([id]) => bmHasCore(odds, id))
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => ({ id: String(id), name: names[String(id)] || `BM ${id}` }));
}

export function TennisPanel({
  sport,
  onSportChange,
  bookmakers = [],
}: {
  sport: Sport;
  onSportChange: (s: Sport) => void;
  bookmakers?: BmOption[];
}) {
  const [dates, setDates] = useState<string[]>([]);
  const [date, setDate] = useState("");
  const [fixtures, setFixtures] = useState<TFixture[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [refs, setRefs] = useState<string[]>([]);

  // 1) Gün listesi: bugün-3 ve sonrası, tabloda olan tüm günler
  useEffect(() => {
    let off = false;
    (async () => {
      try {
        const res = await fetch("/api/fixturet?dates=1", { cache: "no-store" });
        const j = (await res.json()) as { dates?: string[]; error?: string };
        if (!res.ok) throw new Error(j.error || res.statusText);
        if (off) return;
        const ds = j.dates ?? [];
        setDates(ds);
        const today = todayInTz();
        setDate(ds.includes(today) ? today : ds.find((d) => d > today) ?? ds[ds.length - 1] ?? "");
        if (!ds.length) setLoading(false);
      } catch (e) {
        if (off) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      }
    })();
    return () => {
      off = true;
    };
  }, []);

  // 2) Seçili günün maçları
  useEffect(() => {
    if (!date) return;
    let off = false;
    setLoading(true);
    setSelectedId(null);
    setError(undefined);
    (async () => {
      try {
        const res = await fetch(`/api/fixturet?date=${encodeURIComponent(date)}`, { cache: "no-store" });
        const j = (await res.json()) as { fixtures?: TFixture[]; error?: string };
        if (!res.ok) throw new Error(j.error || res.statusText);
        if (!off) setFixtures((j.fixtures ?? []).filter((f) => Array.isArray(f.odds) && f.odds.length > 0));
      } catch (e) {
        if (!off) {
          setFixtures([]);
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (!off) setLoading(false);
      }
    })();
    return () => {
      off = true;
    };
  }, [date]);

  const selectedFixture = useMemo(
    () => fixtures.find((f) => f.match_id === selectedId) ?? null,
    [fixtures, selectedId],
  );
  const fixtureOdds = (selectedFixture?.odds ?? null) as CompactOddsRow[] | null;
  const hasOdds = !!fixtureOdds?.length;

  const fixtureBms = useMemo(() => bmOptionsFromFixture(selectedFixture), [selectedFixture]);
  // Sabit, alfabetik BM listesi (maç değişince yerinden oynamaz)
  const allBms = useMemo(() => buildSortedBmList(fixtures, bookmakers), [fixtures, bookmakers]);
  const availableBms = useMemo(() => {
    const have = new Set(fixtureBms.map((b) => b.id));
    return allBms.map((b) => ({ ...b, noData: selectedId ? !have.has(b.id) : false }));
  }, [allBms, fixtureBms, selectedId]);

  const activeRefs = useMemo(() => {
    if (!selectedId) return refs;
    const ok = new Set(fixtureBms.map((b) => b.id));
    return refs.filter((id) => id === CONSENSUS || ok.has(id));
  }, [refs, selectedId, fixtureBms]);

  const selRef = useRef<string | null>(selectedId);
  selRef.current = selectedId;

  // Maç değişince varsayılan: konsensüs; önceki BM seçimleri korunur
  useEffect(() => {
    if (!selectedId || !hasOdds) return;
    setRefs((prev) => {
      const ok = new Set(fixtureBms.map((b) => b.id));
      const kept = prev.filter((id) => id === CONSENSUS || ok.has(id));
      return kept.length ? prev : [CONSENSUS];
    });
  }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const [sims, setSims] = useState<Record<string, SimState>>({});

  // Her aktif referans için R2 arşivinden benzer maçları çek
  useEffect(() => {
    if (!selectedId || !hasOdds) return;
    let off = false;
    for (const refId of activeRefs) {
      const key = `${selectedId}|${refId}`;
      if (sims[key]) continue;
      setSims((p) => ({ ...p, [key]: { status: "loading" } }));
      const q = new URLSearchParams({ id: selectedId, k: "10" });
      if (refId !== CONSENSUS) {
        q.set("bookmakerId", refId);
        const nm = allBms.find((b) => b.id === refId)?.name;
        if (nm) q.set("bm", nm);
      }
      fetch(`/api/tennis/similar?${q.toString()}`, { cache: "no-store" })
        .then(async (res) => {
          const j = await res.json();
          if (!res.ok) throw new Error(j?.message || j?.error || res.statusText);
          if (!off) setSims((p) => ({ ...p, [key]: { status: "done", rows: Array.isArray(j) ? j : [] } }));
        })
        .catch((e) => {
          if (!off) setSims((p) => ({ ...p, [key]: { status: "error", message: e instanceof Error ? e.message : String(e) } }));
        });
    }
    return () => {
      off = true;
    };
  }, [selectedId, hasOdds, activeRefs]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleRef = useCallback((id: string) => {
    setRefs((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  return (
    <div className={filterStyles.wrap}>
      <div className={filterStyles.topBar}>
        <div className={filterStyles.topBarRow}>
          <SportSelect value={sport} onChange={onSportChange} />
          <label className={filterStyles.field}>
            <span>Day</span>
            <select value={date} onChange={(e) => setDate(e.target.value)} disabled={loading}>
              {dates.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>
          <FixtureMatchStrip
            fixtures={fixtures}
            selectedId={selectedId}
            bookmakerId={0}
            loading={loading}
            ignoreOdds
            onSelect={setSelectedId}
          />
        </div>
      </div>

      {availableBms.length > 0 ? (
        <div className={filterStyles.filterSection}>
          <p className={filterStyles.filterSectionTitle}>Reference ({activeRefs.length} selected)</p>
          <p className={filterStyles.hint}>
            <b>Consensus</b> = median of all bookmakers (same space as the archive index). Pick a bookmaker to
            match on that BM&apos;s own match-winner / handicap / total profile instead; each selection gets its own
            section below.
          </p>
          <div className={saStyles.tabs}>
            <button
              type="button"
              className={activeRefs.includes(CONSENSUS) ? saStyles.tabActive : saStyles.tab}
              onClick={() => toggleRef(CONSENSUS)}
              disabled={!!selectedId && !hasOdds}
            >
              Consensus
            </button>
            {availableBms.map((b) => (
              <button
                key={b.id}
                type="button"
                className={activeRefs.includes(b.id) ? saStyles.tabActive : saStyles.tab}
                onClick={() => toggleRef(b.id)}
                disabled={b.noData}
                title={b.noData ? "This bookmaker has no match-winner odds for this match" : undefined}
                style={b.noData ? { opacity: 0.4, cursor: "not-allowed" } : undefined}
              >
                {b.name}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className={styles.panel}>
        {error && <p className={`${styles.msg} ${styles.err}`}>{error}</p>}
        {!loading && !error && !fixtures.length && <p className={styles.msg}>No tennis matches with odds for this day.</p>}
        {!selectedId && fixtures.length > 0 && (
          <p className={styles.msg}>Select a match to see odds by reference bookmaker.</p>
        )}
        {selectedId && hasOdds && activeRefs.length === 0 && (
          <p className={saStyles.empty}>Pick at least one reference above.</p>
        )}

        {selectedFixture &&
          hasOdds &&
          activeRefs.map((refId) => {
            const isCons = refId === CONSENSUS;
            const bmNum = isCons ? defaultBookmaker(fixtureOdds) : Number(refId);
            const label = isCons ? "Consensus" : availableBms.find((b) => b.id === refId)?.name || `BM ${refId}`;
            const shownBm =
              bmNum != null
                ? ((selectedFixture.bookmakers ?? {}) as Record<string, string>)[String(bmNum)] ||
                  allBms.find((b) => b.id === String(bmNum))?.name
                : undefined;
            const mk = marketSnapshot(fixtureOdds, bmNum);
            const total = totalGames(selectedFixture);
            const gm = finishedGames(selectedFixture);
            const totalSettled = selectedFixture.state === "finished" ? total : null;
            const finished = selectedFixture.state === "finished" || selectedFixture.state === "live";
            const st = STATUS[String(selectedFixture.status)];

            return (
              <section key={refId} className={saStyles.card}>
                <h3>{label} — similar matches</h3>
                <div className={saStyles.bmOpenedOdds}>
                  <p className={saStyles.cardLead}>
                    {isCons ? `Odds shown from ${shownBm ?? "—"} (most complete BM)` : `${label} — odds for this match`}
                  </p>
                  <div className={styles.tableWrap}>
                    <table className={styles.table}>
                      <thead>
                        <tr>
                          <th>SRC</th>
                          <th>DATE</th>
                          <th>TIME</th>
                          <th>LEAGUE</th>
                          <th>HOME</th>
                          <th>AWAY</th>
                          <th className={styles.num}>Set 1</th>
                          <th className={styles.num}>Set 2</th>
                          <th className={styles.num}>Set 3</th>
                          <th className={styles.num}>Set 4</th>
                          <th className={styles.num}>Set 5</th>
                          <th className={styles.num}>Sets</th>
                          <th className={styles.num}>Total games</th>
                          <th>RES</th>
                          <th className={styles.num}>1 O</th>
                          <th className={styles.num}>1 C</th>
                          <th className={styles.num}>2 O</th>
                          <th className={styles.num}>2 C</th>
                          <th className={styles.num}>AH</th>
                          <th className={styles.num}>AH H O</th>
                          <th className={styles.num}>AH H C</th>
                          <th className={styles.num}>AH A O</th>
                          <th className={styles.num}>AH A C</th>
                          <th className={styles.num}>OU</th>
                          <th className={styles.num}>O O</th>
                          <th className={styles.num}>O C</th>
                          <th className={styles.num}>U O</th>
                          <th className={styles.num}>U C</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td>fixture</td>
                          <td>{dayKeyInTz(selectedFixture.kickoff_at) || date || "—"}</td>
                          <td>{clockInTz(selectedFixture.kickoff_at) || "—"}</td>
                          <td>{selectedFixture.league || selectedFixture.tour || "—"}</td>
                          <td>{selectedFixture.home_name || "—"}</td>
                          <td>{selectedFixture.away_name || "—"}</td>
                          {setCells(selectedFixture.home_periods, selectedFixture.away_periods).map((c, i) => (
                            <td key={i} className={styles.num}>{c ?? "—"}</td>
                          ))}
                          <td className={styles.num}>
                            {finished ? `${selectedFixture.home_score ?? "–"}-${selectedFixture.away_score ?? "–"}` : "—"}
                          </td>
                          <td className={`${styles.num} ${totalClass(total, mk.ouLine)}`.trim()}>{total ?? "—"}</td>
                          <td>{st ?? (finished ? ftResult(selectedFixture.home_score, selectedFixture.away_score) || "—" : "—")}</td>
                          <td className={styles.num}>{fmtOdd(mk.ml.ho)}</td>
                          <td className={styles.num}>{fmtOdd(mk.ml.hc)}</td>
                          <td className={styles.num}>{fmtOdd(mk.ml.ao)}</td>
                          <td className={styles.num}>{fmtOdd(mk.ml.ac)}</td>
                          <td className={styles.num}>{fmtLine(mk.ahLine)}</td>
                          {oddCell(mk.ahH_o, settleAh("H", gm.h, gm.a, mk.ahLine))}
                          {oddCell(mk.ahH_c, settleAh("H", gm.h, gm.a, mk.ahLine))}
                          {oddCell(mk.ahA_o, settleAh("A", gm.h, gm.a, mk.ahLine))}
                          {oddCell(mk.ahA_c, settleAh("A", gm.h, gm.a, mk.ahLine))}
                          <td className={styles.num}>{mk.ouLine ?? "—"}</td>
                          {oddCell(mk.ouO_o, settleOu("O", totalSettled, mk.ouLine))}
                          {oddCell(mk.ouO_c, settleOu("O", totalSettled, mk.ouLine))}
                          {oddCell(mk.ouU_o, settleOu("U", totalSettled, mk.ouLine))}
                          {oddCell(mk.ouU_c, settleOu("U", totalSettled, mk.ouLine))}
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
                <SimilarBlock sim={sims[`${selectedId}|${refId}`]} />
              </section>
            );
          })}
      </div>
    </div>
  );
}

function SimilarBlock({ sim }: { sim: SimState | undefined }) {
  if (!sim || sim.status === "idle" || sim.status === "loading") return <p className={saStyles.empty}>Loading similar matches…</p>;
  if (sim.status === "error") return <p className={`${styles.msg} ${styles.err}`}>{sim.message}</p>;
  const rows = sim.rows;
  if (!rows.length) return <p className={saStyles.empty}>No similar archive matches found.</p>;

  const fin = rows.filter((r) => r.hs != null && r.as != null && r.hs !== "" && r.as !== "");
  const homeW = fin.filter((r) => r.ftRes === "Home").length;
  const awayW = fin.filter((r) => r.ftRes === "Away").length;
  const tot = rows.map((r) => r.total).filter((x): x is number => x != null);
  const avg = tot.length ? tot.reduce((a, b) => a + b, 0) / tot.length : null;
  const over = rows.filter((r) => r.total != null && r.ouLine != null && r.total > r.ouLine).length;
  const under = rows.filter((r) => r.total != null && r.ouLine != null && r.total < r.ouLine).length;

  return (
    <>
      <p className={saStyles.cardLead}>
        Home {homeW} · Away {awayW} by sets ({fin.length} matches)
        {avg != null ? ` · Avg total games: ${avg.toFixed(1)}` : ""} · Over {over} · Under {under}
      </p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>SRC</th>
              <th>DATE</th>
              <th>TIME</th>
              <th>LEAGUE</th>
              <th>HOME</th>
              <th>AWAY</th>
              <th className={styles.num}>Set 1</th>
              <th className={styles.num}>Set 2</th>
              <th className={styles.num}>Set 3</th>
              <th className={styles.num}>Set 4</th>
              <th className={styles.num}>Set 5</th>
              <th className={styles.num}>Sets</th>
              <th className={styles.num}>Total games</th>
              <th>RES</th>
              <th className={styles.num}>1 O</th>
              <th className={styles.num}>1 C</th>
              <th className={styles.num}>2 O</th>
              <th className={styles.num}>2 C</th>
              <th className={styles.num}>AH</th>
              <th className={styles.num}>AH H O</th>
              <th className={styles.num}>AH H C</th>
              <th className={styles.num}>AH A O</th>
              <th className={styles.num}>AH A C</th>
              <th className={styles.num}>OU</th>
              <th className={styles.num}>O O</th>
              <th className={styles.num}>O C</th>
              <th className={styles.num}>U O</th>
              <th className={styles.num}>U C</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const hs = num(r.hs);
              const as_ = num(r.as);
              // AH/OU oyun (game) bazlı: set skoru değil, toplanan oyun sayıları
              const g = gamesFromPeriods(r.periods);
              const gh = r.ptsH ?? g?.h ?? null;
              const ga = r.ptsA ?? g?.a ?? null;
              const res = r.ftRes === "Home" || r.ftRes === "Away" ? r.ftRes : "";
              return (
                <tr key={r.id}>
                  <td>archive</td>
                  <td>{r.date ?? "—"}</td>
                  <td>{r.time ?? "—"}</td>
                  <td>{r.league || r.season}</td>
                  <td>{r.home}</td>
                  <td>{r.away}</td>
                  {setCellsFromString(r.periods).map((c, i) => (
                    <td key={i} className={styles.num}>{c ?? "—"}</td>
                  ))}
                  <td className={styles.num}>{r.ft && r.ft !== "-" ? r.ft : "—"}</td>
                  <td className={`${styles.num} ${totalClass(r.total ?? null, r.ouLine ?? null)}`.trim()}>{r.total ?? "—"}</td>
                  <td>{res || "—"}</td>
                  {oddCell(r.o1, settleMl("H", hs, as_))}
                  {oddCell(r.c1, settleMl("H", hs, as_))}
                  {oddCell(r.o2, settleMl("A", hs, as_))}
                  {oddCell(r.c2, settleMl("A", hs, as_))}
                  <td className={styles.num}>{fmtLine(r.ahLine ?? null)}</td>
                  {oddCell(r.ahH_o, settleAh("H", gh, ga, r.ahLine ?? null))}
                  {oddCell(r.ahH_c, settleAh("H", gh, ga, r.ahLine ?? null))}
                  {oddCell(r.ahA_o, settleAh("A", gh, ga, r.ahLine ?? null))}
                  {oddCell(r.ahA_c, settleAh("A", gh, ga, r.ahLine ?? null))}
                  <td className={styles.num}>{r.ouLine ?? "—"}</td>
                  {oddCell(r.ouO_o, settleOu("O", r.total ?? null, r.ouLine ?? null))}
                  {oddCell(r.ouO_c, settleOu("O", r.total ?? null, r.ouLine ?? null))}
                  {oddCell(r.ouU_o, settleOu("U", r.total ?? null, r.ouLine ?? null))}
                  {oddCell(r.ouU_c, settleOu("U", r.total ?? null, r.ouLine ?? null))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
