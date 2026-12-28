"use client";

import { useRef } from "react";
import { CarbonBarChart } from "@/app/components/organisms/ParcelResultsPanel/CarbonBarChart";
import { carbon2, ciCarbon2, formatArea, formatCarbon, formatCiCarbon } from "@/lib/utils";
import type { SavedPlot } from "./types";
import type { SimBaseRow } from "./simulationRequest";
import type { EconomicsScenarioInput } from "./EconomicSimulationPanel";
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
  const processed = plots.filter(isPlotProcessed).length;
  const provinces = [...new Set(plots.map((p) => p.provinceName).filter(Boolean))].map((n) => `จ.${n}`).join(", ");

  const info: ReportInfoItem[] = [
    { label: "ชื่อโครงการ", value: projectName },
    { label: "จำนวนแปลง", value: `${plots.length.toLocaleString("th-TH")} แปลง` },
    { label: "พื้นที่รวม", value: `${formatArea(totalArea)} ไร่` },
    { label: "จำนวนต้นรวม", value: totalTrees > 0 ? `${totalTrees.toLocaleString("th-TH")} ต้น` : "" },
    { label: "สถานะการประมวลผล", value: `ประมวลผลแล้ว ${processed}/${plots.length} แปลง` },
    { label: "ที่ตั้ง", value: provinces },
    { label: "คาร์บอนสะสมปีปัจจุบัน", value: `${formatCarbon(totalNow)} ± ${formatCiCarbon(ciNow)} tCO₂eq` },
  ];

  const econNote = failed ? "ไม่สามารถคำนวณความคุ้มค่าโครงการได้ในขณะนี้ จึงแสดงเฉพาะคาร์บอน" : simNote;
  const total = plotPages.length + 1 + creditPages.length;
  const frame = { title: TITLE, subject: projectName, total, created };

  const th: React.CSSProperties = { padding: "6px 6px", fontWeight: 700, fontSize: 10, color: "#fff", background: GAIN, textAlign: "left", lineHeight: 1.3, verticalAlign: "bottom" };
  const td: React.CSSProperties = { padding: "3px 6px", fontSize: 10.5, borderBottom: "1px solid #eef2f0", height: 20, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };
  const badge = (ok: boolean) => (
    <span style={{
      display: "inline-block", fontSize: 9, fontWeight: 700, borderRadius: 999, padding: "0 6px",
      color: ok ? GAIN : "#d97706", background: ok ? "#edfaf3" : "rgba(245,158,11,0.1)",
      border: `1px solid ${ok ? "#d7ede1" : "rgba(245,158,11,0.3)"}`,
    }}>{ok ? "ประมวลผลแล้ว" : "ยังไม่ประมวลผล"}</span>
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
              <col style={{ width: 26 }} /><col /><col style={{ width: 128 }} /><col style={{ width: 110 }} /><col style={{ width: 56 }} />
              <col style={{ width: 60 }} /><col style={{ width: 82 }} /><col style={{ width: 112 }} />
            </colgroup>
            <thead>
              <tr>
                <th style={th}>#</th>
                <th style={th}>ข้อมูลแปลง</th>
                <th style={th}>ที่ตั้ง</th>
                <th style={th}>พิกัด (lat, lon)</th>
                <th style={{ ...th, textAlign: "right" }}>พื้นที่ (ไร่)</th>
                <th style={{ ...th, textAlign: "center" }}>สถานะแปลง</th>
                <th style={{ ...th, textAlign: "center" }}>สถานะการประมวลผล</th>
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
                  <td style={{ ...td, textAlign: "center" }}>{plantStatusLabel(plot.plantStatus)}</td>
                  <td style={{ ...td, textAlign: "center" }}>{badge(isPlotProcessed(plot))}</td>
                  <td style={{ ...td, textAlign: "right" }}>
                    {carbon ? <>{formatCarbon(carbon.value)}<span style={{ color: "#94a3b8", fontSize: 9, marginLeft: 3 }}>± {formatCiCarbon(carbon.ci)}</span></> : "–"}
                  </td>
                </tr>
              ))}
              {pi === plotPages.length - 1 && (
                <tr>
                  <td colSpan={4} style={{ ...td, fontWeight: 800, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` }}>รวม {plots.length.toLocaleString("th-TH")} แปลง</td>
                  <td style={{ ...td, textAlign: "right", fontWeight: 800, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` }}>{formatArea(totalArea)}</td>
                  <td colSpan={2} style={{ ...td, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` }} />
                  <td style={{ ...td, textAlign: "right", fontWeight: 800, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` }}>
                    {formatCarbon(totalNow)}<span style={{ color: "#94a3b8", fontSize: 9, marginLeft: 3 }}>± {formatCiCarbon(ciNow)}</span>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </ReportPage>
      ))}

      {/* ปริมาณคาร์บอนรวม — the project page's block (chart | ข้อมูลที่ใช้ในการประมวลผล) + T-VER summary */}
      <ReportPage {...frame} n={plotPages.length + 1}>
        <SectionTitle title="ปริมาณคาร์บอนรวม" />
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, alignItems: "stretch" }}>
          <div style={{ minWidth: 0 }}>
            <CarbonBarChart pts={combinedPts} isMobile={false} narrowMode showAge={false} title="ปริมาณคาร์บอนสะสม (tCO₂eq/โครงการ)"
              initialMaxYearBE={initialMaxYearBE} baseline={{ value: totalNow, ci: ciNow }} staticSlider />
          </div>
          <div style={{ minWidth: 0, border: "1px solid rgba(30,122,71,0.15)", borderRadius: 16, overflow: "hidden" }}>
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
