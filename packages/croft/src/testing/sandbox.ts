// What a test build swaps under the asset's code: the ways out to the network, the secrets in the environment and the
// clock. They are swapped for the whole process, which every test in it shares, and each decides by AsyncLocalStorage,
// so a build sees only its own stub, secrets and time however many builds run at once, and code outside a build gets
// the real ones.
//
// The swaps of the network and of the environment are never taken off: code an asset started (a worker still paging,
// a timer) goes on after its build has ended, and it must not reach the network or a real key then either. It keeps
// the context of its build, which is closed: a closed build answers nothing and sends nothing.
//
// fetch (ctx.http and most SDKs) is answered by the stub. node:http clients and raw sockets (node:net, node:tls) are
// refused: a stub cannot answer them. In Bun, patching the prototypes reaches the functions a module imported by name.
// What is not reached is listed for users in agent/docs/testing.md, "No request leaves".
import { AsyncLocalStorage } from "node:async_hooks";
import { ClientRequest } from "node:http";
import { Socket } from "node:net";
import type { TestRequest } from "./api.d.ts";

/** What one build's code is given, and what went wrong in it (the code may have caught the error it was thrown). */
export interface Requests {
  stub: ((request: TestRequest) => unknown) | undefined;
  unanswered: string[];
  /** Requests made another way than fetch, which were refused. */
  refused: string[];
  thrown: unknown[];
  /** Environment names whose real value this build's code never sees. */
  hidden: Set<string>;
  /** What it sees for a hidden name: the test's own secrets, else `placeholder`. */
  values: Map<string, string>;
  placeholder?: string;
  /** The build has ended. Set by withRequests(). */
  closed?: boolean;
}

export const newRequests = (o: Partial<Pick<Requests, "stub" | "values" | "placeholder">> = {}): Requests =>
  ({ stub: o.stub, unanswered: [], refused: [], thrown: [], hidden: new Set(), values: o.values ?? new Map(), ...(o.placeholder === undefined ? {} : { placeholder: o.placeholder }) });

const requests = new AsyncLocalStorage<Requests>();
const clock = new AsyncLocalStorage<number>();
/** Set while a module that cannot be require()d is imported (evaluate()): Bun runs it in no async context. */
let evaluating: { store: Requests; time: number | undefined } | undefined;

const current = (): Requests | undefined => requests.getStore() ?? evaluating?.store;
// Another build's code has its own time, or none: never that of the module being imported.
const currentTime = (): number | undefined => clock.getStore() ?? (requests.getStore() ? undefined : evaluating?.time);

let clockUsers = 0;
let restoreDate = () => {};

async function answer(store: Requests, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const what = `${request.method} ${request.url}`;
  if (store.closed) throw new Error(`the test build that made this request has ended: ${what}. Nothing was sent`);
  const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
  let value: unknown;
  try {
    value = await store.stub?.({ method: request.method, url: request.url, headers: request.headers, body });
  } catch (e) {
    store.thrown.push(e);
    throw e;
  }
  if (value === undefined) {
    store.unanswered.push(what);
    throw new Error(`no stub answers ${what}`);
  }
  // A clone: a stub may hand out one Response for every request, and a body can be read once.
  return value instanceof Response ? value.clone() : Response.json(value);
}

function refuse(store: Requests, what: string): never {
  store.refused.push(what);
  throw new Error(`a test cannot make this request: ${what}. Nothing was sent`);
}

type Method = (this: unknown, ...args: unknown[]) => unknown;

/** The functions this module put in place, so that each is put once, and again if a test replaced it. */
const ours = new WeakSet<object>();

/** Replace `target[name]` with one that refuses inside a build and passes through outside. */
function guard(target: object, name: string, what: (self: unknown, args: unknown[]) => string | null): void {
  const methods = target as Record<string, Method>;
  const real = methods[name]!;
  if (ours.has(real)) return;
  const guarded: Method = function (...args) {
    const store = current();
    const refused = store ? what(this, args) : null;
    if (refused !== null) refuse(store!, refused);
    return real.apply(this, args);
  };
  ours.add(guarded);
  methods[name] = guarded;
}

function guardFetch(): void {
  const real = globalThis.fetch;
  if (ours.has(real)) return;
  const guarded = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const own = current();
    return own ? answer(own, input, init) : real(input, init);
  }, {
    // It opens a connection, so inside a build it does nothing.
    preconnect: (...args: Parameters<typeof fetch.preconnect>) => void (current() ?? real.preconnect?.(...args)),
  }) as typeof fetch;
  ours.add(guarded);
  globalThis.fetch = guarded;
}

const httpRequest = (self: unknown): string => {
  const r = self as { method?: string; protocol?: string; host?: string; path?: string };
  return `${r.method} ${r.protocol}//${r.host}${r.path} (node:http)`;
};

/** The host and port a socket is asked to reach, in any of connect()'s forms; null for a local path. */
function socketTarget(_self: unknown, args: unknown[]): string | null {
  // net.connect hands connect() its arguments already gathered into one array.
  const [first, second] = Array.isArray(args[0]) ? args[0] as unknown[] : args;
  if (first && typeof first === "object") {
    const o = first as { host?: string; port?: number; path?: string };
    return o.path ? null : `TCP ${o.host ?? "localhost"}:${o.port}`;
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return null;
  return `TCP ${typeof second === "string" ? second : "localhost"}:${first}`;
}

function guardNetwork(): void {
  guardFetch();
  for (const name of ["write", "end", "flushHeaders"]) guard(ClientRequest.prototype, name, httpRequest);
  guard(Socket.prototype, "connect", socketTarget);
}

/** Put a getter over `process.env[name]` (Bun.env and import.meta.env are the same object) that gives a build's code
 *  the build's value and everything else the real one. */
function hide(name: string): void {
  const own = Object.getOwnPropertyDescriptor(process.env, name);
  if (own?.get && ours.has(own.get)) return;
  let real = process.env[name];
  const get = () => {
    const store = current();
    return store?.hidden.has(name) ? store.values.get(name) ?? store.placeholder : real;
  };
  ours.add(get);
  Object.defineProperty(process.env, name, {
    configurable: true, enumerable: real !== undefined, get,
    set: (value: unknown) => {
      const store = current();
      if (store?.hidden.has(name)) store.values.set(name, String(value));
      else {
        real = String(value);
        Object.defineProperty(process.env, name, { enumerable: true });
      }
    },
  });
}

/** Names that say how a program runs and hold no key: a .env file may set them, and hiding them changes behaviour. */
const NOT_KEYS = new Set(["TZ", "NODE_ENV", "PATH", "HOME"]);

/** Hide these names from the code of `store`'s build, from now on. */
export function hideFrom(store: Requests, names: Iterable<string>): void {
  for (const name of names) {
    if (NOT_KEYS.has(name)) continue;
    store.hidden.add(name);
    hide(name);
  }
}

// From the moment the kit is imported, so that code which keeps a reference to fetch keeps the guarded one.
guardNetwork();

/** Run `work` with every fetch in it (ctx.http included) answered by `store`, and no request sent, then close it. */
export async function withRequests<T>(store: Requests, work: () => Promise<T>): Promise<T> {
  // Again for each build: a test may have put its own fetch in place of the guarded one since.
  guardNetwork();
  for (const name of store.hidden) hide(name);
  try {
    return await requests.run(store, work);
  } finally {
    store.closed = true;
  }
}

/** Keep Date swapped while `work` runs, for the calls atTime() makes inside it. */
export async function withClock<T>(work: () => Promise<T>): Promise<T> {
  if (clockUsers++ === 0) {
    const Real = globalThis.Date;
    const at = currentTime;
    // A proxy, so instances stay real Dates and `instanceof Date` holds on both sides.
    const Frozen = new Proxy(Real, {
      construct: (target, args: unknown[], newTarget) => {
        const t = at();
        return Reflect.construct(target, args.length === 0 && t !== undefined ? [t] : args, newTarget);
      },
      apply: (target) => {
        const t = at();
        return t === undefined ? Reflect.apply(target, undefined, []) : new Real(t).toString();
      },
      get: (target, property, receiver) => {
        if (property !== "now") return Reflect.get(target, property, receiver);
        return () => at() ?? Real.now();
      },
    });
    globalThis.Date = Frozen;
    restoreDate = () => { if (globalThis.Date === Frozen) globalThis.Date = Real; };
  }
  try {
    return await work();
  } finally {
    if (--clockUsers === 0) restoreDate();
  }
}

/**
 * Run a module's top level now, as the code of `store`'s build at `time`, so that import() finds it run. Bun gives a
 * module it evaluates for import() no async context, which would leave it the real keys, the real network and the
 * real time. require() runs it on this stack. It has run, or failed, when this returns: the load that follows finds
 * it the same, and says how it failed.
 */
export function runNow(store: Requests, file: string, time?: number): void {
  try {
    requests.run(store, () => atTime(time, () => void require(file)));
  } catch {
    // Said by the load that follows.
  }
}

/** The same for modules with a top-level await, which require() cannot run (Bun crashes): they are imported with the
 *  swaps on for everything that runs meanwhile. The imports have started when this returns. */
export async function importSwapped(store: Requests, files: readonly string[], time?: number): Promise<void> {
  if (!files.length) return;
  evaluating = { store, time };
  try {
    await Promise.allSettled(files.map((file) => import(file)));
  } finally {
    evaluating = undefined;
  }
}

/** `call`, and everything it starts, with `time` as now. */
export function atTime<T>(time: number | undefined, call: () => T): T {
  return time === undefined ? call() : clock.run(time, call);
}
