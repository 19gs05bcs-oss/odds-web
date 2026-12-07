"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FixtureMatchStrip } from "@/components/FixtureMatchStrip";
import { SportSelect, type Sport } from "@/components/SportSelect";
import type { FixtureRow } from "@/lib/archiveCache";
import {
  bmHasCore,
  defaultBookmaker,
  emptySnapshot,
  hockeyScores,
  leagueLabel,
  marketSnapshot,
  type CompactOddsRow,
  type EhQuote,
  type HockeyScores,
  type LineQuote,
  type MarketSnapshot,
  type Pair,
  type Px,
} from "@/lib/icehockeyOdds";
import { buildSortedBmList } from "@/lib/bmList";
import { formatOdds } from "@/lib/format";
import { clockInTz, dayKeyInTz } from "@/lib/time";
import filterStyles from "@/components/AnalyzeFilters.module.css";
import saStyles from "./SmartAnalysisClient.module.css";
import styles from "./HandballPanel.module.css";

/** Buz hokeyi: üstte fixtureih'den günlük maç + oranlar, altta R2 arşivinden benzer maçlar.
 *  1X2 / AH / OU / RES = 60 dk (normal süre) · "OT" önekli marketler uzatma + penaltı dahil · "P1" = 1. periyot. */
type IHFixture = FixtureRow & {
  home_reg_score?: string | null;
  away_reg_score?: string | null;
  home_periods?: string | null;
  away_periods?: string | null;
  result_type?: string | null;
};

type Similar = {
  id: string;
  season: string;
  league?: string;
  ts: number;
  home: string;
  away: string;
  hs: number | null;
  as: number | null;
  rh?: number | null;
  ra?: number | null;
  hp?: string;
  ap?: string;
  rt?: string | null;
  distance: number;
  tol?: number | null;
  ouLineTol?: number | null;
  probDiff?: number | null;
  date?: string;
  time?: string;
  snap?: MarketSnapshot;
  bmUsed?: string;
};

type SimState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; rows: Similar[] }
  | { status: "error"; message: string };

type BmOption = { id: string; name: string };

/** "all" = bookmaker medyanı (features.bin ile aynı uzay) */
const CONSENSUS = "all";

const fmtDate = (ts: number | undefined) => {
  if (ts == null) return "—";
  const d = new Date(ts * 1000);
  return Number.isNaN(d.getTime()) ? "—" : d.toISOString().slice(0, 10);
};
const fmtTime = (ts: number | undefined) => {
  if (ts == null) return "—";
  const d = new Date(ts * 1000);
  return Number.isNaN(d.getTime()) ? "—" : d.toISOString().slice(11, 16);
};

const pair = (p: Pair | null | undefined) => (p ? `${p[0]}-${p[1]}` : "—");
const sum = (p: Pair | null | undefined) => (p ? p[0] + p[1] : null);

type Res = "Home" | "Draw" | "Away" | "";
const resOf = (p: Pair | null | undefined): Res => (!p ? "" : p[0] > p[1] ? "Home" : p[0] < p[1] ? "Away" : "Draw");

function resClass(res: string): string {
  if (res === "Home") return styles.resHome;
  if (res === "Away") return styles.resAway;
  if (res === "Draw") return styles.resDraw;
  return "";
}

function fmtOdd(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v < 1.01) return "—";
  return formatOdds(v);
}

/* ------------------------------------------------------------ sonuçlandırma */

type Outcome = "hit" | "miss" | "void" | null;

function oddClass(oc: Outcome): string {
  if (oc === "hit") return styles.outcomeWin;
  if (oc === "miss") return styles.outcomeLose;
  if (oc === "void") return styles.outcomeVoid;
  return "";
}

function totalClass(total: number | null | undefined, line: number | null | undefined): string {
  if (total == null || line == null) return "";
  if (total === line) return styles.totalPush;
  return total > line ? styles.totalOver : styles.totalUnder;
}

const hit = (b: boolean): Outcome => (b ? "hit" : "miss");

const stW3 = (side: "H" | "D" | "A", s: Pair | null): Outcome => {
  const r = resOf(s);
  return r ? hit(r === (side === "H" ? "Home" : side === "A" ? "Away" : "Draw")) : null;
};
/** 2-yollu (beraberlik = iade) */
const stW2 = (side: "H" | "A", s: Pair | null): Outcome => {
  const r = resOf(s);
  if (!r) return null;
  if (r === "Draw") return "void";
  return hit(r === (side === "H" ? "Home" : "Away"));
};
const stOu = (side: "O" | "U", total: number | null, line: number | null): Outcome => {
  if (total == null || line == null) return null;
  if (total === line) return "void";
  return hit((total > line) === (side === "O"));
};
const stAh = (side: "H" | "A", s: Pair | null, line: number | null): Outcome => {
  if (!s || line == null) return null;
  const adj = s[0] + line - s[1];
  if (adj === 0) return "void";
  return hit((adj > 0) === (side === "H"));
};
const stDc = (k: "1X" | "12" | "X2", s: Pair | null): Outcome => {
  if (!s) return null;
  return hit(k === "1X" ? s[0] >= s[1] : k === "X2" ? s[0] <= s[1] : s[0] !== s[1]);
};
const stBtts = (yes: boolean, s: Pair | null): Outcome => (!s ? null : hit((s[0] > 0 && s[1] > 0) === yes));
const stOe = (side: "O" | "E", s: Pair | null): Outcome => (!s ? null : hit(((s[0] + s[1]) % 2 === 1) === (side === "O")));
const stEh = (side: "H" | "D" | "A", s: Pair | null, line: number | null): Outcome => {
  if (!s || line == null) return null;
  const adj = s[0] + line - s[1];
  return hit((adj > 0 ? "H" : adj < 0 ? "A" : "D") === side);
};
const stCs = (key: string, s: Pair | null): Outcome => (!s ? null : hit(`${s[0]}:${s[1]}` === key));

/* --------------------------------------------------------------- sütunlar */

const N = styles.num;

function cellOdd(v: Px | undefined, oc: Outcome) {
  return <td className={`${N} ${oddClass(oc)}`.trim()}>{fmtOdd(v)}</td>;
}

type Col = { h: string; td: (s: MarketSnapshot, c: HockeyScores) => ReactNode };

const odd = (h: string, get: (s: MarketSnapshot) => Px, oc: (s: MarketSnapshot, c: HockeyScores) => Outcome): Col => ({
  h,
  td: (s, c) => cellOdd(get(s), oc(s, c)),
});

/** AH / OU (3 sütun): çizgi, ev|over, dep|under */
function lineCols(prefix: string, get: (s: MarketSnapshot) => LineQuote, kind: "ah" | "ou", sc: (c: HockeyScores) => Pair | null): Col[] {
  const ah = kind === "ah";
  return [
    { h: `${prefix}${ah ? "AH" : "OU"}`, td: (s) => <td className={N}>{get(s).line ?? "—"}</td> },
    {
      h: `${prefix}${ah ? "AH H" : "O"}`,
      td: (s, c) => {
        const q = get(s);
        return cellOdd(q.h_c ?? q.h_o, ah ? stAh("H", sc(c), q.line) : stOu("O", sum(sc(c)), q.line));
      },
    },
    {
      h: `${prefix}${ah ? "AH A" : "U"}`,
      td: (s, c) => {
        const q = get(s);
        return cellOdd(q.a_c ?? q.a_o, ah ? stAh("A", sc(c), q.line) : stOu("U", sum(sc(c)), q.line));
      },
    },
  ];
}

function ehCols(prefix: string, get: (s: MarketSnapshot) => EhQuote, sc: (c: HockeyScores) => Pair | null): Col[] {
  return [
    { h: `${prefix}EH`, td: (s) => <td className={N}>{get(s).line ?? "—"}</td> },
    odd(`${prefix}EH 1`, (s) => get(s).h, (s, c) => stEh("H", sc(c), get(s).line)),
    odd(`${prefix}EH X`, (s) => get(s).d, (s, c) => stEh("D", sc(c), get(s).line)),
    odd(`${prefix}EH 2`, (s) => get(s).a, (s, c) => stEh("A", sc(c), get(s).line)),
  ];
}

const REG = (c: HockeyScores) => c.reg;
const FIN = (c: HockeyScores) => c.fin;
const GOT = (c: HockeyScores) => c.gOt;
const P1 = (c: HockeyScores) => c.p1;

/** Sabit marketler (60 dk 1X2, moneyline, AH, OU + uzatma / 1. periyot / çifte şans / DNB / BTTS / tek-çift / EH). */
function baseCols(hasTq: boolean): Col[] {
  const cols: Col[] = [
    odd("1 O", (s) => s.x12.ho, (_, c) => stW3("H", REG(c))),
    odd("1 C", (s) => s.x12.hc, (_, c) => stW3("H", REG(c))),
    odd("X O", (s) => s.x12.xo, (_, c) => stW3("D", REG(c))),
    odd("X C", (s) => s.x12.xc, (_, c) => stW3("D", REG(c))),
    odd("2 O", (s) => s.x12.ao, (_, c) => stW3("A", REG(c))),
    odd("2 C", (s) => s.x12.ac, (_, c) => stW3("A", REG(c))),
    odd("ML 1 O", (s) => s.ml.ho, (_, c) => stW2("H", FIN(c))),
    odd("ML 1 C", (s) => s.ml.hc, (_, c) => stW2("H", FIN(c))),
    odd("ML 2 O", (s) => s.ml.ao, (_, c) => stW2("A", FIN(c))),
    odd("ML 2 C", (s) => s.ml.ac, (_, c) => stW2("A", FIN(c))),
    ...lineCols("", (s) => s.ah, "ah", REG),
    ...lineCols("", (s) => s.ou, "ou", REG),
    ...lineCols("OT ", (s) => s.x.ahOt, "ah", FIN),
    ...lineCols("OT ", (s) => s.x.ouOt, "ou", GOT),
    odd("P1 1", (s) => s.x.p1x12.h, (_, c) => stW3("H", P1(c))),
    odd("P1 X", (s) => s.x.p1x12.d, (_, c) => stW3("D", P1(c))),
    odd("P1 2", (s) => s.x.p1x12.a, (_, c) => stW3("A", P1(c))),
    odd("P1 ML 1", (s) => s.x.p1ml.h, (_, c) => stW2("H", P1(c))),
    odd("P1 ML 2", (s) => s.x.p1ml.a, (_, c) => stW2("A", P1(c))),
    ...lineCols("P1 ", (s) => s.x.ahP1, "ah", P1),
    ...lineCols("P1 ", (s) => s.x.ouP1, "ou", P1),
    odd("1X", (s) => s.x.dc.x1, (_, c) => stDc("1X", REG(c))),
    odd("12", (s) => s.x.dc.x12, (_, c) => stDc("12", REG(c))),
    odd("X2", (s) => s.x.dc.x2, (_, c) => stDc("X2", REG(c))),
    odd("P1 1X", (s) => s.x.dcP1.x1, (_, c) => stDc("1X", P1(c))),
    odd("P1 12", (s) => s.x.dcP1.x12, (_, c) => stDc("12", P1(c))),
    odd("P1 X2", (s) => s.x.dcP1.x2, (_, c) => stDc("X2", P1(c))),
    odd("DNB H", (s) => s.x.dnb.h, (_, c) => stW2("H", REG(c))),
    odd("DNB A", (s) => s.x.dnb.a, (_, c) => stW2("A", REG(c))),
    odd("P1 DNB H", (s) => s.x.dnbP1.h, (_, c) => stW2("H", P1(c))),
    odd("P1 DNB A", (s) => s.x.dnbP1.a, (_, c) => stW2("A", P1(c))),
    odd("BTTS Y", (s) => s.x.btts.y, (_, c) => stBtts(true, REG(c))),
    odd("BTTS N", (s) => s.x.btts.n, (_, c) => stBtts(false, REG(c))),
    odd("OT BTTS Y", (s) => s.x.bttsOt.y, (_, c) => stBtts(true, GOT(c))),
    odd("OT BTTS N", (s) => s.x.bttsOt.n, (_, c) => stBtts(false, GOT(c))),
    odd("P1 BTTS Y", (s) => s.x.bttsP1.y, (_, c) => stBtts(true, P1(c))),
    odd("P1 BTTS N", (s) => s.x.bttsP1.n, (_, c) => stBtts(false, P1(c))),
    odd("ODD", (s) => s.x.oe.o, (_, c) => stOe("O", REG(c))),
    odd("EVEN", (s) => s.x.oe.e, (_, c) => stOe("E", REG(c))),
    odd("OT ODD", (s) => s.x.oeOt.o, (_, c) => stOe("O", GOT(c))),
    odd("OT EVEN", (s) => s.x.oeOt.e, (_, c) => stOe("E", GOT(c))),
    odd("P1 ODD", (s) => s.x.oeP1.o, (_, c) => stOe("O", P1(c))),
    odd("P1 EVEN", (s) => s.x.oeP1.e, (_, c) => stOe("E", P1(c))),
    ...ehCols("", (s) => s.x.ehc, REG),
    ...ehCols("OT ", (s) => s.x.ehcOt, FIN),
  ];
  if (hasTq) {
    cols.push(
      odd("TQ 1", (s) => s.x.tq.h, (_, c) => stW2("H", FIN(c))),
      odd("TQ 2", (s) => s.x.tq.a, (_, c) => stW2("A", FIN(c))),
    );
  }
  return cols;
}

/** Doğru skor sütunları: gösterilen satırlarda en sık görülen skorlar (gol toplamı, ev golü sırasıyla). */
function csKeysFor(snaps: MarketSnapshot[], pick: (s: MarketSnapshot) => Record<string, Px>, cap: number): string[] {
  const cnt = new Map<string, number>();
  for (const s of snaps) {
    for (const [k, v] of Object.entries(pick(s))) if (v != null) cnt.set(k, (cnt.get(k) ?? 0) + 1);
  }
  const top = [...cnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, cap).map(([k]) => k);
  const parts = (k: string) => k.split(":").map(Number);
  return top.sort((a, b) => {
    const [ah, aa] = parts(a);
    const [bh, ba] = parts(b);
    return ah + aa - (bh + ba) || ah - bh;
  });
}

function csCols(prefix: string, keys: string[], pick: (s: MarketSnapshot) => Record<string, Px>, sc: (c: HockeyScores) => Pair | null): Col[] {
  return keys.map((k) => odd(`${prefix}CS ${k.replace(":", "-")}`, (s) => pick(s)[k] ?? null, (_, c) => stCs(k, sc(c))));
}

function buildCols(snaps: MarketSnapshot[]): Col[] {
  const hasTq = snaps.some((s) => s.x.tq.h != null || s.x.tq.a != null);
  return [
    ...baseCols(hasTq),
    ...csCols("", csKeysFor(snaps, (s) => s.x.cs, 24), (s) => s.x.cs, REG),
    ...csCols("P1 ", csKeysFor(snaps, (s) => s.x.csP1, 10), (s) => s.x.csP1, P1),
    ...csCols("OT ", csKeysFor(snaps, (s) => s.x.csOt, 10), (s) => s.x.csOt, FIN),
  ];
}

/* ----------------------------------------------------------------- tablo */

type TRow = {
  key: string;
  src: "fixture" | "archive";
  date: string;
  time: string;
  league: string;
  home: string;
  away: string;
  sc: HockeyScores;
  snap: MarketSnapshot;
  title?: string;
  bm?: string;
  dist?: number | null;
};

function periodText(sc: HockeyScores, i: number): string {
  const p = sc.periods;
  return p && i < p.h.length ? `${p.h[i]}-${p.a[i]}` : "—";
}

function HockeyTable({ rows, archive }: { rows: TRow[]; archive: boolean }) {
  const cols = useMemo(() => buildCols(rows.map((r) => r.snap)), [rows]);
  return (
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
            <th className={N}>P1</th>
            <th className={N}>P2</th>
            <th className={N}>P3</th>
            <th className={N}>OT</th>
            <th className={N}>SO</th>
            <th className={N}>REG</th>
            <th className={N}>FT</th>
            <th className={N}>Total</th>
            <th>RES</th>
            <th>END</th>
            {cols.map((c) => (
              <th key={c.h} className={N}>
                {c.h}
              </th>
            ))}
            {archive ? (
              <>
                <th>BM</th>
                <th className={N}>Dist</th>
              </>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const total = sum(r.sc.reg);
            const res = resOf(r.sc.reg);
            return (
              <tr key={r.key} title={r.title}>
                <td>{r.src}</td>
                <td>{r.date}</td>
                <td>{r.time}</td>
                <td>{r.league}</td>
                <td>{r.home}</td>
                <td>{r.away}</td>
                <td className={N}>{periodText(r.sc, 0)}</td>
                <td className={N}>{periodText(r.sc, 1)}</td>
                <td className={N}>{periodText(r.sc, 2)}</td>
                <td className={N}>{pair(r.sc.ot)}</td>
                <td className={N}>{pair(r.sc.so)}</td>
                <td className={N}>{pair(r.sc.reg)}</td>
                <td className={N}>{pair(r.sc.fin)}</td>
                <td className={`${N} ${totalClass(total, r.snap.ou.line)}`.trim()}>{total ?? "—"}</td>
                <td>{res ? <span className={`${styles.resBadge} ${resClass(res)}`}>{res}</span> : "—"}</td>
                <td>{r.sc.rt ?? "—"}</td>
                {cols.map((c) => (
                  <Fragment key={c.h}>{c.td(r.snap, r.sc)}</Fragment>
                ))}
                {archive ? (
                  <>
                    <td>{r.bm ?? "—"}</td>
                    <td className={N}>{r.dist != null ? r.dist.toFixed(2) : "—"}</td>
                  </>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* -------------------------------------------------------------- bookmaker */

/** Maçta 60 dk 1X2 veren bookmaker'lar; verisi çok olanlar önce. */
function bmOptionsFromFixture(fx: IHFixture | null | undefined): BmOption[] {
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

export function IceHockeyPanel({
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
  const [fixtures, setFixtures] = useState<IHFixture[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [refs, setRefs] = useState<string[]>([]);
  const [simResults, setSimResults] = useState<Record<string, SimState>>({});

  // 1) Gün listesi (fixtureih)
  useEffect(() => {
    let off = false;
    (async () => {
      try {
        const res = await fetch("/api/fixtureih?dates=1", { cache: "no-store" });
        const j = (await res.json()) as { dates?: string[]; error?: string };
        if (!res.ok) throw new Error(j.error || res.statusText);
        if (off) return;
        const ds = j.dates ?? [];
        setDates(ds);
        const today = new Date().toISOString().slice(0, 10);
        setDate(ds.includes(today) ? today : ds[0] ?? "");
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
    setSimResults({});
    setError(undefined);
    (async () => {
      try {
        const res = await fetch(`/api/fixtureih?date=${encodeURIComponent(date)}`, { cache: "no-store" });
        const j = (await res.json()) as { fixtures?: IHFixture[]; error?: string };
        if (!res.ok) throw new Error(j.error || res.statusText);
        // Oranı hiç olmayan (odds boş / []) maçlar analiz edilemez → listede gösterme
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
  // Sabit, alfabetik BM listesi: maça değil günün tüm maçlarına göre kurulur (maç değişince oynamaz).
  // Seçili maçta verisi olmayanlar sadece pasif olur, yerinden oynamaz.
  const allBms = useMemo(() => buildSortedBmList(fixtures, bookmakers), [fixtures, bookmakers]);
  const availableBms = useMemo(() => {
    const have = new Set(fixtureBms.map((b) => b.id));
    return allBms.map((b) => ({ ...b, noData: selectedId ? !have.has(b.id) : false }));
  }, [allBms, fixtureBms, selectedId]);

  // Seçili maçta geçerli referanslar (seçim maçtan maça korunur, verisi olmayan çıkarılır)
  const activeRefs = useMemo(() => {
    if (!selectedId) return refs;
    const ok = new Set(fixtureBms.map((b) => b.id));
    return refs.filter((id) => id === CONSENSUS || ok.has(id));
  }, [refs, selectedId, fixtureBms]);

  const selRef = useRef<string | null>(selectedId);
  selRef.current = selectedId;
  const startedRef = useRef<Set<string>>(new Set());

  // Maç değişince varsayılan: konsensüs (features.bin ile aynı uzay)
  useEffect(() => {
    setSimResults({});
    startedRef.current.clear();
    if (!selectedId || !hasOdds) return;
    // Kullanıcının önceden seçtiği BM'ler korunur; bu maçta hiçbiri geçerli değilse konsensüs.
    setRefs((prev) => {
      const ok = new Set(fixtureBms.map((b) => b.id));
      const kept = prev.filter((id) => id === CONSENSUS || ok.has(id));
      return kept.length ? prev : [CONSENSUS];
    });
  }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleRef = useCallback((id: string) => {
    setRefs((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  const runSimilar = useCallback(
    async (refId: string) => {
      if (!selectedId) return;
      const fx = fixtures.find((f) => f.match_id === selectedId);
      const odds = fx?.odds ?? null;
      const isCons = refId === CONSENSUS;
      const bmName = isCons ? "" : bmOptionsFromFixture(fx).find((b) => b.id === refId)?.name || "";
      setSimResults((prev) => ({ ...prev, [refId]: { status: "loading" } }));
      try {
        const res = odds?.length
          ? await fetch("/api/icehockey/similar", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              cache: "no-store",
              body: JSON.stringify({
                id: selectedId,
                odds,
                bookmakerId: isCons ? null : Number(refId),
                bm: bmName,
              }),
            })
          : await fetch(
              `/api/icehockey/similar?id=${encodeURIComponent(selectedId)}` +
                (isCons ? "" : `&bookmakerId=${encodeURIComponent(refId)}&bm=${encodeURIComponent(bmName)}`),
              { cache: "no-store" },
            );
        const j = await res.json();
        if (selRef.current !== selectedId) return;
        if (!res.ok) {
          throw new Error(typeof j?.message === "string" ? j.message : j?.error || `HTTP ${res.status}`);
        }
        const list = Array.isArray(j) ? j : Array.isArray(j?.matches) ? j.matches : null;
        if (!list) throw new Error(j?.message || "Unexpected response");
        setSimResults((prev) => ({ ...prev, [refId]: { status: "done", rows: list as Similar[] } }));
      } catch (e) {
        if (selRef.current !== selectedId) return;
        setSimResults((prev) => ({
          ...prev,
          [refId]: { status: "error", message: e instanceof Error ? e.message : String(e) },
        }));
      }
    },
    [selectedId, fixtures],
  );

  useEffect(() => {
    if (!selectedId || !hasOdds || !activeRefs.length) return;
    for (const id of activeRefs) {
      const key = `${selectedId}:${id}`;
      if (startedRef.current.has(key)) continue;
      startedRef.current.add(key);
      void runSimilar(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, hasOdds, activeRefs.join(",")]);

  const scOf = (r: Similar) => hockeyScores({ hs: r.hs, as: r.as, rh: r.rh, ra: r.ra, hp: r.hp, ap: r.ap, rt: r.rt });

  /** 60 dk sonuç dağılımı, ortalama gol, OT/SO sayısı, ana çizgi O/U ve AH */
  const statsFor = (rows: Similar[]) => {
    let h = 0, d = 0, a = 0, n = 0, goals = 0, ot = 0, so = 0, over = 0, under = 0, ahHome = 0, ahAway = 0;
    for (const r of rows) {
      const sc = scOf(r);
      if (!sc.reg) continue;
      n++;
      const res = resOf(sc.reg);
      if (res === "Home") h++;
      else if (res === "Away") a++;
      else d++;
      if (sc.rt === "OT") ot++;
      if (sc.rt === "SO") so++;
      const total = sc.reg[0] + sc.reg[1];
      goals += total;
      const ouLine = r.snap?.ou.line ?? null;
      if (ouLine != null) {
        if (total > ouLine) over++;
        else if (total < ouLine) under++;
      }
      const ahLine = r.snap?.ah.line ?? null;
      if (ahLine != null) {
        const adj = sc.reg[0] + ahLine - sc.reg[1];
        if (adj > 0) ahHome++;
        else if (adj < 0) ahAway++;
      }
    }
    return n ? { h, d, a, n, avg: goals / n, ot, so, over, under, ahHome, ahAway } : null;
  };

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
            match on that BM&apos;s own 60-min 1X2 / total profile instead; each selection gets its own section below.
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
                title={b.noData ? "This bookmaker has no 60-min 1X2 odds for this match" : undefined}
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
        {!loading && !error && !fixtures.length && <p className={styles.msg}>No ice hockey matches for this day.</p>}
        {!selectedId && fixtures.length > 0 && (
          <p className={styles.msg}>Select a match to list the most similar matches from the archive.</p>
        )}
        {selectedId && !hasOdds && (
          <p className={styles.msg}>
            This match has no bookmaker odds yet. Similarity needs odds (or an archive vector).
          </p>
        )}
        {selectedId && hasOdds && activeRefs.length === 0 && (
          <p className={saStyles.empty}>Pick at least one reference above.</p>
        )}

        {activeRefs.map((refId) => {
          const isCons = refId === CONSENSUS;
          const bmNum = isCons ? defaultBookmaker(fixtureOdds) : Number(refId);
          const label = isCons ? "Consensus" : availableBms.find((b) => b.id === refId)?.name || `BM ${refId}`;
          const shownBm =
            bmNum != null ? ((selectedFixture?.bookmakers ?? {}) as Record<string, string>)[String(bmNum)] : undefined;
          const sim = simResults[refId] ?? { status: "idle" as const };
          const stats = sim.status === "done" ? statsFor(sim.rows) : null;
          const first = sim.status === "done" ? sim.rows[0] : undefined;

          const fxRows: TRow[] = selectedFixture
            ? [
                {
                  key: selectedFixture.match_id,
                  src: "fixture",
                  date: dayKeyInTz(selectedFixture.kickoff_at) || date || "—",
                  time: clockInTz(selectedFixture.kickoff_at) || "—",
                  league: selectedFixture.league || "—",
                  home: selectedFixture.home_name || "—",
                  away: selectedFixture.away_name || "—",
                  sc: hockeyScores({
                    hs: selectedFixture.home_score,
                    as: selectedFixture.away_score,
                    rh: selectedFixture.home_reg_score,
                    ra: selectedFixture.away_reg_score,
                    hp: selectedFixture.home_periods,
                    ap: selectedFixture.away_periods,
                    rt: selectedFixture.result_type,
                  }),
                  snap: marketSnapshot(fixtureOdds, bmNum) ?? emptySnapshot(bmNum),
                },
              ]
            : [];

          const simRows: TRow[] =
            sim.status === "done"
              ? sim.rows.map((r) => {
                  const sc = scOf(r);
                  return {
                    key: r.id,
                    src: "archive" as const,
                    date: r.date || fmtDate(r.ts),
                    time: r.time || fmtTime(r.ts),
                    league: `${r.league ? leagueLabel(r.league) : ""} ${r.season}`.trim(),
                    home: r.home,
                    away: r.away,
                    sc,
                    snap: r.snap ?? emptySnapshot(null),
                    title: r.hp && r.ap ? `Period goals: ${r.hp} / ${r.ap}${sc.rt ? ` · ${sc.rt}` : ""}` : undefined,
                    bm: r.bmUsed,
                    dist: r.distance,
                  };
                })
              : [];

          return (
            <section key={refId} className={saStyles.card}>
              <h3>{label} — similar matches</h3>
              {first?.tol != null ? (
                <p className={filterStyles.hint}>
                  1X2 tolerance: home ±{Math.round((first.tol as number) * 100)} pts · draw ±
                  {(Math.max(0.015, (first.tol as number) / 2) * 100).toFixed(1).replace(/\.0$/, "")} pts
                  {first.ouLineTol != null
                    ? ` · O/U line: ±${first.ouLineTol}${first.ouLineTol <= 0 ? " (same line)" : " (same line first)"}`
                    : ""}
                </p>
              ) : null}

              {selectedFixture ? (
                <div className={saStyles.bmOpenedOdds}>
                  <p className={saStyles.cardLead}>
                    {isCons ? `Odds shown from ${shownBm ?? "—"} (most complete BM)` : `${label} — odds for this match`}
                  </p>
                  <HockeyTable rows={fxRows} archive={false} />
                </div>
              ) : null}

              <p className={saStyles.cardLead}>
                Neighbours ranked on the 60-min 1X2 closing probabilities (home / draw) and the full-time goal line
                (bookmaker {isCons ? "median" : "profile"}). All markets are listed: 60-min 1X2, moneyline (OT/SO
                included), handicaps, totals, 1st-period, double chance, DNB, BTTS, odd/even, European handicap and
                correct score.
              </p>

              {sim.status === "idle" || sim.status === "loading" ? <p className={styles.msg}>Loading archive…</p> : null}

              {sim.status === "error" ? (
                <>
                  <p className={`${styles.msg} ${styles.err}`}>{sim.message}</p>
                  <button type="button" className={saStyles.secondaryButton} onClick={() => void runSimilar(refId)}>
                    Retry
                  </button>
                </>
              ) : null}

              {sim.status === "done" ? (
                <>
                  {stats && (
                    <div className={styles.summary}>
                      <span>
                        Home {stats.h} · Draw {stats.d} · Away {stats.a} after 60 min ({stats.n} matches)
                      </span>
                      <span>Avg goals (60 min): {stats.avg.toFixed(2)}</span>
                      <span>
                        OT {stats.ot} · SO {stats.so}
                      </span>
                      <span>
                        Over {stats.over} · Under {stats.under}
                      </span>
                      <span>
                        AH Home {stats.ahHome} · Away {stats.ahAway}
                      </span>
                    </div>
                  )}
                  {simRows.length ? (
                    <HockeyTable rows={simRows} archive />
                  ) : (
                    <p className={saStyles.empty}>No matches under the similarity threshold.</p>
                  )}
                  <button type="button" className={saStyles.secondaryButton} onClick={() => void runSimilar(refId)}>
                    Recompute
                  </button>
                </>
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
