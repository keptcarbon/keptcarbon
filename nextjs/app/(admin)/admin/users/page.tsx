"use client";

import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import { Alert, Card } from "@/app/components";
import { roleColor, type RoleRecord } from "@/lib/role-meta";

type UserRecord = {
    id: string;
    email: string;
    username: string;
    firstName: string;
    lastName: string;
    displayName: string;
    phone: string;
    pictureUrl: string | null;
    role: string;
    isActive: boolean;
    createdAt: string;
};

type Limits = { allowed: boolean; maxProjects: number | null; maxPlotsPerProject: number | null };

/** GET /api/admin/users/role-impact — what a role change does to the user's quota. */
type RoleImpact = {
    from: Limits;
    to: Limits;
    downgraded: boolean;
    projectCount: number;
    overPlotLimit: { id: number; name: string; plots: number }[];
};

type PendingRoleChange = { user: UserRecord; newRole: string; impact: RoleImpact };

const fmtLimit = (n: number | null) => (n === null ? "ไม่จำกัด" : n.toLocaleString());

const PAGE_SIZE = 10;
// Cap the search box so a pasted wall of text can't blow out the table
// layout or make filtering churn on every keystroke.
const SEARCH_MAX = 200;

// Minimal brand green hero — aligned with the redesigned authenticated pages
const HERO_BG =
    "radial-gradient(900px 420px at -5% -20%, rgba(45,158,95,0.16) 0%, rgba(45,158,95,0) 62%)," +
    "radial-gradient(700px 360px at 108% 0%, rgba(30,122,71,0.10) 0%, rgba(30,122,71,0) 58%)," +
    "linear-gradient(135deg, #ffffff 0%, #f8fbf9 100%)";

const TH_STYLE: React.CSSProperties = {
    fontWeight: 700, fontSize: 13,
    textTransform: "uppercase", letterSpacing: "0.6px", color: "#5a7a65",
};

export default function UserManagementPage() {
    const { user } = useAuth();
    const [users, setUsers] = useState<UserRecord[]>([]);
    // From tbl_role (managed on /admin/role): badge labels + the role dropdown.
    const [roles, setRoles] = useState<RoleRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);
    const [search, setSearch] = useState("");
    // Filter off a deferred copy — typing stays snappy while React re-renders
    // the (potentially large) list at a lower priority, so the page never
    // freezes or stutters on fast input.
    const deferredSearch = useDeferredValue(search);
    // Deactivating asks for confirmation first (pendingDeactivate holds the
    // target); re-activating is harmless and applies straight away.
    const [pendingDeactivate, setPendingDeactivate] = useState<UserRecord | null>(null);
    // A downgrade (any quota limit goes down) asks for confirmation first;
    // other role changes apply straight away.
    const [pendingRole, setPendingRole] = useState<PendingRoleChange | null>(null);
    // IDs whose role is being checked/saved — disables the role select.
    const [roleBusyIds, setRoleBusyIds] = useState<Set<string>>(new Set());
    // IDs whose active/inactive switch is mid-request — disables the switch.
    const [togglingIds, setTogglingIds] = useState<Set<string>>(new Set());
    const [page, setPage] = useState(1);
    // IDs of users whose pictureUrl failed to load — fall back to the initial avatar.
    const [brokenAvatars, setBrokenAvatars] = useState<Set<string>>(new Set());

    const filteredUsers = useMemo(() => {
        const q = deferredSearch.trim().toLowerCase().slice(0, SEARCH_MAX);
        if (!q) return users;
        return users.filter((u) =>
            (u.displayName || "").toLowerCase().includes(q) ||
            (u.email || "").toLowerCase().includes(q) ||
            (u.username || "").toLowerCase().includes(q)
        );
    }, [users, deferredSearch]);

    const roleByCode = useMemo(() => new Map(roles.map((r) => [r.role, r])), [roles]);

    // Reset to page 1 whenever the search narrows/widens the result set.
    useEffect(() => {
        setPage(1);
    }, [deferredSearch]);

    const totalPages = Math.max(1, Math.ceil(filteredUsers.length / PAGE_SIZE));
    const paginatedUsers = filteredUsers.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

    useEffect(() => {
        fetchUsers();
    }, []);

    async function fetchUsers() {
        try {
            setLoading(true);
            const [res, rolesRes] = await Promise.all([
                fetch("/api/admin/users"),
                fetch("/api/admin/roles", { cache: "no-store" }),
            ]);
            if (rolesRes.ok) {
                const data = await rolesRes.json();
                setRoles(data.roles);
            }
            if (res.ok) {
                const data = await res.json();
                setUsers(data.users);
            } else {
                setError("ไม่สามารถดึงข้อมูลผู้ใช้ได้");
            }
        } catch {
            setError("เกิดข้อผิดพลาดในการเชื่อมต่อ");
        } finally {
            setLoading(false);
        }
    }

    function setRoleBusy(id: string, busy: boolean) {
        setRoleBusyIds((prev) => {
            const next = new Set(prev);
            if (busy) next.add(id); else next.delete(id);
            return next;
        });
    }

    async function handleRoleSelect(u: UserRecord, newRole: string) {
        if (newRole === u.role) return;
        setRoleBusy(u.id, true);
        let impact: RoleImpact | null = null;
        try {
            const res = await fetch(
                `/api/admin/users/role-impact?id=${encodeURIComponent(u.id)}&role=${encodeURIComponent(newRole)}`,
                { cache: "no-store" }
            );
            if (res.ok) impact = await res.json();
        } catch {
            // fall through: can't tell, so ask before changing
        }
        if (impact && !impact.downgraded) {
            await handleRoleChange(u.id, newRole);
            setRoleBusy(u.id, false);
            return;
        }
        setRoleBusy(u.id, false);
        if (impact) {
            setPendingRole({ user: u, newRole, impact });
        } else {
            setError("ไม่สามารถตรวจสอบผลกระทบของการเปลี่ยนบทบาทได้ กรุณาลองใหม่");
        }
    }

    function closeRoleModal() {
        if (pendingRole && roleBusyIds.has(pendingRole.user.id)) return;
        setPendingRole(null);
    }

    async function confirmRoleChange() {
        if (!pendingRole) return;
        const { user: u, newRole } = pendingRole;
        setRoleBusy(u.id, true);
        const ok = await handleRoleChange(u.id, newRole);
        setRoleBusy(u.id, false);
        if (ok) setPendingRole(null);
    }

    async function handleRoleChange(userId: string, newRole: string): Promise<boolean> {
        try {
            const res = await fetch("/api/admin/users", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: userId, role: newRole }),
            });
            if (res.ok) {
                setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, role: newRole } : u)));
                setSuccess("อัปเดตบทบาทผู้ใช้สำเร็จ");
                setTimeout(() => setSuccess(null), 3000);
                return true;
            }
            const data = await res.json().catch(() => ({}));
            setError(data.error || "ไม่สามารถอัปเดตบทบาทได้");
        } catch {
            setError("เกิดข้อผิดพลาดในการเชื่อมต่อ");
        }
        return false;
    }

    function handleActiveSwitch(u: UserRecord) {
        if (u.isActive) {
            setPendingDeactivate(u);
        } else {
            setActive(u, true);
        }
    }

    function closeDeactivateModal() {
        if (pendingDeactivate && togglingIds.has(pendingDeactivate.id)) return;
        setPendingDeactivate(null);
    }

    async function setActive(u: UserRecord, isActive: boolean) {
        setTogglingIds((prev) => new Set(prev).add(u.id));
        try {
            const res = await fetch("/api/admin/users", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: u.id, isActive }),
            });
            if (res.ok) {
                setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, isActive } : x)));
                setSuccess(isActive ? "เปิดใช้งานบัญชีสำเร็จ" : "ระงับบัญชีสำเร็จ");
                setTimeout(() => setSuccess(null), 3000);
                setPendingDeactivate(null);
            } else {
                const data = await res.json().catch(() => ({}));
                setError(data.error || "ไม่สามารถเปลี่ยนสถานะบัญชีได้");
            }
        } catch {
            setError("เกิดข้อผิดพลาดในการเชื่อมต่อ");
        } finally {
            setTogglingIds((prev) => {
                const next = new Set(prev);
                next.delete(u.id);
                return next;
            });
        }
    }

    if (loading) {
        return (
            <div className="d-flex align-items-center justify-content-center" style={{ minHeight: 300 }}>
                <div className="spinner-border text-success" role="status" />
            </div>
        );
    }

    return (
        <>
            {/* ── Hero card ── */}
            <Card className="border-0 shadow-sm mb-4 overflow-hidden">
                <div className="p-4 p-md-5" style={{ background: HERO_BG, borderBottom: "1px solid rgba(0,0,0,0.06)" }}>
                    <h1 className="fw-bold mb-2" style={{ letterSpacing: "-0.02em", color: "#1a3d2b", fontSize: 26 }}>จัดการผู้ใช้</h1>
                    <div style={{ color: "#5a7a65", fontSize: 14 }}>
                        บัญชีผู้ใช้ทั้งหมด <span className="fw-semibold" style={{ color: "#1a3d2b" }}>{users.length}</span> บัญชี
                        {" · "}กำหนดสิทธิ์และจัดการบัญชีผู้ใช้ในระบบ
                    </div>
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
            {success && (
                <Alert type="success" className="mb-3">
                    {success}
                </Alert>
            )}

            {/* ── Search toolbar ── */}
            <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div style={{ position: "relative", flex: "1 1 280px", maxWidth: 420 }}>
                    <i className="bi bi-search" style={{ position: "absolute", left: 14, top: "50%", transform: "translateY(-50%)", color: "#94a3b8", fontSize: 14 }} />
                    <input
                        value={search}
                        onChange={(e) => setSearch(e.target.value.slice(0, SEARCH_MAX))}
                        maxLength={SEARCH_MAX}
                        placeholder="ค้นหาชื่อ อีเมล หรือชื่อผู้ใช้…"
                        style={{ width: "100%", borderRadius: 12, border: "1px solid #e6f0ea", background: "#fff", padding: "10px 14px 10px 38px", fontSize: 14, outline: "none", color: "#1a3d2b" }}
                    />
                    {search && (
                        <button
                            onClick={() => setSearch("")}
                            aria-label="ล้างการค้นหา"
                            style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-50%)", border: "none", background: "transparent", color: "#94a3b8", cursor: "pointer", fontSize: 15, lineHeight: 1 }}
                        >
                            <i className="bi bi-x-circle-fill" />
                        </button>
                    )}
                </div>
                <div style={{ fontSize: 13, color: "#5a7a65" }}>
                    แสดง <span style={{ fontWeight: 700, color: "#1a3d2b" }}>{filteredUsers.length}</span> จาก {users.length} บัญชี
                </div>
            </div>

            {/* ── Users table ── */}
            <div style={{ background: "#fff", border: "1px solid #e6f0ea", borderRadius: 16, boxShadow: "0 1px 2px rgba(16,40,28,0.04)", overflow: "hidden" }}>
                <div className="table-responsive">
                    <table className="table table-hover align-middle mb-0" style={{ fontSize: 13 }}>
                        <thead style={{ background: "#f8fbf9" }}>
                            <tr>
                                <th className="px-4 py-3" style={TH_STYLE}>ผู้ใช้งาน</th>
                                <th className="py-3" style={TH_STYLE}>บทบาท</th>
                                <th className="py-3" style={TH_STYLE}>เบอร์โทรศัพท์</th>
                                <th className="py-3" style={TH_STYLE}>วันที่เข้าร่วม</th>
                                <th className="px-4 py-3 text-end" style={TH_STYLE}>สถานะบัญชี</th>
                            </tr>
                        </thead>
                        <tbody>
                            {paginatedUsers.map((u) => {
                                const displayName = u.displayName || "ไม่ระบุชื่อ";
                                const displayEmail = u.email;
                                const displayPhone = u.phone || "-";
                                const initial = (u.displayName?.[0] || u.email[0]).toUpperCase();
                                const rm = { ...roleColor(u.role), label: roleByCode.get(u.role)?.label ?? u.role };
                                const isSelf = u.id === user?.id;
                                const showPicture = !!u.pictureUrl && !brokenAvatars.has(u.id);

                                return (
                                    <tr key={u.id} style={u.isActive ? undefined : { opacity: 0.6 }}>
                                        <td className="px-4 py-3">
                                            <div className="d-flex align-items-center gap-3">
                                                {showPicture ? (
                                                    <img
                                                        src={u.pictureUrl!}
                                                        alt={displayName}
                                                        referrerPolicy="no-referrer"
                                                        onError={() =>
                                                            setBrokenAvatars((prev) => new Set(prev).add(u.id))
                                                        }
                                                        style={{ width: 40, height: 40, borderRadius: "50%", flexShrink: 0, objectFit: "cover" }}
                                                    />
                                                ) : (
                                                    <div style={{
                                                        width: 40, height: 40, borderRadius: "50%", flexShrink: 0,
                                                        background: "linear-gradient(135deg, #1e7a47 0%, #2d9e5f 100%)",
                                                        display: "flex", alignItems: "center", justifyContent: "center",
                                                        color: "white", fontSize: 14, fontWeight: 700,
                                                    }}>
                                                        {initial}
                                                    </div>
                                                )}
                                                <div>
                                                    <div className="fw-semibold" style={{ color: "#1a3d2b" }}>
                                                        {displayName}
                                                        {isSelf && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, color: "#1e7a47", background: "#edfaf3", padding: "2px 7px", borderRadius: 50, verticalAlign: "middle" }}>คุณ</span>}
                                                        {!u.isActive && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, color: "#c53030", background: "#fef2f2", padding: "2px 7px", borderRadius: 50, verticalAlign: "middle" }}>ถูกระงับ</span>}
                                                    </div>
                                                    <div style={{ fontSize: 12, color: "#5a7a65" }}>{displayEmail}</div>
                                                </div>
                                            </div>
                                        </td>
                                        <td className="py-3">
                                            <div className="d-flex align-items-center gap-2">
                                                <span className="badge rounded-pill" style={{ background: rm.bg, color: rm.color, fontWeight: 600, fontSize: 13, padding: "4px 10px" }}>
                                                    {rm.label}
                                                </span>
                                                {!isSelf && (
                                                    <select
                                                        className="form-select form-select-sm"
                                                        style={{ width: "auto", borderRadius: 8, border: "1px solid #e6f0ea", fontSize: 12, padding: "3px 28px 3px 8px", color: "#1a3d2b" }}
                                                        value={u.role}
                                                        disabled={roleBusyIds.has(u.id)}
                                                        onChange={(e) => handleRoleSelect(u, e.target.value)}
                                                    >
                                                        {/* Active, assignable roles only; the user's own
                                                            role stays listed so the select never shows blank. */}
                                                        {roles
                                                            .filter((r) => (r.isActive && r.isAssignable) || r.role === u.role)
                                                            .map((r) => (
                                                                <option key={r.role} value={r.role}>{r.label}</option>
                                                            ))}
                                                        {!roleByCode.has(u.role) && <option value={u.role}>{u.role}</option>}
                                                    </select>
                                                )}
                                            </div>
                                        </td>
                                        <td className="py-3" style={{ color: "#5a7a65" }}>{displayPhone}</td>
                                        <td className="py-3" style={{ fontSize: 13, color: "#5a7a65" }}>
                                            {new Date(u.createdAt).toLocaleDateString("th-TH", { year: "numeric", month: "short", day: "numeric" })}
                                        </td>
                                        <td className="px-4 py-3 text-end">
                                            {/* Own account: no switch — the API refuses self-deactivation. */}
                                            {!isSelf && (
                                                <div className="form-check form-switch d-inline-flex align-items-center gap-2 mb-0" style={{ paddingLeft: 0 }}>
                                                    <label
                                                        htmlFor={`active-${u.id}`}
                                                        style={{ fontSize: 12, fontWeight: 600, color: u.isActive ? "#1e7a47" : "#c53030", cursor: "pointer", minWidth: 52, textAlign: "right" }}
                                                    >
                                                        {u.isActive ? "ใช้งาน" : "ระงับ"}
                                                    </label>
                                                    <input
                                                        id={`active-${u.id}`}
                                                        className="form-check-input m-0"
                                                        type="checkbox"
                                                        role="switch"
                                                        checked={u.isActive}
                                                        disabled={togglingIds.has(u.id)}
                                                        onChange={() => handleActiveSwitch(u)}
                                                        aria-label={`${u.isActive ? "ระงับ" : "เปิดใช้งาน"}บัญชี ${displayName}`}
                                                        style={{
                                                            width: 38, height: 20, cursor: "pointer",
                                                            ...(u.isActive ? { backgroundColor: "#2d9e5f", borderColor: "#2d9e5f" } : {}),
                                                        }}
                                                    />
                                                </div>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                            {paginatedUsers.length === 0 && (
                                <tr>
                                    <td colSpan={5} className="text-center py-5" style={{ color: "#5a7a65" }}>
                                        <i className="bi bi-search d-block mb-2" style={{ fontSize: 26, color: "#c7dbcf" }} />
                                        {deferredSearch
                                            ? <>ไม่พบผู้ใช้ที่ตรงกับ “<span style={{ overflowWrap: "anywhere" }}>{deferredSearch.slice(0, 60)}{deferredSearch.length > 60 ? "…" : ""}</span>”</>
                                            : "ไม่พบข้อมูลผู้ใช้ในระบบ"}
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>

                {/* ── Pagination ── */}
                {totalPages > 1 && (
                    <div className="d-flex align-items-center justify-content-between gap-2 px-4 py-3" style={{ borderTop: "1px solid #f1f5f9" }}>
                        <div style={{ fontSize: 13, color: "#5a7a65" }}>
                            หน้า {page} จาก {totalPages}
                        </div>
                        <div className="d-flex gap-2">
                            <button
                                className="btn btn-sm"
                                disabled={page <= 1}
                                onClick={() => setPage((p) => Math.max(1, p - 1))}
                                style={{ border: "1px solid #e6f0ea", borderRadius: 8, color: "#1a3d2b", background: "#fff" }}
                            >
                                <i className="bi bi-chevron-left" />
                            </button>
                            <button
                                className="btn btn-sm"
                                disabled={page >= totalPages}
                                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                                style={{ border: "1px solid #e6f0ea", borderRadius: 8, color: "#1a3d2b", background: "#fff" }}
                            >
                                <i className="bi bi-chevron-right" />
                            </button>
                        </div>
                    </div>
                )}
            </div>

            {/* ── Role downgrade confirmation modal ── */}
            {pendingRole && (() => {
                const { user: pu, newRole, impact } = pendingRole;
                const busy = roleBusyIds.has(pu.id);
                const fromLabel = roleByCode.get(pu.role)?.label ?? pu.role;
                const toLabel = roleByCode.get(newRole)?.label ?? newRole;
                const overProjects =
                    impact.to.allowed && impact.to.maxProjects !== null && impact.projectCount >= impact.to.maxProjects;
                const rowStyle: React.CSSProperties = { fontSize: 13, color: "#334155", padding: "6px 0", borderTop: "1px solid #f1f5f9" };
                return (
                    <div
                        onClick={closeRoleModal}
                        style={{
                            position: "fixed", inset: 0, zIndex: 1050,
                            background: "rgba(15,23,42,0.55)",
                            display: "flex", alignItems: "center", justifyContent: "center",
                            padding: 16,
                        }}
                    >
                        <div
                            onClick={(e) => e.stopPropagation()}
                            role="dialog"
                            aria-modal="true"
                            style={{
                                background: "#fff", borderRadius: 16, width: "100%", maxWidth: 480,
                                maxHeight: "90vh", overflowY: "auto",
                                boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
                            }}
                        >
                            <div style={{ padding: "26px 26px 18px" }}>
                                <div style={{
                                    width: 52, height: 52, borderRadius: "50%", margin: "0 auto 16px",
                                    background: "rgba(234,179,8,0.16)",
                                    display: "flex", alignItems: "center", justifyContent: "center",
                                    color: "#b45309", fontSize: 24,
                                }}>
                                    <i className="bi bi-exclamation-triangle" />
                                </div>
                                <h3 className="fw-bold text-center mb-2" style={{ fontSize: 19, color: "#111827" }}>
                                    ลดบทบาท &ldquo;{pu.displayName || pu.email}&rdquo;?
                                </h3>
                                <p className="text-center mb-3" style={{ fontSize: 14, color: "#6b7280", lineHeight: 1.6 }}>
                                    จาก <strong>{fromLabel}</strong> เป็น <strong>{toLabel}</strong> — โควตาจะลดลง
                                    โปรเจกต์และแปลงที่มีอยู่<strong>ยังคงอยู่และเข้าถึงได้ตามเดิม</strong>
                                    แต่จะเพิ่มใหม่ได้ตามโควตาของบทบาทใหม่เท่านั้น
                                </p>

                                {impact.to.allowed ? (
                                    <div style={{ background: "#f8fafc", borderRadius: 10, padding: "8px 14px" }}>
                                        <div className="d-flex justify-content-between" style={{ ...rowStyle, borderTop: "none", fontWeight: 700, color: "#5a7a65", fontSize: 12 }}>
                                            <span>โควตา</span><span>เดิม → ใหม่</span>
                                        </div>
                                        <div className="d-flex justify-content-between" style={rowStyle}>
                                            <span>จำนวนโปรเจกต์</span>
                                            <span>{fmtLimit(impact.from.maxProjects)} → <strong>{fmtLimit(impact.to.maxProjects)}</strong></span>
                                        </div>
                                        <div className="d-flex justify-content-between" style={rowStyle}>
                                            <span>แปลงต่อโปรเจกต์</span>
                                            <span>{fmtLimit(impact.from.maxPlotsPerProject)} → <strong>{fmtLimit(impact.to.maxPlotsPerProject)}</strong></span>
                                        </div>
                                    </div>
                                ) : (
                                    <div style={{ background: "#fef2f2", borderRadius: 10, padding: "10px 14px", fontSize: 13, color: "#b91c1c" }}>
                                        บทบาทใหม่<strong>ไม่มีโควตา</strong> — ผู้ใช้จะสร้างโปรเจกต์หรือเพิ่มแปลงไม่ได้เลย
                                    </div>
                                )}

                                {(overProjects || impact.overPlotLimit.length > 0) && (
                                    <ul className="mb-0 mt-3" style={{ fontSize: 13, color: "#92400e", lineHeight: 1.6, paddingLeft: 18 }}>
                                        {overProjects && (
                                            <li>
                                                ผู้ใช้มีโปรเจกต์อยู่แล้ว <strong>{impact.projectCount}</strong> โปรเจกต์
                                                (ขีดจำกัดใหม่ {fmtLimit(impact.to.maxProjects)}) — จะ<strong>สร้างโปรเจกต์ใหม่ไม่ได้</strong>
                                                {impact.to.maxProjects !== null &&
                                                    <> จนกว่าจะลบให้เหลือน้อยกว่า {impact.to.maxProjects} โปรเจกต์</>}
                                            </li>
                                        )}
                                        {impact.overPlotLimit.length > 0 && (
                                            <li>
                                                {impact.overPlotLimit.length} โปรเจกต์มีแปลงเกิน {fmtLimit(impact.to.maxPlotsPerProject)} แปลง
                                                — จะ<strong>เพิ่มแปลงไม่ได้</strong> (แก้ไขหรือลบแปลงเดิมได้):
                                                <ul style={{ paddingLeft: 16 }}>
                                                    {impact.overPlotLimit.slice(0, 5).map((p) => (
                                                        <li key={p.id} style={{ overflowWrap: "anywhere" }}>{p.name} ({p.plots} แปลง)</li>
                                                    ))}
                                                    {impact.overPlotLimit.length > 5 && <li>และอีก {impact.overPlotLimit.length - 5} โปรเจกต์</li>}
                                                </ul>
                                            </li>
                                        )}
                                    </ul>
                                )}
                            </div>

                            <div style={{ display: "flex", gap: 10, padding: "0 26px 24px" }}>
                                <button
                                    onClick={closeRoleModal}
                                    disabled={busy}
                                    className="btn"
                                    style={{
                                        flex: 1, background: "#f1f5f9", color: "#334155", border: "none",
                                        borderRadius: 10, padding: "10px", fontWeight: 600, fontSize: "0.875rem",
                                    }}
                                >
                                    ยกเลิก
                                </button>
                                <button
                                    onClick={confirmRoleChange}
                                    disabled={busy}
                                    className="btn"
                                    style={{
                                        flex: 1, background: "#d97706", color: "#fff", border: "none",
                                        borderRadius: 10, padding: "10px", fontWeight: 700, fontSize: "0.875rem",
                                    }}
                                >
                                    {busy
                                        ? <><span className="spinner-border spinner-border-sm me-2" style={{ width: 14, height: 14 }} />กำลังบันทึก…</>
                                        : <>ยืนยันการลดบทบาท</>}
                                </button>
                            </div>
                        </div>
                    </div>
                );
            })()}

            {/* ── Deactivate confirmation modal ── */}
            {pendingDeactivate && (
                <div
                    onClick={closeDeactivateModal}
                    style={{
                        position: "fixed", inset: 0, zIndex: 1050,
                        background: "rgba(15,23,42,0.55)",
                        display: "flex", alignItems: "center", justifyContent: "center",
                        padding: 16,
                    }}
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            background: "#fff", borderRadius: 16, width: "100%", maxWidth: 440,
                            boxShadow: "0 20px 60px rgba(0,0,0,0.3)", overflow: "hidden",
                        }}
                    >
                        <div style={{ padding: "26px 26px 22px" }}>
                            <div style={{
                                width: 52, height: 52, borderRadius: "50%", margin: "0 auto 16px",
                                background: "rgba(239,68,68,0.10)",
                                display: "flex", alignItems: "center", justifyContent: "center",
                                color: "#dc2626", fontSize: 24,
                            }}>
                                <i className="bi bi-person-slash" />
                            </div>
                            <h3 className="fw-bold text-center mb-2" style={{ fontSize: 19, color: "#111827" }}>
                                ระงับบัญชี &ldquo;{pendingDeactivate.displayName || pendingDeactivate.email}&rdquo;?
                            </h3>
                            <p className="text-center mb-0" style={{ fontSize: 14, color: "#6b7280", lineHeight: 1.6 }}>
                                ผู้ใช้นี้จะ<strong style={{ color: "#dc2626" }}>เข้าสู่ระบบไม่ได้</strong>และถูกออกจากระบบทันที
                                โปรเจกต์และแปลงทั้งหมดยังคงอยู่ และสามารถเปิดใช้งานบัญชีกลับได้ภายหลัง
                            </p>
                        </div>

                        <div style={{ display: "flex", gap: 10, padding: "0 26px 24px" }}>
                            <button
                                onClick={closeDeactivateModal}
                                disabled={togglingIds.has(pendingDeactivate.id)}
                                className="btn"
                                style={{
                                    flex: 1, background: "#f1f5f9", color: "#334155", border: "none",
                                    borderRadius: 10, padding: "10px", fontWeight: 600, fontSize: "0.875rem",
                                }}
                            >
                                ยกเลิก
                            </button>
                            <button
                                onClick={() => setActive(pendingDeactivate, false)}
                                disabled={togglingIds.has(pendingDeactivate.id)}
                                className="btn"
                                style={{
                                    flex: 1, background: "#dc2626", color: "#fff", border: "none",
                                    borderRadius: 10, padding: "10px", fontWeight: 700, fontSize: "0.875rem",
                                }}
                            >
                                {togglingIds.has(pendingDeactivate.id)
                                    ? <><span className="spinner-border spinner-border-sm me-2" style={{ width: 14, height: 14 }} />กำลังระงับ…</>
                                    : <><i className="bi bi-person-slash me-1" />ระงับบัญชี</>}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}
