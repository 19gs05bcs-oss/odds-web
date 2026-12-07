import { sql } from "@/lib/db";
import { DISPLAY_TZ } from "@/lib/time";
import type { FixtureRow } from "@/lib/archiveCache";

/** Buz hokeyi fikstür satırı: FixtureRow + 60 dk / periyot / bitiş türü alanları. */
export type IceHockeyFixtureRow = FixtureRow & {
  home_reg_score?: string | null;
  away_reg_score?: string | null;
  home_periods?: string | null;
  away_periods?: string | null;
  home_ot?: string | null;
  away_ot?: string | null;
  home_so?: string | null;
  away_so?: string | null;
  result_type?: string | null;
  status_code?: string | null;
};

const META =
  "match_id,bulletin_date,day_offset,league,league_country,kickoff_at,kickoff_ts,home_name,away_name,home_id,away_id,home_score,away_score,home_reg_score,away_reg_score,home_periods,away_periods,home_ot,away_ot,home_so,away_so,result_type,status_code,match_url,odds_count";

/** Günler DISPLAY_TZ'deki kickoff gününe göre (fixtureh ile aynı mantık). */
export async function listFixtureIHDates(limit = 30): Promise<string[]> {
  const rows = await sql.unsafe<{ d: string }[]>(
    `SELECT to_char((kickoff_at AT TIME ZONE $1::text)::date, 'YYYY-MM-DD') AS d
       FROM fixtureih WHERE kickoff_at IS NOT NULL
      GROUP BY 1 ORDER BY 1 DESC LIMIT $2`,
    [DISPLAY_TZ, limit],
  );
  return rows.map((r) => r.d).filter(Boolean);
}

/** jsonb ya da text kolon fark etmez: string gelirse ayrıştır. */
function parseJson<T>(v: unknown): T | null {
  if (v == null) return null;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return null;
    }
  }
  return v as T;
}

/** Seçili günün buz hokeyi fikstürleri (odds + bookmakers ile). */
export async function fetchFixtureIHMeta(date: string): Promise<IceHockeyFixtureRow[]> {
  const rows = await sql.unsafe<(Omit<IceHockeyFixtureRow, "odds" | "bookmakers"> & { odds: unknown; bookmakers: unknown })[]>(
    `SELECT ${META}, odds, bookmakers FROM fixtureih
      WHERE kickoff_at IS NOT NULL AND (kickoff_at AT TIME ZONE $1::text)::date = $2::date
      ORDER BY kickoff_at ASC`,
    [DISPLAY_TZ, date],
  );
  return rows.map((r) => {
    const odds = parseJson<IceHockeyFixtureRow["odds"]>(r.odds);
    return {
      ...r,
      odds: Array.isArray(odds) ? odds : null,
      bookmakers: parseJson<Record<string, string>>(r.bookmakers),
      odds_count: r.odds_count ?? (Array.isArray(odds) ? odds.length : 0),
    };
  });
}
