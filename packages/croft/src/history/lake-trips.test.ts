// What a command costs the catalog of a distant lake, in round trips (db/delay-proxy-testkit.ts counts them by the order of
// the bytes, not by a clock, so a slow machine counts nearly what a fast one does: the count of a run varies by 8 between
// runs). Each is a ceiling a little above what was measured, so that a change that asks the catalog more is seen. 0.6.0
// took 265 for a run with nothing new and 96 for a delete that asks; what is above that pays for the lease (D215) and the
// run history in the lake (D216), with what tells one snapshot of the same number from another (history/lake-history.ts
// stampOf): measured 384 to 392, 174 and 516 to 524.
//
// Two costs older than these stay. DuckDB's connection pool asks `SELECT 1` before it hands out a connection, about 25
// trips of a run with nothing new: with pg_pool_health_check_query = '' a connection the catalog ended between leases,
// or a restart of its Postgres, fails the next command (db/lake-warehouse.test.ts, tried). And DuckLake asks the column
// statistics of the files once for each filtered read of a table, about 20: it has no setting for that, and reading
// croft's tables without their filters would change many queries to save one trip each.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupProjects } from "../run/testkit.ts";
import { delayProxy, type DelayProxy } from "../db/delay-proxy-testkit.ts";
import { lakeRigReady, type LakeRig, startLakeRig } from "../db/lake-testkit.ts";
import { croft, machine, type Machine, run } from "../db/lease-machines-testkit.ts";
import { paidApi } from "../db/lease-testkit.ts";

const ready = lakeRigReady();
if (!ready.ready) console.warn(`[lake-trips.test] SKIPPING: ${ready.skipReason}`);
const maybe = ready.ready ? test : test.skip;

describe("round trips to a lake's catalog", () => {
  let rig: LakeRig;
  let proxy: DelayProxy;
  const api = paidApi();
  beforeAll(async () => {
    if (ready.ready) rig = await startLakeRig();
  }, 120_000);
  afterAll(async () => {
    api.stop();
    proxy?.stop();
    if (ready.ready) await rig.stop();
    cleanupProjects();
  });

  const trips = async (m: Machine, argv: string[], exit: number): Promise<number> => {
    proxy.reset();
    const r = await croft(m, ...argv);
    expect(r.code, r.stdout).toBe(exit);
    return proxy.trips();
  };

  maybe("a run with nothing new, a delete that asks, and an unattended run with an after command [slow]", async () => {
    const lake = await rig.lake();
    api.feed("pages", { total: 4 });
    proxy = delayProxy(rig.pg.port);
    const far = { ...lake, block: { ...lake.block, catalog: { ...(lake.block.catalog as object), port: proxy.port } } };
    const a = machine({ api, extensionDir: ready.ready ? ready.dir : "", times: "120000,20000,2000" }, far, "a", ["pages"]);
    writeFileSync(join(a.root, "assets/sums.sql"), "-- description: s\n-- key: k\nselect 1 as k, count(*) as n from pages\n");
    const config = JSON.parse(await Bun.file(join(a.root, "croft.json")).text());
    config.jobs = { nightly: { after: { command: ["true"] } } };
    writeFileSync(join(a.root, "croft.json"), JSON.stringify(config));
    expect((await run(a).done).code).toBe(0);
    expect((await run(a).done).code).toBe(0);
    const idle = await trips(a, ["run", "--foreground"], 0);
    const asks = await trips(a, ["delete", "pages"], 5);
    const unattended = await trips(a, ["run", "--unattended", "--job", "nightly"], 0);
    console.log(`round trips: run with nothing new ${idle}, delete that asks ${asks}, unattended with after ${unattended}`);
    expect(idle).toBeLessThanOrEqual(410);
    expect(asks).toBeLessThanOrEqual(190);
    expect(unattended).toBeLessThanOrEqual(540);
  }, 240_000);
});
