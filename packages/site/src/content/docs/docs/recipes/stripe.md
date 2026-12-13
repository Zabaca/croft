---
title: Stripe
description: Stripe charges in one table, kept current by a run that re-reads the last 30 days for refunds, and revenue per month in SQL. Run as written on croft 0.5.1 against a local stand-in for Stripe's API.
sidebar:
  label: Stripe
  order: 1
---

This recipe makes two tables: `stripe_charges`, one row per charge, and `revenue_by_month`, what was paid per month and currency after refunds.

You need a croft project (the [Quickstart](/docs/quickstart/) makes one) and a Stripe secret key. A [restricted key](https://docs.stripe.com/keys#create-restricted-api-key) that can only read charges is enough.

## 1. The key

```sh
croft secrets set STRIPE_KEY
```

It asks for the value without showing it and writes it to the project's `.env`, which `croft init` keeps out of git. An asset can read only the secrets it lists.

## 2. The ingest

Create `assets/stripe_charges.ts`:

```ts
// assets/stripe_charges.ts
import { ingest } from "@zabaca/croft";

type Charge = { id: string; created: number };
type Page = { data: Charge[]; has_more: boolean };

export default ingest({
  description: "Stripe charges; re-reads the last 30 days to pick up refunds and disputes",
  schedule: "every hour",
  secrets: ["STRIPE_KEY"],
  key: "id",
  incremental: { field: "created", unit: "s", lookback: "30 days" },

  async *rows({ since, http, secret }) {
    // since is epoch seconds, already minus 30 days; undefined on the first run
    let after: string | undefined;
    for (;;) {
      const res = await http.get("https://api.stripe.com/v1/charges", {
        headers: { Authorization: `Bearer ${secret("STRIPE_KEY")}` },
        query: { limit: 100, "created[gte]": since, starting_after: after },
      });
      const page = res.json<Page>();
      yield page.data;
      if (!page.has_more || page.data.length === 0) return;
      after = page.data.at(-1)!.id;
    }
  },
});
```

Stripe lists the newest charge first, so the loop pages back with `starting_after` until `has_more` is false. `incremental` saves the newest `created` it stored, and the next run asks only for charges made since 30 days before it. That is how a refund on an older charge reaches the table: the charge is fetched again and, because of `key: "id"`, replaces its old row.

## 3. The transform

Create `assets/revenue_by_month.sql`:

```sql
-- assets/revenue_by_month.sql
-- description: Paid charges per month and currency, net of refunds
-- key: month, currency
-- check: revenue >= 0
SELECT
  date_trunc('month', to_timestamp(created))::date  AS month,
  currency,
  count(*)                                          AS charges,
  sum(amount - amount_refunded) / 100               AS revenue
FROM stripe_charges
WHERE paid
GROUP BY ALL
```

Stripe gives amounts in the currency's smallest unit, cents for most, so the sum is divided by 100. Nested objects such as `billing_details` are JSON columns, read with `->>`.

## 4. Run it

```sh
croft validate
croft preview stripe_charges
croft run stripe_charges
```

```text
run r_1212_2332_2w8c · 2 assets
ok       stripe_charges     3 requests, 250 rows (669 ms) · new table, 19 columns (3 JSON)
                            added 250 · updated 0 · unchanged 0 · 250 rows now · checks 2/2 ok · since → 1797110522
ok       revenue_by_month   10 rows (72 ms) · new table, 4 columns
                            added 10 · updated 0 · unchanged 0 · 10 rows now · checks 3/3 ok
                            never built
done 771 ms · 2 updated · 0 failed
next: croft query "from stripe_charges limit 5"  # look at stripe_charges
```

```sh
croft query "select month, currency, charges, revenue from revenue_by_month order by month, currency"
```

```text
month        currency   charges   revenue
2026-08-01   eur        1         9
2026-08-01   usd        2         78
2026-09-01   eur        2         78
2026-09-01   usd        70        3270
2026-10-01   eur        3         137
2026-10-01   usd        72        3348
2026-11-01   eur        3         157
2026-11-01   usd        69        3191
2026-12-01   eur        1         29
2026-12-01   usd        27        1273
(10 rows, 111 ms)
```

## Later runs

A later run fetches only the lookback window. Before this one, three charges had been made and a charge from two weeks earlier had been refunded:

```sh
croft run stripe_charges
```

```text
run r_1212_2332_7gl5 · 2 assets
ok       stripe_charges     1 request, 76 rows (720 ms)
                            added 3 · updated 1 · unchanged 72 · 253 rows now · checks 2/2 ok · since → 1797147124
ok       revenue_by_month   10 rows (72 ms)
                            added 0 · updated 2 · unchanged 8 · 10 rows now · checks 3/3 ok
                            input stripe_charges may have new rows
done 798 ms · 2 updated · 0 failed
next: croft query "from stripe_charges limit 5"  # look at stripe_charges
```

The ingest says `schedule: "every hour"`. `croft schedule on` starts running it on its own, and `revenue_by_month` is rebuilt after every run that changes a charge; see [Scheduling](/docs/guides/scheduling/).

## Make it yours

- **Other Stripe lists.** `/v1/invoices`, `/v1/customers` and `/v1/refunds` page the same way, by `starting_after` and `created[gte]`: copy the file under another name and change the URL.
- **A refund older than the lookback.** A charge refunded more than 30 days after it was made is outside the window. `croft run stripe_charges --from -90d` re-reads 90 days once; a longer `lookback` does it on every run.
- **Test data.** With a test-mode key the same file reads the account's test charges.

This page was run as written on croft 0.5.1 against a local stand-in for Stripe's API (250 charges, 100 to a page, the bearer key checked), with only the host in the URL changed. It has not been run against a Stripe account.
