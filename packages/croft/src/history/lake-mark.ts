// Which state a Postgres lake is in, asked with Bun's own Postgres client for the price of a connection (DESIGN.md D212):
// what history/lake-mirror.ts compares with the one the mirror was filled from, so a command attaches the lake only when
// something was written. It is also how a command that only reads learns that the lake cannot be reached, in seconds:
// an attach to an address that answers nothing waits for the operating system, once per connection and per retry.
//
// The mark is the database and the table DuckLake keeps its snapshots in (a lake restored or made again has new ones),
// the newest snapshot's number and time (a restored lake can reach a number again), where the lake is and croft's
// version. Every write to a lake, `_croft`'s included, is a snapshot.
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { CroftError } from "../core/errors.ts";
import { catalogTls } from "../db/catalog-tls.ts";
import { CROFT_VERSION } from "../db/state.ts";
import type { ProjectEnv } from "../project/env.ts";
import { type CatalogSslMode, lakeSecretNames } from "../project/lake-config.ts";
import type { Project } from "../project/root.ts";

/** How long a command that only reads waits for the lake's Postgres, in all. PGCONNECT_TIMEOUT, when lower, counts. */
export const PROBE_TIMEOUT_MS = 5000;

export type Probe =
  | { kind: "mark"; mark: string }
  /** Nothing answered: an attach would not either. */
  | { kind: "unreached"; error: CroftError }
  /** It answered, and there is no mark to read (no lake yet, a login or a certificate refused): the attach says what. */
  | { kind: "unknown" };

/** No answer: the connection was not made, or nothing came back on it. */
const UNANSWERED = new Set(["ERR_POSTGRES_CONNECTION_TIMEOUT", "ERR_POSTGRES_CONNECTION_CLOSED"]);

const QUERY = `SELECT (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS db,
  'public.ducklake_snapshot'::regclass::oid::text AS tbl, snapshot_id::text AS id, extract(epoch FROM snapshot_time)::text AS at
  FROM public.ducklake_snapshot ORDER BY snapshot_id DESC LIMIT 1`;

export async function probeLake(project: Project, env: ProjectEnv, access: "read" | "write"): Promise<Probe> {
  const lake = project.config.lake;
  // A local lake is a file on this machine: there is nothing to reach, and reading it costs nothing.
  if (!lake || lake.kind !== "postgres") return { kind: "unknown" };
  const { host, port, database, sslMode, writer, reader } = lake.catalog;
  if (host.startsWith("/")) return { kind: "unknown" };
  const login = access === "write" ? writer : reader;
  const password = env.secret(login.passwordSecret, lakeSecretNames(lake));
  const tls = catalogTls(lake.catalog, project.root, { stateDir: project.paths.stateDir, env: { SSL_CERT_FILE: env.lookup("SSL_CERT_FILE")?.value } });
  const timeoutMs = probeTimeoutMs(env.lookup("PGCONNECT_TIMEOUT")?.value);
  const deadline = Date.now() + timeoutMs;
  const address = `${isIP(host) === 6 ? `[${host}]` : host}:${port}/${encodeURIComponent(database)}`;
  const url = (mode: CatalogSslMode) => `postgres://${encodeURIComponent(login.user)}:${encodeURIComponent(password)}@${address}?sslmode=${mode}`;
  // Bun's client waits for ever with `prefer` on a server with no TLS, so what libpq does itself is done here.
  const modes: CatalogSslMode[] = tls.sslMode === "prefer" ? ["require", "disable"] : [tls.sslMode];
  const checked = tls.sslRootCert
    ? { tls: { ca: readFileSync(tls.sslRootCert, "utf8"), rejectUnauthorized: true, ...(isIP(host) ? {} : { serverName: host }) } }
    : {};
  for (const mode of modes) {
    const sql = new Bun.SQL({ url: url(mode), ...checked, max: 1, connectionTimeout: Math.max(1, Math.ceil((deadline - Date.now()) / 1000)) });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("no answer"), { code: "ERR_POSTGRES_CONNECTION_TIMEOUT" })), Math.max(1, deadline - Date.now()));
      });
      const rows = (await Promise.race([sql.unsafe(QUERY), late])) as { db: string; tbl: string; id: string; at: string }[];
      const row = rows[0];
      return row ? { kind: "mark", mark: JSON.stringify([CROFT_VERSION, host, port, database, row.db, row.tbl, row.id, row.at]) } : { kind: "unknown" };
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === "ERR_POSTGRES_TLS_NOT_AVAILABLE" && mode !== modes[modes.length - 1]) continue;
      if (typeof code !== "string" || !UNANSWERED.has(code)) return { kind: "unknown" };
      return {
        kind: "unreached",
        error: new CroftError("LAKE_ATTACH_FAILED", {
          message: `croft could not reach the lake's catalog at ${host}:${port}/${database} within ${Math.ceil(timeoutMs / 1000)} s`,
          hint: "check that this machine can reach the lake's Postgres (network, VPN, firewall) and that it offers TLS as lake.catalog.sslMode asks, then run the command again",
          retryable: true,
          details: { database: project.databaseLabel, unreached: true },
        }),
      };
    } finally {
      clearTimeout(timer);
      // Not waited for: a connection that was never made can take its own time to give up.
      void sql.close({ timeout: 0 }).catch(() => {});
    }
  }
  return { kind: "unknown" };
}

function probeTimeoutMs(set: string | undefined): number {
  const seconds = Number(set);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(PROBE_TIMEOUT_MS, seconds * 1000) : PROBE_TIMEOUT_MS;
}
