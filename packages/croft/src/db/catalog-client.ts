// A lake's Postgres catalog as Bun's own Postgres client reaches it, with the login and the TLS settings the lake's
// attach uses (D159): for what croft asks of the catalog outside DuckDB, which is which state the lake is in
// (history/lake-mark.ts, D212) and who holds it (db/lake-lease.ts, D215).
//
// Whoever connects with this does it in a process of its own: in Bun 1.3.14 a `Bun.SQL` connection that is never made
// (packets dropped) keeps its process alive for good, after its timeout and after close().
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import type { ProjectEnv } from "../project/env.ts";
import { type CatalogSslMode, lakeSecretNames, type LakeConfig } from "../project/lake-config.ts";
import type { Project } from "../project/root.ts";
import { catalogTls } from "./catalog-tls.ts";

export interface CatalogClient {
  /** Tried in turn: the next one only when the server has no TLS to offer. */
  urls: string[];
  tls?: { ca: string; rejectUnauthorized: boolean; serverName?: string };
  /** The server's Unix socket, when the catalog's host is a folder. */
  path?: string;
}

type PostgresLake = Extract<LakeConfig, { kind: "postgres" }>;

/** The codes that say nothing answered: the connection was not made, or nothing came back on it. Where 1.3.14 said
 *  CLOSED, Bun 1.4 says REFUSED for a port that refuses, a host with no address and a socket that is not there, and
 *  FAILED, after the whole connection timeout, for a connection dropped before it was made. */
export const UNREACHED_CODES: ReadonlySet<string> = new Set(["ERR_POSTGRES_CONNECTION_TIMEOUT", "ERR_POSTGRES_CONNECTION_CLOSED", "ERR_POSTGRES_CONNECTION_REFUSED", "ERR_POSTGRES_CONNECTION_FAILED"]);

export function catalogClient(project: Project, env: ProjectEnv, lake: PostgresLake, access: "read" | "write"): CatalogClient {
  const { host, port, database, sslMode, writer, reader } = lake.catalog;
  const login = access === "write" ? writer : reader;
  const password = env.secret(login.passwordSecret, lakeSecretNames(lake));
  const tls = catalogTls(lake.catalog, project.root, { stateDir: project.paths.stateDir, env: { SSL_CERT_FILE: env.lookup("SSL_CERT_FILE")?.value } });
  const socket = host.startsWith("/");
  const address = `${socket ? "localhost" : isIP(host) === 6 ? `[${host}]` : host}:${port}/${encodeURIComponent(database)}`;
  const url = (mode: CatalogSslMode) => `postgres://${encodeURIComponent(login.user)}:${encodeURIComponent(password)}@${address}?sslmode=${mode}`;
  // Bun's client waits for ever with `prefer` on a server with no TLS, so what libpq does itself is done here.
  const modes: CatalogSslMode[] = socket ? ["disable"] : tls.sslMode === "prefer" ? ["require", "disable"] : [tls.sslMode];
  return {
    urls: modes.map(url),
    ...(socket ? { path: `${host}/.s.PGSQL.${port}` } : {}),
    ...(!socket && tls.sslRootCert ? { tls: { ca: readFileSync(tls.sslRootCert, "utf8"), rejectUnauthorized: true, ...(isIP(host) ? {} : { serverName: host }) } } : {}),
  };
}
