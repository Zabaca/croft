// What the lease's tests share (db/lake-lease.test.ts, tests/containers): a paid API that counts what it is asked for,
// and an ingest of it.

/**
 * An API that counts what it is asked for. `?since=N` gives the items after N, up to `total`; `hold()` keeps the answers
 * back until what it returns is called.
 */
export function paidApi() {
  const asked: { feed: string; since: number }[] = [];
  const feeds = new Map<string, { total: number }>();
  let gate: Promise<void> = Promise.resolve();
  let opened = () => {};
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);
      const feed = url.pathname.slice(1);
      const since = Number(url.searchParams.get("since") ?? 0);
      asked.push({ feed, since });
      const { total } = feeds.get(feed)!;
      await gate;
      const rows = Array.from({ length: Math.max(0, total - since) }, (_, i) => ({ id: since + i + 1, seq: since + i + 1 }));
      return Response.json({ rows });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    feed: (name: string, o: { total: number }) => feeds.set(name, o),
    asked: (feed: string) => asked.filter((a) => a.feed === feed).map((a) => a.since),
    hold(): () => void {
      const g = Promise.withResolvers<void>();
      gate = g.promise;
      opened = () => g.resolve();
      return opened;
    },
    /** Let every held answer go, whether or not a test came to it. */
    release: () => opened(),
    stop: () => server.stop(true),
  };
}

export type PaidApi = ReturnType<typeof paidApi>;

/** An ingest of the feed that appends: a load made twice shows as rows twice. */
export const feedAsset = (api: Pick<PaidApi, "url">, feed: string) => `import { ingest } from "@zabaca/croft";
export default ingest({
  incremental: "seq",
  write: "append",
  async *rows({ since, http }) {
    const page = (await http.get("${api.url}/${feed}", { query: { since: since === undefined ? 0 : Number(since) } })).json<{ rows: { seq: number }[] }>();
    if (page.rows.length) yield page.rows;
  },
});
`;
