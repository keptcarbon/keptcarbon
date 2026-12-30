-- ============================================================================
-- Migration 047 — tbl_role: manageable roles (+ FKs from tbl_users / tbl_role_quota)
-- ============================================================================
-- Run against an EXISTING database (after 038 and 046):
--
--   docker compose exec -T postgis \
--     psql -U keptcarbon -d keptcarbon -v ON_ERROR_STOP=1 \
--     < postgis/migrations/047_tbl_role.sql
--
-- or as part of ./postgis/migrations/run_migrations.sh.
--
-- Same content as postgis/init/27-tbl-role.sql.
--   role           code kept in tbl_users.role and tbl_role_quota.role (both
--                  now foreign keys to it). Lowercase, 2-20 chars, never renamed.
--   is_system      guest / user / rd / admin: the code checks these by name
--                  (proxy.ts, lib/auth-server.ts, registration default, the
--                  logged-out quota), so they can never be deactivated.
--   is_assignable  FALSE only for guest, which is a quota tier, not an account role.
--   is_active      FALSE = hidden from the role dropdown on /admin/users and
--                  refused by the API. Only allowed while no account holds
--                  the role (enforced by /api/admin/roles).
-- A role other than the system ones grants nothing beyond what user gets;
-- it only differs by its row in tbl_role_quota. Roles are added and switched
-- on/off on /admin/role; they are never deleted.
--
-- Deploy this BEFORE the code that reads it: /admin/users, /admin/quotas and
-- /admin/role all join tbl_role.
--
-- Safe to re-run: table, seed rows and constraints are all if-not-exists.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS tbl_role (
  role           VARCHAR(20)  PRIMARY KEY
                 CHECK (role ~ '^[a-z][a-z0-9_]{1,19}$'),  -- code stored in tbl_users.role; never renamed
  label          VARCHAR(50)  NOT NULL,                    -- short badge text, e.g. 'Officer'
  description    VARCHAR(200) NOT NULL DEFAULT '',         -- Thai hint, e.g. 'เจ้าหน้าที่'
  is_system      BOOLEAN      NOT NULL DEFAULT FALSE,      -- the code depends on it: can't be deactivated
  is_assignable  BOOLEAN      NOT NULL DEFAULT TRUE,       -- may be given to an account (FALSE for 'guest')
  is_active      BOOLEAN      NOT NULL DEFAULT TRUE,       -- FALSE = can't be given to anyone
  sort_order     INTEGER      NOT NULL DEFAULT 100,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by     INTEGER      REFERENCES tbl_users(id) ON DELETE SET NULL,
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_by     INTEGER      REFERENCES tbl_users(id) ON DELETE SET NULL,
  CONSTRAINT tbl_role_system_active CHECK (is_active OR NOT is_system)
);

DROP TRIGGER IF EXISTS trg_role_updated_at ON tbl_role;
CREATE TRIGGER trg_role_updated_at
  BEFORE UPDATE ON tbl_role
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO tbl_role (role, label, description, is_system, is_assignable, sort_order) VALUES
  ('guest',   'Guest',   'ผู้ที่ยังไม่เข้าสู่ระบบ', TRUE,  FALSE, 0),
  ('user',    'User',    'ผู้ใช้ที่สมัครสมาชิก',    TRUE,  TRUE,  10),
  ('officer', 'Officer', 'เจ้าหน้าที่',            FALSE, TRUE,  20),
  ('rd',      'R&D',     'ทีมวิจัย',               TRUE,  TRUE,  30),
  ('admin',   'Admin',   'ผู้ดูแลระบบ',            TRUE,  TRUE,  40)
ON CONFLICT (role) DO NOTHING;

-- Any other code already in use (hand-edited rows) gets a row too, so the
-- foreign keys below can be added. Codes that don't fit the CHECK fail here
-- on purpose: fix them by hand first.
INSERT INTO tbl_role (role, label)
SELECT DISTINCT r, r FROM (
  SELECT role AS r FROM tbl_users
  UNION SELECT role FROM tbl_role_quota
) x
ON CONFLICT (role) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tbl_users_role_fkey') THEN
    ALTER TABLE tbl_users
      ADD CONSTRAINT tbl_users_role_fkey FOREIGN KEY (role) REFERENCES tbl_role (role);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tbl_role_quota_role_fkey') THEN
    ALTER TABLE tbl_role_quota
      ADD CONSTRAINT tbl_role_quota_role_fkey FOREIGN KEY (role) REFERENCES tbl_role (role);
  END IF;
END $$;

COMMIT;
