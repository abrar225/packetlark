import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRemoteJWKSet, EncryptJWT, importSPKI, jwtDecrypt, jwtVerify } from "jose";
import { ZodError } from "zod";
import { createStore } from "./store.js";
import { ClientError, id } from "./execution.js";

const required = (key: string) => {
  const value = process.env[key];
  if (!value) throw new Error("Set " + key + " before starting hosted PacketLark.");
  return value;
};
const key = (name: string) => {
  const value = Buffer.from(required(name), "base64");
  if (value.length !== 32) throw new Error(name + " must encode 32 bytes.");
  return value;
};
const httpsOrigin = (value: string) => {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.href !== url.origin + "/") throw new Error("Use a bare HTTPS origin.");
  return url.origin;
};

const publicOrigin = httpsOrigin(required("PACKETLARK_PUBLIC_ORIGIN"));
const store = createStore({ database: required("DATABASE_URL"), encryptionKey: key("PACKETLARK_DATA_KEY"), publicOrigin });

if (process.argv[2]) {
  const [command, subject] = process.argv.slice(2);
  try {
    await store.migrate();
    if (command === "purge") await store.purge();
    else if (command === "migrate") { /* The schema is ready. */ }
    else if ((command === "invite" || command === "revoke") && /^github\|\d{1,30}$/.test(subject || "")) {
      if (command === "invite") await store.invite(subject);
      else await store.revoke(subject);
    } else throw new Error("Use migrate, purge, invite github|ID, or revoke github|ID.");
  } finally {
    await store.close();
  }
} else {
  await serve();
}

async function serve() {
  const issuer = httpsOrigin(required("PACKETLARK_AUTH0_ISSUER")) + "/";
  const clientId = required("PACKETLARK_AUTH0_CLIENT_ID");
  const clientSecret = required("PACKETLARK_AUTH0_CLIENT_SECRET");
  const brokerOrigin = httpsOrigin(required("PACKETLARK_BROKER_ORIGIN"));
  const brokerKey = await importSPKI(Buffer.from(required("PACKETLARK_BROKER_PUBLIC_KEY_B64"), "base64").toString(), "EdDSA");
  const sessionKey = key("PACKETLARK_SESSION_KEY");
  const callback = publicOrigin + "/auth/callback";
  const jwks = createRemoteJWKSet(new URL(".well-known/jwks.json", issuer));
  const assets = new Map<string, { type: string; body: Buffer }>();
  for (const [path, name, type] of [
    ["/hosted.js", "hosted.js", "application/javascript"],
    ["/hosted.css", "hosted.css", "text/css"],
    ["/brand/packetlark-symbol.svg", "brand/packetlark-symbol.svg", "image/svg+xml"],
  ]) assets.set(path, { type, body: await readFile(new URL("../../public/" + name, import.meta.url)) });
  const page = await readFile(new URL("../../public/hosted.html", import.meta.url));
  const flowCookie = "__Host-pl_flow";
  const sessionCookie = "__Host-pl_session";
  const seal = (data: Record<string, unknown>, audience: string, days: string) => new EncryptJWT(data)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" }).setIssuer(publicOrigin).setAudience(audience)
    .setIssuedAt().setExpirationTime(days).encrypt(sessionKey);
  const unseal = async (cookie: string | undefined, audience: string) => {
    if (!cookie) return null;
    try {
      return (await jwtDecrypt(cookie, sessionKey, {
        issuer: publicOrigin, audience, keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
      })).payload;
    } catch {
      return null;
    }
  };
  const cookie = (name: string, value: string, age: number) =>
    name + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + age;
  const redirect = (res: ServerResponse, location: string, cookies: string[] = []) => {
    res.writeHead(303, { location, ...(cookies.length ? { "set-cookie": cookies } : {}) }).end();
  };

  const server = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-security-policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const method = req.method || "GET";
    try {
      const url = new URL(req.url || "/", publicOrigin);
      if (url.origin !== publicOrigin) throw new ClientError("Invalid route.");
      const path = url.pathname;
      const cookies = Object.fromEntries((req.headers.cookie ?? "").split(/;\s*/).map((entry) => {
        const split = entry.indexOf("=");
        return [entry.slice(0, split), entry.slice(split + 1)];
      }));
      if (method === "GET" && assets.has(path)) {
        const asset = assets.get(path);
        res.setHeader("content-type", asset.type);
        res.setHeader("cache-control", "public, max-age=300");
        res.end(asset.body);
        return;
      }
      if (method === "GET" && path === "/health") return json(res, 200, { service: "packetlark", status: "ready" });
      if (method === "GET" && path === "/auth/login") {
        const state = randomBytes(24).toString("base64url");
        const nonce = randomBytes(24).toString("base64url");
        const verifier = randomBytes(48).toString("base64url");
        const next = url.searchParams.get("next") || "/";
        const returnTo = /^\/runs\/[a-zA-Z0-9_-]{1,80}$/.test(next) ? next : "/";
        const target = new URL("authorize", issuer);
        target.search = new URLSearchParams({
          response_type: "code", client_id: clientId, redirect_uri: callback, scope: "openid",
          connection: "github", state, nonce, code_challenge_method: "S256",
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        }).toString();
        return redirect(res, target.href, [cookie(flowCookie, await seal({ state, nonce, verifier, returnTo }, "login", "5m"), 300)]);
      }
      if (method === "GET" && path === "/auth/callback") {
        const flow = await unseal(cookies[flowCookie], "login");
        const code = url.searchParams.get("code");
        if (!flow || typeof flow.state !== "string" || !code || !equal(url.searchParams.get("state") || "", flow.state)) {
          throw new ClientError("Sign-in expired or failed. Start again from PacketLark.", 401);
        }
        const response = await fetch(new URL("oauth/token", issuer), {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, client_secret: clientSecret,
            code_verifier: String(flow.verifier), redirect_uri: callback }),
        });
        if (!response.ok) throw new ClientError("GitHub sign-in failed. Start again from PacketLark.", 401);
        const data = await response.json();
        const { payload } = await jwtVerify(data.id_token, jwks, {
          issuer, audience: clientId, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "nonce"],
        });
        if (payload.nonce !== flow.nonce || !githubSubject(payload.sub)) throw new ClientError("Use your invited GitHub account.", 403);
        const session = await seal({ sub: payload.sub }, "browser", "8h");
        return redirect(res, String(flow.returnTo), [cookie(flowCookie, "", 0), cookie(sessionCookie, session, 8 * 3600)]);
      }
      if (method === "POST" && path === "/internal/mcp") {
        let auth;
        try {
          const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization || "")?.[1];
          if (!token) throw Error();
          auth = (await jwtVerify(token, brokerKey, {
            issuer: brokerOrigin, audience: publicOrigin, algorithms: ["EdDSA"],
            maxTokenAge: "45s", requiredClaims: ["exp", "iat", "sub", "tool"],
          })).payload;
        } catch { throw new ClientError("Invalid service authorization.", 401); }
        const { name, args } = await body(req);
        if (!githubSubject(auth.sub) || auth.tool !== name || !await store.invited(auth.sub)) {
          throw new ClientError("A PacketLark beta invitation is required. Sign in at " + publicOrigin + ".", 403);
        }
        if (name === "packetlark_list_environments") {
          const summary = await store.workspace(auth.sub, true);
          return json(res, 200, {
            ...summary, setupUrl: publicOrigin,
            ...(summary.environments.length ? {} : { message: "Add and verify a staging environment in the PacketLark workbench." }),
          });
        }
        if (name === "packetlark_get_run") return json(res, 200, await store.getRun(auth.sub, args?.runId));
        if (name === "packetlark_run") {
          const result = await store.run(auth.sub, args);
          console.info("PacketLark run", { source: "mcp", status: result.status });
          return json(res, 200, result);
        }
        throw new ClientError("Unknown PacketLark tool.", 404);
      }
      if (method === "GET" && (path === "/" || /^\/runs\/[a-zA-Z0-9_-]{1,80}$/.test(path))) {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(page);
        return;
      }
      if (method !== "GET" && req.headers.origin !== publicOrigin) throw new ClientError("Cross-site request rejected.", 403);
      if (method === "POST" && path === "/auth/logout") return redirect(res, "/", [cookie(sessionCookie, "", 0)]);
      if (!path.startsWith("/api/")) throw new ClientError("Page not found.", 404);
      const session = await unseal(cookies[sessionCookie], "browser");
      if (!githubSubject(session?.sub)) throw new ClientError("Sign in with GitHub to continue.", 401);
      const owner = session.sub;
      if (!await store.invited(owner)) {
        return json(res, 403, { error: "This account is waiting for a beta invitation.", invitationCode: owner });
      }
      if (method === "GET" && path === "/api/workspace") return json(res, 200, await store.workspace(owner));
      if (method === "GET" && path.startsWith("/api/runs/")) return json(res, 200, await store.getRun(owner, path.slice(10)));
      if (method === "POST" && path === "/api/runs") {
        const result = await store.run(owner, await body(req), true);
        console.info("PacketLark run", { source: "browser", status: result.status });
        return json(res, 200, result);
      }
      if (method === "POST" && path === "/api/environments") return json(res, 201, await store.addEnvironment(owner, await body(req)));
      if (method === "POST" && path === "/api/suites") return json(res, 201, await store.saveSuite(owner, await body(req)));
      const environment = /^\/api\/environments\/([a-zA-Z0-9_-]+)(?:\/(verify|credential))?$/.exec(path);
      if (environment) {
        const environmentId = id.parse(environment[1]);
        if (method === "POST" && environment[2] === "verify") return json(res, 200, await store.verifyEnvironment(owner, environmentId));
        if (method === "POST" && environment[2] === "credential") return json(res, 200, await store.credential(owner, environmentId, await body(req)));
        if (method === "DELETE" && !environment[2]) return json(res, 200, await store.deleteEnvironment(owner, environmentId));
      }
      const suite = /^\/api\/suites\/([a-zA-Z0-9_-]+)$/.exec(path);
      if (suite && method === "PUT") return json(res, 200, await store.saveSuite(owner, await body(req), id.parse(suite[1])));
      if (suite && method === "DELETE") return json(res, 200, await store.deleteSuite(owner, id.parse(suite[1])));
      throw new ClientError("Page not found.", 404);
    } catch (error) {
      if (error instanceof ClientError) return json(res, error.status, { error: error.message });
      if (error instanceof ZodError) return json(res, 400, { error: "Request fields are missing or invalid." });
      console.error("PacketLark request failed", { code: typeof error?.code === "string" ? error.code : "unexpected" });
      return json(res, 500, { error: "PacketLark could not complete the request." });
    }
  });
  await store.migrate();
  server.requestTimeout = 35_000;
  server.listen(Number(process.env.PORT || 4040), "0.0.0.0", () => console.info("Hosted PacketLark is ready."));
}

function githubSubject(value: unknown): value is string {
  return typeof value === "string" && /^github\|\d{1,30}$/.test(value);
}

function equal(left: string, right: string) {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(data));
}

async function body(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ClientError("Send application/json.", 415);
  }
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) {
      req.resume();
      throw new ClientError("Request exceeds 64 KiB.", 413);
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
    return value;
  } catch {
    throw new ClientError("Invalid JSON object.");
  }
}
