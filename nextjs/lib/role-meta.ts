/**
 * Role badge colors and the shape of a tbl_role row as the admin APIs return
 * it. Labels and descriptions live in tbl_role (managed on /admin/role);
 * only colors are kept here. The built-in roles keep their familiar colors;
 * roles added later get one from FALLBACK_COLORS, picked from the code so a
 * role keeps the same color on every page.
 */

export type RoleRecord = {
  role: string;
  label: string;
  description: string;
  isSystem: boolean;
  isAssignable: boolean;
  isActive: boolean;
  sortOrder: number;
};

export type RoleColor = { bg: string; color: string };

const BUILT_IN_COLORS: Record<string, RoleColor> = {
  guest: { bg: "#fff7ed", color: "#c2410c" },
  user: { bg: "#f1f6f3", color: "#5a7a65" },
  officer: { bg: "rgba(59,130,246,0.10)", color: "#1e40af" },
  rd: { bg: "rgba(168,85,247,0.10)", color: "#7e22ce" },
  admin: { bg: "#fef2f2", color: "#c53030" },
};

const FALLBACK_COLORS: RoleColor[] = [
  { bg: "rgba(14,165,233,0.10)", color: "#0369a1" },
  { bg: "rgba(234,179,8,0.14)", color: "#854d0e" },
  { bg: "rgba(20,184,166,0.12)", color: "#0f766e" },
  { bg: "rgba(236,72,153,0.10)", color: "#be185d" },
  { bg: "rgba(99,102,241,0.10)", color: "#4338ca" },
];

export function roleColor(role: string): RoleColor {
  const builtIn = BUILT_IN_COLORS[role];
  if (builtIn) return builtIn;
  let h = 0;
  for (const ch of role) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return FALLBACK_COLORS[h % FALLBACK_COLORS.length];
}

/** Built-in roles that may NOT import a project from a shapefile; every other role (officer, rd, roles added later) may. */
const NO_SHAPEFILE_IMPORT_ROLES = new Set(["admin", "user", "guest"]);

/** Whether a role may import a project from a shapefile (my-plots button, map-draw SHP panel). */
export function canImportShapefile(role: string | null | undefined): boolean {
  return !!role && !NO_SHAPEFILE_IMPORT_ROLES.has(role);
}

/** Same rule as the tbl_role CHECK: lowercase letter first, then a-z 0-9 _, 2–20 chars. */
export const ROLE_CODE_PATTERN = /^[a-z][a-z0-9_]{1,19}$/;
