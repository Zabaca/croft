// The one query of lake-mark.ts, asked in a process of its own. In Bun 1.3.14 a Bun.SQL connection that is never made
// (packets dropped: a VPN off, a firewall) keeps its process alive for good, after its timeout and after close(): a
// command printed its answer and never ended, and a scheduler's tick would leave one behind every time. Here that
// costs a process that ends by process.exit, having nothing else to finish, or is killed by the one that started it.
//
// The question is read from stdin (it holds the password, so no argument or variable carries it) and the answer is
// one line of JSON on stdout: the rows, or the driver's error code.

export interface Ask {
  /** Tried in turn: the next one only when the server has no TLS to offer. */
  urls: string[];
  tls?: { ca: string; rejectUnauthorized: boolean; serverName?: string };
  query: string;
  timeoutMs: number;
}

export type Answer = { rows: unknown[] } | { code: string | null };

async function answer({ urls, tls, query, timeoutMs }: Ask): Promise<Answer> {
  const deadline = Date.now() + timeoutMs;
  for (const [i, url] of urls.entries()) {
    const left = Math.max(1, deadline - Date.now());
    const sql = new Bun.SQL({ url, ...(tls ? { tls } : {}), max: 1, connectionTimeout: Math.ceil(left / 1000) });
    try {
      const late = new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error("no answer"), { code: "ERR_POSTGRES_CONNECTION_TIMEOUT" })), left));
      return { rows: [...(await Promise.race([sql.unsafe(query), late]) as unknown[])] };
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === "ERR_POSTGRES_TLS_NOT_AVAILABLE" && i < urls.length - 1) continue;
      return { code: typeof code === "string" ? code : null };
    }
  }
  return { code: null };
}

if (import.meta.main) {
  try {
    await Bun.write(Bun.stdout, JSON.stringify(await answer(await Bun.stdin.json() as Ask)));
  } finally {
    process.exit(0);
  }
}
