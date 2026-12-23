// Finding this machine's CA bundle (db/ca-bundle.ts, DESIGN.md D159). The disk is a parameter, so no test depends on what this machine
// happens to have installed.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { CroftError } from "../core/errors.ts";
import { bunRootsPath, CA_BUNDLES, caSource, findCaBundle, systemCaBundle } from "./ca-bundle.ts";

const has = (...paths: string[]) => (p: string) => paths.includes(p);

describe("the system CA bundle", () => {
  test("is $SSL_CERT_FILE when it is a file, else the first usual place that is one, else nothing", () => {
    expect(systemCaBundle({ SSL_CERT_FILE: "/x/ca.pem" }, has("/x/ca.pem", "/etc/ssl/cert.pem"))).toBe("/x/ca.pem");
    expect(systemCaBundle({ SSL_CERT_FILE: "/x/gone.pem" }, has("/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"))).toBe("/etc/ssl/certs/ca-certificates.crt");
    expect(systemCaBundle({}, has("/etc/ssl/cert.pem"))).toBe("/etc/ssl/cert.pem");
    expect(systemCaBundle({}, has("/etc/pki/tls/certs/ca-bundle.crt"))).toBe("/etc/pki/tls/certs/ca-bundle.crt");
    expect(systemCaBundle({}, has())).toBeNull();
  });

  test("findCaBundle gives the bundle, or refuses in the caller's words: what needs it, and the setting to change", () => {
    const o = { needs: '"x.tls" is "verify"', setting: "x.caFile", stateDir: "/p/.croft" };
    expect(findCaBundle({ ...o, env: {}, file: has("/etc/ssl/cert.pem") })).toBe("/etc/ssl/cert.pem");
    const e = (() => { try { findCaBundle({ ...o, env: {}, file: has(), roots: [] }); } catch (x) { return x; } })();
    expect(e).toBeInstanceOf(CroftError);
    expect((e as CroftError).code).toBe("CONFIG_INVALID");
    expect((e as CroftError).problem.message).toBe(`"x.tls" is "verify", and croft found no CA bundle on this machine (looked at $SSL_CERT_FILE and ${CA_BUNDLES.join(", ")}); this Bun carries no root certificates of its own`);
    expect((e as CroftError).problem.hint).toContain('"x.caFile"');
    expect((e as CroftError).problem.hint).not.toContain("catalog");
    expect((e as CroftError).problem.details).toMatchObject({ key: "x.caFile" });
  });
});

describe("a machine with no CA bundle", () => {
  const made: string[] = [];
  const temp = () => {
    const d = mkdtempSync(join(tmpdir(), "croft-ca-"));
    made.push(d);
    return d;
  };
  afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const ask = (stateDir: string, more: Partial<Parameters<typeof findCaBundle>[0]> = {}) =>
    findCaBundle({ needs: '"x.tls" is "verify"', setting: "x.caFile", stateDir, env: {}, file: has(), ...more });

  test("gets Bun's own roots, written to a state folder that need not exist yet", () => {
    const stateDir = join(temp(), ".croft");
    const path = ask(stateDir);
    expect(path).toBe(bunRootsPath(stateDir));
    expect(statSync(path).mode & 0o022).toBe(0);
    expect(readFileSync(path, "utf8").match(/-----BEGIN CERTIFICATE-----/g)!.length).toBe(rootCertificates.length);
    expect(rootCertificates.length).toBeGreaterThan(50);
    expect(caSource(path, { stateDir, env: {} })).toBe("bun");
  });

  test("leaves an unchanged file alone and rewrites one that was changed", () => {
    const stateDir = temp();
    const path = ask(stateDir);
    const first = statSync(path).ino;
    expect(ask(stateDir)).toBe(path);
    expect(statSync(path).ino).toBe(first);
    writeFileSync(path, "something else");
    ask(stateDir);
    expect(readFileSync(path, "utf8")).toContain("-----BEGIN CERTIFICATE-----");
  });

  test("a $SSL_CERT_FILE that is not there is refused, not replaced by the public roots", () => {
    const stateDir = temp();
    expect(() => ask(stateDir, { env: { SSL_CERT_FILE: "/x/gone.pem" } })).toThrow("$SSL_CERT_FILE names /x/gone.pem, which is not a file");
    expect(() => statSync(bunRootsPath(stateDir))).toThrow();
    // With a system bundle the machine's own is used, as before.
    expect(ask(stateDir, { env: { SSL_CERT_FILE: "/x/gone.pem" }, file: has("/etc/ssl/cert.pem") })).toBe("/etc/ssl/cert.pem");
    expect(ask(stateDir, { env: { SSL_CERT_FILE: "" } })).toBe(bunRootsPath(stateDir));
  });

  test("$SSL_CERT_FILE and a system bundle still win, and nothing is written", () => {
    const stateDir = temp();
    expect(ask(stateDir, { env: { SSL_CERT_FILE: "/x/ca.pem" }, file: has("/x/ca.pem") })).toBe("/x/ca.pem");
    expect(ask(stateDir, { file: has("/etc/ssl/cert.pem") })).toBe("/etc/ssl/cert.pem");
    expect(() => statSync(bunRootsPath(stateDir))).toThrow();
    expect(caSource("/x/ca.pem", { stateDir, env: { SSL_CERT_FILE: "/x/ca.pem" } })).toBe("env");
    expect(caSource("/etc/ssl/cert.pem", { stateDir, env: {} })).toBe("system");
  });

  test("is refused when the roots cannot be written, saying why", () => {
    const file = join(temp(), "a-file");
    writeFileSync(file, "");
    expect(() => ask(join(file, ".croft"))).toThrow(/could not be written/);
  });
});
