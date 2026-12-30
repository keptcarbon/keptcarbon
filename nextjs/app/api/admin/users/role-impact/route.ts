import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { getAuthPayload } from "@/lib/auth-server";
import { countActiveProjects, getQuota, type Quota } from "@/lib/quota";

// ---------------------------------------------------------------------------
// GET /api/admin/users/role-impact?id=<userId>&role=<newRole>
// What moving a user to `role` would do to their quota, so /admin/users can
// warn before a downgrade. Read-only; the role change itself is PATCH
// /api/admin/users. Existing projects/plots are never touched by a role
// change (lib/quota.ts) -- this only says what the user can no longer ADD.
//   200 {
//     currentRole, newRole,
//     from / to: { allowed, maxProjects, maxPlotsPerProject }  (null = unlimited)
//     downgraded: true when any limit goes down,
//     projectCount: active projects with plots (what counts toward the quota),
//     overPlotLimit: [{ id, name, plots }]  projects over the new plot limit
//   }
// ---------------------------------------------------------------------------

type Limits = { allowed: boolean; maxProjects: number | null; maxPlotsPerProject: number | null };

const limits = (q: Quota | null): Limits => ({
  allowed: q !== null,
  maxProjects: q?.maxProjects ?? null,
  maxPlotsPerProject: q?.maxPlotsPerProject ?? null,
});

/** `to` is strictly lower than `from` (null = unlimited). */
const lower = (from: number | null, to: number | null) => to !== null && (from === null || to < from);

export async function GET(request: NextRequest) {
  if ((await getAuthPayload(request))?.role !== "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const params = new URL(request.url).searchParams;
  const id = Number(params.get("id"));
  const newRole = params.get("role");
  if (!Number.isInteger(id) || id <= 0 || !newRole) {
    return NextResponse.json({ error: "ต้องระบุ id และ role" }, { status: 400 });
  }

  try {
    const userRes = await pool.query(`SELECT uuid, role FROM tbl_users WHERE id = $1`, [id]);
    if (userRes.rowCount === 0) {
      return NextResponse.json({ error: "ไม่พบผู้ใช้" }, { status: 404 });
    }
    const { uuid, role: currentRole } = userRes.rows[0];

    const [from, to] = (await Promise.all([getQuota(pool, currentRole), getQuota(pool, newRole)])).map(limits);

    const downgraded =
      (from.allowed && !to.allowed) ||
      (to.allowed &&
        (lower(from.maxProjects, to.maxProjects) || lower(from.maxPlotsPerProject, to.maxPlotsPerProject)));

    let projectCount = 0;
    let overPlotLimit: { id: number; name: string; plots: number }[] = [];
    if (uuid) {
      projectCount = await countActiveProjects(pool, { userUuid: uuid });
      if (to.maxPlotsPerProject !== null) {
        const res = await pool.query(
          `SELECT pr.id, pr.project_name AS name, COUNT(p.*)::int AS plots
           FROM tbl_projects pr
           JOIN tbl_plots p ON p.project_id = pr.id AND p.deleted_at IS NULL
           WHERE pr.user_uuid = $1 AND pr.status = 'active'
           GROUP BY pr.id
           HAVING COUNT(p.*) > $2
           ORDER BY plots DESC, pr.project_name`,
          [uuid, to.maxPlotsPerProject]
        );
        overPlotLimit = res.rows;
      }
    }

    return NextResponse.json({ currentRole, newRole, from, to, downgraded, projectCount, overPlotLimit });
  } catch (err) {
    console.error("Admin role impact error:", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
