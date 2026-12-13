---
title: A REST API with pagination
description: The pages of a JSON API read into one table, each record flattened into columns, with only recent records fetched on later runs. Run as written on croft 0.5.1 against the USGS earthquake catalog, a public API.
sidebar:
  label: A REST API with pagination
  order: 4
---

This recipe makes two tables from a public API that needs no key, the [USGS earthquake catalog](https://earthquake.usgs.gov/fdsnws/event/1/): `earthquakes`, one row per earthquake of magnitude 4.5 and up, and `earthquakes_by_day`. The API pages by `limit` and `offset`; the end of the page says which loop to use for an API that pages another way.

You need a croft project (the [Quickstart](/docs/quickstart/) makes one).

## 1. The ingest

Create `assets/earthquakes.ts`:

```ts
// assets/earthquakes.ts
import { ingest } from "@zabaca/croft";

type Feature = {
  id: string;
  properties: { time: number; updated: number; mag: number; magType: string; place: string; status: string; tsunami: number; url: string };
  geometry: { coordinates: [longitude: number, latitude: number, depthKm: number] };
};

const PAGE = 200;

export default ingest({
  description: "Earthquakes of magnitude 4.5 and up, worldwide, from the USGS catalog",
  schedule: "every hour",
  key: "id",
  incremental: { field: "time", unit: "ms", lookback: "7 days" },   // magnitudes are revised for days

  async *rows({ since, http }) {
    // since: undefined on the first run (the API then answers with the last 30 days), later epoch milliseconds
    const starttime = since === undefined ? undefined : new Date(since).toISOString();
    for (let offset = 1; ; offset += PAGE) {                         // this API counts offsets from 1
      const res = await http.get("https://earthquake.usgs.gov/fdsnws/event/1/query", {
        query: { format: "geojson", minmagnitude: 4.5, starttime, orderby: "time-asc", limit: PAGE, offset },
      });
      const { features } = res.json<{ features: Feature[] }>();
      yield features.map((f) => ({
        id: f.id,
        time: f.properties.time,
        updated: f.properties.updated,
        magnitude: f.properties.mag,
        magnitude_type: f.properties.magType,
        place: f.properties.place,
        status: f.properties.status,
        tsunami: f.properties.tsunami === 1,
        url: f.properties.url,
        longitude: f.geometry.coordinates[0],
        latitude: f.geometry.coordinates[1],
        depth_km: f.geometry.coordinates[2],
      }));
      if (features.length < PAGE) return;                            // a short page is the last one
    }
  },
});
```

Each request asks for the next 200 records, oldest first, and the loop stops at the first page that is not full. A query value that is `undefined` is left out of the URL, so `starttime` can be passed as it is. The `map` turns each nested record into one flat row; whatever it returns becomes the columns.

`incremental` saves the newest `time` it stored, and the next run asks for records from seven days before it. Records fetched again replace their rows by `key: "id"`, which is how a revised magnitude reaches the table.

## 2. The transform

Create `assets/earthquakes_by_day.sql`:

```sql
-- assets/earthquakes_by_day.sql
-- description: Earthquakes per day (UTC), with the strongest of each day
-- key: day
-- check: strongest >= 4.5
SELECT
  epoch_ms(time)::date       AS day,
  count(*)                   AS quakes,
  max(magnitude)             AS strongest,
  arg_max(place, magnitude)  AS strongest_place
FROM earthquakes
GROUP BY ALL
```

## 3. Run it

```sh
croft validate
croft preview earthquakes
croft run earthquakes
```

```text
run r_1212_2332_dvm9 · 2 assets
ok       earthquakes        3 requests, 494 rows (596 ms) · new table, 12 columns
                            added 494 · updated 0 · unchanged 0 · 494 rows now · checks 2/2 ok · since → 1797141998071
ok       earthquakes_by_day 31 rows (57 ms) · new table, 4 columns
                            added 31 · updated 0 · unchanged 0 · 31 rows now · checks 3/3 ok
                            never built
done 659 ms · 2 updated · 0 failed
next: croft query "from earthquakes limit 5"  # look at earthquakes
```

```sh
croft query "select day, quakes, strongest, strongest_place from earthquakes_by_day order by day desc limit 5"
```

```text
day          quakes   strongest   strongest_place
2026-12-13   4        5           Mariana Islands region
2026-12-12   19       5.4         199 km NW of Tobelo, Indonesia
2026-12-11   11       5.2         8 km NNW of Minto, Alaska
2026-12-10   10       5.1         121 km WNW of Hihifo, Tonga
2026-12-09   18       5.9         western Indian-Antarctic Ridge
(5 rows, 108 ms)
```

A second run reads only the last seven days:

```sh
croft run earthquakes
```

```text
run r_1212_2332_9604 · 2 assets
ok       earthquakes        1 request, 102 rows (671 ms)
                            added 0 · updated 0 · unchanged 102 · 494 rows now · checks 2/2 ok
skipped  earthquakes_by_day up to date: earthquakes did not change
done 677 ms · 0 updated · 0 failed
next: croft query "from earthquakes limit 5"  # look at earthquakes
```

## Make it yours

Keep the shape and change the loop to the way your API pages. `croft new` writes each loop as a working file:

```sh
croft new api <name> --pagination page      # page numbers: ask for pages until one is empty
croft new api <name> --pagination cursor    # the response names the next page (a cursor or token)
croft new api <name> --pagination link      # the next page's URL is in the Link header
croft new api <name> --pagination keyset    # sorted by updated_at, filtered by "updated since"
```

- **An API key.** Store it with `croft secrets set NAME`, list it in `secrets: ["NAME"]`, and send it in `headers`, as the [GitHub recipe](/docs/recipes/github/#a-private-repository) does.
- **A rate limit.** `http.get` already retries `429` and `5xx` answers and waits as long as `Retry-After` says. To cap the requests to a host across runs, see budgets in [Ingests: APIs and files](/docs/guides/ingest/).

This page was run as written on croft 0.5.1 against the USGS earthquake catalog itself.
