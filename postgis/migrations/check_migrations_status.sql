-- Read-only probe. Prints RUN / DONE / SKIP for migrations 006-024.
-- Usage (dev server, from repo root):
--   docker exec -i keptcarbon-postgis \
--     psql -U postgres -d keptcarbon_dev < postgis/migrations/check_migrations_status.sql

DO $$
DECLARE n bigint;
BEGIN
  RAISE NOTICE '=== migration status (RUN = still needs applying) ===';

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_users' AND column_name='reset_token')
  THEN RAISE NOTICE '006_users_reset_token ................... DONE';
  ELSE RAISE NOTICE '006_users_reset_token ................... RUN';  END IF;

  -- geo_establishment_year -> geo_planting_year (020) -> tbl_planting_year.
  IF to_regclass('public.tbl_planting_year') IS NOT NULL
     OR to_regclass('public.geo_planting_year') IS NOT NULL
     OR to_regclass('public.geo_establishment_year') IS NOT NULL
  THEN RAISE NOTICE '007_geo_planting_year .................. DONE (raster load may still be needed)';
  ELSE RAISE NOTICE '007_geo_planting_year .................. RUN';  END IF;

  IF to_regclass('public.tbl_biomass_profile') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.tbl_biomass_profile' INTO n;
    IF n > 0 THEN RAISE NOTICE '008_biomass_profile_data ............... DONE (% rows)', n;
    ELSE          RAISE NOTICE '008_biomass_profile_data ............... RUN';  END IF;
  ELSE RAISE NOTICE '008_biomass_profile_data ............... RUN (table missing)';  END IF;

  IF to_regclass('public.tbl_projects') IS NOT NULL
  THEN RAISE NOTICE '009_plot_carbon_normalization .......... DONE';
  ELSE RAISE NOTICE '009_plot_carbon_normalization .......... RUN';  END IF;

  IF to_regclass('public.tbl_projects') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.tbl_projects' INTO n;
    RAISE NOTICE '010_backfill_plot_carbon_data .......... tbl_projects has % rows', n;
  ELSE RAISE NOTICE '010_backfill_plot_carbon_data .......... RUN after 009';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_plots' AND column_name IN ('owner_name', 'plot_note'))
  THEN RAISE NOTICE '011_add_plot_owner_name ................ DONE';
  ELSE RAISE NOTICE '011_add_plot_owner_name ................ RUN';  END IF;

  IF to_regclass('public.carbon_projects_deprecated_20260816') IS NOT NULL
     AND to_regclass('public.carbon_projects') IS NULL
  THEN RAISE NOTICE '012_retire_carbon_projects ............. DONE';
  ELSE RAISE NOTICE '012_retire_carbon_projects ............. RUN (deploy app first)';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name IN ('geo_landuse', 'tbl_landuse') AND column_name='lu_id_l1')
  THEN RAISE NOTICE '013_drop_geo_landuse_lu_id_columns ..... RUN';
  ELSE RAISE NOTICE '013_drop_geo_landuse_lu_id_columns ..... DONE';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_biomass_profile' AND column_name='version')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_biomass_profile' AND column_name='created_at')
  THEN RAISE NOTICE '014_biomass_profile_version_column .... DONE';
  ELSE RAISE NOTICE '014_biomass_profile_version_column .... RUN';  END IF;

  IF to_regclass('public.tbl_tree_density') IS NOT NULL
  THEN RAISE NOTICE '015_tbl_tree_density .................. DONE';
  ELSE RAISE NOTICE '015_tbl_tree_density .................. RUN';  END IF;

  IF to_regclass('public.tbl_region_config') IS NOT NULL
  THEN RAISE NOTICE '016_tbl_region_config ................. DONE';
  ELSE RAISE NOTICE '016_tbl_region_config ................. RUN';  END IF;

  IF to_regclass('public.tbl_rubber_clone') IS NOT NULL
  THEN RAISE NOTICE '017_tbl_rubber_clone .................. DONE';
  ELSE RAISE NOTICE '017_tbl_rubber_clone .................. RUN';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_tree_density' AND column_name='tree_density_rai')
  THEN RAISE NOTICE '018_tbl_tree_density_add_rai .......... DONE';
  ELSE RAISE NOTICE '018_tbl_tree_density_add_rai .......... RUN (after 015)';  END IF;

  IF to_regclass('public.tbl_planting_year_dist') IS NOT NULL
  THEN RAISE NOTICE '019_tbl_planting_year_dist ............ DONE';
  ELSE RAISE NOTICE '019_tbl_planting_year_dist ............ RUN';  END IF;

  IF to_regclass('public.geo_establishment_year') IS NOT NULL
  THEN RAISE NOTICE '020_rename_geo_establishment_year ..... RUN (old table present)';
  ELSE RAISE NOTICE '020_rename_geo_establishment_year ..... SKIP';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_planting_year_dist' AND column_name='amphoe_idn')
  THEN RAISE NOTICE '021_rename_tbl_planting_year_dist_cols  RUN (old columns present)';
  ELSE RAISE NOTICE '021_rename_tbl_planting_year_dist_cols  SKIP';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_region_config' AND column_name='est_year_version')
  THEN RAISE NOTICE '022_rename_tbl_region_config_est_year . RUN (old column present)';
  ELSE RAISE NOTICE '022_rename_tbl_region_config_est_year . SKIP';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_region_config' AND column_name='biomass_profile_version')
  THEN RAISE NOTICE '023_tbl_region_config_biomass_profile_v DONE';
  ELSE RAISE NOTICE '023_tbl_region_config_biomass_profile_v RUN (after 016)';  END IF;

  IF to_regclass('public.tbl_biomass_profile') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.tbl_biomass_profile WHERE version IS NULL' INTO n;
    IF n > 0 THEN RAISE NOTICE '024_tbl_biomass_profile_backfill_versn RUN (% NULL-version rows)', n;
    ELSE          RAISE NOTICE '024_tbl_biomass_profile_backfill_versn DONE';  END IF;
  ELSE RAISE NOTICE '024_tbl_biomass_profile_backfill_versn RUN after 008/014';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_plots' AND column_name='plot_note')
  THEN RAISE NOTICE '028_rename_tbl_plots_owner_name_note .. DONE';
  ELSE RAISE NOTICE '028_rename_tbl_plots_owner_name_note .. RUN (after 011)';  END IF;

  IF EXISTS (SELECT 1 FROM pg_constraint c
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
             WHERE c.conname = 'uq_biomass_profile_key' AND a.attname = 'version')
  THEN RAISE NOTICE '029_biomass_profile_version_unique_key DONE';
  ELSE RAISE NOTICE '029_biomass_profile_version_unique_key RUN (after 024)';  END IF;

  IF to_regclass('public.tbl_plot_assessments') IS NULL
  THEN RAISE NOTICE '030_drop_unused_plot_assessment_columns SKIP (run 009 first)';
  ELSIF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='tbl_plot_assessments'
                  AND column_name IN ('message_th', 'ci', 'model_version'))
  THEN RAISE NOTICE '030_drop_unused_plot_assessment_columns RUN (after 009)';
  ELSE RAISE NOTICE '030_drop_unused_plot_assessment_columns DONE';  END IF;

  -- 031 added utm_epsg, 034 drops it again: column present = 034 pending.
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_region_config' AND column_name='utm_epsg')
  THEN RAISE NOTICE '031_tbl_region_config_utm_epsg ........ DONE (superseded by 034)';
  ELSE RAISE NOTICE '031_tbl_region_config_utm_epsg ........ SKIP (superseded by 034)';  END IF;

  IF to_regclass('public.tbl_biomass_profile') IS NULL
  THEN RAISE NOTICE '032_growth_model_allometry_codes SKIP (run 008/014 first)';
  ELSIF EXISTS (SELECT 1 FROM public.tbl_biomass_profile
                WHERE growth_model NOT LIKE 'anchored\_%' OR allometry = 'hytonen_2018')
  THEN RAISE NOTICE '032_growth_model_allometry_codes ...... RUN (after 016)';
  ELSE RAISE NOTICE '032_growth_model_allometry_codes ...... DONE';  END IF;

  IF to_regclass('public.tbl_dataset_version') IS NOT NULL
  THEN RAISE NOTICE '033_tbl_dataset_version ............... DONE';
  ELSE RAISE NOTICE '033_tbl_dataset_version ............... RUN (after 016, 019, 029)';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_region_config' AND column_name='utm_epsg')
  THEN RAISE NOTICE '034_drop_tbl_region_config_utm_epsg ... RUN (after deploying code without utm_epsg)';
  ELSE RAISE NOTICE '034_drop_tbl_region_config_utm_epsg ... DONE';  END IF;

  IF to_regclass('public.tbl_plots') IS NULL
  THEN RAISE NOTICE '035_tbl_plots_assessment_geometry ..... SKIP (run 009 first)';
  ELSIF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='tbl_plots' AND column_name='assessment_geometry')
  THEN RAISE NOTICE '035_tbl_plots_assessment_geometry ..... DONE';
  ELSE RAISE NOTICE '035_tbl_plots_assessment_geometry ..... RUN (after 009, 010)';  END IF;

  IF to_regclass('public.tbl_plot_carbon_yearly') IS NULL
  THEN RAISE NOTICE '036_drop_superseded_carbon_yearly ..... SKIP (run 009 first)';
  ELSE
    SELECT count(*) INTO n FROM public.tbl_plot_carbon_yearly y
      JOIN public.tbl_plot_assessments a ON a.id = y.assessment_id WHERE NOT a.is_current;
    IF n > 0 THEN RAISE NOTICE '036_drop_superseded_carbon_yearly ..... RUN (% superseded rows)', n;
    ELSE RAISE NOTICE '036_drop_superseded_carbon_yearly ..... DONE'; END IF;
  END IF;

  IF to_regclass('public.tbl_role_quota') IS NOT NULL
  THEN RAISE NOTICE '038_tbl_role_quota .................... DONE';
  ELSE RAISE NOTICE '038_tbl_role_quota .................... RUN (before deploying quota code)';  END IF;

  IF to_regclass('public.tbl_kitty_blog_visibility') IS NOT NULL
  THEN RAISE NOTICE '040_tbl_kitty_blog_visibility ......... DONE';
  ELSE RAISE NOTICE '040_tbl_kitty_blog_visibility ......... RUN (before deploying KITTY blog code)';  END IF;

  IF to_regclass('public.tbl_blog') IS NOT NULL
  THEN RAISE NOTICE '041_tbl_blog .......................... DONE';
  ELSE RAISE NOTICE '041_tbl_blog .......................... RUN (before deploying KITTY blog code)';  END IF;

  IF to_regclass('public.tbl_blog_tag') IS NOT NULL AND to_regclass('public.tbl_blog_tag_map') IS NOT NULL
  THEN RAISE NOTICE '042_tbl_blog_tag ...................... DONE';
  ELSE RAISE NOTICE '042_tbl_blog_tag ...................... RUN (after 041)';  END IF;

  IF to_regclass('public.tbl_blog_image') IS NOT NULL
  THEN RAISE NOTICE '043_tbl_blog_image .................... DONE';
  ELSE RAISE NOTICE '043_tbl_blog_image .................... RUN (after 041)';  END IF;

  IF to_regclass('public.tbl_kitty_section') IS NOT NULL AND to_regclass('public.tbl_kitty_page') IS NOT NULL
     AND to_regclass('public.tbl_kitty_page_image') IS NOT NULL
  THEN RAISE NOTICE '044_tbl_kitty_book .................... DONE';
  ELSE RAISE NOTICE '044_tbl_kitty_book .................... RUN (before deploying KITTY handbook/textbook code)';  END IF;

  IF to_regclass('public.tbl_plots') IS NULL
  THEN RAISE NOTICE '045_tbl_plots_assessment_point ........ SKIP (run 009 first)';
  ELSIF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='tbl_plots' AND column_name='assessment_point')
  THEN RAISE NOTICE '045_tbl_plots_assessment_point ........ DONE';
  ELSE RAISE NOTICE '045_tbl_plots_assessment_point ........ RUN (after 035)';  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='tbl_users' AND column_name='is_active')
  THEN RAISE NOTICE '046_tbl_users_is_active ............... DONE';
  ELSE RAISE NOTICE '046_tbl_users_is_active ............... RUN (before deploying account activate/deactivate code)';  END IF;

  IF to_regclass('public.tbl_role') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tbl_users_role_fkey')
  THEN RAISE NOTICE '047_tbl_role .......................... DONE';
  ELSE RAISE NOTICE '047_tbl_role .......................... RUN (after 038; before deploying /admin/role code)';  END IF;

  -- geo_landuse / geo_planting_year were renamed to tbl_landuse /
  -- tbl_planting_year (SQL given in chat 2026-10-09, no migration file).
  IF to_regclass('public.geo_landuse') IS NOT NULL OR to_regclass('public.geo_planting_year') IS NOT NULL
  THEN RAISE NOTICE 'rename geo_landuse/geo_planting_year .. RUN (old table names present)';
  ELSE RAISE NOTICE 'rename geo_landuse/geo_planting_year .. DONE';  END IF;
END $$;
