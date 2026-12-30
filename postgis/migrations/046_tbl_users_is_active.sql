-- ============================================================================
-- Migration 046 — tbl_users: add is_active (account enable/disable flag)
-- ============================================================================
-- Run against an EXISTING database:
--
--   docker compose exec -T postgis \
--     psql -U keptcarbon -d keptcarbon -v ON_ERROR_STOP=1 \
--     < postgis/migrations/046_tbl_users_is_active.sql
--
-- or as part of ./postgis/migrations/run_migrations.sh.
--
--   is_active   FALSE = the account was deactivated by an admin on
--               /admin/users. It can't log in (password or OAuth), can't
--               reset its password, and any session it already holds stops
--               working on its next API call. Its projects/plots are kept
--               untouched; switching it back to TRUE restores everything.
--
-- Replaces the old hard delete on /admin/users, which removed the user and
-- all their projects permanently.
--
-- NOT NULL DEFAULT TRUE: every existing account stays active. On PG 11+
-- adding a column with a constant default is metadata-only (no rewrite).
--
-- Safe to re-run: column is IF NOT EXISTS.
-- ============================================================================

ALTER TABLE tbl_users
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
