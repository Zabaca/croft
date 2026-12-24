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
//
// A hidden name of the environment is an accessor of ours, which answers by context. Bun 1.3.14 takes it on the
// environment object itself. Bun 1.4 refuses that, so there the name is taken off the object and the accessor sits on
// a prototype under it (DESIGN.md D217). Either way the value is read back, as a build would, before any asset code runs.
import { AsyncLocalStorage } from "node:async_hooks";
import { Agent, ClientRequest } from "node:http";
import { Socket } from "node:net";
import { BUN_FLOOR, BUN_TESTED } from "../cli/version.ts";
import { CroftError } from "../core/errors.ts";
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

/** Builds running now, and the hidden names that had no value, by the object their accessor is on: the accessors come
 *  off when none runs, so that `in` says again that they are not set. */
let running = 0;
const unset = new Map<object, Set<string>>();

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

type What = (self: unknown, args: unknown[]) => string | null;

/** `real`, refused inside a build and passed through outside. */
function refusing(real: Method, what: What): Method {
  const guarded: Method = function (...args) {
    const store = requests.getStore();
    const refused = store ? what(this, args) : null;
    if (refused !== null) refuse(store!, refused);
    return real.apply(this, args);
  };
  ours.add(guarded);
  return guarded;
}

/** Replace `target[name]` with one that refuses inside a build and passes through outside. */
function guard(target: object, name: string, what: What): void {
  const methods = target as Record<string, Method>;
  const real = methods[name]!;
  if (!ours.has(real)) methods[name] = refusing(real, what);
}

/**
 * Bun 1.3.14 gives each ClientRequest a write, an end and a flushHeaders of its own as it is made, over the
 * prototype's and over a subclass's, and those are what send. The constructor assigns it `_ensureTls` after them: an
 * accessor for that, on the prototype, guards what the request then has of the three.
 */
function guardOwnSenders(): void {
  if (Object.getOwnPropertyDescriptor(ClientRequest.prototype, "_ensureTls")?.set) return;
  Object.defineProperty(ClientRequest.prototype, "_ensureTls", {
    configurable: true,
    set(this: object, assigned: unknown) {
      Object.defineProperty(this, "_ensureTls", { configurable: true, enumerable: true, writable: true, value: assigned });
      for (const name of SENDERS) if (Object.hasOwn(this, name)) guard(this, name, httpRequest);
    },
  });
}

function guardFetch(): void {
  const real = globalThis.fetch;
  if (ours.has(real)) return;
  const guarded = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const own = requests.getStore();
    return own ? answer(own, input, init) : real(input, init);
  }, {
    // It opens a connection, so inside a build it does nothing.
    preconnect: (...args: Parameters<typeof fetch.preconnect>) => void (requests.getStore() ?? real.preconnect?.(...args)),
  }) as typeof fetch;
  ours.add(guarded);
  globalThis.fetch = guarded;
}

/** The methods of a ClientRequest that send. */
const SENDERS = ["write", "end", "flushHeaders"];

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
  for (const name of SENDERS) guard(ClientRequest.prototype, name, httpRequest);
  guardOwnSenders();
  // Bun 1.4 builds node:http on sockets, as Node does: refused here, before a socket is given to the request, or an
  // agent with kept-alive sockets (the global one) is left holding it and fails what is asked of it outside a build.
  guard(Agent.prototype, "addRequest", (_self, args) => httpRequest(args[0]));
  guard(Socket.prototype, "connect", socketTarget);
}

/** The object Bun keeps the environment in. Bun.env and import.meta.env are it, and so is process.env until something
 *  puts another object there. */
const native = Bun.env as Record<string, string | undefined>;

/** What holds the accessors of the names a Bun would not let be put on `native` itself (see hideOn), once there is one. */
let under: Record<string, string | undefined> | undefined;

/** `process.env` once a name is under `native`: the same object, which also lists those names. */
let listed: Record<string, string | undefined> | undefined;

const isUnder = (name: string | symbol): name is string => typeof name === "string" && under !== undefined && Object.hasOwn(under, name);

/** Give a build's code the build's value for `name`, through every way to the environment, and the rest the real one. */
function hide(name: string): void {
  hideOn(native, name);
  // Another object in place of it, as a test that restores `{ ...process.env }` leaves: its own values are hidden too.
  const current = process.env;
  if (current !== native && current !== listed) hideOn(current, name);
}

/**
 * Put an accessor over `env[name]`. Bun 1.4 refuses one on its environment object, as Node does. It still calls one on
 * that object's prototype for a name the object does not own, reading and assigning alike, through every reference to
 * the object (one kept before this too). So there the name is taken off the object and its accessor put under it. What
 * is under an object is not among its own keys: `process.env` is made to list it, Bun.env and import.meta.env are not.
 */
function hideOn(env: Record<string, string | undefined>, name: string): void {
  const own = Object.getOwnPropertyDescriptor(env, name);
  if (own?.get && ours.has(own.get)) return;
  // Under `native` already. A test may have put back the process.env it kept from before, which does not list it.
  if (env === native && !own && isUnder(name)) return listUnder();
  const real = env[name];
  if (!(env === native && under)) {
    try {
      Object.defineProperty(env, name, accessor(env, name, real));
      return;
    } catch (e) {
      if (env !== native || (e as { code?: unknown }).code !== "ERR_INVALID_OBJECT_DEFINE_PROPERTY") throw e;
    }
    under = Object.create(Object.getPrototypeOf(native)) as Record<string, string | undefined>;
  }
  if (Object.getPrototypeOf(native) !== under) Object.setPrototypeOf(native, under!);
  Object.defineProperty(under!, name, accessor(under!, name, real));
  delete native[name];
  listUnder();
}

/** The accessor of one name, kept on `holder`. */
function accessor(holder: object, name: string, real: string | undefined): PropertyDescriptor {
  const drop = unset.get(holder) ?? new Set<string>();
  unset.set(holder, drop);
  if (real === undefined) drop.add(name);
  else drop.delete(name);
  const get = () => {
    const store = requests.getStore();
    return store?.hidden.has(name) ? store.values.get(name) ?? store.placeholder : real;
  };
  ours.add(get);
  return {
    configurable: true, enumerable: real !== undefined, get,
    set: (value: unknown) => {
      const store = requests.getStore();
      if (store?.hidden.has(name)) store.values.set(name, String(value));
      else {
        real = String(value);
        drop.delete(name);
        Object.defineProperty(holder, name, { enumerable: true });
      }
    },
  };
}

/** Put a process.env in place that lists the names under `native` too: what a spread of it, Object.keys and a child
 *  given it or its default read. Reads and writes are the object's own. */
function listUnder(): void {
  listed ??= new Proxy(native, {
    set: (target, name, value) => Reflect.set(target, name, value),
    has: (target, name) => isUnder(name) ? target[name] !== undefined : Reflect.has(target, name),
    ownKeys: (target) => [...new Set([...Reflect.ownKeys(target), ...Object.getOwnPropertyNames(under!).filter((n) => target[n] !== undefined)])],
    getOwnPropertyDescriptor: (target, name) => {
      const own = Reflect.getOwnPropertyDescriptor(target, name);
      if (own || !isUnder(name)) return own;
      const value = target[name];
      return value === undefined ? undefined : { value, writable: true, enumerable: true, configurable: true };
    },
    deleteProperty: (target, name) => {
      if (isUnder(name)) {
        const store = requests.getStore();
        // A build's code takes away its own value; anything else takes the name away, to be taken again by the next build.
        if (store?.hidden.has(name)) store.values.delete(name);
        else delete under![name];
      }
      return Reflect.deleteProperty(target, name);
    },
  });
  if (process.env === native) process.env = listed;
}

/** A value no environment holds, for asking what a build would read. */
const PROBE = "croft-test-kit-probe";

/** Refuse to build unless a build's code would read the test's value for `name`, and not the real one, by every way
 *  in: what a Bun does with its environment object has changed once (1.4), and a real key must not be how it is found. */
function proveHidden(name: string): void {
  const probe = newRequests({ values: new Map([[name, PROBE]]) });
  probe.hidden.add(name);
  const read = requests.run(probe, () => [Bun.env[name], import.meta.env[name], process.env[name]]);
  if (read.every((value) => value === PROBE)) return;
  throw cannotHide();
}

function cannotHide(cause?: unknown): CroftError {
  return new CroftError("BUN_UNSUPPORTED", {
    message: `croft's test kit cannot keep your real secrets from asset code on Bun ${Bun.version}, so it builds nothing`,
    hint: `run the tests on Bun ${BUN_FLOOR} or ${BUN_TESTED} (curl -fsSL https://bun.sh/install | bash -s bun-v${BUN_TESTED}), or on a newer croft`,
    details: { bun: Bun.version, tested: BUN_TESTED, ...(cause instanceof Error ? { error: cause.message } : {}) },
  });
}

/** Names that say how a program runs and hold no key: a .env file may set them, and hiding them changes behaviour. */
const NOT_KEYS = new Set(["TZ", "NODE_ENV", "PATH", "HOME"]);

/** Whether `name` is one a build's code can be kept from reading: the few that are not keys are left as they are. */
export const isKey = (name: string): boolean => !NOT_KEYS.has(name);

/** Hide these names from the code of `store`'s build, from now on. */
export function hideFrom(store: Requests, names: Iterable<string>): void {
  for (const name of names) {
    if (NOT_KEYS.has(name)) continue;
    store.hidden.add(name);
    hideAndProve(name);
  }
}

function hideAndProve(name: string): void {
  try {
    hide(name);
  } catch (e) {
    throw cannotHide(e);
  }
  proveHidden(name);
}

// From the moment the kit is imported, so that code which keeps a reference to fetch keeps the guarded one.
guardNetwork();

/** Run `work` with every fetch in it (ctx.http included) answered by `store`, and no request sent, then close it. */
export async function withRequests<T>(store: Requests, work: () => Promise<T>): Promise<T> {
  // Again for each build: a test may have put its own fetch in place of the guarded one since.
  guardNetwork();
  for (const name of store.hidden) hideAndProve(name);
  // The same for a build that hides nothing itself.
  if (under) listUnder();
  running++;
  try {
    return await requests.run(store, work);
  } finally {
    store.closed = true;
    if (--running === 0) {
      for (const [holder, names] of unset) {
        for (const name of names) delete (holder as Record<string, unknown>)[name];
        names.clear();
      }
    }
  }
}

/** Keep Date swapped while `work` runs, for the calls atTime() makes inside it. */
export async function withClock<T>(work: () => Promise<T>): Promise<T> {
  if (clockUsers++ === 0) {
    const Real = globalThis.Date;
    const at = () => clock.getStore();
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
 * it the same, and says how it failed. Never for a module with a top-level await, which require() cannot run.
 */
export function runNow(store: Requests, file: string, time?: number): void {
  try {
    requests.run(store, () => atTime(time, () => void require(file)));
  } catch {
    // Said by the load that follows.
  }
}

/** `call`, and everything it starts, with `time` as now. */
export function atTime<T>(time: number | undefined, call: () => T): T {
  return time === undefined ? call() : clock.run(time, call);
}
