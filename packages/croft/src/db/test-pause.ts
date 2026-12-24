// croft's own tests stop a command at a named point, to hold it there while another machine writes the lake:
// CROFT_TEST_PAUSE=<point> and CROFT_TEST_PAUSED=<file>, only under CROFT_TEST_HARNESS=1. The process writes the file
// (its output may be captured by then) and stops itself (SIGSTOP), once; the test that asked continues it. Woken, it
// waits as long as the lease's keeper takes to find the lease gone, so that what runs next runs knowing it.
//
// A test in croft's own process registers a hook instead: what runs at the point, once, while the command waits there.
import { writeFileSync } from "node:fs";
import type { DuckWarehouse } from "./warehouse.ts";

let paused = false;

export const pauseHooks = new Map<string, (warehouse: DuckWarehouse) => Promise<void>>();

/** `warehouse`: the command's own, for a hook to write through. */
export async function testPause(point: string, warehouse?: DuckWarehouse): Promise<void> {
  const hook = warehouse && pauseHooks.get(point);
  if (hook) {
    pauseHooks.delete(point);
    return hook(warehouse);
  }
  const { CROFT_TEST_HARNESS: harness, CROFT_TEST_PAUSE: at, CROFT_TEST_PAUSED: file } = process.env;
  if (paused || harness !== "1" || at !== point || !file) return;
  paused = true;
  writeFileSync(file, point);
  process.kill(process.pid, "SIGSTOP");
  await new Promise((r) => setTimeout(r, Number(process.env.CROFT_TEST_WOKEN_MS ?? 1500)));
}
