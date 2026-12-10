import { lookup as resolve } from "node:dns";
import { validateHeaderName, validateHeaderValue } from "node:http";
import type { LookupFunction } from "node:net";
import { performance } from "node:perf_hooks";
import { Ajv } from "ajv";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import { HttpExecutor } from "../core/engine/HttpExecutor.js";
import { SecretRedactor } from "../core/security/SecretRedactor.js";

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const check = z.strictObject({
  method: z.enum(["GET", "HEAD"]),
  path: z.string().min(1).max(2048),
  status: z.number().int().min(100).max(599).optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  maxMs: z.number().int().min(1).max(4000).optional(),
});
export const checks = z.array(check).min(1).max(5);
export const runInput = z.union([
  z.strictObject({ environmentId: id, requestKey: id, suiteId: id }),
  z.strictObject({ environmentId: id, requestKey: id, checks }),
]);
export type Check = z.infer<typeof check>;
export type Credential = { name: string; value: string };

export class ClientError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function stagingOrigin(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || url.origin.length > 262 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(url.hostname)) {
    throw new ClientError("Use an HTTPS hostname on port 443, without a path.");
  }
  return url.origin;
}

export function requestUrl(origin: string, path: string) {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#\x00-\x20\x7f]/.test(path)) {
    throw new ClientError("Use a relative path beginning with a single slash.");
  }
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new ClientError("The path leaves the approved environment.");
  return url;
}

export function isPublicAddress(value: string) {
  if (!ipaddr.isValid(value)) return false;
  const ip = ipaddr.parse(value);
  if (ip.range() !== "unicast") return false;
  if (ip.kind() === "ipv6") {
    return (ip as ipaddr.IPv6).match(ipaddr.parse("2000::") as ipaddr.IPv6, 3);
  }
  return true;
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  resolve(hostname, { all: true }, (error, addresses) => {
    if (error || !addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      const denied = Object.assign(new Error("The hostname has no exclusively public addresses."), { code: "HOST_POLICY" });
      callback(denied, "", 0);
      return;
    }
    const address = addresses.find((entry) => entry.family === (Number(options.family) || 4)) ??
      (options.family ? undefined : addresses[0]);
    if (!address) {
      callback(Object.assign(new Error("No allowed address matches the requested family."), { code: "HOST_POLICY" }), "", 0);
      return;
    }
    callback(null, options.all ? [address] : address.address, address.family);
  });
};

export function requestCredential(mode: "none" | "bearer" | "api-key", name: string, value: string): Credential | null {
  if (mode === "none") return null;
  const normalized = mode === "bearer" ? "authorization" : name.toLowerCase();
  if (mode === "api-key" && (!/^[a-z][a-z0-9-]{0,63}$/.test(normalized) ||
      /^(?:host|connection|cookie|authorization|content-.*|transfer-.*|accept.*|expect|upgrade|trailer|te|forwarded|via|range|sec-.*|proxy-.*|x-forwarded-.*|x-http-method.*|x-original-.*|x-rewrite-.*|x-method-override)$/.test(normalized))) {
    throw new ClientError("Use a dedicated API-key header such as X-API-Key.");
  }
  if (!value || value.length > 4096 || /[^\x21-\x7e]/.test(value)) throw new ClientError("Enter a valid credential.");
  const credential = { name: normalized, value: mode === "bearer" ? "Bearer " + value : value };
  validateHeaderName(credential.name);
  validateHeaderValue(credential.name, credential.value);
  return credential;
}

const ajv = new Ajv({ strict: true, strictRequired: false, validateFormats: false });
const schemaKeys = new Set(["type", "properties", "items", "required", "additionalProperties", "enum", "const", "minItems", "maxItems", "minimum", "maximum", "minLength", "maxLength"]);
function compileSchema(raw: Record<string, unknown>) {
  if (Buffer.byteLength(JSON.stringify(raw)) > 8192) throw new ClientError("JSON Schema must be under 8 KiB.");
  let nodes = 0;
  function visit(value: unknown, depth: number) {
    if (depth > 8 || ++nodes > 64 || !value || typeof value !== "object" || Array.isArray(value)) {
      throw new ClientError("Use a bounded JSON Schema object.");
    }
    for (const [key, field] of Object.entries(value)) {
      if (!schemaKeys.has(key)) throw new ClientError("JSON Schema uses an unsupported keyword.");
      if (key === "properties") {
        if (!field || typeof field !== "object" || Array.isArray(field)) throw new ClientError("Invalid JSON Schema properties.");
        for (const child of Object.values(field)) visit(child, depth + 1);
      } else if (key === "items" || (key === "additionalProperties" && typeof field !== "boolean")) {
        visit(field, depth + 1);
      }
    }
  }
  visit(raw, 0);
  // Detach the compiled schema from the shared cache after validation setup.
  const schema = structuredClone(raw);
  try {
    const validator = ajv.compile(schema);
    return (value: unknown) => {
      try { return validator(value); } finally { validator.errors = null; }
    };
  } catch {
    throw new ClientError("Invalid JSON Schema.");
  } finally {
    ajv.removeSchema(schema);
  }
}

export function validateChecks(items: Check[], origin: string) {
  return items.map((item) => {
    const url = requestUrl(origin, item.path);
    if (item.schema && item.method === "HEAD") throw new ClientError("JSON Schema assertions need a GET response.");
    return { ...item, url, validate: item.schema ? compileSchema(item.schema) : null };
  });
}

export async function executeChecks(items: ReturnType<typeof validateChecks>, credential: Credential | null, signal: AbortSignal, preview: boolean) {
  const evidence: Array<Record<string, unknown>> = [];
  let bodyPreview: string | undefined;
  for (const [index, item] of items.entries()) {
    const identity = { check: index + 1, method: item.method };
    if (signal.aborted) {
      evidence.push({ ...identity, outcome: "skipped", reason: "Run deadline reached." });
      continue;
    }
    const start = performance.now();
    const secrets = new SecretRedactor();
    if (credential) {
      secrets.add(credential.value);
      if (credential.name === "authorization") secrets.add(credential.value.slice(7));
    }
    const path = secrets.text(item.url.pathname);
    const response = await HttpExecutor.execute({
      method: item.method,
      url: item.url.href,
      queryParams: [],
      body: { mode: "none" },
      headers: credential ? [{ key: credential.name, value: credential.value, secret: true }] : [],
      auth: { type: "none" },
      followRedirects: false,
      timeoutMs: 4_000,
      maxResponseBytes: 256 * 1024,
    }, [], [], { lookup: publicLookup, secrets, signal });
    const ms = Math.round(performance.now() - start);
    if (response.error || !response.status) {
      evidence.push({ ...identity, path, outcome: "error", ms, reason: ms >= 3900 || signal.aborted ? "Request timed out." : "The target could not return a permitted, bounded response." });
      continue;
    }
    const assertions: Array<Record<string, unknown>> = [];
    if (item.status !== undefined) assertions.push({ kind: "status", expected: item.status, observed: response.status, passed: response.status === item.status });
    if (item.maxMs !== undefined) assertions.push({ kind: "latency", expectedMaxMs: item.maxMs, observedMs: ms, passed: ms <= item.maxMs });
    const mime = Object.entries(response.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
    let json: unknown;
    let parsed = false;
    if ((item.validate || preview) && /(?:\bjson\b|\+json)/i.test(mime)) {
      try { json = JSON.parse(response.body); parsed = true; } catch { /* Report a failed assertion below. */ }
    }
    if (item.validate) {
      let passed = false;
      try { passed = parsed && item.validate(json); } catch { /* A rejected structure is a failed assertion. */ }
      assertions.push({ kind: "json_schema", observed: parsed ? "json" : "no valid JSON", passed });
    }
    if (preview && parsed) {
      secrets.observeBody(response.body, "application/json");
      const safe = JSON.stringify(secrets.redact(json), null, 2);
      if (safe && safe.length <= 8192) bodyPreview = safe;
    }
    evidence.push({
      ...identity, path, status: response.status, ms, assertions,
      outcome: assertions.some(({ passed }) => !passed) ? "failed" : assertions.length ? "passed" : "observed",
    });
  }
  const status = evidence.some((item) => item.outcome === "error") ? "error" :
    evidence.some((item) => item.outcome === "failed") ? "failed" :
    evidence.some((item) => item.outcome === "skipped") ? "interrupted" :
    evidence.some((item) => item.outcome === "observed") ? "observed" : "passed";
  return { status, evidence, bodyPreview };
}
