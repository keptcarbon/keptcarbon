-- ============================================================================
-- Migration 045 — tbl_plots: add assessment_point (generated)
-- ============================================================================
-- Run against an EXISTING database (after 035):
--
--   docker compose exec -T postgis \
--     psql -U keptcarbon -d keptcarbon -v ON_ERROR_STOP=1 \
--     < postgis/migrations/045_tbl_plots_assessment_point.sql
--
-- or as part of ./postgis/migrations/run_migrations.sh.
--
--   assessment_point   one point inside the plot's assessment area (the merged
--                      selected LU parts, assessment_geometry), or inside the
--                      drawn boundary when that is NULL. A representative
--                      location for the plot, e.g. for lookups or labels.
--
-- ST_PointOnSurface, not ST_Centroid: a centroid can fall outside an L-shaped
-- or multi-part area; a point on surface is always inside it. It is the same
-- rule the set_plot_admin_area trigger and location_service already use.
--
-- GENERATED ALWAYS ... STORED: PostgreSQL computes it on every INSERT/UPDATE,
-- so the app never writes it and it can't drift from the geometry. Existing
-- rows are filled by the ALTER itself (it rewrites tbl_plots under an ACCESS
-- EXCLUSIVE lock — fine for this table's size).
--
-- ST_MakeValid first: some saved assessment areas self-intersect, and a GEOS
-- error here would make every save of that plot fail. Both functions are
-- IMMUTABLE, as a generated column requires.
--
-- Safe to re-run: column and index are IF NOT EXISTS.
-- ============================================================================

BEGIN;

ALTER TABLE public.tbl_plots
  ADD COLUMN IF NOT EXISTS assessment_point geometry(Point, 4326)
  GENERATED ALWAYS AS (ST_PointOnSurface(ST_MakeValid(COALESCE(assessment_geometry, geometry)))) STORED;

CREATE INDEX IF NOT EXISTS idx_plots_assessment_point
  ON public.tbl_plots USING GIST (assessment_point);

COMMIT;
