import "server-only";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { gunzipSync } from "zlib";
import { sql } from "@/lib/db";
import {
  DEFAULT_WEIGHTS,
  FEATURE_COLS,
  bmHasCore,
  defaultBookmaker,
  euclid,
  marketSnapshot,
  profileFromOdds,
  zVector,
  type CompactOddsRow,
  type MarketSnapshot,
  type Norm,
  type RawProfile,
} from "@/lib/icehockeyOdds";

export type { CompactOddsRow } from "@/lib/icehockeyOdds";

const BUCKET = "icehockey-odds";

/* ------------------------------------------------------------------ R2 */

let _s3: S3Client | null = null;
function s3(): S3Client {
  if (_s3) return _s3;
  const need = (n: string) => {
    const v = process.env[n];
    if (!v) throw new Error(`Missing R2 env var: ${n}. R2_ACCOUNT_ID, R2_KEY and R2_SECRET must be set.`);
    return v;
  };
  _s3 = new S3Client({
    region: "auto",
    endpoint: `https://${need("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: need("R2_KEY"), secretAccessKey: need("R2_SECRET") },
  });
  return _s3;
}

async function get(key: string): Promise<Buffer> {
  try {
    const out = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    if (!out.Body) throw new Error("empty body");
    return Buffer.from(await out.Body.transformToByteArray());
  } catch (e: any) {
    throw new Error(`R2 read error [${BUCKET}/${key}] ${e?.name || e?.Code || ""}: ${e?.message || e}`);
  }
}

/* ------------------------------------------------------------- tipler */

export type IceHockeyMeta = {
  id: string;
  season: string;
  league: string;
  file: string;
  ts: number;
  home: string;
  away: string;
  /** nihai skor (uzatma + penaltı dahil) */
  hs: number | null;
  as: number | null;
  /** 60 dk skoru */
  rh?: number | null;
  ra?: number | null;
  /** periyot golleri "1,0,0" (build_features_icehockey.py yazar) */
  hp?: string;
  ap?: string;
  /** REG | OT | SO */
  rt?: string | null;
};

export type IceHockeyTableRow = Omit<IceHockeyMeta, "file"> & {
  file?: string;
  src: "archive";
  date: string;
  time: string;
  /** tüm marketlerin tek bookmaker özeti */
  snap: MarketSnapshot;
  bmUsed?: string;
  distance?: number;
  /** kullanılan 1X2 olasılık toleransı (mutlak, ör. 0.04) */
  tol?: number | null;
  /** O/U barajı toleransı (gol) */
  ouLineTol?: number | null;
  probDiff?: number | null;
};

type Store = {
  matches: (IceHockeyMeta & { f?: (number | null)[] })[];
  dim: number;
  cols: string[];
  weights: Float32Array;
  norm: Norm;
  vec: Float32Array;
  index: Map<string, number>;
  haystack: string[];
};

const fold = (s: string) =>
  s
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

/* ------------------------------------------------------- meta + features */

let cache: Promise<Store> | null = null;
const load = () =>
  (cache ??= (async () => {
    const [m, b] = await Promise.all([get("meta.json"), get("features.bin")]);
    let meta: any;
    try {
      meta = JSON.parse(m.toString("utf8"));
    } catch (e: any) {
      throw new Error(`meta.json JSON.parse failed: ${e?.message || e}`);
    }
    const matches = meta.matches as Store["matches"];
    if (!Array.isArray(matches) || !matches.length) throw new Error("meta.json has no matches (missing or empty).");

    const dim = Number(meta.dim ?? FEATURE_COLS.length);
    if (b.byteLength !== matches.length * dim * 4) {
      throw new Error(
        `features.bin size mismatch: got=${b.byteLength} expected=${matches.length * dim * 4} (matches=${matches.length} dim=${dim})`,
      );
    }
    // Buffer byteOffset'i hizalı olmayabilir → kopyalayarak oku
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    // features.bin = ((x - mean) / std) * weight, eksik = 0 (meta.scope_rule) → olduğu gibi kullanılır
    const vec = new Float32Array(ab);

    const cols: string[] = Array.isArray(meta.cols) ? meta.cols.map(String) : [...FEATURE_COLS];
    if (cols.length !== dim) throw new Error(`meta.cols length ${cols.length} != dim ${dim}`);
    const norm = meta.norm as Norm | undefined;
    if (!norm || !cols.every((c) => Array.isArray(norm[c]))) throw new Error("meta.norm is missing or incomplete.");

    const w = Array.isArray(meta.weights) ? meta.weights.map(Number) : cols.map((c) => DEFAULT_WEIGHTS[c] ?? 1);
    const weights = new Float32Array(dim);
    for (let c = 0; c < dim; c++) weights[c] = Number.isFinite(w[c]) ? w[c] : 1;

    const index = new Map<string, number>(matches.map((x, i) => [x.id, i]));
    const haystack = matches.map((x) => fold(`${x.home} ${x.away} ${x.league} ${x.season}`));
    return { matches, dim, cols, weights, norm, vec, index, haystack };
  })().catch((e) => {
    cache = null;
    throw e;
  }));

/* ------------------------------------------------------------ raw sezon */

type RawSeason = { bookmakers: Record<string, string>; matches: any[]; byId: Map<string, any> };
const rawCache = new Map<string, RawSeason>();

/** meta.file "usa_nhl_2024_25.json.gz"; yüklenen dosya adı "usa_nhl_2024_25_json.gz" olabilir → ikisini de dene. */
function fileCandidates(file: string): string[] {
  const alt = file.replace(/\.json\.gz$/, "_json.gz");
  return [...new Set([file, `raw/${file}`, alt, `raw/${alt}`])];
}

async function loadRawSeason(file: string): Promise<RawSeason> {
  const hit = rawCache.get(file);
  if (hit) return hit;
  let buf: Buffer | null = null;
  let lastErr: any = null;
  for (const key of fileCandidates(file)) {
    try {
      buf = await get(key);
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!buf) throw new Error(`Season file not found (${fileCandidates(file).join(", ")}): ${lastErr?.message || lastErr}`);
  let text: string;
  try {
    text = gunzipSync(buf).toString("utf8");
  } catch {
    text = buf.toString("utf8");
  }
  const d = JSON.parse(text);
  const matches: any[] = Array.isArray(d?.matches) ? d.matches : [];
  const season: RawSeason = {
    bookmakers: d?.bookmakers ?? {},
    matches,
    byId: new Map(matches.map((x) => [String(x.match_id), x])),
  };
  if (rawCache.size >= 25) rawCache.delete(rawCache.keys().next().value!);
  rawCache.set(file, season);
  return season;
}

/* ------------------------------------------------------------- yardımcı */

const hasScore = (m: IceHockeyMeta) => m.hs != null && m.as != null;

function formatTs(ts: number) {
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`,
    time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`,
  };
}

/** Postgres'ten text olarak gelirse ayrıştır (fixtureih.odds jsonb ya da text olabilir). */
export function parseOdds(v: unknown): CompactOddsRow[] | null {
  let x = v;
  if (typeof x === "string") {
    try {
      x = JSON.parse(x);
    } catch {
      return null;
    }
  }
  return Array.isArray(x) && x.length ? (x as CompactOddsRow[]) : null;
}

/** Supabase fixtureih tablosundan maçın oranlarını oku */
export async function fetchFixtureIHOdds(matchId: string): Promise<CompactOddsRow[] | null> {
  try {
    const rows = await sql.unsafe<{ odds: unknown }[]>(`SELECT odds FROM fixtureih WHERE match_id = $1 LIMIT 1`, [matchId]);
    return parseOdds(rows[0]?.odds);
  } catch (e) {
    console.error("fixtureih odds okunamadı:", e);
    return null;
  }
}

/* ---------------------------------------------------------- benzerlik */

/** 1X2 ev sahibi olasılık toleransı kademeleri (mutlak fark, vig-free). Beraberlik olasılığı tol/2 (en az 0.015). */
const PROB_TOLS = [0.02, 0.04, 0.06, 0.1];
/** O/U barajı kademeleri (toplam gol). Önce aynı çizgi. */
const OU_STEPS = [0, 0.5, 1, 1.5];

type Cand = {
  j: number;
  distance: number;
  /** aday profilinden ham değerler */
  p: number | null;
  d: number | null;
  ou: number | null;
};

export function pickSimilar<T extends Cand>(
  scored: T[],
  opts: { qP: number | null; qD: number | null; qOu: number | null; k: number },
): { rows: T[]; tol: number | null; ouStep: number | null } {
  const { qP, qD, qOu, k } = opts;
  const steps: (number | null)[] = qOu != null ? OU_STEPS : [null];
  const tols: (number | null)[] = qP != null ? PROB_TOLS : [null];
  let last: { within: T[]; tol: number | null; step: number | null } = { within: scored, tol: null, step: null };
  for (const step of steps) {
    for (const tol of tols) {
      const dTol = tol == null ? null : Math.max(0.015, tol / 2);
      const within = scored.filter(
        (r) =>
          (tol == null ||
            (r.p != null &&
              Math.abs(r.p - (qP as number)) <= tol + 1e-9 &&
              (qD == null || (r.d != null && Math.abs(r.d - qD) <= (dTol as number) + 1e-9)))) &&
          (step == null || (r.ou != null && Math.abs(r.ou - (qOu as number)) <= step + 1e-9)),
      );
      last = { within, tol, step };
      if (within.length >= k) return finish(last, qOu, k);
    }
  }
  return finish(last, qOu, k);
}

function finish<T extends Cand>(
  r: { within: T[]; tol: number | null; step: number | null },
  qOu: number | null,
  k: number,
) {
  const rows = [...r.within];
  // baraja yakın olanlar önce, eşitlikte mesafe
  if (qOu != null) {
    rows.sort((a, b) => Math.abs((a.ou ?? 1e9) - qOu) - Math.abs((b.ou ?? 1e9) - qOu) || a.distance - b.distance);
  } else {
    rows.sort((a, b) => a.distance - b.distance);
  }
  return { rows: rows.slice(0, k), tol: r.tol, ouStep: r.step };
}

function nearestStored(q: Float32Array, S: Store, pool: number, skipId?: string): { j: number; distance: number }[] {
  const sc: { j: number; distance: number }[] = [];
  for (let j = 0; j < S.matches.length; j++) {
    if (skipId && S.matches[j].id === skipId) continue;
    if (!hasScore(S.matches[j])) continue;
    sc.push({ j, distance: euclid(q, S.vec, j * S.dim) });
  }
  sc.sort((a, b) => a.distance - b.distance);
  return sc.slice(0, pool);
}

const numOrNull = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export async function similar(
  eventId: string,
  k = 10,
  opts?: {
    oddsOverride?: CompactOddsRow[] | null;
    bookmakerId?: number | null;
    bookmakerName?: string;
  },
) {
  const S = await load();
  const { matches, cols, norm, weights, vec, dim } = S;
  const bmId = opts?.bookmakerId ?? null;
  const strictBm = bmId != null;

  const archiveIdx = S.index.get(eventId);
  let queryOdds: CompactOddsRow[] | null = opts?.oddsOverride ?? null;

  if (!queryOdds?.length) {
    if (archiveIdx !== undefined) {
      try {
        const rs = await loadRawSeason(matches[archiveIdx].file);
        queryOdds = rs.byId.get(eventId)?.odds ?? null;
      } catch {
        /* arşiv maçı: features.bin yeterli */
      }
    } else {
      queryOdds = await fetchFixtureIHOdds(eventId);
    }
  }
  if (archiveIdx === undefined && !queryOdds?.length) {
    return {
      error: "not_in_archive_no_odds",
      message: "This match is not in the R2 archive and has no odds in fixtureih.",
    } as const;
  }

  // 1) Aday bulma: konsensüs (features.bin ile aynı uzay)
  let qCons: Float32Array;
  let consProfile: RawProfile;
  if (archiveIdx !== undefined && !opts?.oddsOverride?.length) {
    qCons = Float32Array.from(vec.subarray(archiveIdx * dim, archiveIdx * dim + dim));
    const f = matches[archiveIdx].f ?? [];
    consProfile = Object.fromEntries(cols.map((c, i) => [c, numOrNull(f[i])]));
  } else {
    consProfile = profileFromOdds(queryOdds, null);
    qCons = zVector(consProfile, cols, norm, weights);
  }
  if (consProfile.x12_ft_h == null && consProfile.ou_ft_line == null) {
    return {
      error: "odds_features_empty",
      message: "Odds could not be turned into features (60-min 1X2 / full-time total markets missing).",
    } as const;
  }

  // 2) BM modu: sorgu BM profili
  let qBm: Float32Array | null = null;
  let qProfile: RawProfile = consProfile;
  if (strictBm) {
    if (!queryOdds?.some((r) => Number(r[0]) === bmId)) {
      return { error: "no_bm_odds", message: "The selected bookmaker has no odds for this match." } as const;
    }
    qProfile = profileFromOdds(queryOdds, bmId);
    if (qProfile.x12_ft_h == null && qProfile.ou_ft_line == null) {
      return {
        error: "odds_features_empty",
        message: "The selected bookmaker's odds are not enough to build features.",
      } as const;
    }
    qBm = zVector(qProfile, cols, norm, weights);
  }

  const pool = strictBm ? Math.max(k * 40, 600) : Math.max(k * 8, 120);
  const nearest = nearestStored(qCons, S, pool, eventId);

  // 3) Ham sezon dosyalarını yükle
  const files = [...new Set(nearest.map((x) => matches[x.j].file))];
  const errs: string[] = [];
  // Bu istekte yüklenen sezonlar yerelde tutulur: global cache (25 dosya) eşzamanlı yüklemelerde
  // birbirini atabiliyor ve adaylar sessizce düşüyordu.
  const loaded = new Map<string, RawSeason>();
  await Promise.all(
    files.map(async (f) => {
      try {
        loaded.set(f, await loadRawSeason(f));
      } catch (e: any) {
        errs.push(`${f}: ${e?.message || e}`);
      }
    }),
  );
  if (files.length && errs.length === files.length) {
    throw new Error(`No season file could be loaded (${files.length}). Example: ${errs[0]}`);
  }

  // 4) Hidrasyon + (BM modunda) yeniden sıralama
  const qP = qProfile.x12_ft_h;
  const qD = qProfile.x12_ft_d;
  const qOu = qProfile.ou_ft_line;

  type Scored = Cand & { row: IceHockeyTableRow };
  const scored: Scored[] = [];
  for (const n of nearest) {
    const { f: fRaw, file: _file, ...m } = matches[n.j];
    const rs = loaded.get(matches[n.j].file);
    if (!rs) continue;
    const raw = rs.byId.get(m.id);
    const rawOdds: CompactOddsRow[] = raw?.odds ?? [];

    let distance = n.distance;
    let p: number | null;
    let d: number | null;
    let ou: number | null;
    if (strictBm) {
      if (!rawOdds.some((r) => Number(r[0]) === bmId) || !bmHasCore(rawOdds, bmId!)) continue;
      const cp = profileFromOdds(rawOdds, bmId);
      distance = euclid(qBm!, zVector(cp, cols, norm, weights));
      p = cp.x12_ft_h;
      d = cp.x12_ft_d;
      ou = cp.ou_ft_line;
    } else {
      p = numOrNull(fRaw?.[cols.indexOf("x12_ft_h")]);
      d = numOrNull(fRaw?.[cols.indexOf("x12_ft_d")]);
      ou = numOrNull(fRaw?.[cols.indexOf("ou_ft_line")]);
    }

    const bm = strictBm ? bmId : defaultBookmaker(rawOdds);
    const { date, time } = formatTs(m.ts);
    scored.push({
      j: n.j,
      distance,
      p,
      d,
      ou,
      row: {
        ...m,
        // ham sezon dosyası varsa onun skor alanları önceliklidir
        hp: raw?.home_periods ?? m.hp,
        ap: raw?.away_periods ?? m.ap,
        rh: numOrNull(raw?.home_reg_score) ?? m.rh,
        ra: numOrNull(raw?.away_reg_score) ?? m.ra,
        rt: raw?.result_type ?? m.rt,
        src: "archive",
        date,
        time,
        snap: marketSnapshot(rawOdds, bm),
        bmUsed: bm != null ? rs.bookmakers[String(bm)] : undefined,
        distance,
      },
    });
  }

  scored.sort((a, b) => a.distance - b.distance);
  const picked = pickSimilar(scored, { qP, qD, qOu, k });

  if (strictBm && picked.rows.length === 0) {
    return {
      error: "no_matches_for_bookmaker",
      message: `Not enough similar archive matches for the selected bookmaker (${opts?.bookmakerName || bmId}).`,
    } as const;
  }

  return picked.rows.map((r) => ({
    ...r.row,
    tol: picked.tol,
    ouLineTol: picked.ouStep,
    probDiff: qP != null && r.p != null ? Number(Math.abs(r.p - qP).toFixed(4)) : null,
  }));
}

/* -------------------------------------------------------- arama / detay */

export async function searchMatches(q: string, limit = 20) {
  const { matches, haystack } = await load();
  const terms = fold(q).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const out: IceHockeyMeta[] = [];
  for (let i = 0; i < matches.length; i++) {
    if (terms.every((t) => haystack[i].includes(t))) {
      const { f: _f, ...m } = matches[i];
      out.push(m);
    }
  }
  return out.sort((a, b) => b.ts - a.ts).slice(0, limit);
}

export async function matchDetail(eventId: string) {
  const { matches, index } = await load();
  const i = index.get(eventId);
  if (i === undefined) return null;
  const rs = await loadRawSeason(matches[i].file);
  const m = rs.byId.get(eventId);
  if (!m) return null;
  const odds = (m.odds ?? []).map(([bid, type, scope, side, opening, current, active]: any[]) => ({
    bookmaker: rs.bookmakers[String(bid)] ?? String(bid),
    type,
    scope,
    side,
    opening: opening === "" || opening == null ? null : Number(opening),
    current: current === "" || current == null ? null : Number(current),
    active: !!active,
  }));
  const { f: _f, ...meta } = matches[i];
  return { ...meta, odds };
}
