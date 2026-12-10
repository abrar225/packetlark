import { randomBytes, randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { afterEach, expect, it, vi } from "vitest";
import { HttpExecutor } from "../src/core/engine/HttpExecutor.js";
import { createStore } from "../src/hosted/store.js";

afterEach(() => vi.restoreAllMocks());

const database = process.env.PACKETLARK_TEST_DATABASE_URL;
it.skipIf(!database)("isolates durable runs and credentials and reuses concurrent retries", async () => {
  const address = new URL(database);
  if (!["localhost", "127.0.0.1"].includes(address.hostname) || address.pathname !== "/packetlark_test") {
    throw new Error("Use an isolated local database named packetlark_test.");
  }
  const owner = "github|" + Date.now();
  const stranger = owner + "1";
  const publicOrigin = "https://packetlark.example.com";
  const store = createStore({ database, encryptionKey: randomBytes(32), publicOrigin });
  const sql = await mysql.createConnection(database);
  await store.migrate();
  try {
    await store.invite(owner);
    expect(await store.invited(owner)).toBe(true);
    expect(await store.invited(stranger)).toBe(false);
    const environment = await store.addEnvironment(owner, { name: "Staging", origin: "https://staging.example.com" });
    await expect(store.credential(owner, environment.id, { mode: "bearer", value: "sample-secret" })).rejects.toThrow(/Verify/);
    await sql.execute("UPDATE pl_environments SET verified=TRUE WHERE id=? AND owner=?", [environment.id, owner]);
    await store.credential(owner, environment.id, { mode: "bearer", value: "sample-secret" });
    const [rows] = await sql.query<mysql.RowDataPacket[]>("SELECT credential FROM pl_environments WHERE id=?", [environment.id]);
    expect(rows[0].credential).not.toContain("sample-secret");
    expect(JSON.stringify(await store.workspace(owner))).not.toContain(rows[0].credential);
    expect((await store.workspace(stranger)).environments).toEqual([]);

    const { id: suiteId } = await store.saveSuite(owner, { name: "Smoke", checks: [{ method: "GET", path: "/health", status: 200 }] });
    const firstRequest = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const execute = vi.spyOn(HttpExecutor, "execute").mockImplementation(async () => {
      firstRequest.resolve();
      await release.promise;
      return { status: 200, headers: { "content-type": "application/json" }, body: '{"token":"sample-secret","ready":true}' } as Awaited<ReturnType<typeof HttpExecutor.execute>>;
    });
    const input = { environmentId: environment.id, requestKey: randomUUID(), suiteId };
    const first = store.run(owner, input, true);
    await firstRequest.promise;
    let running;
    try {
      running = await store.run(owner, input);
      expect(running.status).toBe("running");
      await expect(store.run(owner, { ...input, requestKey: randomUUID() })).rejects.toMatchObject({ status: 429 });
    } finally { release.resolve(); }
    const finished = await first;
    expect(finished).toMatchObject({ runId: running.runId, status: "passed" });
    expect(finished.bodyPreview).toContain("ready");
    const replay = await store.run(owner, input);
    expect(JSON.stringify(replay)).not.toContain("bodyPreview");
    expect(replay).toMatchObject({ runId: finished.runId, status: "passed" });
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(store.getRun(stranger, finished.runId)).rejects.toMatchObject({ status: 404 });

    await sql.execute("UPDATE pl_runs SET status='running', started_at=UTC_TIMESTAMP() - INTERVAL 35 SECOND WHERE id=?", [finished.runId]);
    expect((await store.getRun(owner, finished.runId)).status).toBe("interrupted");
    await sql.execute("UPDATE pl_runs SET started_at=UTC_TIMESTAMP() - INTERVAL 31 DAY WHERE id=?", [finished.runId]);
    await store.purge();
    await expect(store.getRun(owner, finished.runId)).rejects.toMatchObject({ status: 404 });
  } finally {
    for (const table of ["pl_runs", "pl_suites", "pl_environments"]) {
      await sql.execute("DELETE FROM " + table + " WHERE owner=?", [owner]);
    }
    await store.revoke(owner);
    await sql.end();
    await store.close();
  }
});
