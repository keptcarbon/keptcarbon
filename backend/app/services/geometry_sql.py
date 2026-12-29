"""
Shared SQL for turning a request's GeoJSON into a geometry PostGIS can
intersect safely.

A user-drawn polygon can be invalid (edges crossing, a node touching an edge,
a spike, nodes merged by coordinate rounding). GEOS overlay functions such as
ST_Intersection then fail with "TopologyException: Input geom 1 is invalid:
Self-intersection at ...". map-draw refuses most such shapes in the browser,
but it cannot predict GEOS exactly, and plots saved before that check can
still be invalid -- so the drawn geometry is repaired here before any
province / land-use overlay.

Valid input (and points, e.g. /plots/nav) passes through untouched;
ST_IsValid is cheap next to the overlay. Invalid input goes through
ST_MakeValid and keeps only its polygonal parts (a collapsed spike becomes a
line, which ST_CollectionExtract(..., 3) drops). A bow-tie becomes a
MultiPolygon of its two lobes, so area and land-use overlap are measured on
the area the user actually enclosed.
"""


def raw_geom_sql(param: str = "$1") -> str:
    """The request geometry as given (WGS84)."""
    return f"ST_SetSRID(ST_GeomFromGeoJSON({param}), 4326)"


def valid_geom_sql(param: str = "$1") -> str:
    """The request geometry, repaired with ST_MakeValid only when it is invalid."""
    raw = raw_geom_sql(param)
    return (
        f"(SELECT CASE WHEN ST_IsValid(r.g) THEN r.g "
        f"ELSE ST_CollectionExtract(ST_MakeValid(r.g), 3) END "
        f"FROM (SELECT {raw} AS g) r)"
    )
