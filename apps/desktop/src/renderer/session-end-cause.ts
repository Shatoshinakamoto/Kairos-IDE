// KAI-156 lane E: when kairosd ended an agent's session itself because the agent sat idle (a launch
// with `--exit-when-idle N` or `--exit-when-done`, provider_options.idle_exit_minutes, or KAI-166's
// Settings › Suspend idle agents), the agent pane says so. The fact is SessionView.end_cause, read from
// session.list for the pane's runtime.
// KAI-220 adds a pause: by the user (the Pause button) or by Kairos (a drain, `kairos session
// pause-all`). Both wait for Play: in this fork a restart resumes nothing on its own unless the user
// switched that on (KWB-18). AgentView carries the same end_cause, so rows need no session.list.
import type { AgentView } from "@kairos/ksp/ksp";
import { formatAge } from "@kairos/domain/format-status";
import { idleDurationText } from "./api/core-agents.js";

export type PausedCause = { reason: "paused"; by: "user" | "kairos"; paused_at: string };
export type SessionEndCause = { reason: "idle_exit"; idle_minutes: number; idle_since: string } | PausedCause;

/**
 * Whether the agent's session still runs: it has a runtime, and its status does not say that same
 * generation ended. Just after Play the status can still describe the earlier generation.
 */
export function sessionRuns(agent: AgentView): boolean {
  if (agent.runtime === null) return false;
  const status = agent.status ?? null;
  const of = agent.status_runtime ?? null;
  if (status === null || (of !== null && (of.session_id !== agent.runtime.session_id || of.runtime_epoch !== agent.runtime.runtime_epoch))) return true;
  return status.ended === null && status.state !== "sleeping";
}

/** An ended agent's pause, or null. A live session is never paused, whatever its record says. */
export function pausedCause(agent: AgentView): PausedCause | null {
  const cause = agent.end_cause;
  return cause?.reason !== "paused" || sessionRuns(agent) ? null : cause;
}

/** A paused agent's status line: "paused · 5 min", or "paused by Kairos · 2 min" for a drain. */
export function pausedText(cause: PausedCause, now: number): string {
  const at = Date.parse(cause.paused_at);
  return `${cause.by === "user" ? "paused" : "paused by Kairos"}${Number.isNaN(at) ? "" : ` · ${formatAge(Math.max(0, now - at))}`}`;
}

/** The pane's line for an end cause, or null when kairosd did not end the session itself. */
export function endCauseText(cause: unknown): string | null {
  const c = cause as { reason?: unknown; by?: unknown; idle_minutes?: unknown } | null | undefined;
  if (c?.reason === "paused") return c.by === "kairos" ? "Paused by Kairos; press Play to continue" : "Paused; press Play to continue";
  if (c?.reason !== "idle_exit") return null;
  if (c.idle_minutes === 0) return "Ended by Kairos when its turn ended (exit when done)";
  return typeof c.idle_minutes === "number" ? `Suspended by Kairos after ${idleDurationText(c.idle_minutes)} idle` : "Suspended by Kairos while idle";
}

type Call = (type: string, body: object) => Promise<Record<string, unknown>>;

/** The runtime's end cause from session.list (a task's sessions, a few pages at most), or null. */
export async function loadEndCause(call: Call, taskId: string, runtime: { session_id: string; runtime_epoch: number }): Promise<SessionEndCause | null> {
  let cursor: string | null = null;
  for (let page = 0; page < 5; page += 1) {
    const body = await call("session.list", { task_id: taskId, ...(cursor === null ? {} : { cursor }) });
    const sessions = (body["sessions"] ?? []) as Record<string, unknown>[];
    const found = sessions.find((s) => s["session_id"] === runtime.session_id && s["runtime_epoch"] === runtime.runtime_epoch);
    if (found !== undefined) return endCauseText(found["end_cause"]) === null ? null : (found["end_cause"] as SessionEndCause);
    cursor = (body["next_cursor"] as string | null | undefined) ?? null;
    if (cursor === null) return null;
  }
  return null;
}
