// The temp folders of croft's own tests. A folder made here is removed when the test file that made it has run, also
// when a test failed (tests/file-guard.ts), and at exit where there is no such file (a fixture, a script). A run that
// is killed removes nothing: a later run takes what it left (tests/preload.ts), by the rules of sweepLeftovers.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** The names this module makes and nothing else does: croft-t-<the maker's pid>-<what it is for>-<random>. */
const MADE = /^croft-t-(\d+)-/;
const DAY_MS = 86_400_000;
const made = new Set<string>();

/** A new folder for a test, as mkdtempSync gives it (not resolved through links). Do not keep one past its test file. */
export function testDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `croft-t-${process.pid}-${label}-`));
  made.add(dir);
  return dir;
}

/** Remove every folder made so far, and what a test put beside one under its name (`<folder>-restored`, a link). */
export function removeTestDirs(): void {
  const listed = new Map<string, string[]>();
  for (const dir of made) {
    const parent = dirname(dir);
    if (!listed.has(parent)) listed.set(parent, existsSync(parent) ? readdirSync(parent) : []);
    for (const name of listed.get(parent)!) if (name.startsWith(`${basename(dir)}-`)) remove(join(parent, name));
    remove(dir);
  }
  made.clear();
}
// Where this is not a test run (a script): `bun test` fires no exit, and tests/preload.ts has an afterAll instead.
process.on("exit", removeTestDirs);

/** Give the owner the right to empty every folder below `path`. Links are not followed. */
function writable(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return;
  chmodSync(path, stat.mode | 0o700);
  for (const name of readdirSync(path)) writable(join(path, name));
}

function remove(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // A test took the right to write somewhere in it away, or something was still writing.
    try {
      writable(dir);
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (e) {
      console.warn(`could not remove the test folder ${dir}: ${(e as Error).message}`);
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/** Every file and working directory some process has open, or null where that cannot be told. */
function openPaths(): string[] | null {
  const r = spawnSync("lsof", ["-Fn"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error || !r.stdout) return null;
  const paths = r.stdout.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
  // A listing without this process's own working directory is not one to delete anything by.
  return paths.includes(realpathSync(process.cwd())) ? paths : null;
}

/**
 * Remove what killed runs left in `root`: folders this module named, whose maker is gone, untouched for a day, with
 * nothing open in them. Where the open files cannot be told (no lsof), nothing is removed. Never another name.
 */
export function sweepLeftovers(o: { root?: string; now?: number; open?: () => string[] | null } = {}): string[] {
  const root = o.root ?? tmpdir();
  const old = (o.now ?? Date.now()) - DAY_MS;
  const found = readdirSync(root).filter((name) => {
    const maker = MADE.exec(name)?.[1];
    if (maker === undefined || alive(Number(maker))) return false;
    try {
      const stat = lstatSync(join(root, name));
      return (stat.isDirectory() || stat.isSymbolicLink()) && stat.uid === process.getuid?.() && stat.mtimeMs < old;
    } catch {
      return false; // another run's sweep took it
    }
  });
  if (!found.length) return [];
  const open = (o.open ?? openPaths)();
  if (!open) return [];
  const removed: string[] = [];
  for (const name of found) {
    const dir = join(root, name);
    try {
      // A link goes by itself, whatever it leads to.
      if (!lstatSync(dir).isSymbolicLink()) {
        const real = realpathSync(dir);
        if (open.some((p) => p === real || p.startsWith(`${real}/`))) continue;
      }
    } catch {
      continue;
    }
    remove(dir);
    removed.push(name);
  }
  return removed;
}
