"use client";

import { useMemo, useState } from "react";
import { CarbonBarChart, CHART_DEFAULT_BARS, type BarPoint } from "@/app/components/organisms/ParcelResultsPanel/CarbonBarChart";
import type { SavedPlot } from "./types";
import styles from "./ProjectCarbonSummary.module.css";
import { Accordion } from "./Accordion";
import { plotDisplayArea } from "./plotArea";
import { PendingNotice } from "./PendingNotice";
import { formatArea, carbon2, ciCarbon2, formatCarbon, formatCiCarbon } from "@/lib/utils";

/**
 * The project's chart points: every processed plot's profile summed by
 * calendar year (พ.ศ.), plus this year's total and CI.
 */
export function combineProjectPoints(plots: SavedPlot[]) {
  const currentYearBE = new Date().getFullYear() + 543;
  let fallbackTotal = 0;
  let fallbackLinearCi = 0;

  const allPtsArrays: BarPoint[][] = [];
  for (const plot of plots) {
    const isProcessed = plot.processed === true || (plot.carbonProfile && plot.carbonProfile.length > 0) || (plot.carbonTotal > 0);
    if (!isProcessed) continue;

    const plantYearBE = plot.plantYearBE && plot.plantYearBE > 0
      ? plot.plantYearBE : (currentYearBE - (plot.rubberAge || 0));
    const effectiveAge = plot.rubberAge > 0 ? plot.rubberAge : (plantYearBE > 0 ? currentYearBE - plantYearBE : 0);
    const chartStartYearBE = plantYearBE > 0 ? plantYearBE + effectiveAge : currentYearBE;

    if (plot.carbonProfile && plot.carbonProfile.length > 0) {
      allPtsArrays.push(plot.carbonProfile);
    } else {
      if (plot.carbonTotal > 0) fallbackTotal += carbon2(plot.carbonTotal);
      const approxCi = (plot.carbonTotal || 0) * 0.05;
      fallbackLinearCi += ciCarbon2(approxCi);
    }
  }

  if (allPtsArrays.length === 0) {
    return { combinedPts: [], totalNow: carbon2(fallbackTotal), ciNow: carbon2(fallbackLinearCi), initialMaxYearBE: undefined };
  }

  // Sum by calendar year (พ.ศ.) over the union of every plot's years: a plot
  // adds to the years its own profile covers (planting .. age 35) and nothing
  // before it was planted. year_at is re-derived from the current year since
  // each plot's stored year_at is relative to when it was assessed.
  const minYearBE = Math.min(...allPtsArrays.map(pts => Math.min(...pts.map(p => p.yearBE))));
  const maxYearBE = Math.max(...allPtsArrays.map(pts => Math.max(...pts.map(p => p.yearBE))));
  const yearsBE: number[] = [];
  for (let y = minYearBE; y <= maxYearBE; y++) yearsBE.push(y);

  const age28Years = allPtsArrays.map(pts => {
    const item28 = pts.find(p => p.age === 28 && p.isAgeValid);
    return item28 ? item28.yearBE : pts[pts.length - 1].yearBE;
  });
  const initialMaxYearBE = age28Years.length > 0 ? Math.min(...age28Years) : undefined;

  const sumMap = new Map<number, { co2: number; sumLinearCi: number; totalValidAge: number; validAgeCount: number; fallbackAgeAccum: number; fallbackCount: number; gainValue: number; gainCi: number; }>();
  for (const yearBE of yearsBE) {
    sumMap.set(yearBE, { co2: 0, sumLinearCi: 0, totalValidAge: 0, validAgeCount: 0, fallbackAgeAccum: 0, fallbackCount: 0, gainValue: 0, gainCi: 0 });
  }

  for (const pts of allPtsArrays) {
    for (const p of pts) {
      const e = sumMap.get(p.yearBE);
      if (!e) continue;
      // Profiles are already 2-decimal per plot (yearlyRowsToBarPoints).
      e.co2 += carbon2(p.co2 || 0);
      e.sumLinearCi += ciCarbon2(p.ci || 0);
      e.gainValue += carbon2(p.gainValue || 0);
      e.gainCi += ciCarbon2(p.gainCi || 0);
      if (p.isAgeValid) { e.totalValidAge += p.age; e.validAgeCount += 1; }
      else { e.fallbackAgeAccum += p.age; e.fallbackCount += 1; }
    }
  }

  const combinedPts: BarPoint[] = yearsBE.map((yearBE) => {
    const d = sumMap.get(yearBE)!;
    const yearAt = yearBE - currentYearBE;
    const avgAge = d.validAgeCount > 0 ? Math.round(d.totalValidAge / d.validAgeCount) : Math.round(d.fallbackAgeAccum / (d.fallbackCount || 1));
    return {
      age: avgAge, yearBE, year_at: yearAt,
      co2: carbon2(d.co2), ci: carbon2(d.sumLinearCi),
      gainValue: carbon2(d.gainValue),
      gainCi: carbon2(d.gainCi),
      cycle: Math.floor(yearAt / 7), cycleAge: avgAge, errorMargin: carbon2(d.sumLinearCi),
      isAgeValid: d.validAgeCount > 0
    };
  });

  const currentPt = combinedPts.find(p => p.year_at === 0) ?? (combinedPts.length > 0 ? combinedPts[0] : null);
  return {
    combinedPts,
    totalNow: carbon2((currentPt?.co2 ?? 0) + fallbackTotal),
    ciNow: currentPt ? currentPt.ci : fallbackLinearCi,
    initialMaxYearBE,
  };
}

type StatCardProps = { isMobile: boolean; icon: string; iconColor: string; label: React.ReactNode; value: React.ReactNode; unit?: string; valueColor: string; fullSpan?: boolean };

export function StatCard({ isMobile, icon, iconColor, label, value, unit, valueColor, fullSpan = false }: StatCardProps) {
  return (
    <div className={`${styles.statCard} ${isMobile ? styles.statCardMobile : ""} ${fullSpan ? styles.statCardFullSpan : ""}`}>
      <div className={styles.statCardLabel}>
        <i className={`bi ${icon} ${styles.statCardLabelIcon}`} style={{ color: iconColor }} /> {label}
      </div>
      <div className={styles.statCardValueRow}>
        <div className={`${styles.statCardValue} ${isMobile ? styles.statCardValueMobile : ""}`} style={{ color: valueColor }}>{value}</div>
        {unit && <span className={styles.statCardUnit}>{unit}</span>}
      </div>
    </div>
  );
}

const CYCLE_COLORS = [
  { top: "#bef264", bot: "#84cc16", label: "#3f6212" }, // Lime
  { top: "#63b78c", bot: "#1e7a47", label: "#14532d" }, // Mint
  { top: "#1e7a47", bot: "#1e7a47", label: "#064e3b" }, // Emerald
  { top: "#1e7a47", bot: "#17603a", label: "#064e3b" }, // Forest
  { top: "#1e7a47", bot: "#0f766e", label: "#134e4a" }, // Teal
];

/** คาร์บอนกักเก็บ at the end of each 7-year cycle (ปีที่ 7, 14, …), one card each. */
export function CarbonCycleCards({ pts, isMobile, narrow = false, singleRow = false }: {
  pts: BarPoint[];
  isMobile: boolean;
  /** Narrow cards (PDF): "(พ.ศ. …)", "tCO₂eq" and "± CI" each on a line of their own. */
  narrow?: boolean;
  /** All cards side by side in one row (full-width PDF block). */
  singleRow?: boolean;
}) {
  const cyclePts = pts.filter(pt => pt.year_at > 0 && pt.year_at % 7 === 0);
  if (cyclePts.length === 0) return null;
  return (
    <div className={`${styles.cycleGrid} ${isMobile ? styles.cycleGridMobile : ""}`}
      style={singleRow ? { gridTemplateColumns: `repeat(${cyclePts.length}, minmax(0, 1fr))` } : undefined}>
      {cyclePts.map((pt) => {
        const displayCycle = pt.year_at === 0 ? 0 : Math.floor((pt.year_at - 1) / 7);
        const col = CYCLE_COLORS[Math.min(Math.max(0, displayCycle), CYCLE_COLORS.length - 1)];
        return (
          <StatCard
            key={pt.year_at}
            isMobile={isMobile}
            icon="bi-graph-up-arrow"
            iconColor={col.bot}
            label={narrow ? <>ปีที่ {pt.year_at}<br />(พ.ศ. {pt.yearBE})</> : `ปีที่ ${pt.year_at} (พ.ศ. ${pt.yearBE})`}
            value={
              <div className={styles.cycleValueBlock}>
                <div className={styles.cycleValueLabel}>
                  คาร์บอนกักเก็บ <span className={styles.cycleValueUnit} style={narrow ? { display: "block" } : undefined}>tCO₂eq</span>
                </div>
                <div className={styles.cycleValueRow} style={narrow ? { flexDirection: "column", alignItems: "flex-start", gap: 0 } : undefined}>
                  <span className={`${styles.cycleValueMain} ${isMobile ? styles.cycleValueMainMobile : ""}`} style={{ color: col.bot }}>
                    {formatCarbon(pt.gainValue)}
                  </span>
                  <span className={styles.cycleValueCi} style={{ color: col.bot }}>
                    ± {formatCiCarbon(pt.gainCi)}
                  </span>
                </div>
              </div>
            }
            valueColor={col.bot}
          />
        );
      })}
    </div>
  );
}

/**
 * "ข้อมูลที่ใช้ในการประมวลผล" beside the project chart: area, trees, 7-year cycle cards.
 * Only shown once every plot is processed, so there is no processed-count card.
 */
export function ProjectStatsPanel({ plots, combinedPts, isMobile, pdfLayout = false }: {
  plots: SavedPlot[];
  combinedPts: BarPoint[];
  isMobile: boolean;
  /** Full-width PDF block under the chart: stat cards in one row, cycle cards in one row (narrow, CI under each value). */
  pdfLayout?: boolean;
}) {
  const totalAreaRai = plots.reduce((s, p) => s + plotDisplayArea(p).rai, 0);
  const totalTrees = plots.reduce((s, p) => s + (p.trees || 0), 0);
  return (
    <div className={`${styles.statsPanel} ${isMobile ? styles.statsPanelMobile : ""}`} style={pdfLayout ? { padding: "14px 16px", gap: 10 } : undefined}>
      {/* Premium subtle glow decoration */}
      <div className={styles.glowTopRight} />
      <div className={styles.glowBottomLeft} />
      {/* Processing data Header */}
      <div className={styles.processingHeader}>
        <i className="bi bi-layers-fill" />
        ข้อมูลที่ใช้ในการประมวลผล
      </div>

      {/* Area + trees, side by side */}
      <div className={`${styles.statsGrid} ${isMobile ? styles.statsGridMobile : ""}`} style={{ gridTemplateColumns: totalTrees > 0 ? "1fr 1fr" : "1fr" }}>
        <StatCard isMobile={isMobile} icon="bi-grid-fill" iconColor="#1e7a47" label="พื้นที่รวม" value={formatArea(totalAreaRai)} unit="ไร่" valueColor="#1e7a47" />
        {totalTrees > 0 && (
          <StatCard isMobile={isMobile} icon="bi-tree-fill" iconColor="#1e7a47" label="จำนวนต้นรวม" value={totalTrees.toLocaleString("th-TH")} unit="ต้น" valueColor="#064e3b" />
        )}
      </div>

      {/* Cycle years grid */}
      <CarbonCycleCards pts={combinedPts} isMobile={isMobile} narrow={pdfLayout} singleRow={pdfLayout} />
    </div>
  );
}

export function ProjectCarbonSummary({ plots, isMobile, open, onToggle }: {
  plots: SavedPlot[];
  isMobile: boolean;
  /** Controlled mode: when set, the parent owns the open state (accordion groups). */
  open?: boolean;
  onToggle?: () => void;
}) {
  const [localExpanded, setLocalExpanded] = useState(false);
  const isExpanded = open ?? localExpanded;

  const { combinedPts, totalNow, ciNow, initialMaxYearBE } = useMemo(() => combineProjectPoints(plots), [plots]);

  const processedCount = plots.filter(p =>
    p.processed === true || (p.carbonProfile && p.carbonProfile.length > 0) || p.carbonTotal > 0
  ).length;

  // Totals must cover the whole project: until every plot is processed the
  // block shows only a notice (same rule as the simulation sections).
  const unprocessedCount = plots.length - processedCount;

  if (unprocessedCount === 0 && combinedPts.length === 0 && totalNow === 0) return null;

  return (
    <div className={styles.container}>
      {/* Header */}
      <div
        className={`${styles.header} ${isMobile ? styles.headerMobile : ""} ${isExpanded ? styles.headerExpanded : styles.headerCollapsed}`}
      >
        <div className={styles.headerLeft}>
          <div className={styles.headerIcon}>
            <i className="bi bi-bar-chart-fill" />
          </div>
          <div>
            <div className={`${styles.headerTitle} ${isMobile ? styles.headerTitleMobile : ""}`}>ปริมาณคาร์บอนรวม</div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => { if (open === undefined) setLocalExpanded(!localExpanded); onToggle?.(); }}
          className={`${styles.headerToggle} ${isExpanded ? styles.headerToggleExpanded : styles.headerToggleCollapsed}`}
        >
          ดูข้อมูล
          <i className={`bi bi-chevron-${isExpanded ? 'up' : 'down'}`} />
        </button>
      </div>

      {/* Expandable Content */}
      <Accordion open={isExpanded}>
        {unprocessedCount > 0 ? (
          <div style={{ padding: isMobile ? "14px 12px" : "20px 24px" }}>
            <PendingNotice
              title={unprocessedCount < plots.length
                ? `มี ${unprocessedCount.toLocaleString("th-TH")} จาก ${plots.length.toLocaleString("th-TH")} แปลงที่ยังไม่ประมวลผล`
                : "ยังไม่ได้ประมวลผลคาร์บอน"}
              subtitle={<>กรุณากด &quot;ประเมินคาร์บอนกักเก็บ&quot; เพื่อประมวลผลข้อมูล</>} />
          </div>
        ) : (
          <div className={`${styles.content} ${isMobile ? styles.contentMobile : ""}`}>

            {/* Left: Chart Panel */}
            <div className={`${styles.chartPanel} ${isMobile ? styles.chartPanelMobile : ""}`}>
              {combinedPts.length > 0 ? (
                <CarbonBarChart pts={combinedPts} isMobile={isMobile} narrowMode={!isMobile} showAge={false} title="ปริมาณคาร์บอนสะสม (tCO₂eq/โครงการ)" initialMaxYearBE={initialMaxYearBE} baseline={{ value: totalNow, ci: ciNow }} initialBars={CHART_DEFAULT_BARS} />
              ) : (
                <div className={styles.emptyChart}>
                  <i className={`bi bi-bar-chart ${styles.emptyChartIcon}`} />
                  <div className={styles.emptyChartTitle}>ยังไม่มีข้อมูลกราฟ</div>
                  <div className={styles.emptyChartSubtitle}>ประมวลผลแปลงเพื่อดูแนวโน้มคาร์บอน</div>
                </div>
              )}
            </div>

            <ProjectStatsPanel plots={plots} combinedPts={combinedPts} isMobile={isMobile} />

          </div>
        )}
      </Accordion>
    </div>
  );
}
