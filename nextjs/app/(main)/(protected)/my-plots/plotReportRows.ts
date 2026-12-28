import type { BarPoint } from "@/app/components/organisms/ParcelResultsPanel/CarbonBarChart";
import type { EconomicsScheduleYear } from "@/lib/carbon-api";

/** The bar chart's age cap: a single plot's chart (with ages) stops at age 35. */
export const REPORT_MAX_AGE = 35;

export type CarbonCreditRow =
  /** One year: carbon from the chart's points (same values as its tooltip),
   *  money from the T-VER schedule when the year falls inside the crediting period. */
  | { kind: "year"; pt: BarPoint; s: EconomicsScheduleYear | null; afterPeriod: boolean }
  /** Totals of the crediting period, right after its last year. */
  | { kind: "total" };

/**
 * The yearly carbon-credit table: from this year (year_at 0) up to age 35
 * (all years when the age is unknown, as the chart does), joined on year_at
 * with the economics schedule. A totals row follows the schedule's last year
 * when there is one.
 */
export function buildCarbonCreditRows(
  pts: BarPoint[],
  schedule: EconomicsScheduleYear[] | null,
  showAge: boolean,
): CarbonCreditRow[] {
  const byYear = new Map((schedule ?? []).map((s) => [s.year_at, s]));
  const lastYearAt = schedule?.length ? Math.max(...schedule.map((s) => s.year_at)) : null;
  const rows: CarbonCreditRow[] = [];
  const years = pts
    .filter((p) => p.year_at >= 0 && (!showAge || p.age <= REPORT_MAX_AGE))
    .sort((a, b) => a.year_at - b.year_at);
  let totalAdded = false;
  for (const pt of years) {
    const afterPeriod = lastYearAt != null && pt.year_at > lastYearAt;
    if (afterPeriod && !totalAdded) {
      rows.push({ kind: "total" });
      totalAdded = true;
    }
    rows.push({ kind: "year", pt, s: byYear.get(pt.year_at) ?? null, afterPeriod });
  }
  // The chart ends inside the crediting period: totals still close the table.
  if (lastYearAt != null && !totalAdded) rows.push({ kind: "total" });
  return rows;
}

/** Splits rows into pages: `first` rows on the first page, `rest` on each one after. */
export function paginate<T>(rows: T[], first: number, rest: number): T[][] {
  const pages: T[][] = [rows.slice(0, first)];
  for (let i = first; i < rows.length; i += rest) pages.push(rows.slice(i, i + rest));
  return pages;
}
