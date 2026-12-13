---
title: Source recipes
description: Complete small pipelines for the sources people ask about first (Stripe, GitHub, Postgres, a paginated REST API, CSV and Parquet files, Google Sheets). Each was run as written on croft 0.5.1.
sidebar:
  label: Overview
  order: 0
---

A recipe is a complete small pipeline: an ingest that brings one source in, a SQL transform over it, and the commands that run them. Copy the files into the `assets/` folder of a croft project (`croft init my-data` makes one, as in the [Quickstart](/docs/quickstart/)), change the names that are yours, and run.

| Recipe | What it brings in | What it needs |
|---|---|---|
| [Stripe](/docs/recipes/stripe/) | charges, paged by Stripe's own cursor; refunds arrive through a 30-day lookback | a Stripe key |
| [GitHub](/docs/recipes/github/) | a repository's issues and pull requests, only what changed since the last run | nothing for a public repository, a token for a private one |
| [Postgres](/docs/recipes/postgres/) | a table of your app's database, read with Bun's built-in client | a connection string |
| [A REST API with pagination](/docs/recipes/rest-api/) | the pages of a JSON API, flattened into columns | nothing: the example API is public |
| [CSV and Parquet files](/docs/recipes/files/) | a folder of Parquet files and a CSV at a URL, joined in SQL | nothing: the example files are public |
| [Google Sheets](/docs/recipes/google-sheets/) | a sheet shared by link, read as CSV | a sheet anyone with the link can view |

Every recipe was run as written on croft 0.5.1, and every output shown is from that run. Each page says what it was run against: the public source itself where there is one, and a local stand-in where the real one needs an account.

The loop is the same in all of them:

```sh
croft validate          # check the files; touches no data
croft preview <name>    # fetch a sample into a sandbox; nothing is saved
croft run <name>        # save the table, then rebuild what reads it
```

The options the recipes use are explained in [Ingests: APIs and files](/docs/guides/ingest/), [SQL transforms](/docs/guides/sql/), [Secrets](/docs/guides/secrets/) and [Scheduling](/docs/guides/scheduling/).
