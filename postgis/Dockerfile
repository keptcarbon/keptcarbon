# The base postgis/postgis image ships the postgis_raster *extension* (SQL
# functions) but not the raster2pgsql / gdal-bin CLI tools needed to import a
# GeoTIFF into a raster table. Without this, tbl_planting_year (see
# init/13-geo-planting-year.sh) can never be seeded on a fresh volume.
FROM postgis/postgis:16-3.4

# The base image is Debian 11 (bullseye), which is EOL: both Debian and the
# PostgreSQL apt repo moved it to their archive hosts, and the original URLs
# now 404. Keep the same base image (changing Debian release changes glibc and
# can break text indexes in an existing data volume) and point apt at the archives.
RUN printf '%s\n' \
        'deb http://archive.debian.org/debian bullseye main' \
        'deb http://archive.debian.org/debian-security bullseye-security main' \
        > /etc/apt/sources.list \
    && sed -i 's|http://apt.postgresql.org/pub/repos/apt|https://apt-archive.postgresql.org/pub/repos/apt|' \
        /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends postgis gdal-bin \
    && rm -rf /var/lib/apt/lists/*
