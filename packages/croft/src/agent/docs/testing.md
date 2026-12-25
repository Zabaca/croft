# Testing assets on made-up rows: build() from @zabaca/croft/test

`bun test` builds assets from rows you make up, with no warehouse, secret or network, so it runs in a worktree and
in CI. build() runs croft's own steps in a warehouse in a temporary folder that is deleted before it returns: the
same SQL, time zone, column types, dependency order and checks as `croft run`. The project's warehouse, lake and
run state are not touched, a lake project is not contacted, and the asset under test gets no real key (see below).
The settings are croft.json's alone: CROFT_ENV and a server's file (croft docs config) are not read.
The project needs no dependency beyond @zabaca/croft. Tests may run in parallel.

## One example

```ts example
// assets/orders.ts
import { ingest } from "@zabaca/croft";

export default ingest({
  key: "id",
  columns: { id: "BIGINT", amount: "DECIMAL(10,2)", placed_at: "TIMESTAMPTZ" },
  secrets: ["SHOP_TOKEN"],
  async *rows({ http, secret }) {
    const res = await http.get("https://shop.example.com/orders", { headers: { authorization: `Bearer ${secret("SHOP_TOKEN")}` } });
    yield res.json<{ id: number; amount: number; placed_at: string }[]>();
  },
});
```

```sql example
-- assets/daily_revenue.sql
-- key: day
-- check: revenue >= 0
SELECT placed_at::DATE AS day, sum(amount) AS revenue
FROM orders
GROUP BY day
ORDER BY day
```

```ts example
// test/revenue.test.ts
import { expect, test } from "bun:test";
import { build } from "@zabaca/croft/test";

const order = (id: number, amount: number, placed_at: string) => ({ id, amount, placed_at });

// Builds are apart from each other, so test.concurrent runs them side by side: the way to keep a file of them fast.
test.concurrent("revenue is by day in the project's time zone (America/Los_Angeles)", async () => {
  const built = await build("daily_revenue", {
    given: { orders: [order(1, 20, "2026-01-02T03:00:00Z"), order(2, 5, "2026-01-02T20:00:00Z")] },
  });
  expect(built.rows("daily_revenue")).toEqual([
    { day: "2026-01-01", revenue: "20.00" },
    { day: "2026-01-02", revenue: "5.00" },
  ]);
  expect(built.checks("daily_revenue").filter((c) => !c.ok)).toEqual([]);
});

test.concurrent("a negative day fails its check", async () => {
  const built = await build("daily_revenue", { given: { orders: [order(1, -3, "2026-01-02T12:00:00Z")] } });
  expect(built.checks("daily_revenue")).toContainEqual(expect.objectContaining({ check: "revenue >= 0", ok: false, failing: 1 }));
});

test.concurrent("the ingest sends its token and loads what the API answers", async () => {
  const sent: string[] = [];
  const built = await build("orders", {
    secrets: { SHOP_TOKEN: "test-token" },
    http: (request) => {
      sent.push(`${request.method} ${request.url} ${request.headers.get("authorization")}`);
      return [order(1, 20, "2026-01-02T12:00:00Z")];
    },
  });
  expect(sent).toEqual(["GET https://shop.example.com/orders Bearer test-token"]);
  expect(built.rows<{ id: number }>("orders").map((r) => r.id)).toEqual([1]);
});
```

## build(assets, options)

`assets` is a name or a list of names. croft builds them and the transforms between them and what is `given`.
Every ingest the build reads must be in `given`; an ingest runs its own code only when `assets` names it.

| Option | What it does |
|--------|--------------|
| `given` | made-up rows by asset: `[...]`, or `{ rows: [...], columns: { col: "TYPE" } }`. The asset's code does not run |
| `http` | answers each request (`{ method, url, headers, body }`): return a `Response`, or any value to send as JSON with status 200. `undefined` means not expected |
| `secrets` | what `ctx.secret()` returns |
| `since` | `ctx.since` by ingest, handed over as written |
| `now` | the time `new Date()` and `Date.now()` give in asset code, and `_loaded_at` |
| `root` | a folder in the project; default the current one. Where `bun test` runs above the project, pass `import.meta.dir` |

It returns `rows(name)`, `checks(name)` (every check and warning, passed or failed: `check`, `ok`, `blocking`,
`failing`, `sample`), `columns(name)` (`name`, `type`, `from`), `warnings(name)` and `log(name)`. Values are as
`croft query --json` gives them: DECIMAL and HUGEINT (`sum()` of integers) as text, DATE as `"2026-01-31"`, TIMESTAMPTZ with the
project's offset. `_loaded_at` and `_file` are not listed.

## Column types of made-up rows

In this order: the asset's `columns` (for a given SQL asset, what its SELECT gives over the declared columns of
what it reads), then `columns` in `given`, then inferred from the values as a run infers them. `columns(name)`
says which, in `from`.

- **Inference is where a test can pass and production fail.** An amount the API sends as `"12.50"` is text,
  whatever the made-up `12.5` says. Declare the columns that matter in the asset; then test and run agree.
- A column that is NULL in every made-up row and typed by nothing is refused: a run would guess from its name.
- As in a run, a column that no row carries is not in an ingest's or transform's table, declared or not, and SQL
  that reads it fails. Put it in a row (`null` will do), or name it in `given.<asset>.columns` (a declared one with
  its own type). With no rows the table has every declared column. A field the asset does not declare is kept.
- A given SQL asset's table has every column its SELECT gives, and refuses one it does not give, when croft can
  tell what it gives.

## Checks and failures

A failed blocking check is in `checks()`, its rows are still readable, and what reads that asset is not built:
`rows()` of it throws. A failed `min_rows` keeps nothing back. Everything else that would fail a run makes
build() reject, with croft's error code first in the message (`UNKNOWN_COLUMN: ...`).

## Which Bun

| Bun | croft 0.6.0 | croft 0.7.0 and later |
|---|---|---|
| 1.3.14 | works | works |
| 1.4.0 and later | fails: a build of a project with a secret or a .env value ends with "'process.env' does not accept an accessor" | works (croft is tested on 1.4.5) |

The tests of one real project crashed now and then inside Bun (SIGTRAP) on 1.3.14, and did not on 1.4.5. The cause is
unknown, and it has not been reproduced elsewhere.

On 1.3.14, one asset that uses a macro (`with { type: "macro" }`) breaks the tests of every asset in the project: a
build() of any of them times out and `bun test` does not end, or Bun crashes. croft 0.6.0 does the same. Bun 1.4.5 is
not affected.

## No request leaves

ctx.http and fetch go to `http`. A request it does not answer fails the build, even where the code catches the
error. A source that fails fails the build of an ingest with `allowFailure` too: a test has no earlier load for its
readers to go on. The waits a run would accept (Retry-After) are accepted and not slept. node:http clients and raw
sockets are refused, so an SDK that uses them cannot be stubbed: give that asset's rows in `given`. An asset whose
files import `node-fetch`, `undici`, `cross-fetch`, `isomorphic-fetch`, `ws` or `node:http2` is refused before it
runs. Once a build has ended, what its code left running (a worker still paging, a timer) can send nothing.

Asset code also gets no real key from the environment, although `bun test` loads .env itself: the secrets the
project's assets declare (through a constant too), those croft.json's own settings name, and every name in the .env
files of the project and of the folder bun was started in, read as unset in `process.env` and `Bun.env` unless the
test passes them in `secrets`. (TZ, NODE_ENV, PATH and HOME are left as they are.) Your test's own code, outside
build(), reads and requests as it always does.

A `secrets` list of plain strings is all the kit needs. Where one holds anything else (`secrets: [KEY]`), the names
are looked for in what the code spells, and an ordinary variable whose name it spells is touched too: it reads as a
stand-in while the project loads, and as unset at the top of a file that did not load with the stand-in, and in the
other assets of that build. Pass it like a secret, `build("a", { secrets: { REGION: "eu" } })`, or write the lists as
plain strings. Other uses of the word `secrets` count too, since one may be a step to a list: a member only read
(`r.secrets`), a variable of that name, a string such as `"stored as secrets, not files"`, a list the code only reads
(in a JSON file, say). A build that fails for a variable the kit hid says which, why and how to pass it.

A name the code puts together as it runs, or takes from a package, is not known in time: the build fails and says to
write it out. So do these, and by then the top of the file has run once with the real value:

- a key computed from a variable: `spec[k] = [...]`;
- a list there already, changed by `.fill("TOKEN")` or by a function it is passed to: `add(spec.secrets)`;
- a list in a file reached only by a tsconfig alias that leads outside the project folder;
- names never written in quotes: `Object.keys({ TOKEN: 1 })`, an enum, `"TOKEN OTHER".split(" ")`, a YAML file.

On Bun 1.4 a hidden name is not one of the environment object's own keys. Reading it by name is right everywhere,
but through `Bun.env`, `import.meta.env` or a `process.env` you kept in a variable:

- listing them (a spread, `Object.keys`) leaves the name out, in your tests too once a build has run. This can hide a
  bug: an asset that copies `{ ...Bun.env }` into its rows or its log shows no key in a test and the real one in a
  run. Pick the names you need, or copy `process.env`;
- `delete` does not remove the name: delete through `process.env`;
- `"KEY" in Bun.env` is true in a build that was not given KEY, where `process.env` says false.

A kept `process.env` that you put back lists the names again from the next build().

These routes stay open:

- `Bun.fetch`, `WebSocket`, `Bun.connect`, `Bun.sql`, `Bun.redis`, `Bun.s3`, `Bun.udpSocket`, `node:dgram` and
  `node:dns`;
- a package that uses node-fetch, undici or HTTP/2 inside itself, or kept a reference to `fetch` before the kit
  was imported;
- a subprocess, which also gets the .env values bun loaded (and prints to your terminal, not to `log()`), and a
  Worker thread, with its own fetch;
- a package with a top-level await that any asset of the project imports: the first build loads it before the
  kit's stand-ins are in place, even a build that does not use it. It reads your real keys and its requests are
  really sent, then and from anything it leaves running;
- a key your shell exports that no asset declares and no .env file or croft.json setting names, code that reads .env
  from disk, a package that read a key when it was first imported, and a file imported by a path made at run time;
- your test's own code deleting a name and setting it again, or replacing `process.env`, while a build runs: that
  build reads the new value.

## Limits

- Each build runs the TypeScript of assets/, lib/ and what they import afresh, as each run is a process of its
  own: a variable at the top of a file (a cached token) starts over, and the top level sees this build's `secrets`
  and `now`. A package's own state lasts as long as the `bun test` process. To replace something in lib/, use
  `mock.module` or answer its requests: a spy on the copy your test imported does not reach the build's. A class
  from lib/ is likewise another one in the build, so `instanceof` does not match across the two: an error your
  `http` makes from such a class is not caught as one by the asset.
- A file an asset imports, with `await import()` too, is run when the build imports the asset. While builds run
  side by side, such a lazy import may be answered with another build's copy, its `secrets` and `now`.
- A file of your own (assets/, lib/, a linked package) with a top-level await is not run by build(): a build
  that needs it fails and names it, and others go on. Giving that asset's rows in `given` does not help: its key
  and column types are read from the file. Await inside `rows()` instead, keeping the result in a variable at the
  top of the file.
- A file that the code reads (not imports) as it loads, outside assets/ and lib/, is not watched: checks built
  from data/limits.json stay as first read for the rest of the `bun test` process.
- `now` freezes the clock: code that waits for `Date.now()` to move never ends. SQL's `now()` and
  `current_date` are DuckDB's and are not moved. `Bun.sleep` and timers take real time (`spyOn` them).
- The first build of a `bun test` process loads the project, about a second on 30 assets, and keeps what it read
  while the files are unchanged. After that a build costs what its assets do, roughly 0.1 s each: write tests
  that build with `test.concurrent`, as above, and name several assets in one build() rather than building
  each. Side by side each test takes longer than alone; raise `bun test --timeout` if one runs out of time.
- Tests run on one DuckDB thread (unless croft.json sets `run.threads`), so a query whose result depends on
  row order without ORDER BY, or on `first()` or `any_value()`, can pass here and vary in a real run.
- Each build starts empty: no saved cursor, no earlier rows. So a merge over existing rows, `newRows()` after
  a first run and `allowShrink` are not tested by it.
- A file ingest that `assets` names reads the project's files/; given rows may carry `_file`.
