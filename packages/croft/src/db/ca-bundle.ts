// Finding the certificate authorities this machine trusts, for a client that must verify a server's TLS certificate with a file of CAs
// (libpq's `sslrootcert` for a lake's catalog, D159; httpfs for an object store). It knows no setting: the caller names the setting a
// person would change, and says what needs the bundle, so the refusal reads right wherever it comes from.
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { threadId } from "node:worker_threads";
import { CroftError } from "../core/errors.ts";

/** Where operating systems keep the bundle of CA certificates they trust, in the order tried: macOS and Alpine, Debian and Ubuntu,
 *  Fedora and RHEL, openSUSE, RHEL's extracted store, Homebrew's OpenSSL (Intel, then Apple silicon), FreeBSD. */
export const CA_BUNDLES: readonly string[] = [
  "/etc/ssl/cert.pem",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
  "/usr/local/etc/openssl/cert.pem",
  "/opt/homebrew/etc/openssl@3/cert.pem",
  "/usr/local/share/certs/ca-root-nss.crt",
];

/** Whether `p` is a file. */
export const isFile = (p: string): boolean => {
  try { return statSync(p).isFile(); } catch { return false; }
};

/** This machine's CA bundle: `$SSL_CERT_FILE` when it names a file (the variable OpenSSL's tools and most clients honour), else the first
 *  of CA_BUNDLES that is a file; null when there is none. `env` and `file` are parameters so a test does not depend on the machine. */
export function systemCaBundle(env: NodeJS.ProcessEnv = process.env, file: (p: string) => boolean = isFile): string | null {
  const named = env.SSL_CERT_FILE;
  if (named && file(named)) return named;
  return CA_BUNDLES.find(file) ?? null;
}

/** The file in the state folder that holds Bun's own root certificates, for a machine with no bundle of its own. */
export const bunRootsPath = (stateDir: string): string => join(stateDir, "ca-roots.pem");

/** What chose a CA file findCaBundle returned. */
export type CaSource = "env" | "system" | "bun";

export function caSource(path: string, o: { env?: NodeJS.ProcessEnv; stateDir: string }): CaSource {
  if (path === bunRootsPath(o.stateDir)) return "bun";
  return path === (o.env ?? process.env).SSL_CERT_FILE ? "env" : "system";
}

/** Write `roots` to the state folder, whole, unless the file already holds exactly them. */
function writeRoots(stateDir: string, roots: readonly string[]): string {
  const path = bunRootsPath(stateDir);
  const text = `${roots.map((r) => r.trim()).join("\n")}\n`;
  try {
    if (readFileSync(path, "utf8") === text) return path;
  } catch { /* not written yet */ }
  mkdirSync(stateDir, { recursive: true });
  const tmp = `${path}.${process.pid}.${threadId}.tmp`;
  writeFileSync(tmp, text, { mode: 0o644 });          // a trust list: a container's umask may be 0
  renameSync(tmp, path);
  return path;
}

/**
 * The CA file to verify a server with: this machine's bundle, else Bun's own root certificates written to the state folder
 * (a slim container image has no bundle). CONFIG_INVALID when there is neither, when the file cannot be written (a check that
 * cannot be made must not be skipped), and when there is no bundle and $SSL_CERT_FILE names a file that is not there: whoever
 * named a file meant that file, not the public authorities. `needs` completes the sentence "<needs>, and croft found no CA bundle on this machine"
 * (say what wants the bundle, e.g. `"x.sslMode" is "verify-full"`); `setting` is the key a person sets to name a file instead.
 */
export function findCaBundle(o: { needs: string; setting: string; stateDir: string; env?: NodeJS.ProcessEnv; file?: (p: string) => boolean; roots?: readonly string[] }): string {
  const found = systemCaBundle(o.env, o.file);
  if (found) return found;
  const named = (o.env ?? process.env).SSL_CERT_FILE;
  const roots = o.roots ?? rootCertificates;
  let why = "this Bun carries no root certificates of its own";
  if (named) {
    why = `$SSL_CERT_FILE names ${named}, which is not a file, and croft does not use Bun's own root certificates in place of a file you named`;
  } else if (roots.length) {
    try {
      return writeRoots(o.stateDir, roots);
    } catch (e) {
      why = `Bun's own root certificates could not be written to ${bunRootsPath(o.stateDir)}: ${(e as Error).message}`;
    }
  }
  throw new CroftError("CONFIG_INVALID", {
    message: `${o.needs}, and croft found no CA bundle on this machine (looked at $SSL_CERT_FILE and ${CA_BUNDLES.join(", ")}); ${why}`,
    hint: `set "${o.setting}" to a PEM file of trusted certificate authorities (the root certificate the server's provider publishes, or your operating system's bundle)`,
    details: { key: o.setting, looked: [...CA_BUNDLES], why },
  });
}
