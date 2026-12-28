import { describe, expect, it } from "vitest";
import { buildCarbonCreditRows, paginate } from "@/app/(main)/(protected)/my-plots/plotReportRows";
import type { BarPoint } from "@/app/components/organisms/ParcelResultsPanel/CarbonBarChart";
import type { EconomicsScheduleYear } from "@/lib/carbon-api";

const pt = (year_at: number, age: number): BarPoint => ({
  age, yearBE: 2569 + year_at, year_at, co2: 100 + year_at, ci: 1, gainValue: year_at, gainCi: 0.5,
  cycle: 0, cycleAge: age, errorMargin: 1, isAgeValid: true,
});
const sched = (year_at: number): EconomicsScheduleYear => ({
  year: 2026 + year_at, year_at, is_verification: year_at === 7, price_thb_per_tCO2e: year_at === 7 ? 300 : null,
  carbon_stock_tCO2e: 0, credits_issued_tCO2e: 0, cost_thb: 0, revenue_thb: 0, net_thb: 0,
  cumulative_net_thb: 0, discounted_net_thb: 0, credits_issued_low_tCO2e: 0, credits_issued_high_tCO2e: 0,
  net_low_thb: 0, net_high_thb: 0,
});
const schedule = Array.from({ length: 8 }, (_, t) => sched(t));

describe("buildCarbonCreditRows", () => {
  it("runs from this year to age 35, with totals after the crediting period", () => {
    const pts = [-1, ...Array.from({ length: 30 }, (_, i) => i)].map((t) => pt(t, 10 + t));
    const rows = buildCarbonCreditRows(pts, schedule, true);
    const years = rows.filter((r) => r.kind === "year");
    expect(years[0].kind === "year" && years[0].pt.year_at).toBe(0);
    expect(years.at(-1)!.kind === "year" && years.at(-1)!.pt.age).toBe(35);
    const totalAt = rows.findIndex((r) => r.kind === "total");
    expect(rows[totalAt - 1]).toMatchObject({ kind: "year", pt: { year_at: 7 }, afterPeriod: false });
    expect(rows[totalAt + 1]).toMatchObject({ kind: "year", pt: { year_at: 8 }, s: null, afterPeriod: true });
  });

  it("keeps every year when the age is unknown, and closes with totals if the chart ends inside the period", () => {
    const pts = Array.from({ length: 5 }, (_, t) => pt(t, 40 + t));
    const rows = buildCarbonCreditRows(pts, schedule, false);
    expect(rows.map((r) => r.kind)).toEqual(["year", "year", "year", "year", "year", "total"]);
  });

  it("has no totals row without economics", () => {
    const rows = buildCarbonCreditRows([pt(0, 5), pt(1, 6)], null, true);
    expect(rows.every((r) => r.kind === "year" && r.s === null)).toBe(true);
  });
});

describe("paginate", () => {
  it("fills the first page, then the rest", () => {
    expect(paginate([1, 2, 3, 4, 5, 6], 2, 3)).toEqual([[1, 2], [3, 4, 5], [6]]);
    expect(paginate([1], 2, 3)).toEqual([[1]]);
  });
});
