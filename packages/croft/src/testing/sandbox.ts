// What a test build swaps under the asset's code: the ways out to the network, and the clock. They are swapped for
// the whole process, which every test in it shares, and each decides by AsyncLocalStorage, so a build sees only its
// own stub and its own time however many builds run at once, and code outside a build gets the real ones.
//
// fetch (ctx.http and most SDKs) is answered by the stub. node:http clients and raw sockets (node:net, node:tls) are
// refused: a stub cannot answer them, and nothing may leave. In Bun, patching the prototypes reaches the functions a
// module imported by name. Not reached: Bun.connect, Bun.sql, WebSocket, http2 and subprocesses.
import { AsyncLocalStorage } from "node:async_hooks";
import { ClientRequest } from "node:http";
import { Socket } from "node:net";
import type { TestRequest } from "./api.d.ts";

/** One build's requests: the stub, and what went wrong in it (the code may have caught the error it was thrown). */
export interface Requests {
  stub: ((request: TestRequest) => unknown) | undefined;
  unanswered: string[];
  /** Requests made another way than fetch, which were refused. */
  refused: string[];
  thrown: unknown[];
}

const requests = new AsyncLocalStorage<Requests>();
const clock = new AsyncLocalStorage<number>();

let networkUsers = 0;
let clockUsers = 0;
let restoreNetwork = () => {};
let restoreDate = () => {};

async function answer(store: Requests, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
  let value: unknown;
  try {
    value = await store.stub?.({ method: request.method, url: request.url, headers: request.headers, body });
  } catch (e) {
    store.thrown.push(e);
    throw e;
  }
  if (value === undefined) {
    const what = `${request.method} ${request.url}`;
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

/** Replace `target[name]` with one that refuses inside a build and passes through outside. Returns the undo. */
function guard(target: object, name: string, what: (self: unknown, args: unknown[]) => string | null): () => void {
  const methods = target as Record<string, Method>;
  const real = methods[name]!;
  const own = Object.hasOwn(methods, name);
  const guarded: Method = function (...args) {
    const store = requests.getStore();
    const refused = store ? what(this, args) : null;
    if (refused !== null) refuse(store!, refused);
    return real.apply(this, args);
  };
  methods[name] = guarded;
  return () => {
    if (methods[name] !== guarded) return;
    if (own) methods[name] = real;
    else delete methods[name];
  };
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

function installGuards(): () => void {
  const real = globalThis.fetch;
  const guarded = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const own = requests.getStore();
    return own ? answer(own, input, init) : real(input, init);
  }, { preconnect: real.preconnect }) as typeof fetch;
  globalThis.fetch = guarded;
  const undo = [
    () => { if (globalThis.fetch === guarded) globalThis.fetch = real; },
    ...["write", "end", "flushHeaders"].map((name) => guard(ClientRequest.prototype, name, httpRequest)),
    guard(Socket.prototype, "connect", socketTarget),
  ];
  return () => { for (const u of undo) u(); };
}

/** Run `work` with every fetch in it (ctx.http included) answered by `store`, and no request sent. */
export async function withRequests<T>(store: Requests, work: () => Promise<T>): Promise<T> {
  if (networkUsers++ === 0) restoreNetwork = installGuards();
  try {
    return await requests.run(store, work);
  } finally {
    if (--networkUsers === 0) restoreNetwork();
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

/** `call`, and everything it starts, with `time` as now. */
export function atTime<T>(time: number | undefined, call: () => T): T {
  return time === undefined ? call() : clock.run(time, call);
}
