"use client";

import { useRef } from "react";
import { Sprout, TreeDeciduous } from "lucide-react";
import { CarbonBarChart, CHART_DEFAULT_BARS } from "@/app/components/organisms/ParcelResultsPanel/CarbonBarChart";
import { carbon2, ciCarbon2, formatArea, formatCarbon, formatCiCarbon } from "@/lib/utils";
import type { SavedPlot } from "./types";
import type { SimBaseRow } from "./simulationRequest";
import { PLOT_CREDITS_SUBTITLE, PLOT_CREDITS_TITLE, PlotTable, type EconomicsScenarioInput } from "./EconomicSimulationPanel";
import { ProjectStatsPanel, combineProjectPoints } from "./ProjectCarbonSummary";
import { plotDisplayArea } from "./plotArea";
import { formatPlotCoordinate, formatPlotLocation } from "./plotLocation";
import { plantStatusLabel } from "./PlantStatusIcon";
import { buildCarbonCreditRows, paginate } from "./plotReportRows";
import {
  CREDIT_ROWS_FIRST_PAGE, CREDIT_ROWS_PER_PAGE, GAIN, MUTED,
  CarbonCreditTable, InfoGrid, PdfDownloadButton, ReportPage, SectionTitle, TverSummarySection,
  safeFileName, useCreatedAt, useReportEconomics, useReportReady, type ReportInfoItem,
} from "./pdfReportKit";

const TITLE = "รายงานคาร์บอนกักเก็บรายโครงการ";
/** Plot-table rows per page (the first page also holds ข้อมูลโครงการ). */
const PLOT_ROWS_FIRST_PAGE = 30;
const PLOT_ROWS_PER_PAGE = 40;

// "คาร์บอนเครดิตรายแปลง" layout, in CSS px. A page's body is what's left between
// the header and footer; its rows are the panel’s own in PDF mode (value + CI line), ~37px; 40 leaves slack.
const PAGE_BODY_H = 975;
const YEAR_ROW_H = 22;
const YEAR_TABLE_FIXED_H = 25 + 34;          // title + header of a yearly-table page
const YEAR_TABLE_CAPTION_H = 45;             // caption, first yearly-table page only
const PLOT_CREDIT_FIXED_H = 24 + 48 + 28 + 40; // gap + title/subtitle + header + note
const PLOT_CREDIT_ROW_H = 40;
/** Below this many rows, the section starts on its own page instead of squeezing in. */
const PLOT_CREDIT_MIN_ROWS = 3;

const isPlotProcessed = (plot: SavedPlot) =>
  plot.processed === true || (plot.carbonProfile && plot.carbonProfile.length > 0) || plot.carbonTotal > 0;

/** A plot's carbon stock this year (± CI), the same year the project chart's baseline uses. */
function plotCarbonNow(plot: SavedPlot): { value: number; ci: number } | null {
  if (!isPlotProcessed(plot)) return null;
  const yearBE = new Date().getFullYear() + 543;
  const pts = plot.carbonProfile ?? [];
  const pt = pts.find((p) => p.yearBE === yearBE) ?? pts.find((p) => p.year_at === 0);
  if (pt) return { value: carbon2(pt.co2 || 0), ci: ciCarbon2(pt.ci || 0) };
  return plot.carbonTotal > 0 ? { value: carbon2(plot.carbonTotal), ci: 0 } : null;
}

type ReportProps = {
  plots: SavedPlot[];
  projectName: string;
  /** The project's economics rows; null when the project can't be simulated (see note). */
  simRows: SimBaseRow[] | null;
  /** Why there is no T-VER result, or a caveat about it (e.g. plots left out). */
  simNote: string | null;
  /** The economics panel's settings when the PDF is made; null = the panel's defaults. */
  scenario: EconomicsScenarioInput | null;
};

function ProjectReport({ plots, projectName, simRows, simNote, scenario, onReady }: ReportProps & {
  onReady: (pages: HTMLElement[]) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { econ, failed } = useReportEconomics(simRows, scenario);
  const created = useCreatedAt();
  useReportReady(econ !== undefined, rootRef, onReady);

  const { combinedPts, totalNow, ciNow, initialMaxYearBE } = combineProjectPoints(plots);
  const rows = buildCarbonCreditRows(combinedPts, econ?.result.schedule ?? null, false);
  const creditPages = paginate(rows, CREDIT_ROWS_FIRST_PAGE, CREDIT_ROWS_PER_PAGE);

  const plotRows = plots.map((plot, i) => ({ plot, no: i + 1, area: plotDisplayArea(plot).rai, carbon: plotCarbonNow(plot) }));
  const plotPages = paginate(plotRows, PLOT_ROWS_FIRST_PAGE, PLOT_ROWS_PER_PAGE);
  const totalArea = plotRows.reduce((s, r) => s + r.area, 0);
  const totalTrees = plots.reduce((s, p) => s + (p.trees || 0), 0);
  const provinces = [...new Set(plots.map((p) => p.provinceName).filter(Boolean))].map((n) => `จ.${n}`).join(", ");

  const info: ReportInfoItem[] = [
    { label: "ชื่อโครงการ", value: projectName },
    { label: "จำนวนแปลง", value: `${plots.length.toLocaleString("th-TH")} แปลง` },
    { label: "พื้นที่รวม", value: `${formatArea(totalArea)} ไร่` },
    { label: "จำนวนต้นรวม", value: totalTrees > 0 ? `${totalTrees.toLocaleString("th-TH")} ต้น` : "" },
    { label: "ที่ตั้ง", value: provinces },
    { label: "คาร์บอนสะสมปีปัจจุบัน", value: `${formatCarbon(totalNow)} ± ${formatCiCarbon(ciNow)} tCO₂eq` },
  ];

  const econNote = failed ? "ไม่สามารถคำนวณความคุ้มค่าโครงการได้ในขณะนี้ จึงแสดงเฉพาะคาร์บอน" : simNote;
  // คาร์บอนเครดิตรายแปลง: after the yearly table — in the space left on its last
  // page when a few rows fit, then on pages of its own.
  const plotStatusById = Object.fromEntries(plots.map((p) => [p.id, p.plantStatus])) as Record<string, string | undefined>;
  const creditPlotCount = econ?.plots.length ?? 0;
  const lastYearRows = creditPages[creditPages.length - 1].length;
  const lastYearUsed = YEAR_TABLE_FIXED_H + (creditPages.length === 1 ? YEAR_TABLE_CAPTION_H : 0) + (lastYearRows + 1) * YEAR_ROW_H;
  const fitOnLast = Math.max(0, Math.floor((PAGE_BODY_H - lastYearUsed - PLOT_CREDIT_FIXED_H) / PLOT_CREDIT_ROW_H));
  const perPage = Math.floor((PAGE_BODY_H - PLOT_CREDIT_FIXED_H) / PLOT_CREDIT_ROW_H);
  const firstChunk = fitOnLast >= Math.min(PLOT_CREDIT_MIN_ROWS, creditPlotCount) ? Math.min(fitOnLast, creditPlotCount) : 0;
  const plotCreditSlices: [number, number][] = [];
  if (firstChunk > 0) plotCreditSlices.push([0, firstChunk]);
  for (let i = firstChunk; i < creditPlotCount; i += perPage) plotCreditSlices.push([i, Math.min(i + perPage, creditPlotCount)]);
  const sharesLastPage = firstChunk > 0;
  const plotCreditSection = (slice: [number, number], first: boolean) => econ && (
    <div style={{ marginTop: first && sharesLastPage ? 24 : 0 }}>
      <SectionTitle title={PLOT_CREDITS_TITLE} sub={first ? `${creditPlotCount.toLocaleString("th-TH")} แปลง` : "(ต่อ)"} />
      {first && <div style={{ fontSize: 10, color: MUTED, margin: "-4px 0 8px" }}>{PLOT_CREDITS_SUBTITLE}</div>}
      <PlotTable data={econ} isMobile={false} pdf plantStatusById={plotStatusById} slice={slice} showNote={slice[1] === creditPlotCount} />
    </div>
  );
  const extraPlotCreditPages = plotCreditSlices.slice(sharesLastPage ? 1 : 0);

  const total = plotPages.length + 1 + creditPages.length + extraPlotCreditPages.length;
  const frame = { title: TITLE, subject: projectName, total, created };

  const th: React.CSSProperties = { padding: "6px 6px", fontWeight: 700, fontSize: 10, color: "#fff", background: GAIN, textAlign: "left", lineHeight: 1.3, verticalAlign: "bottom" };
  const td: React.CSSProperties = { padding: "3px 6px", fontSize: 10.5, borderBottom: "1px solid #eef2f0", height: 20, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };
  // สถานะแปลง icon in the table, explained in the legend under it. (No processing-status
  // column: the download is only offered once every plot is processed.)
  const statusIcon = (status?: string, size = 13) =>
    status === "replanting" ? <Sprout size={size} color={GAIN} aria-hidden="true" style={{ verticalAlign: "middle" }} />
      : status === "existing" ? <TreeDeciduous size={size} color={GAIN} aria-hidden="true" style={{ verticalAlign: "middle" }} />
      : <span style={{ color: "#94a3b8" }}>—</span>;
  const legendItem = (mark: React.ReactNode, label: string) => (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, marginRight: 10 }}>{mark}{label}</span>
  );
  const legend = (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 18px", marginTop: 6, fontSize: 9.5, color: MUTED }}>
      <span><b style={{ fontWeight: 700 }}>สถานะแปลง:</b>{" "}
        {legendItem(statusIcon("replanting", 11), plantStatusLabel("replanting"))}
        {legendItem(statusIcon("existing", 11), plantStatusLabel("existing"))}
      </span>
    </div>
  );

  return (
    <div ref={rootRef} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      {/* Page 1..: ข้อมูลโครงการ + รายการแปลง */}
      {plotPages.map((chunk, pi) => (
        <ReportPage key={`plots-${pi}`} {...frame} n={1 + pi}>
          {pi === 0 && <>
            <SectionTitle title="ข้อมูลโครงการ" />
            <InfoGrid items={info} />
          </>}
          <SectionTitle title="รายการแปลง" sub={pi > 0 ? "(ต่อ)" : `${plots.length.toLocaleString("th-TH")} แปลง`} />
          <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
            <colgroup>
              {/* ที่ตั้ง takes the remaining width so the full location fits on one line. */}
              <col style={{ width: 24 }} /><col style={{ width: 96 }} /><col /><col style={{ width: 104 }} /><col style={{ width: 50 }} />
              <col style={{ width: 44 }} /><col style={{ width: 108 }} />
            </colgroup>
            <thead>
              <tr>
                <th style={th}>#</th>
                <th style={th}>ข้อมูลแปลง</th>
                <th style={th}>ที่ตั้ง</th>
                <th style={th}>พิกัด (lat, lon)</th>
                <th style={{ ...th, textAlign: "right" }}>พื้นที่ (ไร่)</th>
                <th style={{ ...th, textAlign: "center" }}>สถานะ<br />แปลง</th>
                <th style={{ ...th, textAlign: "right" }}>คาร์บอนสะสมปีปัจจุบัน<br />(tCO₂eq)</th>
              </tr>
            </thead>
            <tbody>
              {chunk.map(({ plot, no, area, carbon }) => (
                <tr key={plot.id}>
                  <td style={{ ...td, color: MUTED }}>{no}</td>
                  <td style={td}>{plot.plotNote || <span style={{ color: "#94a3b8" }}>—</span>}</td>
                  <td style={td}>{formatPlotLocation(plot) || <span style={{ color: "#94a3b8" }}>—</span>}</td>
                  <td style={{ ...td, fontVariantNumeric: "tabular-nums", color: MUTED }}>{formatPlotCoordinate(plot) || "—"}</td>
                  <td style={{ ...td, textAlign: "right" }}>{formatArea(area)}</td>
                  <td style={{ ...td, textAlign: "center" }}>{statusIcon(plot.plantStatus)}</td>
                  <td style={{ ...td, textAlign: "right" }}>
                    {carbon ? <>{formatCarbon(carbon.value)}<span style={{ color: "#94a3b8", fontSize: 9, marginLeft: 3 }}>± {formatCiCarbon(carbon.ci)}</span></> : "–"}
                  </td>
                </tr>
              ))}
              {pi === plotPages.length - 1 && (
                <tr>
                  <td colSpan={4} style={{ ...td, fontWeight: 800, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` }}>รวม {plots.length.toLocaleString("th-TH")} แปลง</td>
                  <td style={{ ...td, textAlign: "right", fontWeight: 800, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` }}>{formatArea(totalArea)}</td>
                  <td style={{ ...td, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` }} />
                  <td style={{ ...td, textAlign: "right", fontWeight: 800, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` }}>
                    {formatCarbon(totalNow)}<span style={{ color: "#94a3b8", fontSize: 9, marginLeft: 3 }}>± {formatCiCarbon(ciNow)}</span>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {legend}
        </ReportPage>
      ))}

      {/* ปริมาณคาร์บอนรวม — chart on top, ข้อมูลที่ใช้ในการประมวลผล below (both full width), then the T-VER summary */}
      <ReportPage {...frame} n={plotPages.length + 1}>
        <SectionTitle title="ปริมาณคาร์บอนรวม" />
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <CarbonBarChart pts={combinedPts} isMobile={false} showAge={false} title="ปริมาณคาร์บอนสะสม (tCO₂eq/โครงการ)"
            initialMaxYearBE={initialMaxYearBE} baseline={{ value: totalNow, ci: ciNow }} staticSlider initialBars={CHART_DEFAULT_BARS} height={272} />
          <div style={{ border: "1px solid rgba(30,122,71,0.15)", borderRadius: 16, overflow: "hidden" }}>
            <ProjectStatsPanel plots={plots} combinedPts={combinedPts} isMobile={false} pdfLayout />
          </div>
        </div>
        <TverSummarySection econ={econ} note={econNote} scenario={scenario} />
      </ReportPage>

      {/* ตารางสรุปคาร์บอนกักเก็บและคาร์บอนเครดิตรายปี */}
      {creditPages.map((chunk, pi) => (
        <ReportPage key={`credit-${pi}`} {...frame} n={plotPages.length + 2 + pi}>
          <CarbonCreditTable rows={chunk} first={pi === 0} econ={econ} showAge={false} note={econ ? null : econNote} scenario={scenario}
            rangeText="ผลรวมทุกแปลง ตั้งแต่ปีปัจจุบันถึงปีสุดท้ายของกราฟ" />
          {sharesLastPage && pi === creditPages.length - 1 && plotCreditSection(plotCreditSlices[0], true)}
        </ReportPage>
      ))}

      {/* คาร์บอนเครดิตรายแปลง — the economics panel's per-plot table, on pages of its own */}
      {extraPlotCreditPages.map((slice, i) => (
        <ReportPage key={`plot-credit-${i}`} {...frame} n={plotPages.length + 2 + creditPages.length + i}>
          {plotCreditSection(slice, !sharesLastPage && i === 0)}
        </ReportPage>
      ))}
    </div>
  );
}

/** "ดาวน์โหลดข้อมูลคาร์บอนโครงการ (PDF)". */
export function ProjectPdfDownloadButton({ disabled, ...props }: ReportProps & { disabled?: boolean }) {
  return (
    <PdfDownloadButton
      label="ดาวน์โหลดข้อมูลคาร์บอนโครงการ (PDF)"
      fileName={`KeptCarbon_${safeFileName(props.projectName)}_${new Date().toISOString().slice(0, 10)}`}
      disabled={disabled}
      disabledTitle="กรุณาประเมินคาร์บอนกักเก็บให้ครบทุกแปลงก่อนดาวน์โหลดรายงาน"
      renderReport={(onReady) => <ProjectReport {...props} onReady={onReady} />}
    />
  );
}
