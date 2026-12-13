---
title: GitHub
description: A repository's issues and pull requests in one table, fetching only what changed since the last run, and a count per month in SQL. Run as written on croft 0.5.1 against GitHub's public API.
sidebar:
  label: GitHub
  order: 2
---

This recipe makes two tables: `github_issues`, one row per issue or pull request of a repository, and `issues_by_month`, how many of each were opened per month.

You need a croft project (the [Quickstart](/docs/quickstart/) makes one). A public repository needs no token.

## 1. The ingest

Create `assets/github_issues.ts`:

```ts
// assets/github_issues.ts
import { ingest, fail } from "@zabaca/croft";

type Issue = {
  id: number;
  number: number;
  title: string;
  state: string;
  user: { login: string } | null;
  labels: { name: string }[];
  comments: number;
  pull_request?: object;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
};

export default ingest({
  description: "Issues and pull requests of oven-sh/setup-bun",
  schedule: "every hour",
  key: "id",                    // a re-fetched issue replaces its old row
  incremental: "updated_at",    // croft remembers the newest updated_at it saved

  async *rows({ since, http }) {
    let from = since;           // undefined on the first run, so everything is fetched
    for (;;) {
      const res = await http.get("https://api.github.com/repos/oven-sh/setup-bun/issues", {
        query: { state: "all", sort: "updated", direction: "asc", per_page: 100, since: from },
      });
      const page = res.json<Issue[]>();
      yield page.map((i) => ({
        id: i.id,
        number: i.number,
        title: i.title,
        state: i.state,
        author: i.user?.login,
        labels: i.labels.map((l) => l.name),
        comments: i.comments,
        is_pull_request: i.pull_request !== undefined,
        created_at: i.created_at,
        updated_at: i.updated_at,
        closed_at: i.closed_at,
      }));
      if (page.length < 100) return;                // a short page is the last one
      const last = page.at(-1)!.updated_at;
      if (last === from) fail("KEYSET_STUCK", "100+ issues share one updated_at");
      from = last;                                  // ask again from the newest value seen
    }
  },
});
```

GitHub's issues list includes pull requests, sorts by `updated_at` and filters by `since`, so the loop asks for the oldest change first and then again from the newest `updated_at` it has seen (the issue on the boundary is fetched twice and stored once). `incremental` saves that value, and the next run starts from it: an issue that was edited, commented on or closed is fetched again and replaces its row.

The `map` keeps eleven fields of the many GitHub returns. Yield `page` itself to keep them all; nested objects become JSON columns.

## 2. The transform

Create `assets/issues_by_month.sql`:

```sql
-- assets/issues_by_month.sql
-- description: Issues and pull requests opened per month
-- key: month
SELECT
  date_trunc('month', created_at)::date           AS month,
  count(*) FILTER (WHERE NOT is_pull_request)     AS issues,
  count(*) FILTER (WHERE is_pull_request)         AS pull_requests
FROM github_issues
GROUP BY ALL
```

## 3. Run it

```sh
croft validate
croft preview github_issues
croft run github_issues
```

```text
run r_1212_2332_bvu0 · 2 assets
ok       github_issues      2 requests, 196 rows (661 ms) · new table, 11 columns (1 JSON)
                            added 195 · updated 0 · unchanged 0 · 195 rows now · checks 2/2 ok · since → 2026-12-09T17:38:13Z
ok       issues_by_month    44 rows (66 ms) · new table, 3 columns
                            added 44 · updated 0 · unchanged 0 · 44 rows now · checks 2/2 ok
                            never built
done 733 ms · 2 updated · 0 failed
next: croft query "from github_issues limit 5"  # look at github_issues
```

```sh
croft query "select month, issues, pull_requests from issues_by_month order by month desc limit 5"
```

```text
month        issues   pull_requests
2026-12-01   2        1
2026-11-01   2        3
2026-10-01   2        2
2026-09-01   1        0
2026-07-01   0        1
(5 rows, 111 ms)
```

A second run asks only for what changed since the saved `updated_at`:

```sh
croft run github_issues
```

```text
run r_1212_2332_ugjt · 2 assets
ok       github_issues      1 request, 1 row (808 ms)
                            added 0 · updated 0 · unchanged 1 · 195 rows now · checks 2/2 ok
skipped  issues_by_month    up to date: github_issues did not change
done 814 ms · 0 updated · 0 failed
next: croft query "from github_issues limit 5"  # look at github_issues
```

## A private repository

Without a token GitHub allows 60 requests an hour from one address and shows only public repositories. With a [fine-grained token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) that can read the repository's issues, store it:

```sh
croft secrets set GITHUB_TOKEN
```

Then list the secret in the asset, take `secret` in `rows`, and send it with each request:

```ts
  secrets: ["GITHUB_TOKEN"],

  async *rows({ since, http, secret }) {
    // ...
      const res = await http.get("https://api.github.com/repos/oven-sh/setup-bun/issues", {
        headers: { Authorization: `Bearer ${secret("GITHUB_TOKEN")}` },
```

## Make it yours

- **Your repository.** Change `oven-sh/setup-bun` in the URL and the description.
- **Other lists.** Lists without a `since` filter, such as releases, page by the `Link` header; the [Quickstart](/docs/quickstart/#4-ingest-from-an-api) reads one that way.

This page was run as written on croft 0.5.1 against GitHub's public API, with no token. The token version was run against a local stand-in for a private repository (250 issues, the bearer token checked), with only the host in the URL changed.
