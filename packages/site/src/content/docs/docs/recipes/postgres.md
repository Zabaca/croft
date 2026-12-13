---
title: Postgres
description: A table of your app's Postgres copied into the warehouse with Bun's built-in client, only the rows that changed since the last run, and a daily summary in SQL. Run as written on croft 0.5.1 against a local Postgres 17.
sidebar:
  label: Postgres
  order: 3
---

This recipe makes two tables: `orders`, a copy of the `orders` table of an app's Postgres database, and `orders_by_day`, orders and revenue per day.

Bun ships a Postgres client, so there is nothing to install. You need a croft project (the [Quickstart](/docs/quickstart/) makes one), a connection string, and a table with a primary key and a column that is set on every change (here `id` and `updated_at`). A login that can only `SELECT` from that table is enough.

## 1. The connection string

```sh
croft secrets set DATABASE_URL
```

It asks for the value without showing it (`postgres://user:password@host:5432/database`) and writes it to the project's `.env`, which `croft init` keeps out of git.

## 2. The ingest

Create `assets/orders.ts`:

```ts
// assets/orders.ts
import { SQL } from "bun";
import { ingest } from "@zabaca/croft";

export default ingest({
  description: "Orders, copied from the app's Postgres",
  schedule: "every hour",
  secrets: ["DATABASE_URL"],
  key: "id",
  incremental: { field: "updated_at", lookback: "5 minutes" },
  columns: { id: "BIGINT", total: "DECIMAL(10,2)" },   // Bun returns bigint and numeric as text

  async *rows({ since, secret }) {
    // since: undefined on the first run, later the newest updated_at saved, minus five minutes
    const pg = new SQL(secret("DATABASE_URL"));
    try {
      let after = "0";
      for (;;) {
        const page = await pg`
          SELECT id, customer_id, status, total, items, created_at, updated_at
          FROM orders
          WHERE id > ${after}
            ${since ? pg`AND updated_at >= ${since}` : pg``}
          ORDER BY id
          LIMIT 5000`;
        if (page.length === 0) return;
        yield page;
        after = page.at(-1).id;
      }
    } finally {
      await pg.close();
    }
  },
});
```

The loop reads 5,000 rows at a time in `id` order, so a large table never has to fit in memory. `incremental` saves the newest `updated_at` it stored, and the next run asks only for rows changed since five minutes before it; the overlap catches a row whose change was committed while the last run was reading. Because of `key: "id"`, a row read again replaces its old row.

Postgres types arrive as you would expect: `timestamptz` becomes `TIMESTAMPTZ`, `jsonb` a JSON column, and the two pins in `columns` store `bigint` and `numeric` as numbers instead of text.

## 3. The transform

Create `assets/orders_by_day.sql`:

```sql
-- assets/orders_by_day.sql
-- description: Orders and revenue per day, without refunded orders
-- key: day
-- check: revenue >= 0
SELECT
  created_at::date  AS day,
  count(*)          AS orders,
  sum(total)        AS revenue
FROM orders
WHERE status <> 'refunded'
GROUP BY ALL
```

## 4. Run it

```sh
croft validate
croft preview orders
croft run orders
```

```text
run r_1212_2332_grn7 · 2 assets
ok       orders             12,000 rows (330 ms) · new table, 7 columns (1 JSON)
                            added 12,000 · updated 0 · unchanged 0 · 12,000 rows now · checks 2/2 ok · since → 2026-12-13T06:33:32.496Z
ok       orders_by_day      59 rows (74 ms) · new table, 3 columns
                            added 59 · updated 0 · unchanged 0 · 59 rows now · checks 3/3 ok
                            never built
done 411 ms · 2 updated · 0 failed
next: croft query "from orders limit 5"  # look at orders
```

```sh
croft query "select day, orders, revenue from orders_by_day order by day desc limit 5"
```

```text
day          orders   revenue
2026-12-12   155      10988.35
2026-12-11   164      11744.38
2026-12-10   165      11734.31
2026-12-09   165      11623.34
2026-12-08   164      11342.97
(5 rows, 116 ms)
```

## Later runs

Before this run, two orders had been added in Postgres and two older ones changed to `refunded`:

```sh
croft run orders
```

```text
run r_1212_2332_7tac · 2 assets
ok       orders             5 rows (245 ms)
                            added 2 · updated 2 · unchanged 1 · 12,002 rows now · checks 2/2 ok · since → 2026-12-13T07:32:28.429Z
ok       orders_by_day      59 rows (66 ms)
                            added 0 · updated 3 · unchanged 56 · 59 rows now · checks 3/3 ok
                            input orders may have new rows
done 318 ms · 2 updated · 0 failed
next: croft query "from orders limit 5"  # look at orders
```

The ingest says `schedule: "every hour"`. `croft schedule on` starts running it on its own; see [Scheduling](/docs/guides/scheduling/).

## Make it yours

- **Your table.** Change the table and the column list in the `SELECT`, the key, and the `columns` pins: one for each `bigint` or `numeric` column.
- **A table with no `updated_at`.** Remove the `incremental` line and the `AND updated_at` line. Each run then reads the whole table and replaces the copy, which also removes rows deleted in Postgres. An incremental copy keeps them: a deleted row is never read again.
- **More tables.** One file per table, each with its own name.

This page was run as written on croft 0.5.1 against a local Postgres 17 holding a 12,000-row `orders` table, with a login that can only read it.
