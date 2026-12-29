"use client";

import { useEffect, useState } from "react";

/** [lng, lat], as the drawing code stores its nodes. */
export type DrawVertex = [number, number];

export type DrawVertexTableProps = {
  /** The nodes drawn so far, in order. */
  vertices: DrawVertex[];
  /** Node i was typed in: move it to [lng, lat]. */
  onChange: (index: number, v: DrawVertex) => void;
  /** A node was typed into a new row: add it after the last one. */
  onAdd: (v: DrawVertex) => void;
  /** Remove node i. */
  onRemove?: (index: number) => void;
};

const DECIMALS = 6;
const fmt = (n: number) => n.toFixed(DECIMALS);

/** A typed coordinate, or null when it is not a number in range. Accepts "13.5" and "13,5". */
function parseCoord(text: string, limit: number): number | null {
  const t = text.trim().replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

const inputStyle = (invalid: boolean): React.CSSProperties => ({
  width: "100%",
  minWidth: 0,
  padding: "5px 7px",
  fontSize: 13,
  fontVariantNumeric: "tabular-nums",
  border: `1px solid ${invalid ? "#ef4444" : "#cbd5e1"}`,
  borderRadius: 6,
  background: "#fff",
  color: "#0f172a",
  outline: "none",
  boxSizing: "border-box",
});

const iconBtn: React.CSSProperties = {
  width: 24, height: 24, padding: 0, border: "none", background: "transparent",
  display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0,
};

/** One row: the node's number and its lat / lon boxes. Commits on Enter or when focus leaves the row. */
function VertexRow({ label, value, onCommit, onRemove, autoFocus }: {
  label: React.ReactNode;
  /** The node's current [lng, lat]; null for a new row not yet added. */
  value: DrawVertex | null;
  onCommit: (v: DrawVertex) => void;
  onRemove?: () => void;
  autoFocus?: boolean;
}) {
  const [lat, setLat] = useState(value ? fmt(value[1]) : "");
  const [lon, setLon] = useState(value ? fmt(value[0]) : "");
  // The user has typed in this row since it last showed the node's value. Only typed text is ever
  // committed: rows are keyed by position, so after a delete this row may hold a different node,
  // and stale text in its boxes must not be written onto it.
  const [dirty, setDirty] = useState(false);
  const [touched, setTouched] = useState(false);

  const showValue = () => {
    if (!value) return;
    setLat(fmt(value[1]));
    setLon(fmt(value[0]));
    setDirty(false);
    setTouched(false);
  };

  // The node changed from outside (map click or drag, a delete shifting rows, a commit): show it.
  useEffect(showValue, [value?.[0], value?.[1]]); // eslint-disable-line react-hooks/exhaustive-deps

  const la = parseCoord(lat, 90);
  const lo = parseCoord(lon, 180);

  const commit = () => {
    if (value && !dirty) return;
    setTouched(true);
    if (la == null || lo == null) return;
    setDirty(false);
    if (value && fmt(value[1]) === fmt(la) && fmt(value[0]) === fmt(lo)) return;
    onCommit([lo, la]);
  };

  const onBlurRow = (e: React.FocusEvent<HTMLDivElement>) => {
    // Moving between this row's own boxes or to its ✕ is not leaving the row.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    commit();
    // A bad edit of an existing node goes back to the node's value.
    if (value && (la == null || lo == null)) showValue();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    if (e.key === "Escape" && value) {
      showValue();
      (e.target as HTMLInputElement).blur();
    }
  };

  return (
    <div
      style={{ display: "grid", gridTemplateColumns: "30px 1fr 1fr 24px", gap: 6, alignItems: "center" }}
      onBlur={onBlurRow}
    >
      <span style={{ fontSize: 13, fontWeight: 700, color: "#dc2626", textAlign: "center" }}>{label}</span>
      <input
        type="text" inputMode="decimal" aria-label="ละติจูด" placeholder="ละติจูด"
        value={lat} onChange={(e) => { setLat(e.target.value); setDirty(true); }} onKeyDown={onKeyDown}
        style={inputStyle(touched && la == null)} autoFocus={autoFocus}
      />
      <input
        type="text" inputMode="decimal" aria-label="ลองจิจูด" placeholder="ลองจิจูด"
        value={lon} onChange={(e) => { setLon(e.target.value); setDirty(true); }} onKeyDown={onKeyDown}
        style={inputStyle(touched && lo == null)}
      />
      {onRemove ? (
        <button type="button" title="ลบจุดนี้" aria-label="ลบจุดนี้" onClick={() => { setDirty(false); onRemove(); }} style={{ ...iconBtn, color: "#94a3b8" }}>
          <i className="bi bi-x-lg" style={{ fontSize: 12 }} />
        </button>
      ) : <span />}
    </div>
  );
}

/**
 * "พิกัดจุดที่วาด": one row per drawn node with editable lat / lon, and a +
 * button that opens a new row; a row joins the drawing once both boxes hold a
 * valid coordinate.
 */
export function DrawVertexTable({ vertices, onChange, onAdd, onRemove }: DrawVertexTableProps) {
  // Rows opened with + and not yet filled in. Each key is a fresh id so a row keeps its own state.
  const [pending, setPending] = useState<number[]>([]);
  const [nextId, setNextId] = useState(1);

  return (
    <div style={{ width: "100%", background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10, padding: "8px 10px", boxSizing: "border-box" }}>
      <div style={{ display: "grid", gridTemplateColumns: "30px 1fr 1fr 24px", gap: 6, fontSize: 13, fontWeight: 700, color: "#64748b", marginBottom: 4 }}>
        <span style={{ textAlign: "center" }}>จุด</span>
        <span>ละติจูด</span>
        <span>ลองจิจูด</span>
        <span />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 220, overflowY: "auto" }}>
        {vertices.map((v, i) => (
          <VertexRow
            key={`v${i}`}
            label={i + 1}
            value={v}
            onCommit={(nv) => onChange(i, nv)}
            onRemove={onRemove ? () => onRemove(i) : undefined}
          />
        ))}
        {pending.map((id, pi) => (
          <VertexRow
            key={`p${id}`}
            label={vertices.length + pi + 1}
            value={null}
            autoFocus
            onCommit={(nv) => { onAdd(nv); setPending((p) => p.filter((x) => x !== id)); }}
            onRemove={() => setPending((p) => p.filter((x) => x !== id))}
          />
        ))}
      </div>
      <button
        type="button"
        title="เพิ่มจุด"
        onClick={() => { setPending((p) => [...p, nextId]); setNextId((n) => n + 1); }}
        style={{ marginTop: 6, width: "100%", padding: "5px", border: "1px dashed #94a3b8", borderRadius: 6, background: "transparent", color: "#1e7a47", fontSize: 13, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: 4, cursor: "pointer" }}
      >
        <i className="bi bi-plus-lg" /> เพิ่มจุด
      </button>
    </div>
  );
}
