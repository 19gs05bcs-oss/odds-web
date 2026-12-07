/**
 * Buz hokeyi oran yardımcıları — SAF modül (server-only / s3 importu YOK).
 * Hem sunucu (icehockey.ts) hem istemci (IceHockeyPanel.tsx) kullanır.
 *
 * Satır formatı (fixtureih.odds ve R2 sezon dosyaları aynı):
 *   [bookmakerId, bettingType, bettingScope, side, opening, current, active]
 *
 * Scope'lar:
 *   FULL_TIME           = 60 dk (normal süre)
 *   FULL_TIME_OVER_TIME = uzatma + penaltılar dahil
 *   FIRST_PERIOD        = 1. periyot
 *
 * Marketler:
 *   HOME_DRAW_AWAY      H | D | A
 *   HOME_AWAY           H | A                     (FT_OT = moneyline, uzatma dahil)
 *   ASIAN_HANDICAP      H:-1.5 | A:1.5
 *   OVER_UNDER          OVER:5.5 | UNDER:5.5
 *   BOTH_TEAMS_TO_SCORE btts:YES | btts:NO
 *   DOUBLE_CHANCE       DC:1X | DC:12 | DC:X2
 *   DRAW_NO_BET         H | A
 *   EUROPEAN_HANDICAP   H:-1.0 | D:-1.0 | A:1.0
 *   CORRECT_SCORE       score:2:3
 *   ODD_OR_EVEN         sel:ODD | sel:EVEN
 *   TO_QUALIFY          H | A
 *
 * FEATURE_COLS ve hesap kuralları build_features_icehockey.py (meta.json.scope_rule) ile BİREBİR aynı:
 *   x12_ft_h / x12_ft_d : HOME_DRAW_AWAY FULL_TIME KAPANIŞ, yalnız active satırlar, bookmaker bazında
 *                         vig'siz olasılık, bookmaker medyanı.
 *   ou_ft_line / ou_ft_p: OVER_UNDER FULL_TIME KAPANIŞ, yalnız active satırlar; her bookmaker'ın p_over'i
 *                         0.5'e en yakın çizgisi; çizgilerin modu (eşitlikte medyana yakın, o da eşitse ilk görülen);
 *                         o çizgiyi veren tüm bookmaker'ların p_over medyanı.
 *   vektör = ((x - mean) / std) * weight ; eksik -> 0
 */

export type CompactOddsRow = [
  bookmakerId: number,
  bettingType: string,
  bettingScope: string,
  side: string,
  opening: number | string | null,
  current: number | string | null,
  active?: boolean,
];

export const FEATURE_COLS = ["x12_ft_h", "x12_ft_d", "ou_ft_line", "ou_ft_p"] as const;

export const DEFAULT_WEIGHTS: Record<string, number> = {
  x12_ft_h: Math.SQRT1_2,
  x12_ft_d: Math.SQRT1_2,
  ou_ft_line: Math.SQRT1_2,
  ou_ft_p: Math.SQRT1_2,
};

export type Norm = Record<string, [number, number]>;
/** kolon adı -> ham değer; eksik = null */
export type RawProfile = Record<string, number | null>;

const up = (x: unknown) => String(x ?? "").toUpperCase();

/** Python fl(): >1.0 geçerli oran, aksi halde null */
const odd = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 1 ? n : null;
};

export function median(xs: (number | null | undefined)[]): number | null {
  const a = xs.filter((x): x is number => x != null && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** active alanı yoksa (eski satır) aktif say; yalnız açıkça false olanı ele */
const isActive = (r: CompactOddsRow) => r[6] !== false;

/* ------------------------------------------------------------------ profil */

/**
 * Ham oran satırlarından özellik profili. bookmakerId verilirse yalnızca o bookmaker (BM profili).
 * Sıra önemli: Map ekleme sırası = satırların geliş sırası (Python dict sırası ile aynı eşitlik kırma).
 */
export function profileFromOdds(
  odds: CompactOddsRow[] | null | undefined,
  bookmakerId?: number | null,
): RawProfile {
  const f: RawProfile = {};
  for (const c of FEATURE_COLS) f[c] = null;
  if (!Array.isArray(odds) || !odds.length) return f;

  // 1X2 FT kapanış: bm -> {H,D,A}
  const x12 = new Map<number, Map<string, number>>();
  // OU FT kapanış: bm -> line -> {OVER,UNDER}
  const ou = new Map<number, Map<number, Map<string, number>>>();

  for (const r of odds) {
    const bid = Number(r[0]);
    if (bookmakerId != null && bid !== bookmakerId) continue;
    if (!isActive(r)) continue;
    if (up(r[2]) !== "FULL_TIME") continue;
    const c = odd(r[5]);
    if (c == null) continue;
    const t = up(r[1]);
    if (t === "HOME_DRAW_AWAY") {
      let d = x12.get(bid);
      if (!d) x12.set(bid, (d = new Map()));
      d.set(up(r[3]), c);
    } else if (t === "OVER_UNDER") {
      const side = String(r[3] ?? "");
      const i = side.indexOf(":");
      if (i < 0) continue;
      const k = side.slice(0, i).toUpperCase();
      if (k !== "OVER" && k !== "UNDER") continue;
      const line = Number(side.slice(i + 1));
      if (!Number.isFinite(line)) continue;
      let L = ou.get(bid);
      if (!L) ou.set(bid, (L = new Map()));
      let d = L.get(line);
      if (!d) L.set(line, (d = new Map()));
      d.set(k, c);
    }
  }

  const ph: number[] = [];
  const pd: number[] = [];
  for (const d of x12.values()) {
    const h = d.get("H");
    const x = d.get("D");
    const a = d.get("A");
    if (h == null || x == null || a == null) continue;
    const s = 1 / h + 1 / x + 1 / a;
    ph.push(1 / h / s);
    pd.push(1 / x / s);
  }
  f.x12_ft_h = median(ph);
  f.x12_ft_d = median(pd);

  // OU: bookmaker başına p_over'i 0.5'e en yakın çizgi (eşitlikte ilk görülen)
  const perBm = new Map<number, Map<number, number>>(); // bm -> line -> p_over
  const best: number[] = [];
  for (const [bid, L] of ou) {
    const pl = new Map<number, number>();
    for (const [line, d] of L) {
      const o = d.get("OVER");
      const u = d.get("UNDER");
      if (o == null || u == null) continue;
      pl.set(line, 1 / o / (1 / o + 1 / u));
    }
    if (!pl.size) continue;
    perBm.set(bid, pl);
    let bl: number | null = null;
    let bd = Infinity;
    for (const [line, p] of pl) {
      const dev = Math.abs(p - 0.5);
      if (dev < bd) {
        bd = dev;
        bl = line;
      }
    }
    if (bl != null) best.push(bl);
  }
  if (best.length) {
    const cnt = new Map<number, number>();
    for (const l of best) cnt.set(l, (cnt.get(l) ?? 0) + 1);
    const top = Math.max(...cnt.values());
    const cands = [...cnt].filter(([, c]) => c === top).map(([l]) => l);
    const med = median(best) as number;
    let mode = cands[0];
    let md = Math.abs(mode - med);
    for (const l of cands) {
      const d = Math.abs(l - med);
      if (d < md) {
        md = d;
        mode = l;
      }
    }
    f.ou_ft_line = mode;
    f.ou_ft_p = median([...perBm.values()].map((pl) => pl.get(mode) ?? null));
  }
  return f;
}

/** Profil -> ağırlıklı z vektörü. Eksik = 0 (features.bin ile aynı kural). */
export function zVector(
  p: RawProfile,
  cols: readonly string[],
  norm: Norm,
  weights: ArrayLike<number>,
): Float32Array {
  const out = new Float32Array(cols.length);
  cols.forEach((c, i) => {
    const v = p[c];
    const n = norm[c];
    out[i] = v == null || !n || !(n[1] > 1e-9) ? 0 : ((v - n[0]) / n[1]) * (weights[i] ?? 1);
  });
  return out;
}

/** Ağırlıklı z -> ham değer (weight 0 ise null) */
export function denorm(z: number, col: string, norm: Norm, weight = 1): number | null {
  const n = norm[col];
  if (!Number.isFinite(z) || !n || !(weight > 0)) return null;
  return (z / weight) * n[1] + n[0];
}

export function euclid(q: ArrayLike<number>, v: ArrayLike<number>, vOff = 0): number {
  let d = 0;
  for (let c = 0; c < q.length; c++) {
    const t = q[c] - v[vOff + c];
    d += t * t;
  }
  return Math.sqrt(d);
}

/* ---------------------------------------------------- tablo / fikstür */

export type Px = number | null;
export type Quote = { o: Px; c: Px };

/** Çizgili market (AH: h=ev/a=deplasman, OU: h=over/a=under); açılış + kapanış */
export type LineQuote = {
  line: number | null;
  h_o: Px;
  h_c: Px;
  a_o: Px;
  a_c: Px;
};

export type EhQuote = { line: number | null; h: Px; d: Px; a: Px };

/** Tabloya eklenen ek marketler (tek bookmaker, tek fiyat = kapanış ?? açılış). */
export type ExtraMarkets = {
  /** 1. periyot 1X2 / moneyline */
  p1x12: { h: Px; d: Px; a: Px };
  p1ml: { h: Px; a: Px };
  /** uzatma dahil AH / OU, 1. periyot AH / OU */
  ahOt: LineQuote;
  ouOt: LineQuote;
  ahP1: LineQuote;
  ouP1: LineQuote;
  dc: { x1: Px; x12: Px; x2: Px };
  dcP1: { x1: Px; x12: Px; x2: Px };
  dnb: { h: Px; a: Px };
  dnbP1: { h: Px; a: Px };
  btts: { y: Px; n: Px };
  bttsOt: { y: Px; n: Px };
  bttsP1: { y: Px; n: Px };
  oe: { o: Px; e: Px };
  oeOt: { o: Px; e: Px };
  oeP1: { o: Px; e: Px };
  ehc: EhQuote;
  ehcOt: EhQuote;
  tq: { h: Px; a: Px };
  /** doğru skor "2:3" (ev:dep) -> fiyat */
  cs: Record<string, Px>;
  csP1: Record<string, Px>;
  csOt: Record<string, Px>;
};

export type MarketSnapshot = {
  bmId: number | null;
  /** 60 dk 1X2 */
  x12: { ho: Px; hc: Px; xo: Px; xc: Px; ao: Px; ac: Px };
  /** moneyline (uzatma + penaltı dahil) */
  ml: { ho: Px; hc: Px; ao: Px; ac: Px };
  /** 60 dk Asian handikap (ev perspektifi, p≈0.5 çizgi) */
  ah: LineQuote;
  /** 60 dk toplam gol (p≈0.5 çizgi) */
  ou: LineQuote;
  x: ExtraMarkets;
};

const closeOf = (r: CompactOddsRow) => odd(r[5]) ?? odd(r[4]);
const openOf = (r: CompactOddsRow) => odd(r[4]) ?? odd(r[5]);
const norm2 = (a: number, b: number) => 1 / a / (1 / a + 1 / b);

const emptyLine = (): LineQuote => ({ line: null, h_o: null, h_c: null, a_o: null, a_c: null });
const emptyEh = (): EhQuote => ({ line: null, h: null, d: null, a: null });

export const emptyExtra = (): ExtraMarkets => ({
  p1x12: { h: null, d: null, a: null },
  p1ml: { h: null, a: null },
  ahOt: emptyLine(),
  ouOt: emptyLine(),
  ahP1: emptyLine(),
  ouP1: emptyLine(),
  dc: { x1: null, x12: null, x2: null },
  dcP1: { x1: null, x12: null, x2: null },
  dnb: { h: null, a: null },
  dnbP1: { h: null, a: null },
  btts: { y: null, n: null },
  bttsOt: { y: null, n: null },
  bttsP1: { y: null, n: null },
  oe: { o: null, e: null },
  oeOt: { o: null, e: null },
  oeP1: { o: null, e: null },
  ehc: emptyEh(),
  ehcOt: emptyEh(),
  tq: { h: null, a: null },
  cs: {},
  csP1: {},
  csOt: {},
});

export const emptySnapshot = (bmId: number | null = null): MarketSnapshot => ({
  bmId,
  x12: { ho: null, hc: null, xo: null, xc: null, ao: null, ac: null },
  ml: { ho: null, hc: null, ao: null, ac: null },
  ah: emptyLine(),
  ou: emptyLine(),
  x: emptyExtra(),
});

type RowIdx = Map<string, CompactOddsRow[]>;

function indexRows(rows: CompactOddsRow[]): RowIdx {
  const m: RowIdx = new Map();
  for (const r of rows) {
    const k = `${up(r[1])}|${up(r[2])}`;
    let a = m.get(k);
    if (!a) m.set(k, (a = []));
    a.push(r);
  }
  return m;
}

/** side -> satır (aynı side birden fazlaysa sonuncusu) */
function bySide(rows: CompactOddsRow[] | undefined): Map<string, CompactOddsRow> {
  const m = new Map<string, CompactOddsRow>();
  for (const r of rows ?? []) m.set(up(r[3]), r);
  return m;
}

const px = (r: CompactOddsRow | undefined): Px => (r ? closeOf(r) : null);

type LinePair = { h: CompactOddsRow | null; a: CompactOddsRow | null };

function pairProb(p: LinePair): number | null {
  if (!p.h || !p.a) return null;
  const a = closeOf(p.h);
  const b = closeOf(p.a);
  return a == null || b == null ? null : norm2(a, b);
}

function lineMap(rows: CompactOddsRow[] | undefined, type: "ASIAN_HANDICAP" | "OVER_UNDER"): Map<number, LinePair> {
  const out = new Map<number, LinePair>();
  for (const r of rows ?? []) {
    const side = String(r[3] ?? "");
    const i = side.indexOf(":");
    if (i < 0) continue;
    const K = side.slice(0, i).toUpperCase();
    const v = Number(side.slice(i + 1));
    if (!Number.isFinite(v)) continue;
    let line: number;
    let first: boolean;
    if (type === "ASIAN_HANDICAP") {
      if (K !== "H" && K !== "A") continue;
      if (Math.abs(v) > 40) continue;
      line = K === "H" ? v : -v; // ev perspektifi
      first = K === "H";
    } else {
      if (K !== "OVER" && K !== "UNDER") continue;
      line = v;
      first = K === "OVER";
    }
    let p = out.get(line);
    if (!p) out.set(line, (p = { h: null, a: null }));
    if (first) p.h = r;
    else p.a = r;
  }
  return out;
}

function lineQuote(rows: CompactOddsRow[] | undefined, type: "ASIAN_HANDICAP" | "OVER_UNDER"): LineQuote {
  let best: { line: number; pair: LinePair; dev: number } | null = null;
  for (const [line, pair] of lineMap(rows, type)) {
    const p = pairProb(pair);
    if (p == null) continue;
    const dev = Math.abs(p - 0.5);
    if (!best || dev < best.dev - 1e-9 || (Math.abs(dev - best.dev) <= 1e-9 && line < best.line)) {
      best = { line, pair, dev };
    }
  }
  if (!best) return emptyLine();
  return {
    line: best.line,
    h_o: best.pair.h ? openOf(best.pair.h) : null,
    h_c: best.pair.h ? closeOf(best.pair.h) : null,
    a_o: best.pair.a ? openOf(best.pair.a) : null,
    a_c: best.pair.a ? closeOf(best.pair.a) : null,
  };
}

/** Avrupa handikapı: ev perspektifli çizgi -> {H,D,A}; en dengeli (|pH-pA| min) çizgi. */
function ehQuote(rows: CompactOddsRow[] | undefined): EhQuote {
  const lines = new Map<number, { h?: number; d?: number; a?: number }>();
  for (const r of rows ?? []) {
    const side = String(r[3] ?? "");
    const i = side.indexOf(":");
    if (i < 0) continue;
    const K = side.slice(0, i).toUpperCase();
    const v = Number(side.slice(i + 1));
    const c = closeOf(r);
    if (!Number.isFinite(v) || c == null) continue;
    const hl = K === "A" ? -v : v; // ev perspektifi
    let e = lines.get(hl);
    if (!e) lines.set(hl, (e = {}));
    if (K === "H") e.h = c;
    else if (K === "D") e.d = c;
    else if (K === "A") e.a = c;
  }
  let best: { line: number; e: { h: number; d: number; a: number }; dev: number } | null = null;
  for (const [line, e] of lines) {
    if (e.h == null || e.d == null || e.a == null) continue;
    const s = 1 / e.h + 1 / e.d + 1 / e.a;
    const dev = Math.abs(1 / e.h / s - 1 / e.a / s);
    if (!best || dev < best.dev - 1e-9 || (Math.abs(dev - best.dev) <= 1e-9 && Math.abs(line) < Math.abs(best.line))) {
      best = { line, e: e as { h: number; d: number; a: number }, dev };
    }
  }
  return best ? { line: best.line, h: best.e.h, d: best.e.d, a: best.e.a } : emptyEh();
}

function csMap(rows: CompactOddsRow[] | undefined): Record<string, Px> {
  const out: Record<string, Px> = {};
  for (const r of rows ?? []) {
    const m = /^SCORE:(\d+):(\d+)$/.exec(up(r[3]));
    if (m) out[`${m[1]}:${m[2]}`] = closeOf(r);
  }
  return out;
}

/** Tek bookmaker satırlarından tüm marketlerin özeti. */
export function marketSnapshot(
  odds: CompactOddsRow[] | null | undefined,
  bookmakerId: number | null,
): MarketSnapshot {
  const out = emptySnapshot(bookmakerId);
  if (!Array.isArray(odds) || !odds.length || bookmakerId == null) return out;
  const rows = odds.filter((r) => Number(r[0]) === bookmakerId);
  if (!rows.length) return out;
  const ix = indexRows(rows);
  const g = (type: string, scope: string) => ix.get(`${type}|${scope}`);
  const FT = "FULL_TIME";
  const OT = "FULL_TIME_OVER_TIME";
  const P1 = "FIRST_PERIOD";

  // 60 dk 1X2 (açılış + kapanış)
  const x = bySide(g("HOME_DRAW_AWAY", FT));
  const q = (r: CompactOddsRow | undefined): Quote => ({ o: r ? openOf(r) : null, c: r ? closeOf(r) : null });
  out.x12 = {
    ho: q(x.get("H")).o,
    hc: q(x.get("H")).c,
    xo: q(x.get("D")).o,
    xc: q(x.get("D")).c,
    ao: q(x.get("A")).o,
    ac: q(x.get("A")).c,
  };
  const m = bySide(g("HOME_AWAY", OT));
  out.ml = { ho: q(m.get("H")).o, hc: q(m.get("H")).c, ao: q(m.get("A")).o, ac: q(m.get("A")).c };
  out.ah = lineQuote(g("ASIAN_HANDICAP", FT), "ASIAN_HANDICAP");
  out.ou = lineQuote(g("OVER_UNDER", FT), "OVER_UNDER");

  const e = out.x;
  const p1 = bySide(g("HOME_DRAW_AWAY", P1));
  e.p1x12 = { h: px(p1.get("H")), d: px(p1.get("D")), a: px(p1.get("A")) };
  const p1m = bySide(g("HOME_AWAY", P1));
  e.p1ml = { h: px(p1m.get("H")), a: px(p1m.get("A")) };
  e.ahOt = lineQuote(g("ASIAN_HANDICAP", OT), "ASIAN_HANDICAP");
  e.ouOt = lineQuote(g("OVER_UNDER", OT), "OVER_UNDER");
  e.ahP1 = lineQuote(g("ASIAN_HANDICAP", P1), "ASIAN_HANDICAP");
  e.ouP1 = lineQuote(g("OVER_UNDER", P1), "OVER_UNDER");

  const dc = (s: string) => {
    const d = bySide(g("DOUBLE_CHANCE", s));
    return { x1: px(d.get("DC:1X")), x12: px(d.get("DC:12")), x2: px(d.get("DC:X2")) };
  };
  e.dc = dc(FT);
  e.dcP1 = dc(P1);
  const dnb = (s: string) => {
    const d = bySide(g("DRAW_NO_BET", s));
    return { h: px(d.get("H")), a: px(d.get("A")) };
  };
  e.dnb = dnb(FT);
  e.dnbP1 = dnb(P1);
  const bt = (s: string) => {
    const d = bySide(g("BOTH_TEAMS_TO_SCORE", s));
    return { y: px(d.get("BTTS:YES")), n: px(d.get("BTTS:NO")) };
  };
  e.btts = bt(FT);
  e.bttsOt = bt(OT);
  e.bttsP1 = bt(P1);
  const oe = (s: string) => {
    const d = bySide(g("ODD_OR_EVEN", s));
    return { o: px(d.get("SEL:ODD")), e: px(d.get("SEL:EVEN")) };
  };
  e.oe = oe(FT);
  e.oeOt = oe(OT);
  e.oeP1 = oe(P1);
  e.ehc = ehQuote(g("EUROPEAN_HANDICAP", FT));
  e.ehcOt = ehQuote(g("EUROPEAN_HANDICAP", OT));
  const tq = bySide(g("TO_QUALIFY", OT));
  e.tq = { h: px(tq.get("H")), a: px(tq.get("A")) };
  e.cs = csMap(g("CORRECT_SCORE", FT));
  e.csP1 = csMap(g("CORRECT_SCORE", P1));
  e.csOt = csMap(g("CORRECT_SCORE", OT));
  return out;
}

/** Bu bookmaker 60 dk 1X2 kapanış oranı veriyor mu? Benzerlik için asgari koşul. */
export function bmHasCore(odds: CompactOddsRow[] | null | undefined, bm: number): boolean {
  return profileFromOdds(odds, bm).x12_ft_h != null;
}

/**
 * Tabloda gösterilecek varsayılan bookmaker: en çok farklı (market, scope) grubunu kapsayan,
 * eşitlikte en çok satırı olan; 60 dk 1X2 kapanışı olanlar tercih edilir.
 */
export function defaultBookmaker(odds: CompactOddsRow[] | null | undefined): number | null {
  if (!Array.isArray(odds) || !odds.length) return null;
  const rows = new Map<number, number>();
  const groups = new Map<number, Set<string>>();
  for (const r of odds) {
    const bm = Number(r[0]);
    rows.set(bm, (rows.get(bm) ?? 0) + 1);
    let g = groups.get(bm);
    if (!g) groups.set(bm, (g = new Set()));
    g.add(`${up(r[1])}|${up(r[2])}`);
  }
  const ranked = [...rows.entries()]
    .map(([bm, n]) => ({ bm, score: (groups.get(bm)?.size ?? 0) * 100000 + n }))
    .sort((a, b) => b.score - a.score);
  const core = ranked.find((x) => bmHasCore(odds, x.bm));
  return (core ?? ranked[0])?.bm ?? null;
}

/* ------------------------------------------------------------- skorlar */

export type Pair = [number, number];

const toNum = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** "2,0,1" -> [2,0,1] (geçersiz parça varsa null) */
export function parsePeriods(s: unknown): number[] | null {
  const parts = String(s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");
  if (!parts.length) return null;
  const n = parts.map(Number);
  return n.some((x) => !Number.isFinite(x)) ? null : n;
}

export type HockeyScores = {
  /** 60 dk skoru */
  reg: Pair | null;
  /** nihai skor (uzatma + penaltı dahil; penaltı kazananına +1 yazılır) */
  fin: Pair | null;
  /** gol bazlı uzatma dahil skor (penaltı atışı hariç) */
  gOt: Pair | null;
  /** 1. periyot */
  p1: Pair | null;
  /** periyot golleri */
  periods: { h: number[]; a: number[] } | null;
  /** uzatma golleri / penaltı farkı (yalnız ilgili bitiş türünde) */
  ot: Pair | null;
  so: Pair | null;
  rt: "REG" | "OT" | "SO" | null;
};

/**
 * Skor bağlamı. Hem fixtureih satırından (home_score, home_reg_score, home_periods, result_type)
 * hem arşiv meta'sından (hs, rh, hp, rt) kurulur.
 */
export function hockeyScores(i: {
  hs: unknown;
  as: unknown;
  rh?: unknown;
  ra?: unknown;
  hp?: unknown;
  ap?: unknown;
  rt?: unknown;
}): HockeyScores {
  const hs = toNum(i.hs);
  const as_ = toNum(i.as);
  const fin: Pair | null = hs != null && as_ != null ? [hs, as_] : null;
  const rtRaw = up(i.rt);
  let rt: HockeyScores["rt"] = rtRaw === "REG" || rtRaw === "OT" || rtRaw === "SO" ? rtRaw : null;

  const hp = parsePeriods(i.hp);
  const ap = parsePeriods(i.ap);
  const periods = hp && ap && hp.length === ap.length ? { h: hp, a: ap } : null;

  let rh = toNum(i.rh);
  let ra = toNum(i.ra);
  if ((rh == null || ra == null) && periods) {
    // periyot golleri 3 periyot ise 60 dk; 4+ parça varsa ilk üçü
    rh = periods.h.slice(0, 3).reduce((x, y) => x + y, 0);
    ra = periods.a.slice(0, 3).reduce((x, y) => x + y, 0);
  }
  if ((rh == null || ra == null) && fin && rt === "REG") {
    rh = fin[0];
    ra = fin[1];
  }
  const reg: Pair | null = rh != null && ra != null ? [rh, ra] : null;
  if (!rt && reg && fin) rt = reg[0] === fin[0] && reg[1] === fin[1] ? "REG" : "OT";

  const gOt: Pair | null = rt === "SO" ? reg : fin;
  const diff: Pair | null = reg && fin ? [fin[0] - reg[0], fin[1] - reg[1]] : null;
  return {
    reg,
    fin,
    gOt,
    p1: periods ? [periods.h[0], periods.a[0]] : null,
    periods,
    ot: rt === "OT" ? diff : null,
    so: rt === "SO" ? diff : null,
    rt,
  };
}

/* ------------------------------------------------------------- lig adı */

const LEAGUE_ACRONYMS = new Set(["nhl", "ahl", "khl", "shl", "del", "ohl", "whl", "qmjhl", "echl", "nla", "mhl", "vhl", "iihf"]);

/** "usa/nhl" -> "USA: NHL", "austria/ice-hockey-league" -> "Austria: Ice Hockey League" */
export function leagueLabel(slug: string): string {
  const [country, ...rest] = String(slug || "").split("/");
  const words = (s: string) =>
    s
      .split(/[-_\s]+/)
      .filter(Boolean)
      .map((w) => (LEAGUE_ACRONYMS.has(w.toLowerCase()) || w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
      .join(" ");
  const c = country.toLowerCase() === "usa" ? "USA" : words(country);
  const l = words(rest.join(" "));
  return l ? `${c}: ${l}` : c;
}
