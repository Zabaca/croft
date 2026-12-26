// A TCP proxy for a lake's catalog (or its store) that holds every chunk back for a while and counts what passes, for tests and benchmarks that
// need distance without a network: a Postgres on this machine that answers as if it were a city away. It keeps the order of the bytes and nothing
// else (no loss, no jitter, no bandwidth limit), and a new connection costs one round trip, not the several of a TLS handshake.
//
// `trips()` counts the round trips the client paid: each time it sent something after the server had answered. A test that asks how many round
// trips a read costs the catalog asks this, with no delay at all (`oneWayMs` 0): the count is made by the order of the bytes, not by a clock, so
// it is the same on a slow machine and a fast one. `requests()` counts HTTP request lines (for a proxy in front of the store).
// Test support, left out of the published package (package.json "files").

export interface DelayProxy {
  /** The port to give the client in place of the server's. */
  port: number;
  /** Round trips the client has paid since the last reset. */
  trips(): number;
  /** HTTP requests seen from the client since the last reset. */
  requests(): number;
  reset(): void;
  /** From now on nothing gets through, either way, and no connection is closed: packets dropped on the way. */
  drop(): void;
  /** drop(), once the client has paid `trips` round trips since the last reset: a cut in the middle of a step, at the same place every time. */
  dropAfter(trips: number): void;
  /** The next chunk from a client with `word` in it does not arrive: that client's connection is cut, and the server's
   *  side of it stays open, its transaction with it, until `release()` delivers the chunk. A COMMIT on its way. */
  hold(word: string): { release(): void };
  /** hold() that never delivers: both sides are closed, and the server rolls back. */
  cut(word: string): void;
  stop(): void;
}

interface Side { write(d: Uint8Array): number; end(): void; data: Link }
interface Link { peer?: Side; pending: Uint8Array | null; ending: boolean; early: Uint8Array[] }

/** Proxy 127.0.0.1:<port> (`listen`, else a free one) to 127.0.0.1:`targetPort`, holding each chunk back `oneWayMs` in each direction. A socket that takes only part of a write
 *  keeps the rest and sends it when it drains (a Parquet file is more than a socket buffer). */
export function delayProxy(targetPort: number, oneWayMs = 0, listen = 0): DelayProxy {
  let trips = 0;
  let requests = 0;
  let serverSpoke = false;
  let dropped = false;
  let cutAt = Number.POSITIVE_INFINITY;
  /** What hold() or cut() is waiting for. */
  let awaited: { word: string; take: (server: Side, chunk: Uint8Array) => void } | null = null;
  const later = (fn: () => void) => (oneWayMs > 0 ? void setTimeout(fn, oneWayMs) : fn());
  const send = (to: Side | undefined, d: Uint8Array) => {
    if (!to || dropped) return;
    if (to.data.pending) {
      const joined = new Uint8Array(to.data.pending.length + d.length);
      joined.set(to.data.pending);
      joined.set(d, to.data.pending.length);
      to.data.pending = joined;
      return;
    }
    const n = to.write(d);
    if (n < d.length) to.data.pending = d.slice(n);
  };
  const drain = (s: Side) => {
    const p = s.data.pending;
    if (!p) return;
    s.data.pending = null;
    send(s, p);
    if (!s.data.pending && s.data.ending) s.end();
  };
  const close = (to: Side | undefined) => later(() => {
    if (!to) return;
    if (to.data.pending) to.data.ending = true;
    else to.end();
  });
  const server = Bun.listen<Link>({
    hostname: "127.0.0.1", port: listen,
    socket: {
      async open(client) {
        client.data = { pending: null, ending: false, early: [] };
        const upstream = await Bun.connect<Link>({
          hostname: "127.0.0.1", port: targetPort,
          socket: {
            open(s) { s.data = { peer: client as unknown as Side, pending: null, ending: false, early: [] }; },
            data(s, d) { serverSpoke = true; later(() => send(s.data.peer, d)); },
            drain(s) { drain(s as unknown as Side); },
            close(s) { close(s.data.peer); },
          },
        });
        client.data.peer = upstream as unknown as Side;
        // What the client sent while the connection to the server was being made.
        for (const d of client.data.early.splice(0)) later(() => send(client.data.peer, d));
      },
      data(client, d) {
        if (serverSpoke) { trips++; serverSpoke = false; }
        if (trips >= cutAt) dropped = true;
        if (awaited && client.data.peer && Buffer.from(d).includes(awaited.word)) {
          awaited.take(client.data.peer, d.slice());
          awaited = null;
          client.data.peer = undefined; // closing the client's side leaves the server's to take() alone
          client.end();
          return;
        }
        if (/^(?:GET|HEAD|PUT|POST|DELETE) /.test(Buffer.from(d.subarray(0, 8)).toString("latin1"))) requests++;
        if (!client.data.peer) client.data.early.push(d.slice());
        else later(() => send(client.data.peer, d));
      },
      drain(client) { drain(client as unknown as Side); },
      close(client) { close(client.data.peer); },
    },
  });
  return { port: server.port, trips: () => trips, requests: () => requests, reset: () => { trips = 0; requests = 0; serverSpoke = false; }, drop: () => { dropped = true; }, dropAfter: (n) => { cutAt = n; },
    hold(word) {
      let held: { server: Side; chunk: Uint8Array } | null = null;
      awaited = { word, take: (server, chunk) => { held = { server, chunk }; } };
      return { release: () => { if (held) send(held.server, held.chunk); } };
    },
    cut(word) { awaited = { word, take: (server) => server.end() }; },
    stop: () => server.stop(true) };
}
