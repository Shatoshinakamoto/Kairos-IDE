// A scripted kairosd for the CLI's unit tests. The protocol layer is
// kairosd's own KspServer (frames, hello, roles, capabilities, schema checks,
// strict sends) and its LeaseTable (M4 section 6.4 fencing). Only the session
// handlers are scripted: they follow M4 section 7.3's receipt rules and count
// every effect per command_id, and fault knobs drop connections or answer
// errors at chosen points. No PTY host runs, so these tests are fast and are
// never gate evidence on their own; the gate rows run against real kairosd
// in cli-host.test.mjs.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HandlerRegistry, KspFailure, KspServer, LeaseTable } from "@kairos/kairosd";
import { ksp } from "@kairos/ksp";
import { kspAddress, prepareAddresses } from "../../../conformance/lib/system.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (code, message, details) => {
  throw new KspFailure(ksp.kspError(code, message, details));
};
const keyId = (key) => `${key.session_id}/${key.runtime_epoch}`;
const DAY = 24 * 60 * 60 * 1000;

/** UUIDv7 creation time in ms. */
const idTime = (id) => parseInt(id.replaceAll("-", "").slice(0, 12), 16);

/**
 * `context` scripts the Context group (M6 section 7) for the data and context
 * commands: `{ identity: { task_id, project_id, key, agent_id }, reportToken }`.
 * The report token binds a `hook` connection to that identity's runtime, as
 * kairosd's token table does (M4 section 5.2). Placement here is a stand-in:
 * it checks only scope, empty text, and duplicates; the real rules run in
 * packages/context and in kairosd.
 */
export async function startFake(t, { servesReceipts = false, recoveringMs = 0, ageCheck = false, taskSnapshots = null, context = null, providerTasks = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kc-"));
  const support = join(dir, "s");
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  writeFileSync(join(support, "run", "ksp.token"), token, { mode: 0o600 });
  prepareAddresses(support);
  const socket = kspAddress(support);

  const fake = {
    support,
    socket,
    token,
    effects: { spawns: new Map(), terminations: new Map() },
    faults: { dropBeforeEffect: 0, dropAfterEffect: 0, dropReplies: 0, errorsBefore: [], delayMs: 0, windowRefusals: 0 },
    sessions: [],
    receipts: new Map(),
    requests: [],
    taskReads: [],
    inputs: [],
    servesReceipts,
    ready: recoveringMs === 0,
    totalSpawns: () => [...fake.effects.spawns.values()].reduce((a, b) => a + b, 0),
  };
  if (recoveringMs > 0) setTimeout(() => (fake.ready = true), recoveringMs);

  const leases = new LeaseTable();
  const views = new Map(); // keyId -> Map(socket -> view_id)
  const clientSeqs = new Map(); // socket -> Map(keyId -> last input_seq)
  const ring = new Map(); // keyId -> [{ seq, bytes }]
  const locks = new Map();
  let server;

  const findRecord = (key) => fake.sessions.find((r) => r.session_id === key.session_id && r.runtime_epoch === key.runtime_epoch);
  const requireRecord = (body) => {
    const any = fake.sessions.some((r) => r.session_id === body.session_id);
    if (!any) fail("E_SESSION_UNKNOWN", "no such session");
    return findRecord(body) ?? fail("E_STALE_EPOCH", "runtime_epoch does not match the record");
  };
  const view = (r) => ({ session_id: r.session_id, runtime_epoch: r.runtime_epoch, cols: r.cols, rows: r.rows, state: r.state, head_seq: r.head_seq, fidelity: "none", lease_gen: leases.generation(r) ?? null, exit: r.exit, remediation: r.remediation, ...(r.end_cause ? { end_cause: r.end_cause } : {}) });

  const answer = (stored, replayed) => {
    const receipt = { command_id: stored.command_id, type: stored.type, input_hash: stored.hash, committed_at: stored.committed_at, replayed };
    if (stored.response.ok) return fake.servesReceipts ? { ...stored.response.body, receipt } : stored.response.body;
    const error = stored.response.error;
    throw new KspFailure(fake.servesReceipts ? { ...error, details: { ...error.details, receipt } } : error);
  };

  /** M4 section 7.3: replay or conflict first, then the age check, then the effect; one receipt per command. */
  async function mutation(request, type, body, effect) {
    const id = body.command_id;
    const previous = locks.get(id) ?? Promise.resolve();
    let release;
    const mine = new Promise((resolve) => (release = resolve));
    locks.set(id, previous.then(() => mine));
    await previous; // Rule 6: duplicates of one command_id are serialized.
    try {
      fake.requests.push({ type, command_id: id });
      const hash = ksp.inputHash(body);
      const stored = fake.receipts.get(id);
      if (stored) {
        if (stored.type !== type || stored.hash !== hash) fail("E_IDEMPOTENCY_CONFLICT", `command_id ${id} was already used for a different request`, { committed_at: stored.committed_at });
        if (fake.faults.dropReplies > 0) {
          fake.faults.dropReplies -= 1; // The replay's answer is lost too.
          request.socket.destroy();
          return {};
        }
        return answer(stored, true);
      }
      if (ageCheck) {
        if (idTime(id) > Date.now() + DAY) fail("E_INVALID_ARGUMENT", "command_id is more than 24 hours in the future");
        if (Date.now() - idTime(id) > 7 * DAY) fail("E_COMMAND_EXPIRED", "command_id is older than command_id_max_age");
      }
      const injected = fake.faults.errorsBefore.shift();
      if (injected) throw new KspFailure(injected);
      if (fake.faults.dropBeforeEffect > 0) {
        fake.faults.dropBeforeEffect -= 1;
        request.socket.destroy();
        return {};
      }
      if (fake.faults.delayMs > 0) await sleep(fake.faults.delayMs);
      let response;
      try {
        response = { ok: true, body: await effect() };
      } catch (error) {
        if (error instanceof KspFailure && error.error.code === "E_SPAWN_FAILED") response = { ok: false, error: error.error };
        else throw error; // A refusal: no receipt (rule 7).
      }
      const record = { command_id: id, type, hash, response, committed_at: new Date().toISOString() };
      fake.receipts.set(id, record);
      if (fake.faults.dropAfterEffect > 0) {
        fake.faults.dropAfterEffect -= 1;
        request.socket.destroy();
        return {};
      }
      return answer(record, false);
    } finally {
      release();
    }
  }

  const bump = (map, id) => map.set(id, (map.get(id) ?? 0) + 1);

  fake.createBodies = [];
  fake.placementBodies = [];
  /** The placement record the fake answers with (KAI-088); tests set status and reason. */
  fake.placement = { status: "placed", reason: "created-task" };
  const handlers = new HandlerRegistry()
    .register("placement.resolve", (request, body) => {
      fake.placementBodies.push(body);
      return mutation(request, "placement.resolve", body, () => ({ placement: placementRecord(body, fake.placement) }));
    })
    .register("session.create", (request, body) =>
      mutation(request, "session.create", body, () => {
        fake.createBodies.push(body);
        // KAI-124: with providerTasks, a provider launch onto a known task starts a new agent.
        if (body.argv === undefined && providerTasks !== null && providerTasks.some((t) => t.task_id === body.task_id)) {
          return { session_id: randomUUID(), runtime_epoch: 1, agent_id: "01a1f5b2-c013-768e-b0ba-f7a46c27e6aa", created: true, ...(fake.createWarnings ? { warnings: fake.createWarnings } : {}) };
        }
        if (body.argv === undefined) fail("E_WORKSPACE_UNAVAILABLE", "the fake places nothing", { placement_status: "project-inbox" });
        bump(fake.effects.spawns, body.command_id);
        if (body.argv[0] === "/nonexistent") fail("E_SPAWN_FAILED", "exec failed: no such file", { remediation: "check argv" });
        const record = { session_id: randomUUID(), runtime_epoch: 1, cols: body.cols, rows: body.rows, state: "running", head_seq: null, exit: null, remediation: null, task_id: body.task_id, env: body.env, resume_argv: body.resume_argv };
        fake.sessions.push(record);
        return { session_id: record.session_id, runtime_epoch: 1, created: true };
      }),
    )
    .register("session.resume", (request, body) =>
      mutation(request, "session.resume", body, () => {
        const latest = fake.sessions.filter((s) => s.session_id === body.session_id).sort((a, b) => b.runtime_epoch - a.runtime_epoch)[0];
        if (!latest?.resume_argv?.length || !["exited", "failed", "orphaned"].includes(latest.state)) fail("E_RESUME_NOT_AVAILABLE", "no ended runtime with recorded resume arguments");
        bump(fake.effects.spawns, body.command_id);
        const record = { ...latest, runtime_epoch: latest.runtime_epoch + 1, state: "running", exit: null };
        fake.sessions.push(record);
        return { session_id: record.session_id, runtime_epoch: record.runtime_epoch, created: true };
      }),
    )
    .register("session.terminate", (request, body) =>
      mutation(request, "session.terminate", body, () => {
        const record = requireRecord(body);
        bump(fake.effects.terminations, body.command_id);
        if (record.state === "running") record.state = "terminating";
        return { state: record.state };
      }),
    )
    .register("session.list", (_request, body) => {
      const order = (r) => `${r.session_id}/${String(r.runtime_epoch).padStart(10, "0")}`;
      const after = body.cursor ? Buffer.from(body.cursor, "base64url").toString() : null;
      const limit = body.limit ?? 500;
      const rows = fake.sessions
        .filter((r) => (body.task_id ? r.task_id === body.task_id : true))
        .filter((r) => (body.states?.length ? body.states.includes(r.state) : true))
        .filter((r) => after === null || order(r) > after)
        .sort((a, b) => (order(a) < order(b) ? -1 : 1));
      const page = rows.slice(0, limit);
      return { sessions: page.map(view), next_cursor: rows.length > limit ? Buffer.from(order(page.at(-1))).toString("base64url") : null };
    })
    .register(
      "session.attach",
      (request, body) => {
        const record = requireRecord(body);
        const id = keyId(record);
        const set = views.get(id) ?? new Map();
        set.set(request.socket, body.view_id);
        views.set(id, set);
        const after = body.after_seq ?? 0;
        setImmediate(() => {
          const connection = server.of(request.socket);
          for (const chunk of ring.get(id) ?? []) if (chunk.seq > after) connection?.sendBinary(output(record, chunk.seq, chunk.bytes));
        });
        return { mode: "tail", snapshot: null, first_seq: after + 1, dims: { cols: record.cols, rows: record.rows }, lease_gen: leases.generation(record) ?? null, state: record.state };
      },
      { serial: true },
    )
    .register(
      "lease.acquire",
      (request, body) => {
        const record = requireRecord(body);
        if (record.state !== "running") fail("E_SESSION_EXITED", `session is ${record.state}`);
        const got = leases.acquire(record, request.socket, body.view_id, body.takeover === true, 1);
        if (!got.ok) fail("E_LEASE_HELD", "another view holds the lease; send takeover: true to take it");
        return { lease_gen: got.lease_gen };
      },
      { serial: true },
    )
    .register(
      "terminal.resize",
      (request, body) => {
        const record = requireRecord(body);
        if (leases.check(record, request.socket, body.lease_gen)) fail("E_LEASE_FENCED", "lease generation is stale");
        record.cols = body.cols;
        record.rows = body.rows;
        return { seq: record.head_seq ?? 0 };
      },
      { serial: true },
    );

  if (providerTasks !== null) {
    fake.promptRecords = [];
    handlers
      .register("task.list", () => ({ tasks: providerTasks.map((t) => ({ project_id: "01a1f5b2-c013-768e-b0ba-f7a46c27e600", title: "fake", status: "backlog", order_key: "a", revision: 1, ...t })), next_cursor: null }))
      .register("prompt.record", (request, body) => {
        fake.promptRecords.push({ role: request.role, body });
        return { task_id: body.task_id, agent_id: body.agent_id, naming: true, replayed: false };
      });
  }

  if (taskSnapshots !== null) {
    handlers.register("task.get", (_request, body) => {
      fake.taskReads.push(body.task_id);
      const snapshot = taskSnapshots.get(body.task_id);
      if (snapshot === undefined) fail("E_NOT_FOUND", "no task snapshot");
      return snapshot;
    });
  }

  if (context !== null) {
    fake.facts = new Map(); // "<scope>/<target>" -> lines
    fake.contextRequests = [];
    const pathOf = (scope, target) => (scope === "user" ? "user/data.md" : `${scope === "project" ? "projects" : "tasks"}/${target}/data.md`);
    const known = (scope, target) => (scope === "user" ? target === "user" : scope === "project" ? target === context.identity.project_id : target === context.identity.key);
    handlers
      .register("task.list", (request) => {
        fake.contextRequests.push({ type: "task.list", role: request.role });
        const { task_id, project_id, key } = context.identity;
        return { tasks: [{ task_id, project_id, key, title: "fake", status: "backlog", order_key: "a", revision: 1 }], next_cursor: null };
      })
      .register("data.place", (request, body) => {
        fake.contextRequests.push({ type: "data.place", role: request.role, body });
        return mutation(request, "data.place", body, async () => {
          const base = { receipt_id: `fake:${body.command_id}`, item_id: body.command_id, placer_id: "fake", reason: null, file_bytes: null, limit_bytes: null, placed_at: null };
          const text = body.text.trim();
          if (!["user", "project", "task"].includes(body.scope)) return { ...base, stage: "validate", outcome: "rejected", code: "R_UNKNOWN_SCOPE", reason: `unknown scope ${body.scope}`, scope: null, target_id: null, path: null, added: false };
          const where = { scope: body.scope, target_id: body.target_id };
          if (!known(body.scope, body.target_id)) return { ...base, ...where, stage: "validate", outcome: "rejected", code: "R_UNKNOWN_TARGET", reason: "no such target", path: null, added: false };
          const path = pathOf(body.scope, body.target_id);
          if (text === "") return { ...base, ...where, stage: "validate", outcome: "rejected", code: "R_EMPTY", reason: "the fact is empty", path, added: false };
          // A stand-in for the secret scanner (rule 6): like kairosd's, the reason names the rule, never the text.
          if (/canary-[0-9a-f]{16}/.test(text)) return { ...base, ...where, stage: "validate", outcome: "rejected", code: "R_SECRET", reason: "Secret scanner matched: fake-canary.", path, added: false };
          const lines = fake.facts.get(`${body.scope}/${body.target_id}`) ?? [];
          const line = `- ${text}`;
          const bytes = () => Buffer.byteLength(lines.map((l) => `${l}\n`).join(""));
          if (lines.includes(line)) return { ...base, ...where, stage: "validate", outcome: "duplicate", code: "R_DUPLICATE", path, added: false, file_bytes: bytes(), limit_bytes: 2000 };
          lines.push(line);
          fake.facts.set(`${body.scope}/${body.target_id}`, lines);
          return { ...base, ...where, stage: "project", outcome: "placed", code: null, path, added: true, file_bytes: bytes(), limit_bytes: 2000, placed_at: new Date().toISOString() };
        });
      })
      .register("data.ensure", (request, body) => {
        fake.contextRequests.push({ type: "data.ensure", role: request.role, body });
        return mutation(request, "data.ensure", body, async () => {
          const wanted = [["user", "user"], ["project", context.identity.project_id]];
          const created = [];
          const existing = [];
          for (const [scope, target] of wanted) {
            const key = `${scope}/${target}`;
            (fake.facts.has(key) ? existing : created).push(pathOf(scope, target));
            if (!fake.facts.has(key)) fake.facts.set(key, []);
          }
          return { created, existing };
        });
      })
      .register("context.read", (request, body) => {
        fake.contextRequests.push({ type: "context.read", role: request.role, body });
        if (!["user", "project", "task"].includes(body.scope)) fail("E_UNKNOWN_SCOPE", `unknown scope ${body.scope}`);
        if (!known(body.scope, body.target_id)) fail("E_UNKNOWN_TARGET", `no ${body.scope} ${body.target_id}`);
        const lines = fake.facts.get(`${body.scope}/${body.target_id}`) ?? [];
        const text = lines.map((l) => `${l}\n`).join("");
        return { path: pathOf(body.scope, body.target_id), lines, sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text), limit_bytes: 2000 };
      });
  }

  function output(record, seq, bytes) {
    return KspServer.binary({ binType: ksp.BIN.output, flags: 0, sessionId: record.session_id, runtimeEpoch: record.runtime_epoch, position: seq, leaseGen: 0, payload: Buffer.from(bytes) });
  }

  /** Appends output to a session and sends it to every attached view. */
  fake.emit = (key, bytes) => {
    const record = findRecord(key);
    const id = keyId(record);
    const seq = (record.head_seq ?? 0) + 1;
    record.head_seq = seq;
    const chunks = ring.get(id) ?? [];
    chunks.push({ seq, bytes: Buffer.from(bytes) });
    ring.set(id, chunks);
    for (const socket of views.get(id)?.keys() ?? []) server.of(socket)?.sendBinary(output(record, seq, bytes));
  };

  fake.event = (key, type, body) => {
    for (const socket of views.get(keyId(key))?.keys() ?? []) server.of(socket)?.sendEvent(type, { ...key, ...body });
  };

  fake.exit = (key, exit) => {
    const record = findRecord(key);
    record.state = "exited";
    record.exit = { reason: "exited", exit_code: 0, signal: null, output_complete: true, tree_clean: true, survivors: [], final_seq: record.head_seq ?? 0, ...exit };
    fake.event(key, "terminal.exit", { seq: record.head_seq ?? 0, exit: record.exit });
  };

  /** Adds a session directly, as if another client created it. */
  fake.seed = (extra = {}) => {
    const record = { session_id: randomUUID(), runtime_epoch: 1, cols: 80, rows: 24, state: "running", head_seq: null, exit: null, remediation: null, task_id: "seeded", ...extra };
    fake.sessions.push(record);
    return { session_id: record.session_id, runtime_epoch: record.runtime_epoch };
  };

  server = new KspServer({
    registry: ksp.kspRegistry(),
    handlers,
    kspToken: token,
    daemonEpoch: 1,
    daemonState: () => (fake.ready ? "ready" : "recovering"),
    hostLink: () => "attached",
    runtimeToken: (hash) =>
      context?.reportToken !== undefined && hash === createHash("sha256").update(context.reportToken, "utf8").digest("hex")
        ? { kind: "report", task_id: context.identity.task_id, agent_id: context.identity.agent_id, session_id: context.identity.session_id, runtime_epoch: 1 }
        : null,
    onInput: (connection, frame) => {
      const key = { session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch };
      const seqs = clientSeqs.get(connection.socket) ?? new Map();
      clientSeqs.set(connection.socket, seqs);
      const last = seqs.get(keyId(key)) ?? 0;
      const ack = (through, error) => connection.sendEvent("terminal.input_ack", error ? { ...key, through_input_seq: through, error } : { ...key, through_input_seq: through });
      if (frame.position <= last) return ack(last); // Duplicate: discard and acknowledge.
      const fenced = leases.check(key, connection.socket, frame.leaseGen);
      if (fenced) return ack(last, fenced);
      if (fake.faults.windowRefusals > 0) {
        fake.faults.windowRefusals -= 1;
        return ack(last, "E_INPUT_WINDOW");
      }
      seqs.set(keyId(key), frame.position);
      fake.inputs.push({ connection: connection.id, seq: frame.position, bytes: Buffer.from(frame.payload) });
      ack(frame.position);
    },
    onEvent: () => {},
    onClose: (connection) => {
      leases.releaseConnection(connection.socket);
      for (const set of views.values()) set.delete(connection.socket);
    },
    trace: () => {},
    strictSends: true,
  });
  const listener = createServer((s) => server.accept(s));
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(socket, resolve);
  });
  fake.server = server;
  fake.close = async () => {
    for (const c of server.connections) c.socket.destroy();
    await new Promise((resolve) => listener.close(() => resolve()));
  };
  t.after(async () => {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return fake;
}

/** Runs the CLI in-process and captures its output. */
/** A schema-valid PlacementRecord for the fake's placement.resolve. */
export function placementRecord(body, over = {}) {
  const id = "01a1f5b2-c013-768e-b0ba-f7a46c27e644";
  return {
    schema_version: 1, placement_id: body.command_id, generated_at: new Date().toISOString(), status: "placed", reason: "created-task",
    message: "A new task was created from the prompt.", remediation: null, cwd: body.cwd, project_id: id, project_name: "Fake", task_prefix: "FAK",
    project_inbox: false, candidates: [], task_id: "01a1f5b2-c013-768e-b0ba-f7a46c27e645", task_key: "FAK-001", task_title: "fake", task_created: true,
    agent_id: null, provider_session_id: body.provider_session_id ?? null, repository_id: "01a1f5b2-c013-768e-b0ba-f7a46c27e646", repository_path: body.cwd,
    repository_remote: null, workspace_id: null, workspace_path: null, branch: null, user_data_path: "/fake/user/data.md",
    project_data_path: `/fake/projects/${id}/data.md`, task_data_path: "/fake/tasks/FAK-001/data.md", record_path: `/fake/placements/${body.command_id}.json`,
    prompt_hint: null, ...over,
  };
}

export async function cli(run, argv, { env = {}, stdin, stdout, sleep: sleeper } = {}) {
  let out = "";
  let err = "";
  const code = await run(argv, {
    io: { out: (text) => (out += text), err: (text) => (err += text) },
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    ...(stdin ? { stdin } : {}),
    ...(stdout ? { stdout } : {}),
    sleep: sleeper ?? (() => Promise.resolve()),
  });
  return { code, out, err, json: () => JSON.parse(out) };
}
