"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Alert, Card, ModalShell } from "@/app/components";
import { ROLE_CODE_PATTERN, roleColor, type RoleRecord } from "@/lib/role-meta";

/**
 * /admin/role — add roles and switch them on/off (tbl_role, /api/admin/roles).
 * A new role is created with its project/plot quota; limits are edited later
 * on /admin/quotas. System roles can't be switched off, and any other role
 * only while no account holds it.
 */

type RoleRow = RoleRecord & {
    userCount: number;
    hasQuota: boolean;
    maxProjects: number | null;
    maxPlotsPerProject: number | null;
};

// The add/edit form. In edit mode the code and limits are fixed.
type FormState = {
    mode: "add" | "edit";
    role: string;
    label: string;
    description: string;
    projects: string;
    plots: string;
    projectsUnlimited: boolean;
    plotsUnlimited: boolean;
};

const MAX_LIMIT = 100_000;
const LABEL_MAX = 50;
const DESCRIPTION_MAX = 200;

const HERO_BG =
    "radial-gradient(900px 420px at -5% -20%, rgba(45,158,95,0.16) 0%, rgba(45,158,95,0) 62%)," +
    "radial-gradient(700px 360px at 108% 0%, rgba(30,122,71,0.10) 0%, rgba(30,122,71,0) 58%)," +
    "linear-gradient(135deg, #ffffff 0%, #f8fbf9 100%)";

const TH_STYLE: React.CSSProperties = {
    fontWeight: 700, fontSize: 13,
    textTransform: "uppercase", letterSpacing: "0.6px", color: "#5a7a65",
};

const FIELD_STYLE: React.CSSProperties = {
    width: "100%", borderRadius: 10, border: "1px solid #e6f0ea", background: "#fff",
    padding: "8px 12px", fontSize: 14, color: "#1a3d2b",
};

const LABEL_STYLE: React.CSSProperties = { fontSize: 13, fontWeight: 600, color: "#1a3d2b", marginBottom: 6, display: "block" };

const EMPTY_FORM: FormState = {
    mode: "add", role: "", label: "", description: "",
    projects: "", plots: "", projectsUnlimited: false, plotsUnlimited: false,
};

const fmtLimit = (n: number | null) => (n === null ? "ไม่จำกัด" : n.toLocaleString());

function parseBox(text: string, unlimited: boolean): number | null | undefined {
    if (unlimited) return null;
    const n = Number(text);
    return text.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= MAX_LIMIT ? n : undefined;
}

export default function RoleManagementPage() {
    const [roles, setRoles] = useState<RoleRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);
    const [form, setForm] = useState<FormState | null>(null);
    const [formError, setFormError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    // Roles whose switch is mid-request.
    const [togglingRoles, setTogglingRoles] = useState<Set<string>>(new Set());

    useEffect(() => {
        fetchRoles();
    }, []);

    async function fetchRoles() {
        try {
            const res = await fetch("/api/admin/roles", { cache: "no-store" });
            if (res.ok) {
                const data = await res.json();
                setRoles(data.roles);
            } else {
                setError("ไม่สามารถดึงข้อมูลบทบาทได้");
            }
        } catch {
            setError("เกิดข้อผิดพลาดในการเชื่อมต่อ");
        } finally {
            setLoading(false);
        }
    }

    function flash(msg: string) {
        setSuccess(msg);
        setTimeout(() => setSuccess(null), 3000);
    }

    const guest = roles.find((r) => r.role === "guest");

    async function toggleActive(r: RoleRow) {
        const isActive = !r.isActive;
        setTogglingRoles((prev) => new Set(prev).add(r.role));
        setError(null);
        try {
            const res = await fetch("/api/admin/roles", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ role: r.role, isActive }),
            });
            if (res.ok) {
                setRoles((prev) => prev.map((x) => (x.role === r.role ? { ...x, isActive } : x)));
                flash(isActive ? `เปิดใช้งานบทบาท "${r.label}" แล้ว` : `ปิดใช้งานบทบาท "${r.label}" แล้ว`);
            } else {
                const data = await res.json().catch(() => ({}));
                setError(data.error || "ไม่สามารถเปลี่ยนสถานะบทบาทได้");
                // The holder count may have changed since the page loaded.
                if (res.status === 409) fetchRoles();
            }
        } catch {
            setError("เกิดข้อผิดพลาดในการเชื่อมต่อ");
        } finally {
            setTogglingRoles((prev) => {
                const next = new Set(prev);
                next.delete(r.role);
                return next;
            });
        }
    }

    const closeForm = useCallback(() => {
        if (saving) return;
        setForm(null);
        setFormError(null);
    }, [saving]);

    function openAdd() {
        // Start from the guest limits: a new role may not be below them.
        setForm({
            ...EMPTY_FORM,
            projects: guest?.maxProjects != null ? String(guest.maxProjects) : "",
            plots: guest?.maxPlotsPerProject != null ? String(guest.maxPlotsPerProject) : "",
        });
        setFormError(null);
    }

    function openEdit(r: RoleRow) {
        setForm({ ...EMPTY_FORM, mode: "edit", role: r.role, label: r.label, description: r.description });
        setFormError(null);
    }

    const formCheck = useMemo(() => {
        if (!form) return null;
        const codeOk = form.mode === "edit" || ROLE_CODE_PATTERN.test(form.role);
        const codeTaken = form.mode === "add" && roles.some((r) => r.role === form.role);
        const labelOk = form.label.trim().length > 0 && form.label.trim().length <= LABEL_MAX;
        const maxProjects = parseBox(form.projects, form.projectsUnlimited);
        const maxPlotsPerProject = parseBox(form.plots, form.plotsUnlimited);
        const limitsOk = form.mode === "edit" || (maxProjects !== undefined && maxPlotsPerProject !== undefined);
        return { codeOk, codeTaken, labelOk, maxProjects, maxPlotsPerProject, valid: codeOk && !codeTaken && labelOk && limitsOk };
    }, [form, roles]);

    async function submitForm() {
        if (!form || !formCheck?.valid) return;
        setSaving(true);
        setFormError(null);
        try {
            const res = await fetch("/api/admin/roles", {
                method: form.mode === "add" ? "POST" : "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(
                    form.mode === "add"
                        ? {
                            role: form.role,
                            label: form.label.trim(),
                            description: form.description.trim(),
                            maxProjects: formCheck.maxProjects,
                            maxPlotsPerProject: formCheck.maxPlotsPerProject,
                        }
                        : { role: form.role, label: form.label.trim(), description: form.description.trim() }
                ),
            });
            if (res.ok) {
                flash(form.mode === "add" ? `เพิ่มบทบาท "${form.label.trim()}" แล้ว` : "บันทึกการแก้ไขแล้ว");
                setForm(null);
                await fetchRoles();
            } else {
                const data = await res.json().catch(() => ({}));
                setFormError(data.error || "บันทึกไม่สำเร็จ");
            }
        } catch {
            setFormError("เกิดข้อผิดพลาดในการเชื่อมต่อ");
        } finally {
            setSaving(false);
        }
    }

    if (loading) {
        return (
            <div className="d-flex align-items-center justify-content-center" style={{ minHeight: 300 }}>
                <div className="spinner-border text-success" role="status" />
            </div>
        );
    }

    const activeCount = roles.filter((r) => r.isActive).length;

    return (
        <>
            <style>{`
                .rl-field:focus, .rl-field:focus-visible {
                    outline: none;
                    border-color: #2d9e5f !important;
                    box-shadow: 0 0 0 3px rgba(45, 158, 95, 0.15);
                }
                .rl-field.is-invalid { border-color: #dc3545 !important; }
            `}</style>

            {/* ── Hero card ── */}
            <Card className="border-0 shadow-sm mb-4 overflow-hidden">
                <div className="p-4 p-md-5 d-flex flex-column flex-md-row align-items-md-center justify-content-between gap-3" style={{ background: HERO_BG, borderBottom: "1px solid rgba(0,0,0,0.06)" }}>
                    <div>
                        <h1 className="fw-bold mb-2" style={{ letterSpacing: "-0.02em", color: "#1a3d2b", fontSize: 26 }}>จัดการบทบาท</h1>
                        <div style={{ color: "#5a7a65", fontSize: 14 }}>
                            บทบาททั้งหมด <span className="fw-semibold" style={{ color: "#1a3d2b" }}>{roles.length}</span> บทบาท
                            {" "}(เปิดใช้งาน {activeCount})
                            {" · "}เพิ่มบทบาทใหม่และเปิด/ปิดการใช้งาน
                        </div>
                    </div>
                    <button
                        className="btn btn-success"
                        onClick={openAdd}
                        style={{ borderRadius: 10, fontWeight: 600, padding: "8px 16px", whiteSpace: "nowrap" }}
                    >
                        <i className="bi bi-plus-lg me-1" />เพิ่มบทบาท
                    </button>
                </div>
            </Card>

            {error && (
                <Alert type="error" className="mb-3">
                    <div className="d-flex align-items-start justify-content-between gap-3 w-100">
                        <div>{error}</div>
                        <button className="btn btn-sm btn-light border" onClick={() => setError(null)}>ปิด</button>
                    </div>
                </Alert>
            )}
            {success && <Alert type="success" className="mb-3">{success}</Alert>}

            {/* ── Roles table ── */}
            <div style={{ background: "#fff", border: "1px solid #e6f0ea", borderRadius: 16, boxShadow: "0 1px 2px rgba(16,40,28,0.04)", overflow: "hidden" }}>
                <div className="table-responsive">
                    <table className="table table-hover align-middle mb-0" style={{ fontSize: 13 }}>
                        <thead style={{ background: "#f8fbf9" }}>
                            <tr>
                                <th className="px-4 py-3" style={TH_STYLE}>บทบาท</th>
                                <th className="py-3" style={TH_STYLE}>ผู้ใช้</th>
                                <th className="py-3" style={TH_STYLE}>โครงการสูงสุด</th>
                                <th className="py-3" style={TH_STYLE}>แปลงต่อโครงการ</th>
                                <th className="py-3 text-end" style={TH_STYLE}>สถานะ</th>
                                <th className="px-4 py-3 text-end" style={TH_STYLE}></th>
                            </tr>
                        </thead>
                        <tbody>
                            {roles.map((r) => {
                                const c = roleColor(r.role);
                                const busy = togglingRoles.has(r.role);
                                // Why the switch can't be used, if it can't.
                                const lockReason = r.isSystem
                                    ? "บทบาทของระบบ ปิดใช้งานไม่ได้"
                                    : r.isActive && r.userCount > 0
                                        ? `ยังมีผู้ใช้ ${r.userCount} บัญชี — เปลี่ยนบทบาทของผู้ใช้ก่อนปิดใช้งาน`
                                        : null;
                                return (
                                    <tr key={r.role} style={r.isActive ? undefined : { opacity: 0.6 }}>
                                        <td className="px-4 py-3">
                                            <div className="d-flex align-items-center gap-2 flex-wrap">
                                                <span className="badge rounded-pill" style={{ background: c.bg, color: c.color, fontWeight: 600, fontSize: 12, padding: "4px 10px" }}>
                                                    {r.label}
                                                </span>
                                                <code style={{ fontSize: 12, color: "#5a7a65" }}>{r.role}</code>
                                                {r.isSystem && (
                                                    <span style={{ fontSize: 10, fontWeight: 700, color: "#64748b", background: "#f1f5f9", padding: "2px 7px", borderRadius: 50 }}>ระบบ</span>
                                                )}
                                            </div>
                                            {r.description && <div style={{ fontSize: 12, color: "#5a7a65", marginTop: 4 }}>{r.description}</div>}
                                        </td>
                                        <td className="py-3" style={{ color: "#1a3d2b" }}>
                                            {r.isAssignable ? r.userCount.toLocaleString() : <span style={{ color: "#94a3b8" }}>—</span>}
                                        </td>
                                        <td className="py-3" style={{ color: "#1a3d2b" }}>
                                            {r.hasQuota ? fmtLimit(r.maxProjects) : <span style={{ color: "#94a3b8" }}>สร้างไม่ได้</span>}
                                        </td>
                                        <td className="py-3" style={{ color: "#1a3d2b" }}>
                                            {r.hasQuota ? fmtLimit(r.maxPlotsPerProject) : <span style={{ color: "#94a3b8" }}>—</span>}
                                        </td>
                                        <td className="py-3 text-end">
                                            <div className="form-check form-switch d-inline-flex align-items-center gap-2 mb-0" style={{ paddingLeft: 0 }} title={lockReason ?? undefined}>
                                                <label
                                                    htmlFor={`role-active-${r.role}`}
                                                    style={{ fontSize: 12, fontWeight: 600, color: r.isActive ? "#1e7a47" : "#64748b", minWidth: 56, textAlign: "right", cursor: lockReason ? "default" : "pointer" }}
                                                >
                                                    {r.isActive ? "เปิดใช้งาน" : "ปิดใช้งาน"}
                                                </label>
                                                <input
                                                    id={`role-active-${r.role}`}
                                                    className="form-check-input m-0"
                                                    type="checkbox"
                                                    role="switch"
                                                    checked={r.isActive}
                                                    disabled={busy || !!lockReason}
                                                    onChange={() => toggleActive(r)}
                                                    aria-label={`${r.isActive ? "ปิด" : "เปิด"}ใช้งานบทบาท ${r.label}`}
                                                    style={{
                                                        width: 38, height: 20, cursor: lockReason ? "not-allowed" : "pointer",
                                                        ...(r.isActive ? { backgroundColor: "#2d9e5f", borderColor: "#2d9e5f" } : {}),
                                                    }}
                                                />
                                            </div>
                                            {lockReason && !r.isSystem && (
                                                <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 4 }}>มีผู้ใช้อยู่ {r.userCount} บัญชี</div>
                                            )}
                                        </td>
                                        <td className="px-4 py-3 text-end">
                                            <button
                                                className="btn btn-sm"
                                                onClick={() => openEdit(r)}
                                                aria-label={`แก้ไขบทบาท ${r.label}`}
                                                style={{ border: "1px solid #e6f0ea", borderRadius: 8, color: "#1a3d2b", background: "#fff" }}
                                            >
                                                <i className="bi bi-pencil" />
                                            </button>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
                <div className="px-4 py-3" style={{ borderTop: "1px solid #f1f5f9", fontSize: 12, color: "#5a7a65" }}>
                    บทบาทที่เพิ่มใหม่มีสิทธิ์เหมือน User ต่างกันเฉพาะจำนวนโครงการ/แปลงที่สร้างได้
                    {" · "}แก้ไขจำนวนที่จำกัดได้ที่ <Link href="/admin/quotas" style={{ color: "#1e7a47", fontWeight: 600 }}>จำกัดจำนวนโครงการ</Link>
                    {" · "}บทบาทที่ปิดใช้งานจะไม่แสดงในรายการเลือกบทบาทของผู้ใช้
                </div>
            </div>

            {/* ── Add / edit modal ── */}
            {form && formCheck && (
                <ModalShell onClose={closeForm} width={480} padding="p-0">
                    <div style={{ padding: "26px 26px 8px" }}>
                        <h3 className="fw-bold mb-1" style={{ fontSize: 19, color: "#111827" }}>
                            {form.mode === "add" ? "เพิ่มบทบาท" : `แก้ไขบทบาท “${form.role}”`}
                        </h3>
                        <p className="mb-3" style={{ fontSize: 13, color: "#6b7280" }}>
                            {form.mode === "add"
                                ? "รหัสบทบาทเปลี่ยนภายหลังไม่ได้ ส่วนชื่อและคำอธิบายแก้ไขได้"
                                : "แก้ไขได้เฉพาะชื่อและคำอธิบาย"}
                        </p>

                        {formError && <Alert type="error" className="mb-3">{formError}</Alert>}

                        {form.mode === "add" && (
                            <div className="mb-3">
                                <label htmlFor="rl-code" style={LABEL_STYLE}>รหัสบทบาท</label>
                                <input
                                    id="rl-code"
                                    className={`rl-field${form.role && (!formCheck.codeOk || formCheck.codeTaken) ? " is-invalid" : ""}`}
                                    style={{ ...FIELD_STYLE, fontFamily: "monospace" }}
                                    value={form.role}
                                    maxLength={20}
                                    placeholder="เช่น farmer_coop"
                                    autoComplete="off"
                                    onChange={(e) => setForm({ ...form, role: e.target.value.toLowerCase() })}
                                />
                                <div style={{ fontSize: 12, color: formCheck.codeTaken ? "#dc2626" : "#6b7280", marginTop: 4 }}>
                                    {formCheck.codeTaken
                                        ? "มีบทบาทนี้อยู่แล้ว"
                                        : "ตัวพิมพ์เล็ก a-z, ตัวเลข หรือ _ ยาว 2–20 ตัว ขึ้นต้นด้วยตัวอักษร"}
                                </div>
                            </div>
                        )}

                        <div className="mb-3">
                            <label htmlFor="rl-label" style={LABEL_STYLE}>ชื่อบทบาท</label>
                            <input
                                id="rl-label"
                                className="rl-field"
                                style={FIELD_STYLE}
                                value={form.label}
                                maxLength={LABEL_MAX}
                                placeholder="เช่น Farmer Co-op"
                                onChange={(e) => setForm({ ...form, label: e.target.value })}
                            />
                        </div>

                        <div className="mb-3">
                            <label htmlFor="rl-desc" style={LABEL_STYLE}>คำอธิบาย <span style={{ fontWeight: 400, color: "#94a3b8" }}>(ไม่บังคับ)</span></label>
                            <input
                                id="rl-desc"
                                className="rl-field"
                                style={FIELD_STYLE}
                                value={form.description}
                                maxLength={DESCRIPTION_MAX}
                                placeholder="เช่น สหกรณ์ชาวสวนยาง"
                                onChange={(e) => setForm({ ...form, description: e.target.value })}
                            />
                        </div>

                        {form.mode === "add" && (
                            <div className="row g-3 mb-2">
                                <LimitField
                                    id="rl-projects"
                                    label="โครงการสูงสุด"
                                    value={form.projects}
                                    unlimited={form.projectsUnlimited}
                                    invalid={formCheck.maxProjects === undefined && form.projects !== ""}
                                    onValue={(v) => setForm({ ...form, projects: v })}
                                    onUnlimited={(u) => setForm({ ...form, projectsUnlimited: u })}
                                />
                                <LimitField
                                    id="rl-plots"
                                    label="แปลงต่อโครงการ"
                                    value={form.plots}
                                    unlimited={form.plotsUnlimited}
                                    invalid={formCheck.maxPlotsPerProject === undefined && form.plots !== ""}
                                    onValue={(v) => setForm({ ...form, plots: v })}
                                    onUnlimited={(u) => setForm({ ...form, plotsUnlimited: u })}
                                />
                                {guest && (
                                    <div className="col-12" style={{ fontSize: 12, color: "#6b7280", marginTop: 4 }}>
                                        ต้องไม่น้อยกว่าของ Guest ({fmtLimit(guest.maxProjects)} โครงการ / {fmtLimit(guest.maxPlotsPerProject)} แปลง)
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    <div style={{ display: "flex", gap: 10, padding: "16px 26px 24px" }}>
                        <button
                            onClick={closeForm}
                            disabled={saving}
                            className="btn"
                            style={{ flex: 1, background: "#f1f5f9", color: "#334155", border: "none", borderRadius: 10, padding: "10px", fontWeight: 600, fontSize: "0.875rem" }}
                        >
                            ยกเลิก
                        </button>
                        <button
                            onClick={submitForm}
                            disabled={!formCheck.valid || saving}
                            className="btn btn-success"
                            style={{ flex: 1, borderRadius: 10, padding: "10px", fontWeight: 700, fontSize: "0.875rem" }}
                        >
                            {saving
                                ? <><span className="spinner-border spinner-border-sm me-2" style={{ width: 14, height: 14 }} />กำลังบันทึก…</>
                                : form.mode === "add" ? "เพิ่มบทบาท" : "บันทึก"}
                        </button>
                    </div>
                </ModalShell>
            )}
        </>
    );
}

function LimitField({
    id, label, value, unlimited, invalid, onValue, onUnlimited,
}: {
    id: string;
    label: string;
    value: string;
    unlimited: boolean;
    invalid: boolean;
    onValue: (v: string) => void;
    onUnlimited: (u: boolean) => void;
}) {
    return (
        <div className="col-6">
            <label htmlFor={id} style={LABEL_STYLE}>{label}</label>
            <input
                id={id}
                type="number"
                min={1}
                max={MAX_LIMIT}
                step={1}
                inputMode="numeric"
                value={unlimited ? "" : value}
                placeholder={unlimited ? "∞" : ""}
                disabled={unlimited}
                onChange={(e) => onValue(e.target.value)}
                className={`rl-field${invalid ? " is-invalid" : ""}`}
                style={{ ...FIELD_STYLE, background: unlimited ? "#f8fbf9" : "#fff" }}
            />
            <label className="d-flex align-items-center gap-1 mt-2 mb-0" style={{ fontSize: 13, color: "#5a7a65", cursor: "pointer" }}>
                <input type="checkbox" checked={unlimited} onChange={(e) => onUnlimited(e.target.checked)} />
                ไม่จำกัด
            </label>
        </div>
    );
}
