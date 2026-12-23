// The inputs of one TS transform step (DESIGN.md §3e "The context API", "Rows are guarded against renamed
// columns", "User code never holds the warehouse lock", "Positions never skip rows").
//
//   ctx.rows(x)      every row of input x, from <staging>/<asset>/in/<x>/all.parquet
//   ctx.newRows(x)   the rows after the transform's composite position in x, from new.parquet (an incremental
//                    transform; a full-refresh one keeps no position, so newRows() is rows() there). Under
//                    incremental: { once: "key" } (D106) only those whose output key the table does not hold, one
//                    per key. A position moves past a row left out only with a later row handed over; one left
//                    out after the last stays after the position, left out again while the table holds its key
//   ctx.query(sql)   one SELECT over the declared inputs, each a view over its all.parquet
//
// Each snapshot is taken on first use, under one short read lease (run/snapshot.ts), and read through a private
// in-memory DuckDB (the "memory" sandbox profile: only the state folder is readable, and the one-SELECT gate
// protects even that from user SQL). Iterators stream their file chunk by chunk on a connection of their own, so
// nested loops and ctx.query() calls in the middle of a loop do not disturb each other.
//
// Rows are plain objects behind a Proxy: reading a column the input does not have throws UNKNOWN_INPUT_COLUMN
// with a did-you-mean, instead of handing back undefined (which would be stored as NULL and pass every rule
// check). croft's own columns (_loaded_at, _file) are readable but not enumerable, so `yield { ...row }` passes
// the data through without them, as an SQL transform's reserved-column exclusion does.
//
// Positions. newRows() hands rows over in snapshot order, (_loaded_at, key). A position must never pass a row
// whose outputs are not yet yielded: a chunk commits the position with the outputs yielded so far, and a
// failure after it would skip such a row for good. croft cannot see which outputs belong to which input row,
// so an input row counts as processed only when both of these hold:
// - the code asked for a later row (the usual `for await` loop yields a row's outputs before asking for the
//   next; rows the code asked past are "asked");
// - the code yielded at least as many output rows as that, counting only the outputs it yielded while this
//   iterator was the newRows() iterator it asked last ("yields").
// So row n is processed once n <= min(asked, yields). A loop that yields each row's outputs before asking for
// the next is tracked exactly when each row yields one output, and conservatively when a row yields none (the
// position lags, and a failure re-reads those rows rather than skip them). A loop that keeps calls in flight
// (read ahead: ask for rows 1-3, then yield the output of row 1) is safe as long as it yields the outputs in the
// order the rows came, at most one per row: the position then trails the outputs. Out-of-order results, or
// several outputs per row while calls are in flight, can still move a position past a pending row.
//
// Once the code has finished (the last chunk), every output it will ever yield has been yielded, so a row it
// asked past counts as processed whatever it yielded ("final" positions). A loop left early (break, a throw)
// does not count its last row: the next run reads it again rather than skip it. The position of an input is its
// least advanced newRows() iterator's. Asking for the next row is also where transform.ts may commit a chunk
// (onRequest), with the "chunk" positions reached.
import { readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { DuckDBConnection, DuckDBResult } from "@duckdb/node-api";
import { CroftError, problem, type ProblemInit } from "../core/errors.ts";
import type { Fix, Problem } from "../core/types.ts";
import type { Row } from "../types.ts";
import { openMemory } from "../db/connect.ts";
import { renderValueRows, resultShape } from "../db/values.ts";
import { LeaseSql, type DuckWarehouse } from "../db/warehouse.ts";
import { RESERVED } from "../load/contract.ts";
import type { InputPosition } from "../load/write.ts";
import { quoteIdent, quoteLiteral, type RealColumn } from "../load/evolve.ts";
import { didYouMean } from "../project/suggest.ts";
import { mapQueryError } from "../read/select.ts";
import { relationNames } from "../sql/ast.ts";
import { assertOneSelect } from "../sql/gate.ts";
import { croftError } from "./ingest.ts";
import { type InputFacts, type InputSnapshot, onceMissing, type OnceFilter, type SeenPosition, snapshotColumnsSql, snapshotInput } from "./snapshot.ts";

/** Properties that code outside the asset reads off any object it is handed (await, JSON.stringify, test
 *  matchers, React): they are never columns, and a guarded row answers undefined for them instead of throwing. */
const PROBED = new Set(["then", "toJSON", "asymmetricMatch", "$$typeof", "nodeType", "inspect"]);
/** croft's columns: readable on a row, left out of its enumerable keys. */
const HIDDEN = new Set<string>([RESERVED.loadedAt, RESERVED.file]);
/** Extra columns an iterator reads for positions; never part of a row. */
const POS_PREFIX = "__croft_pos_";

const CROFT_SRC = fileURLToPath(new URL("../", import.meta.url));

/** The error an aborted step ends with: the signal's own (TIMEOUT, INTERRUPTED), else INTERRUPTED. */
export function stepAborted(signal: AbortSignal, asset: string): CroftError {
  return croftError(signal.reason) ?? new CroftError("INTERRUPTED", {
    asset, message: `${asset} was interrupted`, hint: "run it again; it continues after the last chunk it committed",
  });
}

export interface TransformInputsOptions {
  warehouse: DuckWarehouse;
  asset: string;
  /** The asset's file, root-relative ("assets/issue_triage.ts"), for problem locations. */
  file: string;
  root: string;
  /** The step's staging folder, <state>/staging/<run>/<asset>; snapshots go to its in/<input>/. */
  stageDir: string;
  stateDir: string;
  timezone: string;
  /** croft.json's `run` limits, for the private DuckDB the inputs are read in (project/root.ts runResources). */
  resources?: { memoryLimit?: string; threads?: number };
  signal: AbortSignal;
  /** The declared inputs. */
  inputs: readonly string[];
  /** What the step's state read found for each input (null: no table). */
  facts: ReadonlyMap<string, InputFacts | null>;
  /** The committed positions (_croft.inputs), by input. */
  saved: ReadonlyMap<string, SeenPosition | null>;
  /** Incremental transforms read newRows() after their positions and track them; a full-refresh transform
   *  keeps no position, so its newRows() is rows(). */
  incremental: boolean;
  /** incremental: { once: "key" } (D106): newRows() hands over only the rows whose output key the transform's
   *  table does not hold yet, one per key (run/snapshot.ts OnceFilter). */
  once?: OnceFilter;
  /** croft preview's cap: at most this many rows of each input. */
  limit?: number;
  /** Called for every input row handed to the code (the no-progress watchdog counts it). */
  onRow?: () => void;
  /** Called each time the code asks newRows() for its next row, after the position moved past the previous one
   *  and before the next is read: transform.ts commits a chunk here. A rejection reaches the code. */
  onRequest?: () => Promise<void>;
  /** Called once per input, when newRows() of an incremental transform has taken its snapshot and before it
   *  hands over the first row: transform.ts's cost guard counts an input here that it could not count before
   *  the code ran. A rejection reaches the code, and no row of the input is handed over. */
  onNewInput?: (input: string, snapshot: InputSnapshot) => Promise<void>;
}

/** Positions of rows handed over that do not count as processed yet, kept at most `maxPending` per iterator.
 *  Past it the oldest are dropped, and the position waits (conservatively) until the count reaches a row still
 *  kept. Tests shrink it. */
export const POSITIONS = { maxPending: 100_000 };

/** One newRows() iterator's progress over the input's new.parquet (see "Positions" above). */
interface NewIterator {
  /** Rows handed over, and the position of the last one. */
  delivered: number;
  last: SeenPosition | null;
  /** Rows the code asked past (it asked for a later one), and the position after them. */
  asked: number;
  askedPos: SeenPosition | null;
  /** Output rows the code yielded while this iterator was the newRows() iterator it asked last. */
  yields: number;
  /** Rows that count as processed while the code runs (min(asked, yields)), and the position after them. */
  done: number;
  donePos: SeenPosition | null;
  /** Row numbers (1-based) and positions of the rows handed over and not yet done, oldest first from `head`. */
  pendingN: number[];
  pendingPos: (SeenPosition | null)[];
  head: number;
  /** The file was read to its end. */
  completed: boolean;
}

/** Which count a position is taken at: "chunk" while the code runs, "final" once it has finished. */
export type PositionMode = "chunk" | "final";

interface InputUse {
  /** The snapshots, being taken (a failed one is forgotten, to be tried again), and once taken. */
  all?: Promise<InputSnapshot>;
  new?: Promise<InputSnapshot>;
  allSnapshot?: InputSnapshot;
  newSnapshot?: InputSnapshot;
  /** The all.parquet view that ctx.query reads. */
  view?: Promise<void>;
  /** newRows() iterators of an incremental transform. */
  iterators: NewIterator[];
  /** Rows handed to the code, by rows() and newRows(). */
  rows: number;
}

export class TransformInputs {
  #db: Awaited<ReturnType<typeof openMemory>> | null = null;
  #opening: Promise<Awaited<ReturnType<typeof openMemory>>> | null = null;
  #idle: DuckDBConnection[] = [];
  #queryConn: Promise<DuckDBConnection> | null = null;
  #queryChain: Promise<unknown> = Promise.resolve();
  #uses = new Map<string, InputUse>();
  /** The newRows() iterator the code asked last: the outputs it yields now are counted for it. */
  #active: NewIterator | null = null;
  /** Inputs whose first newRows() snapshot went through onNewInput. */
  #announced = new Map<string, Promise<void>>();
  #closed = false;

  constructor(private readonly o: TransformInputsOptions) {
    for (const name of o.inputs) this.#uses.set(name, { iterators: [], rows: 0 });
  }

  // -------------------------------------------------------------------------------------------------------
  // The context API

  /** ctx.rows(input): every row of a declared input. */
  rows(input: string): AsyncIterable<Row> {
    const name = this.declared(input, "rows");
    this.assertBuilt(name);
    return { [Symbol.asyncIterator]: () => this.fullIterator(name) };
  }

  /** ctx.newRows(input): the rows after the position (incremental), else every row. */
  newRows(input: string): AsyncIterable<Row> {
    const name = this.declared(input, "newRows");
    this.assertBuilt(name);
    if (!this.o.incremental) return { [Symbol.asyncIterator]: () => this.fullIterator(name) };
    const facts = this.o.facts.get(name);
    if (facts && facts.key.length === 0) throw this.needsKey(name);
    if (facts && this.o.once && onceMissing(facts.columns, this.o.once.columns).length > 0) throw this.onceUnmapped(name, facts.columns);
    return { [Symbol.asyncIterator]: () => this.newIterator(name) };
  }

  /** ctx.query(sql, ...params): one SELECT over the declared inputs. */
  query(sql: string, params: unknown[]): Promise<Row[]> {
    // The caller's line, for problems: the query itself runs after an await, where the stack no longer has it.
    const caller = new Error().stack ?? "";
    const run = this.#queryChain.then(() => this.runQuery(sql, params, caller));
    this.#queryChain = run.catch(() => {});
    return run;
  }

  // -------------------------------------------------------------------------------------------------------
  // Positions

  /**
   * The position of one input: its least advanced newRows() iterator's, else the committed one. "chunk": the
   * rows that count as processed while the code runs; "final": every row the code asked past, once it has
   * finished (see "Positions" above).
   */
  position(input: string, mode: PositionMode = "chunk"): SeenPosition | null {
    const use = this.#uses.get(input);
    const saved = this.o.saved.get(input) ?? null;
    if (!use || use.iterators.length === 0) return saved;
    const count = (it: NewIterator) => (mode === "final" ? it.asked : it.done);
    let least = use.iterators[0]!;
    for (const it of use.iterators) if (count(it) < count(least)) least = it;
    return (mode === "final" ? least.askedPos : least.donePos) ?? saved;
  }

  /** The code yielded `n` output rows: they count for the newRows() iterator it asked last. transform.ts calls
   *  this for every value the code yields, before the next chunk can be cut. */
  yielded(n: number): void {
    const it = this.#active;
    if (!it || n <= 0) return;
    it.yields += n;
    advance(it);
  }

  /** Inputs read with newRows() in this step (incremental transforms only). */
  tracked(): string[] {
    return this.o.inputs.filter((n) => (this.#uses.get(n)?.iterators.length ?? 0) > 0);
  }

  /** The positions to commit with a chunk in the middle of the code's work: every input newRows() moved, none
   *  of them read to its end yet (inputLastLoadedAt null, so staleness still sees the input as changed). */
  chunkPositions(): InputPosition[] {
    return this.tracked().map((input) => {
      const p = this.position(input, "chunk");
      return { input, seenLoadedAt: p?.stamp ?? null, seenKey: p?.key ?? null, inputLastLoadedAt: null };
    });
  }

  /**
   * The positions to commit when the code has finished, for every declared input:
   * - read with newRows(): its final position; the input counts as seen in full (at its version) only when
   *   every newRows() iterator read its snapshot to the end (and no row cap cut it short);
   * - otherwise (read in full, or not at all): an incremental transform keeps its newRows() position, and a
   *   full-refresh one records the input's last_loaded_at, as SQL steps do; either way the input counts as seen
   *   at the version of what the code could read.
   * "Seen" (inputLastLoadedAt) is the input's version, the newer of last_loaded_at and last_replaced_at
   * (InputFacts.version), so input_replaced clears once a transform re-read an input changed out of band.
   */
  finalPositions(): InputPosition[] {
    return this.o.inputs.map((input) => {
      const use = this.#uses.get(input)!;
      const at = this.seenAt(input);
      if (this.o.incremental && use.iterators.length > 0) {
        const p = this.position(input, "final");
        const snap = use.newSnapshot;
        const complete = use.iterators.every((it) => it.completed) && snap !== undefined && !snap.capped;
        return { input, seenLoadedAt: p?.stamp ?? null, seenKey: p?.key ?? null, inputLastLoadedAt: complete ? snap.facts.version : null };
      }
      if (this.o.incremental) {
        const saved = this.o.saved.get(input) ?? null;
        return { input, seenLoadedAt: saved?.stamp ?? null, seenKey: saved?.key ?? null, inputLastLoadedAt: at.capped ? null : at.version };
      }
      return { input, seenLoadedAt: at.lastLoadedAt, seenKey: null, inputLastLoadedAt: at.capped ? null : at.version };
    });
  }

  /** What the step read of each input, for StepResult.inputs and _croft.writes.inputs. */
  summary(positions: readonly InputPosition[]): { input: string; seenBefore: string | null; seenAfter: string; rows: number }[] {
    return this.o.inputs.map((input) => {
      const p = positions.find((x) => x.input === input);
      const before = this.o.saved.get(input)?.stamp ?? null;
      return { input, seenBefore: before, seenAfter: p?.seenLoadedAt ?? p?.inputLastLoadedAt ?? before ?? "", rows: this.#uses.get(input)?.rows ?? 0 };
    });
  }

  /** Rows newRows() handed over in this step, over every input (incremental transforms). */
  newRowsRead(): number {
    let n = 0;
    for (const u of this.#uses.values()) for (const it of u.iterators) n += it.delivered;
    return n;
  }

  /** Whether a row cap cut any snapshot short (croft preview's partial result). */
  capped(): boolean {
    return [...this.#uses.values()].some((u) => u.allSnapshot?.capped || u.newSnapshot?.capped);
  }

  close(): void {
    this.#closed = true;
    try {
      this.#db?.close();
    } catch {}
    this.#db = null;
    this.#idle = [];
  }

  // -------------------------------------------------------------------------------------------------------

  private seenAt(input: string): { lastLoadedAt: string | null; version: string | null; capped: boolean } {
    const use = this.#uses.get(input);
    const snap = use?.allSnapshot ?? use?.newSnapshot;
    if (snap) return { lastLoadedAt: snap.facts.lastLoadedAt, version: snap.facts.version, capped: snap.capped };
    const facts = this.o.facts.get(input);
    return { lastLoadedAt: facts?.lastLoadedAt ?? null, version: facts?.version ?? null, capped: false };
  }

  private declared(input: unknown, via: "rows" | "newRows" | "query"): string {
    const name = typeof input === "string" ? input : String(input);
    if (this.#uses.has(name)) return name;
    throw this.undeclared(name, via);
  }

  private assertBuilt(name: string): void {
    if (this.o.facts.get(name) === null) throw this.notBuilt(name);
  }

  private snapshot(name: string, kind: "all" | "new"): Promise<InputSnapshot> {
    const use = this.#uses.get(name)!;
    const existing = use[kind];
    if (existing) return existing;
    const p = (async () => {
      if (this.#closed) throw this.afterStep(name);
      const snap = await snapshotInput(this.o.warehouse, {
        input: name, dir: join(this.o.stageDir, "in", name), kind, after: kind === "new" ? this.o.saved.get(name) ?? null : null,
        ...(this.o.limit !== undefined ? { limit: this.o.limit } : {}), ...(kind === "new" && this.o.once ? { once: this.o.once } : {}),
        signal: this.o.signal,
      });
      if (!snap) throw this.notBuilt(name);
      if (kind === "all") use.allSnapshot = snap;
      else use.newSnapshot = snap;
      return snap;
    })();
    use[kind] = p;
    // A failed snapshot (a busy warehouse) is tried again on the next use.
    p.catch(() => { if (use[kind] === p) delete use[kind]; });
    return p;
  }

  private async database(): Promise<Awaited<ReturnType<typeof openMemory>>> {
    if (this.#db) return this.#db;
    this.#opening ??= openMemory({ timezone: this.o.timezone, stateDir: this.o.stateDir, ...this.o.resources }).then((db) => {
      if (this.#closed) {
        db.close();
        throw this.afterStep(this.o.asset);
      }
      this.#db = db;
      return db;
    });
    return this.#opening;
  }

  private async acquire(): Promise<DuckDBConnection> {
    const db = await this.database();
    return this.#idle.pop() ?? db.connect();
  }

  private release(conn: DuckDBConnection): void {
    if (!this.#closed) this.#idle.push(conn);
  }

  /** Stream a snapshot's rows chunk by chunk on a connection of its own. */
  private async *stream(snap: InputSnapshot, extra: string[]): AsyncGenerator<Row[]> {
    const conn = await this.acquire();
    let result: DuckDBResult | null = null;
    try {
      const cap = snap.capped ? ` LIMIT ${snap.rows}` : "";
      result = await conn.stream(
        `SELECT ${[snapshotColumnsSql(snap.facts.columns), ...extra].join(", ")} FROM read_parquet(${quoteLiteral(snap.path)})${cap}`);
      const shape = resultShape(result);
      const ctx = { mode: "ts" as const, timezone: this.o.timezone };
      for (;;) {
        // An aborted step must not look like the end of the input: that would count every row as processed.
        if (this.o.signal.aborted) throw stepAborted(this.o.signal, this.o.asset);
        const chunk = await result.fetchChunk();
        if (!chunk || chunk.rowCount === 0) return;
        yield renderValueRows(chunk.getRows(), shape, ctx);
      }
    } finally {
      // A stream left partly read (a transform that stopped early, or an abort) blocks the connection on DuckDB 2.0
      // until it is closed (RESOURCE_IN_USE); closing again does nothing.
      try {
        result?.closeSync();
      } catch {}
      this.release(conn);
    }
  }

  /** rows(): the whole input (and a full-refresh transform's newRows()). */
  private fullIterator(name: string): AsyncIterator<Row> {
    const use = this.#uses.get(name)!;
    let rows: AsyncGenerator<Row[]> | null = null;
    let page: Row[] = [];
    let at = 0;
    const guard = this.guard(name);
    return {
      next: async (): Promise<IteratorResult<Row>> => {
        if (!rows) {
          const snap = await this.snapshot(name, "all");
          guard.columns(snap.facts.columns);
          rows = this.stream(snap, []);
        }
        while (at >= page.length) {
          const n = await rows.next();
          if (n.done) return { done: true, value: undefined };
          page = n.value;
          at = 0;
        }
        use.rows++;
        this.o.onRow?.();
        return { done: false, value: guard.row(page[at++]!) };
      },
      return: async (): Promise<IteratorResult<Row>> => {
        await rows?.return(undefined);
        return { done: true, value: undefined };
      },
    };
  }

  /** newRows() of an incremental transform: the rows after the position, with the position tracked. */
  private newIterator(name: string): AsyncIterator<Row> {
    const use = this.#uses.get(name)!;
    const it: NewIterator = {
      delivered: 0, last: null, asked: 0, askedPos: null, yields: 0, done: 0, donePos: null, pendingN: [], pendingPos: [], head: 0, completed: false,
    };
    use.iterators.push(it);
    let rows: AsyncGenerator<Row[]> | null = null;
    let page: Row[] = [];
    let at = 0;
    let keyCount = 0;
    const guard = this.guard(name);
    return {
      next: async (): Promise<IteratorResult<Row>> => {
        // Asking for the next row: the code has asked past every row handed over so far, and the outputs it
        // yields from now on count for this iterator.
        it.asked = it.delivered;
        it.askedPos = it.last;
        this.#active = it;
        advance(it);
        if (it.completed) return { done: true, value: undefined };
        await this.o.onRequest?.();
        if (!rows) {
          const snap = await this.snapshot(name, "new");
          await this.announce(name, snap);
          guard.columns(snap.facts.columns);
          keyCount = snap.facts.key.length;
          const extra = snap.facts.key.map((k, i) => `CAST(${quoteIdent(k.name)} AS VARCHAR) AS ${quoteIdent(POS_PREFIX + i)}`);
          rows = this.stream(snap, extra);
        }
        while (at >= page.length) {
          const n = await rows.next();
          if (n.done) {
            it.completed = true;
            return { done: true, value: undefined };
          }
          page = n.value;
          at = 0;
        }
        const data = page[at++]!;
        const key: string[] = [];
        for (let i = 0; i < keyCount; i++) {
          key.push(String(data[POS_PREFIX + i]));
          delete data[POS_PREFIX + i];
        }
        const stamp = data[RESERVED.loadedAt];
        it.last = typeof stamp === "string" ? { stamp, key: keyCount > 0 ? key : null } : it.last;
        it.delivered++;
        pend(it, it.delivered, it.last);
        use.rows++;
        this.o.onRow?.();
        return { done: false, value: guard.row(data) };
      },
      // Left early (break, or a throw in the loop): the last row handed over is not counted as processed.
      return: async (): Promise<IteratorResult<Row>> => {
        await rows?.return(undefined);
        return { done: true, value: undefined };
      },
    };
  }

  /** onNewInput, once per input, however many newRows() iterators read it. */
  private announce(name: string, snap: InputSnapshot): Promise<void> {
    if (!this.o.onNewInput) return Promise.resolve();
    let p = this.#announced.get(name);
    if (!p) {
      p = this.o.onNewInput(name, snap);
      p.catch(() => {}); // each iterator that waits on it gets the rejection
      this.#announced.set(name, p);
    }
    return p;
  }

  private async runQuery(sql: string, params: unknown[], caller: string): Promise<Row[]> {
    if (typeof sql !== "string") {
      throw new CroftError("QUERY_NOT_SELECT", {
        asset: this.o.asset, ...this.at(caller), message: "ctx.query takes one SELECT as a string",
        hint: `for example: await query("select count(*) as n from ${this.o.inputs[0] ?? "my_input"}")`,
      });
    }
    if (this.#closed) throw this.afterStep(this.o.asset);
    this.#queryConn ??= this.acquire();
    let conn: DuckDBConnection;
    try {
      conn = await this.#queryConn;
    } catch (e) {
      this.#queryConn = null;
      throw e;
    }
    let ast: Awaited<ReturnType<typeof assertOneSelect>>;
    try {
      ast = await assertOneSelect(conn, sql, { profile: "memory", protect: [this.o.stateDir] });
    } catch (e) {
      throw this.queryFailed(e, sql, caller);
    }
    const names = relationNames(ast);
    const declared = new Map([...this.#uses.keys()].map((n) => [n.toLowerCase(), n]));
    const unknown = names.find((n) => !declared.has(n));
    if (unknown !== undefined) throw this.undeclared(unknown, "query", caller);
    for (const n of names) {
      const name = declared.get(n)!;
      this.assertBuilt(name);
      await this.view(conn, name);
    }
    let rows: Row[];
    let columns: string[];
    try {
      const out = await new LeaseSql(conn, { mode: "ts", timezone: this.o.timezone }, null).query(sql, params);
      rows = out.rows;
      columns = out.columns.map((c) => c.name);
    } catch (e) {
      throw this.queryFailed(mapQueryError(e, "memory"), sql, caller);
    }
    const guard = this.guard(null);
    guard.names(columns);
    return rows.map((r) => guard.row(r));
  }

  /** The all.parquet view that puts an input under its own name for ctx.query. */
  private view(conn: DuckDBConnection, name: string): Promise<void> {
    const use = this.#uses.get(name)!;
    use.view ??= (async () => {
      const snap = await this.snapshot(name, "all");
      const cap = snap.capped ? ` LIMIT ${snap.rows}` : "";
      await conn.run(`CREATE OR REPLACE VIEW ${quoteIdent(name)} AS SELECT ${snapshotColumnsSql(snap.facts.columns)} FROM read_parquet(${quoteLiteral(snap.path)})${cap}`);
    })();
    use.view.catch(() => { delete use.view; });
    return use.view;
  }

  // -------------------------------------------------------------------------------------------------------
  // Guarded rows

  /** The Proxy guard for rows of one input (null: a ctx.query result). */
  private guard(input: string | null): { columns(cols: readonly RealColumn[]): void; names(cols: readonly string[]): void; row(data: Row): Row } {
    let columns: string[] = [];
    const handler: ProxyHandler<Row> = {
      get: (target, prop, receiver) => {
        if (typeof prop === "string" && !(prop in target) && !PROBED.has(prop)) throw this.unknownColumn(input, prop, columns);
        return Reflect.get(target, prop, receiver);
      },
    };
    return {
      columns: (cols) => { columns = cols.map((c) => c.name); },
      names: (cols) => { columns = [...cols]; },
      row: (data) => {
        for (const k of HIDDEN) if (Object.hasOwn(data, k)) Object.defineProperty(data, k, { enumerable: false });
        return new Proxy(data, handler);
      },
    };
  }

  // -------------------------------------------------------------------------------------------------------
  // Problems

  /** The first stack frame in the project's own code (the asset or lib/), for a problem's location: of `stack`,
   *  or of the current call. */
  private callSite(stack = new Error().stack ?? ""): { file: string; line: number; column?: number } | null {
    const roots = [this.o.root];
    try {
      const real = realpathSync(this.o.root);
      if (real !== this.o.root) roots.push(real);
    } catch {}
    for (const line of stack.split("\n")) {
      const m = /^\s*at (?:.*? \()?(?:file:\/\/)?(.+?)(?:\?[^:]*)?:(\d+)(?::(\d+))?\)?\s*$/.exec(line);
      if (!m) continue;
      const path = m[1]!;
      if (path.startsWith(CROFT_SRC) || path.split(sep).includes("node_modules")) continue;
      const root = roots.find((r) => path.startsWith(r + sep));
      if (!root) continue;
      return { file: relative(root, path).split(sep).join("/"), line: Number(m[2]), ...(m[3] ? { column: Number(m[3]) } : {}) };
    }
    return null;
  }

  private at(stack?: string): Pick<ProblemInit, "file" | "line" | "column"> {
    const site = this.callSite(stack);
    return site ? { file: site.file, line: site.line, ...(site.column ? { column: site.column } : {}) } : { file: this.o.file };
  }

  /** Whether `word` stands exactly once, as a whole name, on a line of a project file: a replace fix that is
   *  safe to apply as is. */
  private once(file: string, line: number, word: string): boolean {
    try {
      const text = readFileSync(join(this.o.root, file), "utf8").split("\n")[line - 1] ?? "";
      const esc = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return (text.match(new RegExp(`(?<![\\w$])${esc}(?![\\w$])`, "g")) ?? []).length === 1;
    } catch {
      return false;
    }
  }

  private unknownColumn(input: string | null, column: string, columns: readonly string[]): CroftError {
    const guess = didYouMean(column, columns);
    const what = input ?? "the ctx.query result";
    const at = this.at();
    const list = columns.filter((c) => !c.startsWith(POS_PREFIX)).join(", ");
    const file = at.file ?? this.o.file;
    const fix: Fix | undefined = guess
      ? {
        kind: "edit", description: `read ${JSON.stringify(guess)} instead of ${JSON.stringify(column)}`, file,
        ...(at.line ? { line: at.line } : {}),
        ...(at.line && this.once(file, at.line, column) ? { replace: { from: column, to: guess } } : {}),
      }
      : undefined;
    return new CroftError("UNKNOWN_INPUT_COLUMN", {
      asset: this.o.asset, ...at,
      message: `${what} has no column ${JSON.stringify(column)}${guess ? `; did you mean ${JSON.stringify(guess)}?` : ""}`,
      hint: guess
        ? `the column may have been renamed upstream; read ${JSON.stringify(guess)} instead`
        : `${what} has these columns: ${list}`,
      ...(fix ? { fix } : {}),
      effect: "nothing was written",
      details: { input, column, ...(guess ? { suggestion: guess } : {}), columns: columns.filter((c) => !c.startsWith(POS_PREFIX)) },
    });
  }

  private undeclared(name: string, via: "rows" | "newRows" | "query", stack?: string): CroftError {
    const at = this.at(stack);
    const self = name.toLowerCase() === this.o.asset;
    const guess = didYouMean(name, [...this.#uses.keys()]);
    const listed = this.o.inputs.map((n) => JSON.stringify(n)).join(", ");
    return new CroftError("UNDECLARED_INPUT", {
      asset: this.o.asset, ...at,
      message: self
        ? `${this.o.asset} reads its own table in ${via === "query" ? "ctx.query" : `${via}()`}; a transform computes its table from its inputs`
        : `${this.o.asset} reads ${name} in ${via === "query" ? "ctx.query" : `${via}()`}, but ${name} is not in its inputs (${listed})`,
      hint: self
        ? "read only the inputs; to build on earlier results, make the transform incremental (incremental: true, newRows())"
        : guess && guess !== name
          ? `did you mean ${guess}? otherwise add ${JSON.stringify(name)} to inputs, so croft builds it first and knows the dependency`
          : `add ${JSON.stringify(name)} to inputs in ${this.o.file}, so croft builds it first and knows the dependency`,
      ...(self ? {} : { fix: { kind: "edit" as const, description: `add ${JSON.stringify(name)} to inputs: [${[...this.o.inputs, name].map((n) => JSON.stringify(n)).join(", ")}]`, file: this.o.file } }),
      details: { input: name, via, inputs: [...this.o.inputs], ...(guess ? { suggestion: guess } : {}) },
    });
  }

  /** UNKNOWN_INPUT_COLUMN for a once-per-key transform whose output key cannot be read from an input's rows: a key
   *  column with no input column of its name and no `from` that names one (D106). No row of the input is handed
   *  over. The fix names, for each key column, the input column it would be read from (a did-you-mean). */
  private onceUnmapped(name: string, columns: readonly RealColumn[]): CroftError {
    const once = this.o.once!.columns;
    const missing = onceMissing(columns, once);
    const names = columns.map((c) => c.name).filter((c) => !HIDDEN.has(c));
    const prop = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
    const from = once.map((o) => {
      const guess = missing.includes(o) ? didYouMean(o.from, names) ?? `<column of ${name}>` : o.from;
      return `${prop(o.key)}: ${JSON.stringify(guess)}`;
    }).join(", ");
    const edit = `incremental: { once: "key", from: { ${from} } }`;
    return new CroftError("UNKNOWN_INPUT_COLUMN", {
      asset: this.o.asset, file: this.o.file,
      message: `${name} has no column ${missing.map((m) => JSON.stringify(m.from)).join(", ")}, which incremental: { once: "key" } reads the key of ${this.o.asset} from`,
      hint: `name the column of ${name} each key column is read from: ${edit}`,
      fix: { kind: "edit", description: edit, file: this.o.file },
      effect: `no row of ${name} was processed`,
      details: { input: name, column: missing[0]!.from, columns: names, once: once.map((o) => ({ ...o })) },
    });
  }

  private needsKey(name: string): CroftError {
    return new CroftError("INPUT_NEEDS_KEY", {
      asset: this.o.asset, ...this.at(),
      message: `${this.o.asset} reads ${name} with newRows(), and ${name} has no key; newRows() remembers its place by (_loaded_at, key)`,
      hint: `give ${name} a key (-- key: in its SQL header, or key: in its TS config), or read it with rows()`,
      details: { input: name },
    });
  }

  private notBuilt(name: string): CroftError {
    return new CroftError("DB_NOT_FOUND", {
      asset: this.o.asset,
      message: `${this.o.asset} reads ${name}, which is not built yet`,
      hint: `build it first: croft run ${name}`,
      fix: { kind: "command", description: `build ${name}`, command: `croft run ${name}` },
      details: { input: name },
    });
  }

  private afterStep(name: string): CroftError {
    return new CroftError("QUERY_FAILED", {
      asset: this.o.asset,
      message: `${name} was read after ${this.o.asset}'s step finished`,
      hint: "await every rows(), newRows() and query() inside rows()",
    });
  }

  private queryFailed(e: unknown, sql: string, caller: string): unknown {
    if (!(e instanceof CroftError)) return e;
    const { severity: _s, code: _c, docs: _d, ...init } = e.problem;
    return new CroftError(e.code, {
      ...init, asset: this.o.asset, ...this.at(caller),
      message: `ctx.query: ${init.message}`,
      details: { ...init.details, sql: sql.slice(0, 500) },
    });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Declared inputs that name no asset

/**
 * UNKNOWN_TABLE for each declared input of a TS transform that names no asset of the project (a typo such as
 * "issuez"), with the did-you-mean edit fix validate gives. A run and a preview fail such a step before its code
 * runs: the input has no table and never will, so "not built yet, croft run issuez" would send the agent to a
 * command that names nothing. `assets`: every asset name of the project.
 */
export function unknownInputs(t: { asset: string; file: string; path: string; inputs: readonly string[] }, assets: readonly string[]): Problem[] {
  const known = new Set(assets);
  const others = assets.filter((n) => n !== t.asset);
  const missing = [...new Set(t.inputs)].filter((x) => !known.has(x));
  if (missing.length === 0) return [];
  let text = "";
  try {
    text = readFileSync(t.path, "utf8");
  } catch {}
  const lines = text.split("\n");
  return missing.map((x) => {
    const guess = didYouMean(x, others);
    const at = lines.findIndex((l) => [`"${x}"`, `'${x}'`, `\`${x}\``].some((q) => l.includes(q)));
    const line = at < 0 ? undefined : at + 1;
    return problem("UNKNOWN_TABLE", {
      asset: t.asset, file: t.file, ...(line ? { line } : {}),
      message: `${t.asset} declares the input ${x}, but there is no asset named ${x}`,
      hint: guess
        ? `did you mean ${guess}? correct the name in inputs (and where the code reads it)`
        : `inputs name assets (files in assets/): ${others.slice(0, 20).join(", ") || "there are none yet"}`,
      ...(guess ? { fix: { kind: "edit" as const, description: "fix the input name", file: t.file, ...(line ? { line } : {}), replace: { from: x, to: guess } } } : {}),
      effect: `${t.asset} did not run; nothing was written`,
      details: { table: x, ...(guess ? { suggestion: guess } : {}) },
    });
  });
}

// ---------------------------------------------------------------------------------------------------------
// Row counts of one newRows() iterator

/** Row `n` was handed over at `pos`: it is pending until the counts reach it. */
function pend(it: NewIterator, n: number, pos: SeenPosition | null): void {
  it.pendingN.push(n);
  it.pendingPos.push(pos);
  if (it.pendingN.length - it.head > POSITIONS.maxPending) it.head++;
  if (it.head > 4096 && it.head * 2 > it.pendingN.length) {
    it.pendingN.splice(0, it.head);
    it.pendingPos.splice(0, it.head);
    it.head = 0;
  }
}

/** Move `done` up to min(asked, yields): the rows that count as processed while the code runs. */
function advance(it: NewIterator): void {
  const target = Math.min(it.asked, it.yields);
  while (it.head < it.pendingN.length && it.pendingN[it.head]! <= target) {
    it.done = it.pendingN[it.head]!;
    it.donePos = it.pendingPos[it.head]!;
    it.head++;
  }
}
