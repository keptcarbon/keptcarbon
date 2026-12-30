import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { isAdmin } from "@/lib/auth-server";
import { getRequesterId, withTransaction } from "@/lib/dataset-version";
import {
  GUEST_ROLE,
  QUOTA_MAX_LIMIT,
  parseQuotaLimit,
  quotaAtMost,
} from "@/lib/quota";
import { ROLE_CODE_PATTERN } from "@/lib/role-meta";

/**
 * /api/admin/roles — the /admin/role page (tbl_role, postgis/init/27-tbl-role.sql).
 *
 *   GET    every role + how many accounts hold it + its quota row (if any)
 *   POST   add a role together with its quota row (and a quota-history entry)
 *   PATCH  edit label/description, or switch a role on/off
 *
 * Roles are never deleted. System roles (guest/user/rd/admin) can't be
 * switched off -- the code checks them by name. Any other role can only be
 * switched off while no account holds it, so nobody's role changes silently;
 * the admin moves those accounts on /admin/users first.
 */

const LABEL_MAX = 50;
const DESCRIPTION_MAX = 200;

function cleanText(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length <= max ? t : undefined;
}

export async function GET(request: NextRequest) {
  if (!(await isAdmin(request))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const result = await pool.query(
      `SELECT r.role, r.label, r.description,
              r.is_system AS "isSystem", r.is_assignable AS "isAssignable",
              r.is_active AS "isActive", r.sort_order AS "sortOrder",
              r.created_at AS "createdAt", r.updated_at AS "updatedAt",
              (SELECT count(*)::int FROM tbl_users u WHERE u.role = r.role) AS "userCount",
              q.role IS NOT NULL AS "hasQuota",
              q.max_projects AS "maxProjects", q.max_plots_per_project AS "maxPlotsPerProject"
       FROM tbl_role r
       LEFT JOIN tbl_role_quota q ON q.role = r.role
       ORDER BY r.sort_order, r.role`
    );
    return NextResponse.json({ roles: result.rows });
  } catch (err) {
    console.error("Admin list roles error:", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

/**
 * POST /api/admin/roles
 * Body: { role, label, description?, maxProjects, maxPlotsPerProject }
 * role: lowercase code (a-z, 0-9, _; 2-20 chars, letter first), fixed forever.
 * Limits: whole number 1..100000 or null (= unlimited), and not below the
 * guest limits (same rule as PUT /api/admin/quotas).
 */
export async function POST(request: NextRequest) {
  if (!(await isAdmin(request))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const body = await request.json().catch(() => null);
    const role = typeof body?.role === "string" ? body.role.trim() : "";
    const label = cleanText(body?.label, LABEL_MAX);
    const description = cleanText(body?.description ?? "", DESCRIPTION_MAX);
    const maxProjects = parseQuotaLimit(body?.maxProjects);
    const maxPlotsPerProject = parseQuotaLimit(body?.maxPlotsPerProject);

    if (!ROLE_CODE_PATTERN.test(role)) {
      return NextResponse.json(
        { error: "รหัสบทบาทต้องเป็นตัวพิมพ์เล็ก a-z, ตัวเลข หรือ _ ยาว 2–20 ตัว และขึ้นต้นด้วยตัวอักษร" },
        { status: 400 }
      );
    }
    if (!label) {
      return NextResponse.json({ error: `กรุณากรอกชื่อบทบาท (ไม่เกิน ${LABEL_MAX} ตัวอักษร)` }, { status: 400 });
    }
    if (description === undefined) {
      return NextResponse.json({ error: `คำอธิบายต้องไม่เกิน ${DESCRIPTION_MAX} ตัวอักษร` }, { status: 400 });
    }
    if (maxProjects === undefined || maxPlotsPerProject === undefined) {
      return NextResponse.json(
        { error: `จำนวนที่จำกัดต้องเป็นจำนวนเต็ม 1–${QUOTA_MAX_LIMIT.toLocaleString()} หรือไม่จำกัด` },
        { status: 400 }
      );
    }

    const userId = getRequesterId(request);

    const outcome = await withTransaction(async (client) => {
      const guest = await client.query(
        `SELECT max_projects, max_plots_per_project FROM tbl_role_quota WHERE role = $1`,
        [GUEST_ROLE]
      );
      const g = guest.rows[0];
      if (
        g &&
        (!quotaAtMost(g.max_projects, maxProjects) || !quotaAtMost(g.max_plots_per_project, maxPlotsPerProject))
      ) {
        return "below_guest" as const;
      }

      // New roles go to the end of the list.
      const inserted = await client.query(
        `INSERT INTO tbl_role (role, label, description, sort_order, created_by, updated_by)
         VALUES ($1, $2, $3, (SELECT COALESCE(MAX(sort_order), 0) + 10 FROM tbl_role), $4, $4)
         ON CONFLICT (role) DO NOTHING
         RETURNING role`,
        [role, label, description, userId]
      );
      if (inserted.rowCount === 0) return "exists" as const;

      await client.query(
        `INSERT INTO tbl_role_quota (role, max_projects, max_plots_per_project, updated_by)
         VALUES ($1, $2, $3, $4)`,
        [role, maxProjects, maxPlotsPerProject, userId]
      );
      await client.query(
        `INSERT INTO tbl_role_quota_history (role, max_projects, max_plots_per_project, saved_by)
         VALUES ($1, $2, $3, $4)`,
        [role, maxProjects, maxPlotsPerProject, userId]
      );
      return "created" as const;
    });

    if (outcome === "below_guest") {
      return NextResponse.json(
        { error: "จำนวนที่จำกัดต้องไม่น้อยกว่าของผู้ใช้ทั่วไป (guest)" },
        { status: 400 }
      );
    }
    if (outcome === "exists") {
      return NextResponse.json({ error: `มีบทบาท "${role}" อยู่แล้ว` }, { status: 409 });
    }
    return NextResponse.json({ success: true, role }, { status: 201 });
  } catch (err) {
    console.error("Admin create role error:", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

/**
 * PATCH /api/admin/roles
 * Body: { role, label?, description?, isActive? }
 * isActive false is refused for system roles and while any account holds
 * the role (409 with userCount).
 */
export async function PATCH(request: NextRequest) {
  if (!(await isAdmin(request))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const body = await request.json().catch(() => null);
    const role = typeof body?.role === "string" ? body.role : "";
    const label = body?.label === undefined ? null : cleanText(body.label, LABEL_MAX);
    const description = body?.description === undefined ? null : cleanText(body.description, DESCRIPTION_MAX);
    const isActive = body?.isActive;

    if (!role) {
      return NextResponse.json({ error: "ต้องระบุบทบาท" }, { status: 400 });
    }
    if (label === undefined || label === "") {
      return NextResponse.json({ error: `ชื่อบทบาทต้องมี 1–${LABEL_MAX} ตัวอักษร` }, { status: 400 });
    }
    if (description === undefined) {
      return NextResponse.json({ error: `คำอธิบายต้องไม่เกิน ${DESCRIPTION_MAX} ตัวอักษร` }, { status: 400 });
    }
    if (isActive !== undefined && typeof isActive !== "boolean") {
      return NextResponse.json({ error: "isActive must be a boolean" }, { status: 400 });
    }

    const userId = getRequesterId(request);

    const outcome = await withTransaction(async (client) => {
      const cur = await client.query(
        `SELECT is_system FROM tbl_role WHERE role = $1 FOR UPDATE`,
        [role]
      );
      if (cur.rowCount === 0) return { kind: "not_found" as const };

      if (isActive === false) {
        if (cur.rows[0].is_system) return { kind: "system" as const };
        // Lock the holders too, so an account can't be given this role
        // between the count and the update.
        const holders = await client.query(
          `SELECT id FROM tbl_users WHERE role = $1 FOR UPDATE`,
          [role]
        );
        if ((holders.rowCount ?? 0) > 0) return { kind: "in_use" as const, userCount: holders.rowCount ?? 0 };
      }

      await client.query(
        `UPDATE tbl_role
         SET label = COALESCE($2, label),
             description = COALESCE($3, description),
             is_active = COALESCE($4, is_active),
             updated_by = $5
         WHERE role = $1`,
        [role, label, description, isActive ?? null, userId]
      );
      return { kind: "updated" as const };
    });

    switch (outcome.kind) {
      case "not_found":
        return NextResponse.json({ error: "ไม่พบบทบาทนี้" }, { status: 404 });
      case "system":
        return NextResponse.json({ error: "บทบาทของระบบไม่สามารถปิดใช้งานได้" }, { status: 400 });
      case "in_use":
        return NextResponse.json(
          {
            error: `ยังมีผู้ใช้ ${outcome.userCount} บัญชีที่มีบทบาทนี้ กรุณาเปลี่ยนบทบาทของผู้ใช้เหล่านั้นก่อนปิดใช้งาน`,
            userCount: outcome.userCount,
          },
          { status: 409 }
        );
      default:
        return NextResponse.json({ success: true });
    }
  } catch (err) {
    console.error("Admin update role error:", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
