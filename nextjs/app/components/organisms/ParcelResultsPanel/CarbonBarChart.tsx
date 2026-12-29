"use client";
import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { YearlyAssess } from "@/lib/carbon-api";
import { carbon2, ciCarbon2, formatCarbon, formatCiCarbon } from "@/lib/utils";

// All-green theme: lime → mint → emerald → forest → teal
const GREEN_THEME_COLORS = [
  { top: "#bef264", bot: "#84cc16", label: "#3f6212" }, // Lime
  { top: "#63b78c", bot: "#16a34a", label: "#14532d" }, // Mint
  { top: "#1e7a47", bot: "#1e7a47", label: "#064e3b" }, // Emerald
  { top: "#1e7a47", bot: "#17603a", label: "#064e3b" }, // Forest
  { top: "#1e7a47", bot: "#17603a", label: "#134e4a" }, // Teal
];

const getCycleColor = (cycle: number) =>
  GREEN_THEME_COLORS[Math.min(Math.max(0, cycle), GREEN_THEME_COLORS.length - 1)];

export type BarPoint = {
  age: number;
  yearBE: number;
  year_at: number;
  co2: number;
  ci: number;
  gainValue: number;
  gainCi: number;
  cycle: number;
  cycleAge: number;
  errorMargin: number;
  isAgeValid?: boolean;
};

/**
 * One plot's chart rows, carbon to 2 decimals. Gain is taken from the rounded
 * stocks against the backend's baseline row (year_at 0), so it always equals
 * stock(t) − stock(base) as shown.
 */
export function profileToBarPoints(profile: YearlyAssess[], baseAge: number = 0): BarPoint[] {
  const base = profile.find((item, i) => (item.year_at ?? i) === 0) ?? profile[0];
  const baseStock = carbon2(base?.stocks.value ?? 0);
  return profile.map((item, i) => {
    const yearAt = item.year_at ?? i;
    const age = (item.age != null && !isNaN(item.age)) ? item.age : baseAge + yearAt;
    return {
      age,
      yearBE: item.year + 543,
      year_at: yearAt,
      co2: carbon2(item.stocks.value),
      ci: ciCarbon2(item.stocks.ci),
      gainValue: carbon2(carbon2(item.stocks.value) - baseStock),
      gainCi: ciCarbon2(item.gain.ci),
      cycle: Math.floor(yearAt / 7),
      cycleAge: age,
      errorMargin: ciCarbon2(item.stocks.ci),
      isAgeValid: (item.age != null && !isNaN(item.age)),
    };
  });
}



/** Default bars on the map-draw and my-plots pages and PDFs: year 0 + three 7-year cycles. */
export const CHART_DEFAULT_BARS = 22;

export function CarbonBarChart({
  pts,
  isMobile,
  title = "ปริมาณคาร์บอนสะสม (tCO₂eq/แปลง)",
  narrowMode = false,
  showAge = true,
  initialMaxYearBE,
  baseline,
  compact = false,
  staticSlider = false,
  initialBars = 15,
  height,
}: {
  pts: BarPoint[];
  isMobile?: boolean;
  title?: string;
  narrowMode?: boolean;
  showAge?: boolean;
  initialMaxYearBE?: number;
  /** Current-year carbon stock, shown under the title as "Baseline: value ± ci". */
  baseline?: { value: number; ci: number };
  /**
   * For a full-width container: wide, short viewBox with smaller axis labels
   * (the SVG scales to its container, so a narrow viewBox blows labels up),
   * every year shown by default, and no card of its own.
   */
  compact?: boolean;
  /** Static render (e.g. a PDF snapshot): the year-range slider is drawn, not interactive. */
  staticSlider?: boolean;
  /** Bars shown at first, counted from year 0 (the slider shows the rest). */
  initialBars?: number;
  /** Override the SVG viewBox height (e.g. a shorter chart in a PDF). */
  height?: number;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  if (!pts.length) return null;

  // If an age is passed (single-plot chart), show up to age 35.
  // If no age is passed (combined chart), pull in all the already-summarized data.
  const allPts = showAge ? pts.filter(p => p.age <= 35) : pts;
  if (!allPts.length) return null;

  const actualMaxIdx = Math.max(0, allPts.length - 1);
  const [range, setRange] = useState<[number, number]>([0, actualMaxIdx]);

  useEffect(() => {
    if (compact) { setRange([0, actualMaxIdx]); return; }
    // Start out showing from year 0 up to `initialBars` bars; scroll for more.
    const idx0 = allPts.findIndex(p => p.year_at === 0);
    const startIdx = idx0 !== -1 ? idx0 : 0;
    const initialMax = Math.min(startIdx + Math.max(1, initialBars) - 1, actualMaxIdx);

    setRange([startIdx, initialMax]);
  }, [allPts.length, actualMaxIdx, compact, initialBars]);

  const minVal = Math.max(0, Math.min(range[0], actualMaxIdx));
  const maxVal = Math.max(minVal, Math.min(range[1], actualMaxIdx));

  const displayPts = allPts.slice(minVal, maxVal + 1);

  const W = compact ? 1120 : isMobile ? 560 : (narrowMode ? 760 : 1120);
  const H = height ?? (compact ? 260 : isMobile ? 280 : (narrowMode ? 320 : 340));
  const axisFontSize = compact ? 15 : isMobile ? 16 : 22;
  const PL = isMobile ? 40 : (narrowMode ? 50 : 60);
  const PT = 15;
  const PB = compact ? (showAge ? 56 : 32) : (showAge ? 82 : 44);
  const PR = isMobile ? 25 : 30;
  const iW = W - PL - PR;
  const iH = H - PT - PB;

  // Max value calculated on ALL points so scale remains stable
  const maxValueWithMargin = Math.max(...allPts.map((p) => (p.co2 || 0) + (p.ci || 0)), 1);
  const maxCo2 = maxValueWithMargin * 1.15;
  const gap = isMobile ? 2 : 5;

  let barW = iW / displayPts.length - gap;
  const maxBarW = isMobile ? 48 : 72;
  if (barW > maxBarW) barW = maxBarW;

  const totalBarsWidth = displayPts.length * barW + Math.max(0, displayPts.length - 1) * gap;
  const startX = PL + Math.max(0, (iW - totalBarsWidth) / 2);
  const gridStart = Math.max(PL, startX - (isMobile ? 12 : 24));
  const gridEnd = Math.min(PL + iW, startX + totalBarsWidth + (isMobile ? 12 : 24));

  const linePoints = displayPts.map((p, i) => {
    const bh = Math.max(((p.co2 || 0) / maxCo2) * iH, 2);
    const x = startX + i * (barW + gap) + barW / 2;
    const y = PT + iH - bh;
    return { x, y };
  });

  const linePath = linePoints
    .map((p, i) => (i === 0 ? `M ${p.x},${p.y}` : `L ${p.x},${p.y}`))
    .join(" ");

  // Determine where the tooltip sits
  const hoveredPt = hoverIdx !== null ? displayPts[hoverIdx] : null;

  return (
    <div style={{
      // compact sits inside the caller's own block, so it draws no card.
      ...(compact ? {} : {
        background: "#edfaf3",
        borderRadius: 16,
        padding: isMobile ? "12px 10px 8px" : "18px 16px 12px",
        boxShadow: "0 10px 30px -5px rgba(30, 122, 71,0.12)",
        border: "1px solid rgba(30, 122, 71,0.15)",
      }),
      height: "100%",
      display: "flex",
      flexDirection: "column",
      justifyContent: "center"
    }}>
      {title && (
        <div style={{ textAlign: "center", fontSize: isMobile ? 14 : (narrowMode ? 15 : 17), fontWeight: 800, color: "#17603a", marginTop: isMobile ? 0 : 4, marginBottom: baseline ? 2 : (isMobile ? 6 : 10) }}>
          {title === "ปริมาณการกักเก็บคาร์บอนสะสม (tCO₂)" ? "ปริมาณการกักเก็บคาร์บอนสะสม (tCO₂eq)" : title}
        </div>
      )}
      {baseline && (
        <div style={{ textAlign: "center", fontSize: isMobile ? 12 : 14, fontWeight: 600, color: "#5a7a65", marginBottom: isMobile ? 6 : 10 }}>
          Baseline: <span style={{ fontSize: isMobile ? 16 : 18, color: "#17603a", fontWeight: 800 }}>{formatCarbon(baseline.value)}</span> ± {formatCiCarbon(baseline.ci)}
        </div>
      )}

      <div ref={wrapperRef} style={{ position: "relative", width: "100%" }}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          style={{ width: "100%", height: "auto", display: "block", overflow: "visible" }}
        >
          <defs>
            {GREEN_THEME_COLORS.map((c, i) => (
              <linearGradient key={i} id={`cycleGradGreen${i}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={c.top} stopOpacity="0.97" />
                <stop offset="100%" stopColor={c.bot} stopOpacity="0.80" />
              </linearGradient>
            ))}
            <filter id="barShadow" x="-20%" y="-20%" width="140%" height="140%">
              <feDropShadow dx="0" dy="2" stdDeviation="3" floodOpacity="0.18" />
            </filter>
            <linearGradient id="lineGrad" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#a3e635" />
              <stop offset="25%" stopColor="#63b78c" />
              <stop offset="50%" stopColor="#1e7a47" />
              <stop offset="75%" stopColor="#1e7a47" />
              <stop offset="100%" stopColor="#1e7a47" />
            </linearGradient>
          </defs>

          {/* Grid lines */}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => (
            <line key={t} x1={gridStart} y1={PT + t * iH} x2={gridEnd} y2={PT + t * iH}
              stroke="rgba(0,0,0,0.06)" strokeWidth={1}
              strokeDasharray={t > 0 && t < 1 ? "4,4" : undefined} />
          ))}

          {/* Bars */}
          {displayPts.map((p, i) => {
            const bh = Math.max(((p.co2 || 0) / maxCo2) * iH, 4);
            const x = startX + i * (barW + gap);
            const y = PT + iH - bh;
            const isYearZero = p.year_at <= 0;
            const isNegativeYear = p.year_at < 0;
            const displayCycle = p.year_at === 0 ? 0 : Math.floor((p.year_at - 1) / 7);
            const cycleClamp = Math.min(Math.max(0, displayCycle), GREEN_THEME_COLORS.length - 1);
            const col = getCycleColor(displayCycle);
            const isHov = hoverIdx === i;
            const errorSize = ((p.ci || 0) / maxCo2) * iH;
            const lineX = x + barW / 2;

            return (
              <g key={p.year_at} onMouseEnter={() => setHoverIdx(i)} onMouseLeave={() => setHoverIdx(null)} style={{ cursor: "pointer" }}>
                <rect x={x - gap / 2} y={PT} width={barW + gap} height={iH} fill="transparent" />
                {isHov && !isYearZero && <rect x={x - 2} y={PT} width={barW + 4} height={iH} rx={4} fill={col.top} opacity={0.10} />}
                <rect
                  x={x} y={y} width={barW} height={bh}
                  rx={isMobile ? 2 : 3}
                  fill={isNegativeYear ? "#9ca3af" : isYearZero ? "#ffffff" : `url(#cycleGradGreen${cycleClamp})`}
                  stroke={isYearZero ? "#cbd5e1" : undefined}
                  strokeWidth={isYearZero ? 1 : undefined}
                  filter={isHov && !isYearZero ? "url(#barShadow)" : undefined}
                  style={{ transition: "all 0.15s" }}
                />
                {/* Error bar (hidden as requested)
                {(p.ci || 0) > 0 && (
                  <>
                    <line x1={lineX} y1={y - errorSize} x2={lineX} y2={y + errorSize} stroke="#1e293b" strokeWidth={1.2} opacity={0.65} />
                    <line x1={lineX - 2.5} y1={y - errorSize} x2={lineX + 2.5} y2={y - errorSize} stroke="#1e293b" strokeWidth={1.2} opacity={0.65} />
                    <line x1={lineX - 2.5} y1={y + errorSize} x2={lineX + 2.5} y2={y + errorSize} stroke="#1e293b" strokeWidth={1.2} opacity={0.65} />
                  </>
                )}
                */}
              </g>
            );
          })}

          {/* Baseline from year-0 bar — rendered above bars so it stays visible */}
          {(() => {
            const year0Pt = allPts.find(p => p.year_at === 0) || allPts[0];
            const year0H = Math.max(((year0Pt.co2 || 0) / maxCo2) * iH, 4);
            const year0Y = PT + iH - year0H;
            return (
              <line
                x1={gridStart} y1={year0Y} x2={gridEnd} y2={year0Y}
                stroke="#15803d" strokeWidth={2.5} strokeDasharray="8,4" opacity={0.95}
                style={{ pointerEvents: "none" }}
              />
            );
          })()}

          {/* Trend Line */}
          <path d={linePath} fill="none" stroke="url(#lineGrad)" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" opacity={0.85} style={{ pointerEvents: "none" }} />

          {/* Trend Line Dots */}
          {linePoints.map((lp, i) => {
            const dotCycle = displayPts[i].year_at === 0 ? 0 : Math.floor((displayPts[i].year_at - 1) / 7);
            const col = getCycleColor(dotCycle);
            return (
              <circle key={displayPts[i].year_at} cx={lp.x} cy={lp.y} r={2.5} fill="#fff" stroke={col.bot} strokeWidth={1.5} opacity={0.9} style={{ pointerEvents: "none" }} />
            );
          })}

          {/* X-axis labels (cycle boundary) */}
          {displayPts.map((p, i) => {
            // Show a label every 7 years, starting from the first year (year 0)
            if (i % 7 !== 0) return null;

            const x = startX + i * (barW + gap) + barW / 2;
            const isFirst = i === 0;
            return (
              <g key={p.year_at}>
                {/* อายุ — แถวแรกใส่คำว่า "อายุ" นำหน้า */}
                {showAge && (
                  <text x={x} y={PT + iH + (compact ? 20 : 28)} textAnchor="middle" fontSize={axisFontSize} fill="#475569" fontWeight={700}>
                    {isFirst ? `อายุ ${p.age}` : p.age}
                  </text>
                )}
                {/* พ.ศ. — แถวแรกใส่คำว่า "พ.ศ." นำหน้า */}
                <text x={x} y={PT + iH + (compact ? (showAge ? 42 : 22) : (showAge ? 58 : 30))} textAnchor="middle" fontSize={axisFontSize} fill="#94a3b8" fontWeight={500}>
                  {isFirst ? `พ.ศ. ${p.yearBE}` : p.yearBE}
                </text>
              </g>
            );
          })}

        </svg>

        {/* Tooltip — Portal at document.body (position:fixed) to escape overflow:hidden ancestors */}
        {hoverIdx !== null && hoveredPt && wrapperRef.current && typeof window !== "undefined" && (() => {
          const rect = wrapperRef.current!.getBoundingClientRect();
          const scale = rect.width / W;

          const p = hoveredPt;
          const hoverDisplayCycle = p.year_at === 0 ? 0 : Math.floor((p.year_at - 1) / 7);
          const col = getCycleColor(hoverDisplayCycle);
          const bh = Math.max(((p.co2 || 0) / maxCo2) * iH, 4);
          const xSvg = startX + hoverIdx * (barW + gap) + barW / 2;
          const ySvg = PT + iH - bh;

          const xFixed = rect.left + xSvg * scale;
          const yFixed = rect.top + ySvg * scale;
          const xPct = xSvg / W * 100;
          const translateX = xPct > 70 ? "-90%" : xPct < 30 ? "-10%" : "-50%";

          const co2Val = formatCarbon(p.co2 || 0);
          const co2Ci = formatCiCarbon(p.ci || 0);
          const gainVal = formatCarbon(p.gainValue || 0);
          const gainCiVal = formatCiCarbon(p.gainCi || 0);

          const tooltipBottomY = yFixed - 10;

          return createPortal(
            <div style={{ zIndex: 9999, pointerEvents: "none" }}>
              <div style={{
                position: "fixed",
                left: xFixed,
                top: tooltipBottomY,
                transform: `translate(${translateX}, -100%)`,
                background: "#082f20",
                borderRadius: 8,
                borderTop: `3px solid ${col.top}`,
                boxShadow: "0 4px 16px rgba(0,0,0,0.45)",
                color: "#fff",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                padding: "8px 12px 10px",
                boxSizing: "border-box",
                fontFamily: "inherit",
                gap: 5,
                minWidth: 148,
              }}>
              <div style={{ color: col.top, fontSize: 12, fontWeight: 700, letterSpacing: "0.02em" }}>
                ปีที่ {p.year_at}
              </div>
              <div style={{ textAlign: "center" }}>
                <div style={{ color: "#fff", fontSize: 11, fontWeight: 600, marginBottom: 1, opacity: 0.8 }}>
                  คาร์บอนสะสม
                </div>
                <div style={{ display: "flex", alignItems: "baseline", justifyContent: "center", gap: 3 }}>
                  <span style={{ fontSize: 18, fontWeight: 800, color: "#fff", lineHeight: 1 }}>
                    {co2Val}
                  </span>
                  <span style={{ fontSize: 14, color: "rgba(255,255,255,0.6)", fontWeight: 600 }}>
                    ± {co2Ci}
                  </span>
                </div>
              </div>
              <div style={{ width: "80%", height: 1, background: "rgba(255,255,255,0.12)" }} />
              <div style={{ textAlign: "center" }}>
                <div style={{ fontSize: 11, color: "rgba(56,189,248,0.9)", fontWeight: 600, marginBottom: 1 }}>
                  คาร์บอนกักเก็บ
                </div>
                <div style={{ display: "flex", alignItems: "baseline", justifyContent: "center", gap: 3 }}>
                  <span style={{ fontSize: 18, fontWeight: 800, color: "#38bdf8", lineHeight: 1 }}>
                    {gainVal}
                  </span>
                  <span style={{ fontSize: 14, color: "rgba(56,189,248,0.9)", fontWeight: 600 }}>
                    ± {gainCiVal}
                  </span>
                </div>
              </div>
              </div>
              <div style={{
                position: "fixed",
                left: xFixed,
                top: tooltipBottomY + 1,
                transform: "translate(-50%, 0)",
                width: 0,
                height: 0,
                borderLeft: "7px solid transparent",
                borderRight: "7px solid transparent",
                borderTop: "7px solid #082f20",
              }} />
            </div>,
            document.body
          );
        })()}
      </div>

      {/* Dual Range Slider for Window Selection */}
      {allPts.length > 1 && (
        <div style={{ marginTop: 12, padding: "0 12px", display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#17603a" }}>
              ช่วงปีที่แสดงผล
            </div>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#1e7a47" }}>
              พ.ศ. {allPts[minVal]?.yearBE ?? 0} - {allPts[maxVal]?.yearBE ?? 0}
            </div>
          </div>

          <div style={{ position: "relative", width: "100%", height: 24, display: "flex", alignItems: "center" }}>
            {/* Background track */}
            <div style={{ position: "absolute", width: "100%", height: 6, background: "#e2e8f0", borderRadius: 3, zIndex: 1 }} />
            {/* Selected track */}
            <div style={{
              position: "absolute",
              left: `calc(8px + ${actualMaxIdx > 0 ? (minVal / actualMaxIdx) : 0} * (100% - 16px))`,
              width: `calc(${actualMaxIdx > 0 ? ((maxVal - minVal) / actualMaxIdx) : 0} * (100% - 16px))`,
              height: 6,
              background: "#1e7a47",
              borderRadius: 3,
              zIndex: 2,
              transition: "left 0.1s, width 0.1s"
            }} />
            {staticSlider ? (
              // Same thumbs as .thumb-slider, as plain elements so an image capture shows them.
              [minVal, maxVal].map((v, k) => (
                <div key={k} style={{
                  position: "absolute",
                  left: `calc(8px + ${actualMaxIdx > 0 ? v / actualMaxIdx : 0} * (100% - 16px))`,
                  transform: "translateX(-50%)",
                  width: 16, height: 16, boxSizing: "border-box",
                  background: "#fff", border: "2px solid #1e7a47", borderRadius: "50%",
                  boxShadow: "0 2px 4px rgba(0,0,0,0.2)", zIndex: 4,
                }} />
              ))
            ) : (<>
              {/* Min Input */}
              <input
                type="range"
                min={0}
                max={actualMaxIdx}
                value={minVal}
                onChange={(e) => {
                  const value = Math.min(Number(e.target.value), maxVal - 1);
                  setRange([value, maxVal]);
                }}
                style={{
                  position: "absolute",
                  width: "100%",
                  zIndex: minVal > actualMaxIdx - 1 ? 4 : 3,
                  WebkitAppearance: "none",
                  appearance: "none",
                  background: "transparent",
                  pointerEvents: "none",
                  margin: 0
                }}
                className="thumb-slider"
              />
              {/* Max Input */}
              <input
                type="range"
                min={0}
                max={actualMaxIdx}
                value={maxVal}
                onChange={(e) => {
                  const value = Math.max(Number(e.target.value), minVal + 1);
                  setRange([minVal, value]);
                }}
                style={{
                  position: "absolute",
                  width: "100%",
                  zIndex: 3,
                  WebkitAppearance: "none",
                  appearance: "none",
                  background: "transparent",
                  pointerEvents: "none",
                  margin: 0
                }}
                className="thumb-slider"
              />
            </>)}
          </div>

          {/* Ticks underneath the track */}
          <div style={{ position: "relative", width: "100%", height: 16, marginTop: -6 }}>
            {allPts.map((p, i) => {
              if (i % 7 !== 0) return null;

              return (
                <div key={p.year_at} style={{
                  position: "absolute",
                  left: `calc(8px + ${(i / actualMaxIdx)} * (100% - 16px))`,
                  transform: "translateX(-50%)",
                  fontSize: 11,
                  color: "#94a3b8",
                  fontWeight: 600
                }}>
                  {p.yearBE}
                </div>
              );
            })}
          </div>
        </div>
      )}
      <style>{`
        .thumb-slider::-webkit-slider-thumb {
          pointer-events: auto;
          -webkit-appearance: none;
          width: 16px;
          height: 16px;
          background: #fff;
          border: 2px solid #1e7a47;
          border-radius: 50%;
          cursor: pointer;
          box-shadow: 0 2px 4px rgba(0,0,0,0.2);
        }
        .thumb-slider::-moz-range-thumb {
          pointer-events: auto;
          width: 16px;
          height: 16px;
          background: #fff;
          border: 2px solid #1e7a47;
          border-radius: 50%;
          cursor: pointer;
          box-shadow: 0 2px 4px rgba(0,0,0,0.2);
        }
      `}</style>
    </div>
  );
}
