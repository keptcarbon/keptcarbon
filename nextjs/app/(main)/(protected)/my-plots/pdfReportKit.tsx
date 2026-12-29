"use client";

/**
 * Shared parts of the plot and project PDF reports: an off-screen A4 layout
 * whose pages are captured as images (the browser draws the Thai text) and
 * saved as one PDF.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileDown, Loader2 } from "lucide-react";
import { simulateEconomics, type CarbonEconomicsResponse } from "@/lib/carbon-api";
import { formatCarbon, formatCiCarbon } from "@/lib/utils";
import type { SimBaseRow } from "./simulationRequest";
import {
  CREDITING_YEARS, SummaryTiles, defaultScenario, economicsRequest, fmt, fmtBaht, fmtCredits, roundYears, signed,
  type EconomicsScenarioInput,
} from "./EconomicSimulationPanel";
import type { CarbonCreditRow } from "./plotReportRows";

/** A4 at 96 dpi, in CSS px. Each page is captured as one image filling a PDF page. */
export const PAGE_W = 794;
export const PAGE_H = 1123;
export const PAD_X = 44;
export const CONTENT_W = PAGE_W - PAD_X * 2;

export const INK = "#17603a";
export const GAIN = "#1e7a47";
export const LOSS = "#eb6834";
export const MUTED = "#64748b";
const FONT = "var(--font-noto-sans-thai), 'Noto Sans Thai', sans-serif";

export type ReportInfoItem = { label: string; value: string };

// Money and credits use the economics panel's own formatters, so the PDF prints what the page shows.
/** Baht as the panel shows it; "–" for zero so quiet years stay readable. */
const baht = (v: number) => (v === 0 ? "–" : fmtBaht(v));
const tone = (v: number) => (v > 0 ? GAIN : v < 0 ? LOSS : "#334155");

/** Fixed when the export starts, so every page shows the same date and time. */
export function useCreatedAt() {
  const [at] = useState(() => new Date());
  return {
    date: at.toLocaleDateString("th-TH", { year: "numeric", month: "long", day: "numeric" }),
    time: at.toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit", hour12: false }),
  };
}

/** One A4 page: logo + report title, the subject on the right, and the footer with time and page number. */
export function ReportPage({ title, subject, n, total, created, children }: {
  title: string;
  subject: string;
  n: number;
  total: number;
  created: { date: string; time: string };
  children: React.ReactNode;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (bodyRef.current) fitPageBody(bodyRef.current); });
  return (
    <div data-pdf-page style={{
      width: PAGE_W, height: PAGE_H, background: "#fff", position: "relative", boxSizing: "border-box",
      padding: `36px ${PAD_X}px 56px`, fontFamily: FONT, color: "#1e293b", overflow: "hidden",
      display: "flex", flexDirection: "column",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderBottom: `2px solid ${GAIN}`, paddingBottom: 10, marginBottom: 18 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/assets/img/keptcarbon-logo.png" alt="" style={{ height: 30 }} />
          <div style={{ fontSize: 16, fontWeight: 800, color: INK }}>{title}</div>
        </div>
        <div style={{ fontSize: 11, color: MUTED, textAlign: "right" }}>{subject}</div>
      </div>
      <div ref={bodyRef} data-pdf-body style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
        <div>{children}</div>
      </div>
      <div style={{ position: "absolute", left: PAD_X, right: PAD_X, bottom: 22, display: "flex", justifyContent: "space-between", fontSize: 10, color: "#94a3b8", borderTop: "1px solid #e2e8f0", paddingTop: 6 }}>
        <span>KeptCarbon · สร้างเมื่อ {created.date} เวลา {created.time} น.</span>
        <span>หน้า {n}/{total}</span>
      </div>
    </div>
  );
}

/**
 * Safety net: if a page's content is taller than the space above the footer,
 * scale it down to fit rather than cut it off at the bottom.
 */
function fitPageBody(body: HTMLElement) {
  const inner = body.firstElementChild as HTMLElement | null;
  if (!inner) return;
  inner.style.transform = "";
  const avail = body.clientHeight;
  const need = inner.scrollHeight;
  if (avail > 0 && need > avail + 1) {
    inner.style.transformOrigin = "top center";
    inner.style.transform = `scale(${avail / need})`;
  }
}

export function SectionTitle({ title, sub }: { title: string; sub?: string }) {
  return (
    <div style={{ display: "flex", alignItems: "baseline", gap: 8, margin: "0 0 8px" }}>
      <div style={{ fontSize: 15, fontWeight: 800, color: INK }}>{title}</div>
      {sub && <div style={{ fontSize: 11, color: MUTED }}>{sub}</div>}
    </div>
  );
}

/** Label/value pairs in two columns. */
export function InfoGrid({ items }: { items: ReportInfoItem[] }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", columnGap: 24, rowGap: 0, marginBottom: 22, border: "1px solid #e2e8f0", borderRadius: 8, padding: "6px 14px" }}>
      {items.map((it) => (
        <div key={it.label} style={{ display: "flex", gap: 8, padding: "5px 0", borderBottom: "1px dashed #eef2f0", fontSize: 11.5 }}>
          <span style={{ color: MUTED, flex: "0 0 128px" }}>{it.label}</span>
          <span style={{ fontWeight: 700, color: "#0f172a" }}>{it.value || "—"}</span>
        </div>
      ))}
    </div>
  );
}

/** Key-order-independent form of a scenario, to tell whether it is the panel's defaults. */
const canonical = (q: EconomicsScenarioInput) => JSON.stringify({
  once: [q.once.pdd, q.once.validation],
  rounds: roundYears(q.rounds).map((y) => [y, q.rounds[y].price, q.rounds[y].monitoring, q.rounds[y].verification]),
  rate: q.rate,
});

/** The scenario in words: whether it is the defaults, its MRV years, and every setting on one line. */
export function describeScenario(scenario: EconomicsScenarioInput | null) {
  const q = scenario ?? defaultScenario();
  const usingDefaults = canonical(q) === canonical(defaultScenario());
  const mrvYears = roundYears(q.rounds);
  const roundsList = mrvYears.map((y) => q.rounds[y]);
  const sameRounds = roundsList.every((rd) => JSON.stringify(rd) === JSON.stringify(roundsList[0]));
  const roundText = (rd: (typeof roundsList)[number]) =>
    `ราคาขาย ${fmt(rd.price)} บาท/tCO₂eq, ค่ารายงานติดตามผล ${fmt(rd.monitoring)} + ค่าทวนสอบ ${fmt(rd.verification)} บาท`;
  const settings = [
    mrvYears.length > 0 ? `ทวนสอบ (MRV) ${mrvYears.length} ครั้ง: ปีที่ ${mrvYears.join(", ")}` : "ไม่มีการทวนสอบ (MRV)",
    `ค่าจัดทำ PDD ${fmt(q.once.pdd)} + ค่าขึ้นทะเบียน Validation ${fmt(q.once.validation)} บาท (ครั้งเดียว)`,
    ...(mrvYears.length === 0 ? [] : sameRounds
      ? [`${roundText(roundsList[0])} ต่อรอบ`]
      : mrvYears.map((y) => `ปีที่ ${y}: ${roundText(q.rounds[y])}`)),
    `อัตราคิดลด ${fmt(q.rate, Number.isInteger(q.rate) ? 0 : 2)}%`,
  ].join(" · ");
  return { q, usingDefaults, label: usingDefaults ? "ค่าเริ่มต้น" : "ตามการจำลองของผู้ใช้", mrvYears, settings };
}

/**
 * The economics result for a scenario — exactly the panel's request, so every
 * figure matches the page. rows null = nothing to simulate (econ null at once).
 * econ stays undefined while loading.
 */
export function useReportEconomics(rows: SimBaseRow[] | null, scenario: EconomicsScenarioInput | null) {
  const [econ, setEcon] = useState<CarbonEconomicsResponse | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!rows) { setEcon(null); return; }
    const ctrl = new AbortController();
    simulateEconomics(economicsRequest(rows, describeScenario(scenario).q), ctrl.signal)
      .then(setEcon)
      .catch(() => { if (!ctrl.signal.aborted) { setFailed(true); setEcon(null); } });
    return () => ctrl.abort();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- the report only lives for one export
  return { econ, failed };
}

/** Calls onReady with the report's pages once `ready`, fonts are loaded and the chart has settled. */
export function useReportReady(ready: boolean, rootRef: React.RefObject<HTMLElement | null>, onReady: (pages: HTMLElement[]) => void) {
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    // The chart applies its initial year range in an effect: wait two frames for it.
    document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(() => {
      if (cancelled || !rootRef.current) return;
      // Re-fit now that web fonts and the chart's year range have settled.
      rootRef.current.querySelectorAll<HTMLElement>("[data-pdf-body]").forEach(fitPageBody);
      onReady(Array.from(rootRef.current.querySelectorAll<HTMLElement>("[data-pdf-page]")));
    })));
    return () => { cancelled = true; };
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** "สรุปความคุ้มค่าโครงการคาร์บอนเครดิต (T-VER)": the panel's own summary tiles and the settings behind them. */
export function TverSummarySection({ econ, note, scenario }: {
  econ: CarbonEconomicsResponse | null | undefined;
  note: string | null;
  scenario: EconomicsScenarioInput | null;
}) {
  const s = describeScenario(scenario);
  return (
    <div style={{ marginTop: 18 }}>
      <SectionTitle title="สรุปความคุ้มค่าโครงการคาร์บอนเครดิต (T-VER)" sub={`ระยะเวลาคิดเครดิต ${CREDITING_YEARS} ปี · ${s.label}`} />
      {note && <div style={{ fontSize: 12, color: econ ? MUTED : LOSS, marginBottom: 6 }}>{note}</div>}
      {econ && <SummaryTiles data={econ} isMobile={false} />}
      <div style={{ fontSize: 10, color: MUTED, marginTop: 6, lineHeight: 1.6 }}>
        เงื่อนไข: เริ่มโครงการปีนี้และไม่ตัดหรือปลูกทดแทนระหว่างโครงการ · {s.settings}
      </div>
    </div>
  );
}

/** Table rows per page (the first table page also holds the caption). */
export const CREDIT_ROWS_FIRST_PAGE = 36;
export const CREDIT_ROWS_PER_PAGE = 40;

/** One page's part of "ตารางสรุปคาร์บอนกักเก็บและคาร์บอนเครดิตรายปี". */
export function CarbonCreditTable({ rows, first, econ, showAge, rangeText, note, scenario }: {
  rows: CarbonCreditRow[];
  /** The first table page: full title and caption. */
  first: boolean;
  econ: CarbonEconomicsResponse | null | undefined;
  /** With an อายุ column (a single plot with known age). */
  showAge: boolean;
  /** Which years the table covers, for the caption. */
  rangeText: string;
  note: string | null;
  scenario: EconomicsScenarioInput | null;
}) {
  const r = econ?.result ?? null;
  const sc = describeScenario(scenario);
  const th: React.CSSProperties = { padding: "6px 6px", fontWeight: 700, fontSize: 10, color: "#fff", background: GAIN, textAlign: "right", lineHeight: 1.3, verticalAlign: "bottom" };
  const td: React.CSSProperties = { padding: "3px 6px", fontSize: 10.5, textAlign: "right", borderBottom: "1px solid #eef2f0", whiteSpace: "nowrap", height: 20 };
  const ci: React.CSSProperties = { color: "#94a3b8", fontSize: 9, marginLeft: 3 };
  const dash = (style: React.CSSProperties) => <td style={{ ...style, color: "#cbd5e1" }}>–</td>;

  const tableRow = (row: CarbonCreditRow, i: number) => {
    if (row.kind === "total") {
      const tot: React.CSSProperties = { ...td, fontWeight: 800, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` };
      return (
        <tr key={`total-${i}`}>
          <td style={{ ...tot, textAlign: "left" }} colSpan={showAge ? 4 : 3}>รวมระยะเวลาคิดเครดิต {CREDITING_YEARS} ปี</td>
          <td style={tot}>{r ? fmtCredits(r.total_credits_tCO2e) : "–"}</td>
          <td style={tot}>{r ? baht(r.total_cost_thb) : "–"}</td>
          <td style={tot}>{r ? baht(r.total_revenue_thb) : "–"}</td>
          <td style={{ ...tot, color: r ? tone(r.net_profit_thb) : undefined }}>{r ? signed(r.net_profit_thb) : "–"}</td>
          <td style={tot} />
        </tr>
      );
    }
    const { pt, s, afterPeriod } = row;
    const isRound = !!s?.is_verification;
    const base: React.CSSProperties = { ...td, background: isRound ? "#f0fdf4" : undefined, color: afterPeriod ? "#475569" : undefined };
    const money = (v: number | undefined, f: (n: number) => string, colored = false) =>
      s && v !== undefined ? <td style={{ ...base, color: colored ? tone(v) : base.color }}>{f(v)}</td> : dash(base);
    return (
      <tr key={pt.year_at}>
        <td style={{ ...base, textAlign: "left", fontWeight: 600 }}>
          {pt.yearBE}
          {isRound && <span style={{ marginLeft: 4, fontSize: 8.5, fontWeight: 700, color: GAIN, border: `1px solid ${GAIN}`, borderRadius: 3, padding: "0 3px" }}>ทวนสอบ</span>}
        </td>
        {showAge && <td style={{ ...base, textAlign: "center" }}>{pt.age}</td>}
        <td style={base}>{formatCarbon(pt.co2)}<span style={ci}>± {formatCiCarbon(pt.ci)}</span></td>
        <td style={{ ...base, color: "#0369a1" }}>{formatCarbon(pt.gainValue)}<span style={ci}>± {formatCiCarbon(pt.gainCi)}</span></td>
        {s && isRound ? <td style={{ ...base, fontWeight: 700 }}>{fmtCredits(s.credits_issued_tCO2e)}</td> : dash(base)}
        {money(s?.cost_thb, baht)}
        {money(s?.revenue_thb, baht)}
        {s && s.net_thb !== 0 ? money(s.net_thb, (v) => signed(v), true) : dash(base)}
        {money(s?.cumulative_net_thb, (v) => signed(v), true)}
      </tr>
    );
  };

  return (
    <>
      <SectionTitle title="ตารางสรุปคาร์บอนกักเก็บและคาร์บอนเครดิตรายปี" sub={first ? undefined : "(ต่อ)"} />
      {first && (
        <div style={{ fontSize: 10, color: MUTED, marginBottom: 8, lineHeight: 1.6 }}>
          {rangeText} · คาร์บอนสะสมและคาร์บอนกักเก็บตรงกับกราฟ (tCO₂eq, ± ช่วงความเชื่อมั่น)
          · ค่าใช้จ่าย/รายได้ (บาท) คำนวณเฉพาะระยะเวลาคิดเครดิต {CREDITING_YEARS} ปีแรก {sc.usingDefaults ? "ด้วยค่าเริ่มต้น" : "ตามการจำลองของผู้ใช้"}
          {sc.mrvYears.length > 0 && <> (ทวนสอบปีที่ {sc.mrvYears.join(", ")})</>}
          {note && <> · <span style={{ color: LOSS }}>{note}</span></>}
        </div>
      )}
      <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
        <colgroup>
          <col style={{ width: 82 }} />{showAge && <col style={{ width: 36 }} />}<col /><col /><col style={{ width: 54 }} />
          <col style={{ width: 70 }} /><col style={{ width: 70 }} /><col style={{ width: 72 }} /><col style={{ width: 76 }} />
        </colgroup>
        <thead>
          <tr>
            <th style={{ ...th, textAlign: "left" }}>ปี (พ.ศ.)</th>
            {showAge && <th style={{ ...th, textAlign: "center" }}>อายุ</th>}
            <th style={th}>คาร์บอนสะสม<br />(tCO₂eq)</th>
            <th style={th}>คาร์บอนกักเก็บ<br />(tCO₂eq)</th>
            <th style={th}>เครดิต<br />(tCO₂eq)</th>
            <th style={th}>ค่าใช้จ่าย</th>
            <th style={th}>รายได้</th>
            <th style={th}>สุทธิ</th>
            <th style={th}>สุทธิสะสม</th>
          </tr>
        </thead>
        <tbody>{rows.map(tableRow)}</tbody>
      </table>
    </>
  );
}

export const safeFileName = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");

/**
 * The download button: on click it lays the report out off-screen (renderReport),
 * captures each A4 page once it is ready and saves them as one PDF.
 */
export function PdfDownloadButton({ label, fileName, disabled, disabledTitle, renderReport }: {
  label: string;
  /** Without ".pdf". */
  fileName: string;
  disabled?: boolean;
  disabledTitle?: string;
  renderReport: (onReady: (pages: HTMLElement[]) => void) => React.ReactNode;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onReady = async (pages: HTMLElement[]) => {
    try {
      const [{ toJpeg }, { jsPDF }] = await Promise.all([import("html-to-image"), import("jspdf")]);
      const pdf = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait", compress: true });
      for (let i = 0; i < pages.length; i++) {
        const img = await toJpeg(pages[i], { pixelRatio: 2, quality: 0.92, backgroundColor: "#ffffff", width: PAGE_W, height: PAGE_H });
        if (i > 0) pdf.addPage();
        pdf.addImage(img, "JPEG", 0, 0, 210, 297, undefined, "FAST");
      }
      pdf.save(`${fileName}.pdf`);
    } catch (e) {
      console.error("PDF export failed:", e);
      setError("ไม่สามารถสร้างไฟล์ PDF ได้ กรุณาลองใหม่อีกครั้ง");
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="flex flex-col items-center gap-2">
      <button
        type="button"
        onClick={() => { setError(null); setWorking(true); }}
        disabled={disabled || working}
        title={disabled ? disabledTitle : undefined}
        className={`flex h-11 items-center justify-center gap-2 whitespace-nowrap rounded-lg border-0 px-6 text-sm font-semibold transition-colors ${disabled || working ? "cursor-not-allowed bg-muted text-muted-foreground" : "cursor-pointer bg-primary text-primary-foreground shadow-sm hover:bg-primary/90"}`}
      >
        {working
          ? <><Loader2 className="size-4 animate-spin" aria-hidden="true" /> กำลังสร้างไฟล์ PDF...</>
          : <><FileDown className="size-4" aria-hidden="true" /> {label}</>}
      </button>
      {error && <div className="text-xs font-medium text-destructive">{error}</div>}
      {working && typeof document !== "undefined" && createPortal(
        // Off-screen but laid out: maps need a real size and html-to-image a rendered node.
        <div aria-hidden="true" style={{ position: "fixed", left: -20000, top: 0, width: PAGE_W, pointerEvents: "none", zIndex: -1 }}>
          {renderReport(onReady)}
        </div>,
        document.body,
      )}
    </div>
  );
}
