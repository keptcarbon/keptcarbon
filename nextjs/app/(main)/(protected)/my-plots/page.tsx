"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Plus, Search, X, Check, Trash2, ChevronLeft, ChevronRight,
  User, Users, Loader2, Eye, Pencil, FileUp,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ProjectSummary } from "./types";
import { EditFieldModal } from "./EditFieldModal";
import { Tooltip, ClickTooltip } from "@/components/ui/tooltip";
import { AREA_RULE_NOTE } from "./plotArea";
import { formatArea } from "@/lib/utils";
import { canImportGeoPackage } from "@/lib/role-meta";
import { ProjectLimitPopup } from "@/app/(main)/(map)/map-draw/components/ProjectLimitPopup";

const PAGE_SIZE = 10;

export default function MyPlotsPage() {
  const { user, ready } = useAuth();
  const [mounted, setMounted] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [viewMode, setViewMode] = useState<"mine" | "all">("mine");

  // Project table (list) state
  const [projectSummaries, setProjectSummaries] = useState<ProjectSummary[]>([]);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [page, setPage] = useState(1);

  // Bulk project delete (table) state
  const [deleteMode, setDeleteMode] = useState(false);
  const [selectedProjectIds, setSelectedProjectIds] = useState<Set<number>>(new Set());
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);

  // Project rename (EditProjectModal) state — for claimed projects still
  // carrying a default name the user never changed in map-draw.
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);

  const router = useRouter();

  // Back from /my-plots/import-gpkg (?imported=<projectId>): jump to the
  // page holding the new project, highlight its row and say it was imported.
  const [importedId, setImportedId] = useState<number | null>(null);
  const importedPageSet = useRef(false);
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get("imported"));
    if (!Number.isInteger(id) || id <= 0) return;
    setImportedId(id);
    // Drop the query so a refresh doesn't repeat the notice.
    router.replace("/my-plots", { scroll: false });
  }, [router]);

  // Project-slot check on "เริ่มโครงการใหม่" / "นำเข้าจาก GeoPackage": a user
  // already at their role's project limit (GET /api/quota) gets
  // ProjectLimitPopup -- delete one there, or cancel -- instead of a page or
  // popup whose work couldn't be saved. The server still enforces the limit
  // on save (lib/quota.ts). Guests aren't checked here: map-draw has their
  // own start-over flow (GuestLimitPopup).
  type StartKind = "draw" | "import";
  const [slotCheck, setSlotCheck] = useState<StartKind | null>(null);
  const [projectLimit, setProjectLimit] = useState<{ kind: StartKind; limit: number } | null>(null);

  const startProject = async (kind: StartKind) => {
    if (slotCheck) return;
    setSlotCheck(kind);
    let blockedAt: number | null = null;
    try {
      const res = await fetch("/api/quota", { cache: "no-store" });
      if (res.ok) {
        const q = await res.json();
        if (q.maxProjects !== null && q.projectCount >= q.maxProjects) blockedAt = q.maxProjects;
      }
    } catch {
      // can't tell -- let them go on; the save is checked anyway
    } finally {
      setSlotCheck(null);
    }
    if (blockedAt !== null) {
      setProjectLimit({ kind, limit: blockedAt });
      return;
    }
    setProjectLimit(null);
    router.push(kind === "draw" ? "/map-draw" : "/my-plots/import-gpkg");
  };

  const isAdmin = user?.role === "admin";
  const isGuestUser = () => !user && typeof window !== "undefined" && !!localStorage.getItem("guest_user_id");

  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 768);
    checkMobile();
    window.addEventListener("resize", checkMobile);
    return () => window.removeEventListener("resize", checkMobile);
  }, []);

  const fetchSummaries = useCallback(() => {
    if (!ready) return;
    let url = "";
    if (user) {
      url = viewMode === "all" && isAdmin ? "/api/plots?all=true&summary=true" : "/api/plots?summary=true";
    } else {
      const guestId = localStorage.getItem("guest_user_id");
      if (guestId) url = `/api/plots?guest_user_id=${guestId}&summary=true`;
    }

    if (!url) {
      setProjectSummaries([]);
      setSummaryLoading(false);
      return;
    }

    setSummaryLoading(true);
    // no-store so a page refresh always reflects the latest saved data
    fetch(url, { cache: "no-store" })
      .then(r => r.ok ? r.json() : { projects: [] })
      .then(data => setProjectSummaries(Array.isArray(data.projects) ? data.projects : []))
      .catch(() => setProjectSummaries([]))
      .finally(() => setSummaryLoading(false));
  }, [ready, user, viewMode, isAdmin]);

  useEffect(() => {
    setMounted(true);
    fetchSummaries();
  }, [fetchSummaries]);

  useEffect(() => {
    setPage(1);
  }, [searchTerm, viewMode]);

  const filteredSummaries = useMemo(() => {
    const term = searchTerm.toLowerCase().trim();
    const list = !term
      ? projectSummaries
      : projectSummaries.filter(p =>
          p.projectName.toLowerCase().includes(term) ||
          (p.ownerName ?? "").toLowerCase().includes(term) ||
          (p.province ?? "").toLowerCase().includes(term)
        );
    return [...list].sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime());
  }, [projectSummaries, searchTerm]);

  const totalPages = Math.max(1, Math.ceil(filteredSummaries.length / PAGE_SIZE));
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const paginatedSummaries = filteredSummaries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const importedProject = importedId !== null ? projectSummaries.find(p => p.dbProjectId === importedId) : undefined;
  // Once the list holds the imported project, open the page it's on (the
  // list is oldest-first, so a new project is usually on the last page).
  useEffect(() => {
    if (importedPageSet.current || importedId === null || summaryLoading) return;
    const idx = filteredSummaries.findIndex(p => p.dbProjectId === importedId);
    if (idx < 0) return;
    importedPageSet.current = true;
    setPage(Math.floor(idx / PAGE_SIZE) + 1);
  }, [importedId, filteredSummaries, summaryLoading]);

  const totalPlots = projectSummaries.reduce((s, p) => s + p.plotCount, 0);
  const totalArea = projectSummaries.reduce((s, p) => s + p.totalArea, 0);

  const toggleProjectSelection = (dbProjectId: number) => {
    setSelectedProjectIds(prev => {
      const next = new Set(prev);
      if (next.has(dbProjectId)) next.delete(dbProjectId);
      else next.add(dbProjectId);
      return next;
    });
  };

  const handleDeleteProject = (dbProjectId: number) => {
    const guestQuery = isGuestUser() ? `?guest_user_id=${localStorage.getItem("guest_user_id")}` : "";
    setProjectSummaries(prev => prev.filter(p => p.dbProjectId !== dbProjectId));
    fetch(`/api/plots/${dbProjectId}${guestQuery}`, { method: "DELETE" }).catch(console.error);
  };

  const handleDeleteSelected = () => {
    selectedProjectIds.forEach(id => handleDeleteProject(id));
    setSelectedProjectIds(new Set());
    setIsDeleteModalOpen(false);
    setDeleteMode(false);
  };

  const startRename = (s: ProjectSummary) => {
    setRenamingId(s.dbProjectId);
    setRenameError(null);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameError(null);
  };

  const confirmRename = async (nm: string) => {
    if (renamingId === null || renameSaving) return;
    // Names are unique per owner; in admin "all" view other users' names don't
    // collide, so leave that case to the server's 409.
    if (viewMode === "mine" && projectSummaries.some(p => p.dbProjectId !== renamingId && p.projectName.trim().toLowerCase() === nm.toLowerCase())) {
      setRenameError("ชื่อนี้ถูกใช้แล้ว กรุณาใช้ชื่ออื่น");
      return;
    }

    setRenameSaving(true);
    setRenameError(null);
    try {
      const guestId = isGuestUser() ? localStorage.getItem("guest_user_id") : null;
      const res = await fetch(`/api/plots/${renamingId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: nm, ...(guestId ? { userId: guestId } : {}) }),
      });
      if (res.status === 409) { setRenameError("ชื่อนี้ถูกใช้แล้ว กรุณาใช้ชื่ออื่น"); return; }
      if (!res.ok) { setRenameError("บันทึกชื่อไม่สำเร็จ กรุณาลองใหม่"); return; }
      setProjectSummaries(prev => prev.map(p => p.dbProjectId === renamingId ? { ...p, projectName: nm } : p));
      cancelRename();
    } catch {
      setRenameError("บันทึกชื่อไม่สำเร็จ กรุณาลองใหม่");
    } finally {
      setRenameSaving(false);
    }
  };

  if (!ready || !mounted)
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fdfb" }}>
        <div className="spinner-border" style={{ color: "#1e7a47", width: "3rem", height: "3rem" }} role="status" />
      </div>
    );

  const isGuest = isGuestUser();
  if (!user && !isGuest) {
    // If not logged in and no guest data, still show the empty UI or redirect
    // We'll show empty UI for them to see "start new project"
  }

  return (
    <div className="kc-tw min-h-screen bg-muted/30 pt-[108px] pb-16">
      <div className="mx-auto w-full max-w-6xl px-4 sm:px-6 lg:px-8">

        {/* Page header */}
        <div className="mb-6 flex flex-col justify-between gap-4 md:flex-row md:items-center">
          <div>
            <h1 className="m-0 mb-1 text-2xl font-bold tracking-tight text-foreground md:text-3xl">
              {viewMode === "all" ? "การจัดการแปลงทั้งหมด" : "แปลงของฉัน"}
            </h1>
            <p className="m-0 text-sm text-muted-foreground">
              {viewMode === "all"
                ? "ตรวจสอบและจัดการข้อมูลแปลงของผู้ใช้งานทุกคนในระบบ"
                : "จัดการข้อมูลแปลงและผลประเมินคาร์บอนกักเก็บ"}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button
              nativeButton={false}
              render={
                <Link
                  href="/map-draw"
                  aria-disabled={slotCheck !== null}
                  onClick={(e) => {
                    // Logged-in: check for a free project slot first.
                    if (!user) return;
                    e.preventDefault();
                    void startProject("draw");
                  }}
                />
              }
              className="h-11 shrink-0 rounded-xl px-6 text-sm font-semibold no-underline"
            >
              {slotCheck === "draw"
                ? <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                : <Plus className="size-4" aria-hidden="true" />} เริ่มโครงการใหม่
            </Button>
            {/* Officer, rd and roles added later only -- not admin / user / guest. */}
            {canImportGeoPackage(user?.role) && (
              <Button
                variant="outline"
                onClick={() => void startProject("import")}
                disabled={slotCheck !== null}
                className="h-11 shrink-0 gap-1.5 rounded-lg border border-primary/25 bg-primary/5 px-6 text-sm font-semibold text-primary transition-colors hover:bg-primary/10 hover:text-primary"
              >
                {slotCheck === "import"
                  ? <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  : <FileUp className="size-4" aria-hidden="true" />} นำเข้าจาก GeoPackage
              </Button>
            )}
          </div>
        </div>

        {/* Just imported from /my-plots/import-gpkg */}
        {importedProject && (
          <div role="status" className="mb-4 flex flex-col gap-2 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-sm text-foreground sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Check className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
              <span className="min-w-0" style={{ overflowWrap: "anywhere" }}>
                นำเข้าโครงการ <strong>&ldquo;{importedProject.projectName}&rdquo;</strong> สำเร็จ ({importedProject.plotCount} แปลง)
                — เปิดโครงการเพื่อกรอกข้อมูลแปลงและประเมินคาร์บอนกักเก็บ
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Link
                href={`/my-plots/${importedProject.dbProjectId}`}
                className="rounded-lg bg-primary px-3 py-1.5 text-[13px] font-semibold text-primary-foreground no-underline"
              >
                เปิดโครงการ
              </Link>
              <button
                onClick={() => setImportedId(null)}
                aria-label="ปิดข้อความ"
                className="flex size-8 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-muted-foreground hover:bg-muted"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {/* Toolbar: search + admin scope + stats */}
        <div className="mb-6 flex flex-col gap-3 rounded-xl border border-border bg-card p-3 shadow-sm md:flex-row md:items-center">
              {/* Search */}
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <input
                  type="text"
                  placeholder="ค้นหาชื่อโครงการ..."
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                  className="h-10 w-full rounded-lg border border-input bg-background pl-9 pr-9 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-primary/15"
                />
                {searchTerm && (
                  <button onClick={() => setSearchTerm("")} className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer border-0 bg-transparent p-1 text-muted-foreground transition-colors hover:text-foreground">
                    <X className="size-4" aria-hidden="true" />
                  </button>
                )}
              </div>

              {/* Admin scope toggle */}
              {isAdmin && (
                <div className="flex w-full shrink-0 rounded-lg border border-border bg-muted p-1 md:w-auto">
                  <button
                    onClick={() => setViewMode("mine")}
                    className={`flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md border-0 px-3.5 py-1.5 text-sm font-semibold transition-colors md:flex-initial ${viewMode === "mine" ? "bg-primary text-primary-foreground" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
                  >
                    <User className="size-3.5" aria-hidden="true" /> {isMobile ? "ของฉัน" : "เฉพาะของฉัน"}
                  </button>
                  <button
                    onClick={() => setViewMode("all")}
                    className={`flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md border-0 px-3.5 py-1.5 text-sm font-semibold transition-colors md:flex-initial ${viewMode === "all" ? "bg-foreground text-background" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
                  >
                    <Users className="size-3.5" aria-hidden="true" /> {isMobile ? "ทั้งหมด" : "ดูทั้งหมด"}
                  </button>
                </div>
              )}

              {/* Inline stats */}
              {projectSummaries.length > 0 && (
                <div className="hidden shrink-0 items-center divide-x divide-border md:flex">
                  {([
                    { label: "โครงการ", val: projectSummaries.length.toLocaleString("th-TH") },
                    { label: "แปลง", val: totalPlots.toLocaleString("th-TH") },
                    { label: "ไร่", val: formatArea(totalArea) },
                  ]).map(({ label, val }) => (
                    <div key={label} className="flex items-baseline gap-1.5 px-4">
                      <span className="text-lg font-bold text-primary">{val}</span>
                      <span className="text-xs font-medium text-muted-foreground">{label}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Mobile stats strip */}
            {projectSummaries.length > 0 && (
              <div className="mb-6 grid grid-cols-3 gap-2 md:hidden">
                {([
                  { label: "โครงการ", val: projectSummaries.length.toLocaleString("th-TH") },
                  { label: "แปลง", val: totalPlots.toLocaleString("th-TH") },
                  { label: "ไร่", val: formatArea(totalArea) },
                ]).map(({ label, val }) => (
                  <div key={label} className="rounded-xl border border-border bg-card p-2.5 text-center">
                    <div className="text-lg font-bold leading-tight text-primary">{val}</div>
                    <div className="text-xs font-medium text-muted-foreground">{label}</div>
                  </div>
                ))}
              </div>
            )}

            {/* Content */}
            <div>
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2 className="m-0 min-w-0 flex-1 truncate text-lg font-bold tracking-tight text-foreground">
                  {viewMode === "all" ? (isMobile ? "โครงการทั้งหมด" : "รายการโครงการทั้งหมด") : (isMobile ? "โครงการที่บันทึก" : "รายการโครงการที่บันทึกแล้ว")}
                  {searchTerm && (
                    <span className="ml-2 text-sm font-normal text-muted-foreground">
                      พบ {filteredSummaries.length}
                    </span>
                  )}
                </h2>
                <div className="flex shrink-0 items-center gap-2">
                  {projectSummaries.length > 0 && (
                    <div className="flex items-center gap-2">
                      {!deleteMode ? (
                        <button
                          onClick={() => setDeleteMode(true)}
                          className="flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-destructive/30 bg-card px-3 text-[13px] font-semibold text-destructive transition-colors hover:bg-destructive/10"
                          title="ลบโครงการ"
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          {!isMobile && "ลบโครงการ"}
                        </button>
                      ) : (
                        <>
                          <label className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 transition-colors ${selectedProjectIds.size === filteredSummaries.length && filteredSummaries.length > 0 ? "border-destructive/30 bg-destructive/5" : "border-border bg-card"}`}>
                            <span className={`flex size-[18px] items-center justify-center rounded border-2 transition-colors ${selectedProjectIds.size === filteredSummaries.length && filteredSummaries.length > 0 ? "border-destructive bg-destructive" : "border-muted-foreground/40 bg-card"}`}>
                              {selectedProjectIds.size === filteredSummaries.length && filteredSummaries.length > 0 && <Check className="size-3 text-white" aria-hidden="true" />}
                            </span>
                            <input
                              type="checkbox"
                              className="hidden"
                              checked={selectedProjectIds.size === filteredSummaries.length && filteredSummaries.length > 0}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedProjectIds(new Set(filteredSummaries.map(g => g.dbProjectId)));
                                } else {
                                  setSelectedProjectIds(new Set());
                                }
                              }}
                            />
                            <span className={`text-sm font-semibold ${selectedProjectIds.size === filteredSummaries.length && filteredSummaries.length > 0 ? "text-destructive" : "text-muted-foreground"}`}>เลือกทั้งหมด</span>
                          </label>

                          <button
                            onClick={() => {
                              setDeleteMode(false);
                              setSelectedProjectIds(new Set());
                            }}
                            className="flex h-9 cursor-pointer items-center gap-1 rounded-lg border border-border bg-muted px-3 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground"
                          >
                            ยกเลิก
                          </button>

                          <button
                            onClick={() => setIsDeleteModalOpen(true)}
                            disabled={selectedProjectIds.size === 0}
                            className={`flex h-9 items-center gap-1.5 rounded-lg border px-3 text-sm font-semibold transition-colors ${selectedProjectIds.size > 0 ? "cursor-pointer border-destructive/30 bg-destructive/10 text-destructive hover:bg-destructive/15" : "cursor-not-allowed border-transparent bg-muted text-muted-foreground/60"}`}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            {!isMobile && <span>ยืนยัน {selectedProjectIds.size > 0 && `(${selectedProjectIds.size})`}</span>}
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {summaryLoading ? (
                <div className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-card px-6 py-12 text-sm text-muted-foreground">
                  <Loader2 className="size-5 animate-spin text-primary" aria-hidden="true" /> กำลังโหลดรายการโครงการ...
                </div>
              ) : filteredSummaries.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center text-sm text-muted-foreground">
                  <Search className="mx-auto mb-1 mr-2 size-5 opacity-50" aria-hidden="true" />
                  {searchTerm ? (
                    <>
                      ไม่พบโครงการที่ตรงกับ &ldquo;<strong className="text-foreground">{searchTerm}</strong>&rdquo;
                      <div>
                        <button onClick={() => setSearchTerm("")} className="mt-3 cursor-pointer rounded-lg border border-primary/30 bg-primary/5 px-4 py-1.5 text-[13px] font-semibold text-primary transition-colors hover:bg-primary/10">
                          ล้างการค้นหา
                        </button>
                      </div>
                    </>
                  ) : "ยังไม่มีโครงการที่บันทึกไว้"}
                </div>
              ) : (
                <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[640px] border-collapse text-sm">
                      <thead>
                        <tr className="border-b border-border bg-muted/40 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          {deleteMode && <th className="w-10 px-4 py-3" />}
                          <th className="px-4 py-3">#</th>
                          <th className="px-4 py-3">ชื่อโครงการ</th>
                          <th className="px-4 py-3 text-center">จำนวนแปลง</th>
                          <th className="px-4 py-3 text-center">
                            พื้นที่รวม (ไร่)
                            <ClickTooltip className="max-w-[300px] whitespace-normal py-2 font-medium normal-case leading-relaxed tracking-normal" content={AREA_RULE_NOTE}>
                              <span tabIndex={0} aria-label="ความหมายของพื้นที่รวม" className="ml-1 cursor-pointer text-primary outline-none">
                                <i className="bi bi-info-circle" aria-hidden="true" />
                              </span>
                            </ClickTooltip>
                          </th>
                          <th className="px-4 py-3 text-center">สถานะการประมวลผล</th>
                          <th className="hidden px-4 py-3 md:table-cell">อัปเดตล่าสุด</th>
                          <th className="px-4 py-3 text-right">การจัดการ</th>
                        </tr>
                      </thead>
                      <tbody>
                        {paginatedSummaries.map((s, i) => (
                          <tr
                            key={s.dbProjectId}
                            onClick={() => deleteMode && toggleProjectSelection(s.dbProjectId)}
                            className={`border-b border-border/60 last:border-b-0 transition-colors ${selectedProjectIds.has(s.dbProjectId) ? "bg-destructive/5" : s.dbProjectId === importedId ? "bg-primary/10" : "hover:bg-muted/40"} ${deleteMode ? "cursor-pointer" : ""}`}
                          >
                            {deleteMode && (
                              <td className="px-4 py-3">
                                <span
                                  onClick={(e) => { e.stopPropagation(); toggleProjectSelection(s.dbProjectId); }}
                                  className={`flex size-[20px] shrink-0 cursor-pointer items-center justify-center rounded-md border-2 transition-colors ${selectedProjectIds.has(s.dbProjectId) ? "border-destructive bg-destructive" : "border-muted-foreground/40 bg-card"}`}
                                >
                                  {selectedProjectIds.has(s.dbProjectId) && <Check className="size-3.5 text-white" aria-hidden="true" />}
                                </span>
                              </td>
                            )}
                            <td className="px-4 py-3 text-muted-foreground">{(page - 1) * PAGE_SIZE + i + 1}</td>
                            <td className="px-4 py-3 font-semibold text-foreground">
                              {s.projectName || "ไม่มีชื่อโครงการ"}
                              {isAdmin && viewMode === "all" && s.ownerName && (
                                <div className="text-xs font-normal text-muted-foreground">{s.ownerName}</div>
                              )}
                            </td>
                            <td className="px-4 py-3 text-center text-muted-foreground">{s.plotCount.toLocaleString("th-TH")}</td>
                            <td className="px-4 py-3 text-center text-muted-foreground">{formatArea(s.totalArea)}</td>
                            <td className="px-4 py-3 text-center">
                              {s.processed ? (
                                <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[#d7ede1] bg-[#edfaf3] px-2 py-0.5 text-[11px] font-bold text-[#1e7a47]">
                                  <Check className="size-3" aria-hidden="true" />ประมวลผลแล้ว
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[#f59e0b]/25 bg-[#f59e0b]/10 px-2 py-0.5 text-[11px] font-bold text-[#f59e0b]">
                                  <Loader2 className="size-3" aria-hidden="true" />ยังไม่ประมวลผล
                                </span>
                              )}
                            </td>
                            <td className="hidden px-4 py-3 text-muted-foreground md:table-cell">
                              {new Date(s.updatedAt).toLocaleDateString("th-TH", { year: "numeric", month: "short", day: "numeric" })}
                            </td>
                            <td className="px-4 py-3 text-right">
                              <div className="inline-flex items-center gap-2">
                              <Tooltip content="แก้ไขข้อมูลโครงการ">
                              <button
                                onClick={(e) => { e.stopPropagation(); if (!deleteMode) startRename(s); }}
                                disabled={deleteMode}
                                aria-label="แก้ไขข้อมูลโครงการ"
                                className="inline-flex size-9 cursor-pointer items-center justify-center rounded-lg border border-border bg-card text-foreground transition-colors hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                <Pencil className="size-4" aria-hidden="true" />
                              </button>
                              </Tooltip>
                              <Tooltip content="ดูแปลงทั้งหมด">
                              <Link
                                href={`/my-plots/${s.dbProjectId}`}
                                onClick={(e) => deleteMode && e.preventDefault()}
                                aria-disabled={deleteMode}
                                aria-label="ดูแปลงทั้งหมด"
                                className={`inline-flex size-9 items-center justify-center rounded-lg border border-border bg-card text-foreground no-underline transition-colors hover:bg-muted/60 ${deleteMode ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
                              >
                                <Eye className="size-4" aria-hidden="true" />
                              </Link>
                              </Tooltip>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Pagination */}
                  <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
                    <span className="text-xs text-muted-foreground">
                      หน้า {page} จาก {totalPages} ({filteredSummaries.length.toLocaleString("th-TH")} โครงการ)
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => setPage(p => Math.max(1, p - 1))}
                        disabled={page <= 1}
                        className="flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-sm font-semibold text-foreground transition-colors hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ChevronLeft className="size-4" aria-hidden="true" />
                      </button>
                      <button
                        onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                        disabled={page >= totalPages}
                        className="flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-sm font-semibold text-foreground transition-colors hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ChevronRight className="size-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
      </div>

      {renamingId !== null && (
        <EditFieldModal
          title="แก้ไขข้อมูลโครงการ"
          subtitle="ตั้งชื่อโครงการให้จำง่าย"
          label="ชื่อโครงการ"
          icon="bi-folder2"
          placeholder="เช่น สวนยางลุงสมชาย"
          required
          requiredMessage="กรุณากรอกชื่อโครงการ"
          value={projectSummaries.find(p => p.dbProjectId === renamingId)?.projectName ?? ""}
          onClose={cancelRename}
          onSave={confirmRename}
          saving={renameSaving}
          error={renameError}
          isMobile={isMobile}
        />
      )}

      <ProjectLimitPopup
        open={projectLimit !== null}
        limit={projectLimit?.limit ?? null}
        onClose={() => setProjectLimit(null)}
        onFreed={() => {
          // A project was deleted: refresh the list and check again -- one
          // delete may not be enough when a role change left them over the limit.
          const kind = projectLimit?.kind;
          setProjectLimit(null);
          fetchSummaries();
          if (kind) void startProject(kind);
        }}
      />

      {/* Delete Multiple Projects Confirmation Modal */}
      {isDeleteModalOpen && selectedProjectIds.size > 0 && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.6)", backdropFilter: "blur(4px)", zIndex: 9999, display: "flex", alignItems: "center", justifyContent: "center", padding: 20, animation: "fadeIn 0.2s" }}>
          <div style={{ background: "#fff", borderRadius: 24, width: "100%", maxWidth: 450, overflow: "hidden", boxShadow: "0 24px 48px rgba(0,0,0,0.2)", animation: "scaleUp 0.2s", display: "flex", flexDirection: "column", maxHeight: "85vh" }}>
            {/* Header */}
            <div style={{ padding: "20px 24px", borderBottom: "1px solid #f1f5f9", display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ width: 40, height: 40, borderRadius: 12, background: "rgba(239,68,68,0.1)", display: "flex", alignItems: "center", justifyContent: "center", color: "#ef4444" }}>
                <i className="bi bi-exclamation-triangle" style={{ fontSize: 20 }} />
              </div>
              <div style={{ flex: 1 }}>
                <h3 style={{ margin: 0, fontSize: 18, fontWeight: 800, color: "#0f172a" }}>
                  ยืนยันการลบ?
                </h3>
                <p style={{ margin: "4px 0 0", fontSize: 13, color: "#64748b" }}>
                  การดำเนินการนี้ไม่สามารถย้อนกลับได้
                </p>
              </div>
              <button onClick={() => setIsDeleteModalOpen(false)} style={{ width: 32, height: 32, borderRadius: "50%", background: "#f1f5f9", border: "none", display: "flex", alignItems: "center", justifyContent: "center", color: "#64748b", cursor: "pointer" }}>
                <i className="bi bi-x-lg" />
              </button>
            </div>

            {/* Body */}
            <div style={{ padding: "20px 24px", overflowY: "auto", flex: 1 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 16, textAlign: "center", padding: "10px 0" }}>
                <div style={{ fontSize: 15, color: "#475569" }}>
                  กำลังจะลบ <strong style={{ color: "#ef4444" }}>{selectedProjectIds.size}</strong> โครงการ:
                </div>
                <div style={{ background: "#f8fafc", borderRadius: 12, padding: "12px 16px", maxHeight: 150, overflowY: "auto", border: "1px solid #e6f0ea", textAlign: "left" }}>
                  {Array.from(selectedProjectIds).map(id => {
                    const name = projectSummaries.find(p => p.dbProjectId === id)?.projectName ?? `#${id}`;
                    return (
                      <div key={id} style={{ fontSize: 14, color: "#1e293b", fontWeight: 600, padding: "4px 0", borderBottom: "1px dashed #e6f0ea" }}>
                        - {name}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Footer */}
            <div style={{ padding: "16px 24px", borderTop: "1px solid #f1f5f9", background: "#f8fafc", display: "flex", gap: 12, justifyContent: "flex-end" }}>
              <button onClick={() => setIsDeleteModalOpen(false)} style={{ padding: "10px 20px", borderRadius: 12, border: "none", background: "#e6f0ea", color: "#475569", fontWeight: 700, fontSize: 15, cursor: "pointer", transition: "background 0.2s" }} onMouseEnter={e => e.currentTarget.style.background = "#cbd5e1"} onMouseLeave={e => e.currentTarget.style.background = "#e6f0ea"}>
                ยกเลิก
              </button>
              <button
                onClick={handleDeleteSelected}
                style={{ padding: "10px 24px", borderRadius: 12, border: "none", background: "#ef4444", color: "#fff", fontWeight: 700, fontSize: 15, cursor: "pointer", display: "flex", alignItems: "center", gap: 6 }}
              >
                <i className="bi bi-trash3-fill" /> ยืนยัน
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
