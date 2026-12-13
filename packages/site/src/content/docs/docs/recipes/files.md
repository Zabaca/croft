---
title: CSV and Parquet files
description: A folder of Parquet files where each new file is loaded once, a CSV at a URL, and a SQL join of the two. Run as written on croft 0.5.1 against New York City's public taxi trip files.
sidebar:
  label: CSV and Parquet files
  order: 5
---

This recipe makes three tables from New York City's [public taxi trip records](https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page): `green_trips` from a folder of monthly Parquet files, `taxi_zones` from a CSV at a URL, and `trips_by_borough`, which joins them.

You need a croft project (the [Quickstart](/docs/quickstart/) makes one).

## 1. A folder of Parquet files

Put the first month in a folder of its own under `files/`:

```sh
mkdir -p files/green_trips
curl -o files/green_trips/2025-01.parquet https://d37ci6vzurychx.cloudfront.net/trip-data/green_tripdata_2025-01.parquet
```

Create `assets/green_trips.ts`:

```ts
// assets/green_trips.ts
import { ingest } from "@zabaca/croft";

export default ingest({
  description: "NYC green taxi trips, one Parquet file per month",
  file: "files/green_trips/*.parquet",
  incremental: true,                        // only new and changed files are read
});
```

The format comes from the extension: `.csv`, `.tsv`, `.json`, `.ndjson`, `.parquet` and `.yaml` are read the same way. With `incremental: true` croft remembers every file it loaded, so a run reads only files that are new or have changed. Each row keeps the file it came from in `_file`.

## 2. A CSV at a URL

Create `assets/taxi_zones.ts`:

```ts
// assets/taxi_zones.ts
import { ingest } from "@zabaca/croft";

export default ingest({
  description: "NYC taxi zones: the borough and name of every pickup and dropoff location",
  file: "https://d37ci6vzurychx.cloudfront.net/misc/taxi_zone_lookup.csv",
  schedule: "monthly",
  key: "LocationID",
});
```

`file` takes a URL as well as a path. With a `key` and no `incremental`, each run replaces the table with the file's current rows.

## 3. The transform

Create `assets/trips_by_borough.sql`:

```sql
-- assets/trips_by_borough.sql
-- description: Green taxi trips per month and pickup borough
-- key: month, borough
SELECT
  date_trunc('month', t.lpep_pickup_datetime)::date  AS month,
  z.Borough                                          AS borough,
  count(*)                                           AS trips,
  round(median(t.trip_distance), 2)                  AS median_miles,
  round(sum(t.total_amount))                         AS fares
FROM green_trips t
JOIN taxi_zones z ON z.LocationID = t.PULocationID
GROUP BY ALL
```

## 4. Run it

```sh
croft validate
croft run green_trips taxi_zones
```

```text
run r_1212_2332_w4sj · 3 assets
ok       green_trips        48,326 rows (284 ms) · new table, 22 columns
                            added 48,326 · updated 0 · unchanged 0 · 48,326 rows now
ok       taxi_zones         1 request, 265 rows (383 ms) · new table, 5 columns
                            added 265 · updated 0 · unchanged 0 · 265 rows now · checks 2/2 ok
                            CSV header: first line (detected): LocationID, Borough, Zone, service_zone
ok       trips_by_borough   12 rows (66 ms) · new table, 5 columns
                            added 12 · updated 0 · unchanged 0 · 12 rows now · checks 2/2 ok
                            never built
done 457 ms · 3 updated · 0 failed
next: croft query "from green_trips limit 5"  # look at green_trips
```

```sh
croft query "select month, borough, trips, median_miles, fares from trips_by_borough order by trips desc limit 5"
```

```text
month        borough     trips    median_miles   fares
2025-01-01   Manhattan   30,066   1.73           637777
2025-01-01   Queens      10,727   1.81           254583
2025-01-01   Brooklyn    6,794    1.77           180985
2025-01-01   Bronx       570      0.61           15580
2025-01-01   Unknown     105      0              2367
(5 rows, 101 ms)
```

## A new file

Drop the next month into the folder and run again. Only the new file is read, and its rows are added:

```sh
curl -o files/green_trips/2025-02.parquet https://d37ci6vzurychx.cloudfront.net/trip-data/green_tripdata_2025-02.parquet
croft run green_trips
```

```text
run r_1212_2332_g88z · 2 assets
ok       green_trips        46,621 rows (327 ms)
                            added 46,621 · updated 0 · unchanged 0 · 94,947 rows now
ok       trips_by_borough   18 rows (80 ms)
                            added 6 · updated 6 · unchanged 6 · 18 rows now · checks 2/2 ok
                            input green_trips may have new rows
done 413 ms · 2 updated · 0 failed
next: croft query "from green_trips limit 5"  # look at green_trips
```

## Make it yours

- **A folder of CSV exports.** `croft new file <name>` writes the same ingest for `files/<name>/*.csv` and makes the folder.
- **Exports that overlap.** When two files can hold the same record, set `key` to the column that identifies it: one row is kept per key, from the newest file.
- **A CSV whose columns are all text.** croft cannot tell a header line from data then, and stops to ask; say which with `csv: { header: true }`.

This page was run as written on croft 0.5.1 against the files it names, downloaded from New York City's Taxi and Limousine Commission.
