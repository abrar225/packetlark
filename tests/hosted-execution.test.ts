import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpExecutor } from "../src/core/engine/HttpExecutor.js";
import { executeChecks, isPublicAddress, requestCredential, requestUrl, runInput, stagingOrigin, validateChecks } from "../src/hosted/execution.js";

afterEach(() => vi.restoreAllMocks());
describe("hosted PacketLark", () => {
  const origin = "https://staging.example.com";
  it("limits execution to approved HTTPS origins, read methods and relative paths", () => {
    expect(stagingOrigin(origin)).toBe(origin);
    expect(() => stagingOrigin("http://staging.example.com")).toThrow();
    expect(() => stagingOrigin(origin + ":8443")).toThrow();
    expect(() => stagingOrigin("https://127.0.0.1")).toThrow();
    expect(() => requestUrl(origin, "https://example.com/health")).toThrow();
    expect(requestUrl(origin, "/health?limit=1").origin).toBe(origin);
    expect(runInput.safeParse({ environmentId: "env", requestKey: "key", checks: [{ method: "POST", path: "/" }] }).success).toBe(false);
    expect(runInput.safeParse({ environmentId: "env", requestKey: "key", suiteId: "suite", checks: [] }).success).toBe(false);
  });
  it("validates public IPs and accepted API key headers", () => {
    for (const address of ["127.0.0.1", "10.0.0.1", "169.254.1.1", "::1", "fd00::1", "::ffff:127.0.0.1"]) {
      expect(isPublicAddress(address)).toBe(false);
    }
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2606:4700::1111")).toBe(true);
    expect(() => requestCredential("api-key", "Host", "abc")).toThrow();
    expect(requestCredential("api-key", "X-API-Key", "abc")).toEqual({ name: "x-api-key", value: "abc" });
  });
  it("rejects schemas the hosted evaluator cannot bound", () => {
    expect(() => validateChecks([{ method: "GET", path: "/", schema: { pattern: ".+" } }], origin)).toThrow();
    expect(() => validateChecks([{ method: "HEAD", path: "/", schema: { type: "object" } }], origin)).toThrow();
  });
  it("reports explicit passed and failed assertions without returning API payloads to MCP", async () => {
    const execute = vi.spyOn(HttpExecutor, "execute").mockResolvedValue({
      status: 200, headers: { "content-type": "application/json" },
      body: JSON.stringify({ ready: true, token: "sample-secret", echo: "sample-secret" }),
    } as Awaited<ReturnType<typeof HttpExecutor.execute>>);
    const items = validateChecks([
      { method: "GET", path: "/health", status: 200, schema: { type: "object", required: ["ready"] } },
      { method: "GET", path: "/health", status: 204 },
    ], origin);
    const credential = requestCredential("bearer", "", "sample-secret");
    const report = await executeChecks(items, credential, new AbortController().signal, false);
    expect(report.status).toBe("failed");
    expect(report.evidence.map((item) => item.outcome)).toEqual(["passed", "failed"]);
    expect(JSON.stringify(report)).not.toContain("sample-secret");
    expect(execute.mock.calls[0][0]).toMatchObject({ followRedirects: false, maxResponseBytes: 256 * 1024, timeoutMs: 4000 });
    expect(execute.mock.calls[0][3]?.lookup).toBeTypeOf("function");
    const browser = await executeChecks(items.slice(0, 1), credential, new AbortController().signal, true);
    expect(browser.bodyPreview).toContain("ready");
    expect(browser.bodyPreview).not.toContain("sample-secret");
  });
  it("marks assertions skipped when a run is interrupted before the request", async () => {
    const execute = vi.spyOn(HttpExecutor, "execute");
    const report = await executeChecks(validateChecks([{ method: "HEAD", path: "/", status: 200 }], origin), null, AbortSignal.abort(), false);
    expect(report.status).toBe("interrupted");
    expect(report.evidence[0].outcome).toBe("skipped");
    expect(execute).not.toHaveBeenCalled();
  });
});
