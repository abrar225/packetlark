import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { checks, ClientError, executeChecks, id, requestCredential, runInput, stagingOrigin, validateChecks, type Credential } from "./execution.js";

const name = z.string().trim().min(1).max(80);
const environmentInput = z.strictObject({ name, origin: z.string().max(512) });
const suiteInput = z.strictObject({ name, checks });
const credentialInput = z.strictObject({
  mode: z.enum(["none", "bearer", "api-key"]), name: z.string().max(64).default(""), value: z.string().max(4096).default(""),
});
type Row = RowDataPacket;
const encode = (value: unknown) => JSON.stringify(value);
const decode = (value: unknown) => typeof value === "string" ? JSON.parse(value) : value;
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
  return value;
}

const migrations = [
  `CREATE TABLE IF NOT EXISTS pl_invites (subject VARCHAR(191) COLLATE utf8mb4_bin PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS pl_environments (
    id CHAR(36) PRIMARY KEY, owner VARCHAR(191) COLLATE utf8mb4_bin NOT NULL, name VARCHAR(80) NOT NULL,
    origin VARCHAR(262) NOT NULL, proof CHAR(48) NOT NULL, verified BOOLEAN NOT NULL DEFAULT FALSE,
    credential TEXT, INDEX (owner), UNIQUE (owner, origin)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS pl_suites (
    id CHAR(36) PRIMARY KEY, owner VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    name VARCHAR(80) NOT NULL, checks JSON NOT NULL, INDEX (owner)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS pl_run_slots (id INT PRIMARY KEY) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS pl_runs (
    id CHAR(36) PRIMARY KEY, owner VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    request_key VARCHAR(80) COLLATE utf8mb4_bin NOT NULL, fingerprint CHAR(64) NOT NULL,
    environment_id CHAR(36) NOT NULL, suite_id CHAR(36), status VARCHAR(20) NOT NULL,
    started_at DATETIME(6) NOT NULL, finished_at DATETIME(6), evidence JSON,
    UNIQUE (owner, request_key), INDEX (status, started_at), INDEX (owner, started_at), INDEX (started_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  "INSERT IGNORE INTO pl_run_slots (id) VALUES (1)",
];

export function createStore(config: { database: string; encryptionKey: Buffer; publicOrigin: string }) {
  const pool = mysql.createPool({ uri: config.database, connectionLimit: 8, timezone: "Z", connectTimeout: 3000, queueLimit: 16, dateStrings: true });
  const query = async (sql: string, values: Array<string | number | boolean | null> = []) => {
    const [rows] = await pool.execute<Row[]>(sql, values);
    return rows;
  };
  const exists = (row: Row | undefined, description: string) => {
    if (!row) throw new ClientError(description + " not found.", 404);
    return row;
  };
  const environment = async (owner: string, environmentId: string) => exists(
    (await query("SELECT * FROM pl_environments WHERE owner=? AND id=?", [owner, environmentId]))[0], "Environment");
  const suite = async (owner: string, suiteId: string) => exists(
    (await query("SELECT * FROM pl_suites WHERE owner=? AND id=?", [owner, suiteId]))[0], "Suite");

  function encrypt(value: Credential, row: Row) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", config.encryptionKey, iv);
    cipher.setAAD(Buffer.from(encode([row.id, row.owner, row.origin])));
    const ciphertext = Buffer.concat([cipher.update(encode(value)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  }
  function decrypt(row: Row): Credential | null {
    if (!row.credential) return null;
    const blob = Buffer.from(row.credential, "base64");
    const cipher = createDecipheriv("aes-256-gcm", config.encryptionKey, blob.subarray(0, 12));
    cipher.setAAD(Buffer.from(encode([row.id, row.owner, row.origin])));
    cipher.setAuthTag(blob.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(blob.subarray(28)), cipher.final()]).toString());
  }
  function report(row: Row) {
    let status = row.status;
    if (status === "running" && row.stale) status = "interrupted";
    return {
      runId: row.id, environmentId: row.environment_id, suiteId: row.suite_id, status,
      startedAt: row.started_at?.replace(" ", "T") + "Z",
      evidence: decode(row.evidence) ?? [],
      reportUrl: config.publicOrigin + "/runs/" + row.id,
    };
  }

  async function getRun(owner: string, runId: string) {
    const row = exists((await query(`SELECT *, started_at < UTC_TIMESTAMP(6) - INTERVAL 30 SECOND AS stale
      FROM pl_runs WHERE owner=? AND id=? AND started_at >= UTC_TIMESTAMP(6) - INTERVAL 30 DAY`,
    [owner, id.parse(runId)]))[0], "Run");
    return report(row);
  }

  async function run(owner: string, input: unknown, preview = false) {
    const spec = runInput.parse(input);
    const fingerprint = createHash("sha256").update(encode(canonical(spec))).digest("hex");
    const getOriginal = async () => {
      const [existing] = await query("SELECT id,fingerprint FROM pl_runs WHERE owner=? AND request_key=? AND started_at >= UTC_TIMESTAMP(6) - INTERVAL 30 DAY", [owner, spec.requestKey]);
      if (!existing) return null;
      if (existing.fingerprint !== fingerprint) throw new ClientError("This request key is already assigned to a different run.", 409);
      return getRun(owner, existing.id);
    };
    const original = await getOriginal();
    if (original) return original;
    const env = await environment(owner, spec.environmentId);
    if (!env.verified) throw new ClientError("Verify this environment in the workbench before running checks.", 403);
    const items = "suiteId" in spec ? checks.parse(decode((await suite(owner, spec.suiteId)).checks)) : spec.checks;
    const prepared = validateChecks(items, env.origin);
    const credential = decrypt(env);
    const runId = randomUUID();
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.query("SELECT id FROM pl_run_slots WHERE id=1 FOR UPDATE");
      await connection.execute("DELETE FROM pl_runs WHERE owner=? AND request_key=? AND started_at < UTC_TIMESTAMP(6) - INTERVAL 30 DAY", [owner, spec.requestKey]);
      const [existing] = await connection.execute<Row[]>("SELECT id,fingerprint FROM pl_runs WHERE owner=? AND request_key=?", [owner, spec.requestKey]);
      if (existing.length) {
        await connection.commit();
        if (existing[0].fingerprint !== fingerprint) throw new ClientError("This request key is already assigned to a different run.", 409);
        return getRun(owner, existing[0].id);
      }
      await connection.execute(`UPDATE pl_runs SET status='interrupted', finished_at=UTC_TIMESTAMP(6)
        WHERE status='running' AND started_at < UTC_TIMESTAMP(6) - INTERVAL 30 SECOND`);
      const [active] = await connection.query<Row[]>("SELECT owner FROM pl_runs WHERE status='running' FOR UPDATE");
      if (active.length >= 2 || active.some((row) => row.owner === owner)) {
        throw new ClientError("Run capacity is busy. Retry with the same request key.", 429);
      }
      await connection.execute(`INSERT INTO pl_runs (id,owner,request_key,fingerprint,environment_id,suite_id,status,started_at)
        VALUES (?,?,?,?,?,?,'running',UTC_TIMESTAMP(6))`,
      [runId, owner, spec.requestKey, fingerprint, spec.environmentId, "suiteId" in spec ? spec.suiteId : null]);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    let result: Awaited<ReturnType<typeof executeChecks>>;
    try {
      result = await executeChecks(prepared, credential, AbortSignal.timeout(25_000), preview);
    } catch {
      result = { status: "error", evidence: [{ outcome: "error", reason: "The run ended unexpectedly." }], bodyPreview: undefined };
    }
    await query(`UPDATE pl_runs SET status=?, evidence=?, finished_at=UTC_TIMESTAMP(6)
      WHERE id=? AND owner=? AND status='running'`, [result.status, encode(result.evidence), runId, owner]);
    return { ...await getRun(owner, runId), ...(preview && result.bodyPreview ? { bodyPreview: result.bodyPreview } : {}) };
  }

  return {
    migrate: async () => { for (const sql of migrations) await pool.query(sql); },
    close: () => pool.end(),
    purge: async () => {
      let result;
      do {
        [result] = await pool.execute<mysql.ResultSetHeader>("DELETE FROM pl_runs WHERE started_at < UTC_TIMESTAMP(6) - INTERVAL 30 DAY LIMIT 500");
      } while (result.affectedRows === 500);
    },
    invite: (subject: string) => query("INSERT IGNORE INTO pl_invites (subject) VALUES (?)", [subject]),
    revoke: (subject: string) => query("DELETE FROM pl_invites WHERE subject=?", [subject]),
    invited: async (subject: string) => !!(await query("SELECT subject FROM pl_invites WHERE subject=?", [subject]))[0],

    async workspace(owner: string, agent = false) {
      const [environments, suites] = await Promise.all([
        query(`SELECT id,name,origin,verified${agent ? "" : ",proof,credential IS NOT NULL AS hasCredential"}
          FROM pl_environments WHERE owner=? ${agent ? "AND verified=TRUE" : ""} ORDER BY name LIMIT 100`, [owner]),
        query(`SELECT id,name,${agent ? "JSON_LENGTH(checks) AS checkCount" : "checks"}
          FROM pl_suites WHERE owner=? ORDER BY name LIMIT 100`, [owner]),
      ]);
      return { environments, suites: agent ? suites : suites.map((row) => ({ ...row, checks: decode(row.checks) })),
        ...(agent ? {} : { runs: (await query(`SELECT *, started_at < UTC_TIMESTAMP(6) - INTERVAL 30 SECOND AS stale FROM pl_runs
        WHERE owner=? AND started_at >= UTC_TIMESTAMP(6) - INTERVAL 30 DAY ORDER BY started_at DESC LIMIT 50`, [owner])).map(report) }) };
    },

    async addEnvironment(owner: string, input: unknown) {
      const spec = environmentInput.parse(input);
      const origin = stagingOrigin(spec.origin);
      if (origin === config.publicOrigin) throw new ClientError("Select your own staging environment.");
      const environmentId = randomUUID();
      const proof = randomBytes(24).toString("hex");
      try {
        await query("INSERT INTO pl_environments (id,owner,name,origin,proof) VALUES (?,?,?,?,?)", [environmentId, owner, spec.name, origin, proof]);
      } catch (error) {
        if (error.code === "ER_DUP_ENTRY") throw new ClientError("This hostname is already in your workspace.", 409);
        throw error;
      }
      return { id: environmentId, origin, proof };
    },

    async verifyEnvironment(owner: string, environmentId: string) {
      const env = await environment(owner, environmentId);
      const resolver = new Resolver({ timeout: 2000, tries: 1 });
      const records = await resolver.resolveTxt("_packetlark." + new URL(env.origin).hostname).catch(() => []);
      if (!records.some((record) => record.join("") === "packetlark=" + env.proof)) {
        throw new ClientError("The matching DNS TXT record is not visible yet.", 409);
      }
      await query("UPDATE pl_environments SET verified=TRUE WHERE owner=? AND id=?", [owner, environmentId]);
      return { verified: true };
    },

    async credential(owner: string, environmentId: string, input: unknown) {
      const env = await environment(owner, environmentId);
      const spec = credentialInput.parse(input);
      if (spec.mode !== "none" && !env.verified) throw new ClientError("Verify the environment before saving a credential.");
      const value = requestCredential(spec.mode, spec.name, spec.value);
      await query("UPDATE pl_environments SET credential=? WHERE owner=? AND id=?", [value ? encrypt(value, env) : null, owner, environmentId]);
      return { hasCredential: !!value };
    },

    async saveSuite(owner: string, input: unknown, suiteId?: string) {
      const spec = suiteInput.parse(input);
      validateChecks(spec.checks, "https://example.invalid");
      if (suiteId) {
        await suite(owner, suiteId);
        await query("UPDATE pl_suites SET name=?,checks=? WHERE owner=? AND id=?", [spec.name, encode(spec.checks), owner, suiteId]);
      } else {
        suiteId = randomUUID();
        await query("INSERT INTO pl_suites (id,owner,name,checks) VALUES (?,?,?,?)", [suiteId, owner, spec.name, encode(spec.checks)]);
      }
      return { id: suiteId };
    },

    async deleteSuite(owner: string, suiteId: string) {
      await query("DELETE FROM pl_suites WHERE owner=? AND id=?", [owner, suiteId]);
      return { deleted: true };
    },

    async deleteEnvironment(owner: string, environmentId: string) {
      await query("DELETE FROM pl_environments WHERE owner=? AND id=?", [owner, environmentId]);
      return { deleted: true };
    },
    getRun, run,
  };
}
