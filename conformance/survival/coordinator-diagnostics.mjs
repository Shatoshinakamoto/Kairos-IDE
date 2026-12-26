// Optional evidence for the kill-matrix's OWN coordinator handles. Never a gate waiver.
import { constants } from "node:fs";
import { lstat, realpath, rename, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { errorMonitor } from "node:events";

export const COORDINATOR_DIAGNOSTIC_LIMITS = Object.freeze({
  filesPerProcess: 32,
  childrenPerRow: 2,
  recordsPerRow: 128,
  readinessKinds: 16,
  readinessExamplesPerKind: 4,
  inputBytesPerRow: 128 * 1024,
  lineBytes: 4096,
  fileBytes: 32 * 1024,
  finalizeMs: 1000,
});

let filesReserved = 0;
let writerUnavailable = false;
const WORD = /^[a-zA-Z0-9_.:-]{1,80}$/;
const OUTPUT_EVENTS = new Set(["startup.step", "startup.failed", "startup.test_hooks_ignored"]);
const defaultIo = { lstat, realpath, rename, writeFile };

function word(value) {
  return typeof value === "string" && WORD.test(value) ? value : undefined;
}

function safeMessage(value) {
  if (typeof value !== "string") return undefined;
  // These are startup errors from an isolated coordinator, never PTY output. Still
  // remove quoted values, long credential-like strings, paths and control bytes.
  return Array.from(value.slice(0, 1024), (character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? " " : character;
  }).join("")
    .replace(/(["'`])(@kairos\/[a-zA-Z0-9_-]+)\1/g, "[package:$2]")
    .replace(/(["'`]).*?\1/g, "[quoted]")
    .replace(/\b(token|authorization|password|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/(?:\/[a-zA-Z0-9_.@%+~:-]+){2,}/g, "[path]")
    // SECURITY: a Windows path carries the user's name just as well, also one with a blank in it (CWE-532).
    .replace(/(?:[a-zA-Z]:)?\\(?:[^\\/:*?"<>|]+\\)*[^\\/:*?"<>|\s]*/g, "[path]")
    .replace(/[a-zA-Z0-9_+/=-]{32,}/g, "[value]").slice(0, 256);
}

/** Disabled unless the caller explicitly supplies a private evidence directory. */
export function createCoordinatorDiagnostics({
  directory = process.env.KAIROS_KM_DIAGNOSTICS_DIR,
  event,
  workload,
  io = defaultIo,
  now = () => performance.now(),
} = {}) {
  if (!directory) return null;
  const limits = COORDINATOR_DIAGNOSTIC_LIMITS;
  const started = now();
  const records = [];
  const errors = new Set();
  const children = [];
  const childClosures = [];
  const readiness = new Map();
  let inputBytes = 0;
  let discardedBytes = 0;
  let omittedRecords = 0;
  let unparsedLines = 0;
  let finished;
  const id = randomUUID();
  const file = join(directory, `coordinator-${id}.json`);
  const pending = `${file}.pending`;
  const reserved = filesReserved < limits.filesPerProcess;
  if (reserved) filesReserved += 1;
  else errors.add("file_count_limit");
  if (!isAbsolute(directory)) errors.add("directory_not_absolute");
  if (writerUnavailable) errors.add("writer_unavailable");

  const record = (phase, fields = {}) => {
    if (records.length >= limits.recordsPerRow) {
      omittedRecords += 1;
      errors.add("record_limit");
      return;
    }
    const row = { phase: word(phase) ?? "invalid_phase", elapsed_ms: Math.max(0, now() - started) };
    for (const key of ["child", "pid", "attempt", "step", "exit", "code_number"]) {
      if (Number.isSafeInteger(fields[key])) row[key] = fields[key];
    }
    for (const key of ["event", "name", "outcome", "state", "code", "stream", "signal"]) {
      const value = word(fields[key]);
      if (value !== undefined) row[key] = value;
    }
    if (typeof fields.ok === "boolean") row.ok = fields.ok;
    const message = safeMessage(fields.message);
    if (message !== undefined) row.message = message;
    records.push(row);
  };

  const attach = (child) => {
    if (children.length >= limits.childrenPerRow) {
      errors.add("child_count_limit");
      return;
    }
    const index = children.length;
    const identity = { child: index, pid: child.pid ?? null, exited: false, stdio_closed: false };
    children.push(identity);
    childClosures.push(new Promise((done) => child.once("close", () => {
      identity.stdio_closed = true;
      done();
    })));
    record("coordinator.spawn_handle", { child: index, pid: child.pid });
    const listeners = [];
    for (const stream of ["stdout", "stderr"]) {
      identity[`${stream}_ended`] = false;
      const decoder = new StringDecoder("utf8");
      let buffered = "";
      let droppingLine = false;
      const line = (text) => {
        if (!text) return;
        try {
          const parsed = JSON.parse(text);
          if (!OUTPUT_EVENTS.has(parsed.event)) return;
          record("coordinator.output", { child: index, pid: child.pid, stream,
            event: parsed.event, step: parsed.step, name: parsed.name,
            outcome: parsed.outcome, state: parsed.state, exit: parsed.exit,
            code: parsed.code, message: parsed.message });
        } catch {
          // Retain no arbitrary text, source lines, terminal content or tokens.
          const error = /^\s*(Error(?: \[([A-Z0-9_]+)\])?|SyntaxError|TypeError|ReferenceError|RangeError|ERR_[A-Z0-9_]+): (.*)$/.exec(text);
          if (error) record("coordinator.output_error", { child: index, pid: child.pid, stream,
            code: error[2] ?? error[1], message: error[3] });
          else {
            unparsedLines = Math.min(Number.MAX_SAFE_INTEGER, unparsedLines + 1);
            errors.add("unparsed_output");
          }
        }
      };
      const consume = (chunk) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = Math.max(0, limits.inputBytesPerRow - inputBytes);
        const kept = bytes.subarray(0, remaining);
        inputBytes += kept.length;
        if (kept.length !== bytes.length) {
          discardedBytes = Math.min(Number.MAX_SAFE_INTEGER, discardedBytes + bytes.length - kept.length);
          errors.add("input_byte_limit");
        }
        // A chunk is sliced before decoding. The buffer never retains a long line.
        const decoded = decoder.write(kept);
        if (decoded.includes("\ufffd")) errors.add("invalid_utf8_or_replacement");
        for (const character of decoded) {
          if (character === "\n") {
            if (!droppingLine) line(buffered);
            buffered = "";
            droppingLine = false;
          } else if (!droppingLine) {
            if (Buffer.byteLength(buffered) + Buffer.byteLength(character) > limits.lineBytes) {
              errors.add("line_byte_limit");
              buffered = "";
              droppingLine = true;
            } else buffered += character;
          }
        }
      };
      child[stream]?.on("data", consume);
      listeners.push(() => child[stream]?.off("data", consume));
      const end = () => {
        identity[`${stream}_ended`] = true;
        const tail = decoder.end();
        if (tail.includes("\ufffd")) errors.add("invalid_utf8_or_replacement");
        if (Buffer.byteLength(buffered) + Buffer.byteLength(tail) > limits.lineBytes) {
          errors.add("line_byte_limit");
          droppingLine = true;
        } else buffered += tail;
        if (!droppingLine) line(buffered);
        buffered = "";
      };
      child[stream]?.once("end", end);
      listeners.push(() => child[stream]?.off("end", end));
    }
    child.once(errorMonitor, (error) => record("coordinator.spawn_error", {
      child: index, pid: child.pid, code: error?.code, message: error?.message,
    }));
    child.once("exit", (code, signal) => {
      identity.exited = true;
      identity.code = code;
      identity.signal = word(signal) ?? null;
      record("coordinator.exit_handle", { child: index, pid: child.pid, exit: code, signal });
    });
    identity.removeListeners = () => listeners.forEach((remove) => remove());
  };

  const readyAttempt = (fields) => {
    const phase = word(fields.phase) ?? "ready.invalid";
    const code = word(fields.code) ?? "none";
    const state = word(fields.state) ?? "none";
    const key = `${fields.pid}:${phase}:${code}:${state}`;
    let aggregate = readiness.get(key);
    if (!aggregate) {
      if (readiness.size >= limits.readinessKinds) {
        errors.add("readiness_kind_limit");
        return;
      }
      aggregate = { pid: fields.pid, phase, code, state, count: 0, last_elapsed_ms: 0 };
      readiness.set(key, aggregate);
    }
    aggregate.count += 1;
    aggregate.last_elapsed_ms = Math.max(0, now() - started);
    // Counts remain complete. Retaining four numeric examples per kind prevents
    // a refused endpoint's 25 ms polling from exhausting the row evidence budget.
    if (aggregate.count <= limits.readinessExamplesPerKind) record(phase, fields);
  };

  const finish = ({ rowResult = "UNKNOWN", cleanupFailed = false } = {}) => {
    if (finished) return finished;
    finished = (async () => {
      if (cleanupFailed) errors.add("cleanup_failed");
      const receipt = { status: "INCOMPLETE", id, file: null, file_sha256: null,
        row_result: word(rowResult) ?? "UNKNOWN", records: records.length,
        input_bytes: inputBytes, discarded_bytes: discardedBytes, omitted_records: omittedRecords,
        unparsed_lines: unparsedLines, errors: [], limits,
        ownership: "tracked coordinator child handles; supervisor birth audit remains authoritative" };
      let timer;
      let expired = false;
      const controller = new AbortController();
      const operation = (async () => {
        if (!reserved || writerUnavailable || !isAbsolute(directory)) return;
        await Promise.all(childClosures);
        if (children.some((child) => !child.exited || !child.stdio_closed)) errors.add("child_exit_unobserved");
        if (children.some((child) => !child.stdout_ended || !child.stderr_ended)) errors.add("child_stdio_end_unobserved");
        const metadata = await io.lstat(directory);
        // Windows has neither an owner number nor modes; there the caller's folder is private by where it lies
        // (the user's own profile). The checks against links hold on every system.
        const foreign = process.platform !== "win32" && (metadata.uid !== process.getuid() || (metadata.mode & 0o777) !== 0o700);
        if (!metadata.isDirectory() || metadata.isSymbolicLink() || foreign || await io.realpath(directory) !== resolve(directory)) {
          errors.add("unsafe_directory");
          return;
        }
        const payload = { version: 1, id, event: word(event), workload: word(workload),
          row_result: receipt.row_result, limits, records,
          children: children.map((child) => ({ child: child.child, pid: child.pid, exited: child.exited,
            stdio_closed: child.stdio_closed, stdout_ended: child.stdout_ended, stderr_ended: child.stderr_ended,
            code: child.code, signal: child.signal })),
          readiness: [...readiness.values()],
          capture: { input_bytes: inputBytes, discarded_bytes: discardedBytes,
            omitted_records: omittedRecords, unparsed_lines: unparsedLines, errors: [...errors] },
          completeness: "Require the returned COMPLETE receipt and this exact file SHA; a file alone never proves completed IO or cleanup." };
        const bytes = Buffer.from(JSON.stringify(payload) + "\n");
        if (bytes.length > limits.fileBytes) {
          errors.add("file_byte_limit");
          return;
        }
        // Windows has no O_NOFOLLOW; O_EXCL alone already refuses a name that exists, also when it is a link.
        await io.writeFile(pending, bytes, { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
          mode: 0o600, signal: controller.signal });
        if (expired) return;
        await io.rename(pending, file);
        if (expired) return;
        receipt.file = file;
        receipt.file_sha256 = createHash("sha256").update(bytes).digest("hex");
      })();
      try {
        await Promise.race([operation, new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("diagnostic finalization deadline"), { code: "EDIAGNOSTICDEADLINE" })), limits.finalizeMs);
        })]);
      } catch (error) {
        errors.add(word(error?.code) ?? "capture_io_failed");
        if (error?.code === "EDIAGNOSTICDEADLINE") {
          expired = true;
          writerUnavailable = true; // No queue of further writes behind uncertain IO.
          controller.abort();
        }
      } finally {
        clearTimeout(timer);
        children.forEach((child) => child.removeListeners());
      }
      receipt.errors = [...errors];
      receipt.records = records.length;
      receipt.input_bytes = inputBytes;
      receipt.discarded_bytes = discardedBytes;
      receipt.omitted_records = omittedRecords;
      receipt.unparsed_lines = unparsedLines;
      receipt.status = receipt.file !== null && errors.size === 0 ? "COMPLETE" : "INCOMPLETE";
      return receipt;
    })();
    return finished;
  };
  return { phase: record, readyAttempt, attach, finish };
}

/** Always attempt evidence finalization, including when the original cleanup throws. */
export async function finalizeCoordinatorDiagnostics(capture, cleanup, row) {
  let cleanupFailed = false;
  try {
    await cleanup();
  } catch (error) {
    cleanupFailed = true;
    throw error;
  } finally {
    if (capture) {
      const receipt = await capture.finish({ rowResult: row?.result, cleanupFailed });
      if (row) {
        row.diagnostic = receipt;
        if (receipt.status !== "COMPLETE" && row.result === "PASS") {
          row.result = "ERROR";
          row.observed = "coordinator diagnostic capture INCOMPLETE";
        }
      }
    }
  }
}
