"""geometry_sql: the drawn geometry is repaired before province / land-use
overlays. The SQL itself was checked against the dev PostGIS (a bow-tie that
raised "TopologyException: Input geom 1 is invalid: Self-intersection" now
intersects tbl_landuse); these guard the wiring."""
from app.services.geometry_sql import raw_geom_sql, valid_geom_sql
from app.services.landuse_service import LanduseService
from app.services.province_service import ProvinceService


def test_valid_geom_sql_repairs_only_invalid_input():
    sql = valid_geom_sql("$1")
    assert "ST_IsValid(r.g) THEN r.g" in sql
    assert "ST_CollectionExtract(ST_MakeValid(r.g), 3)" in sql
    assert raw_geom_sql("$1") in sql


def test_overlay_queries_use_repaired_target():
    repaired = valid_geom_sql("$1")
    assert repaired in ProvinceService._QUERY
    assert repaired in LanduseService._LU_CLASS_QUERY
    assert repaired in LanduseService._AREA_QUERY
