import { delimiter, dirname } from "node:path";
import { candidateDirs } from "../launch/resolve-binary.js";

// Copilot 1.0.121 JSONL: complete assistant.message events followed by a result with exitCode.
// The installed SDK's session-events schema is the source; never mistake a delta or usage for a reply.
export const COPILOT_TOOL_FREE_ARGS = [
  "--no-auto-update", "--no-custom-instructions", "--disable-builtin-mcps", "--no-ask-user",
  "--excluded-tools", "builtin:*", "mcp:*", "custom:*",
  "--output-format", "json", "--stream", "on", "--sync-session=off",
] as const;

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function copilotText(stdout: string, toolFree = true): string {
  let done = false;
  const messages = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let e: unknown;
    try { e = JSON.parse(line); } catch { throw new Error("Copilot returned malformed JSONL"); }
    if (!object(e) || typeof e["type"] !== "string") throw new Error("Copilot returned an invalid event");
    const d = object(e["data"]) ? e["data"] : {};
    // Forwarded subagent output and provisional fusion phases are never the main reply.
    if (e["agentId"] !== undefined || e["checkpoint"] === true || (object(d["fusion"]) && !d["fusion"]["commitId"])) continue;
    if (e["type"] === "session.error" || e["type"] === "error" || e["type"] === "abort" || d["contentFilterTriggered"] === true || d["finishReason"] === "content_filter") throw new Error("Copilot reported an error or refusal");
    if (toolFree && (e["type"] === "tool.execution_start" || e["type"] === "assistant.tool_call_delta" || (Array.isArray(d["toolRequests"]) && d["toolRequests"].length > 0))) throw new Error("Copilot attempted a tool in a tool-free call");
    if (e["type"] === "assistant.message" && typeof d["content"] === "string") {
      if (done) throw new Error("Copilot emitted a message after its result");
      const key = typeof d["messageId"] === "string" ? d["messageId"] : typeof e["id"] === "string" ? e["id"] : String(messages.size);
      messages.set(key, d["content"]);
    }
    if (e["type"] === "result") {
      if (done || e["exitCode"] !== 0) throw new Error("Copilot stopped without a successful result");
      done = true;
    }
  }
  if (!done) throw new Error("Copilot stopped without a final result");
  const text = [...messages.values()].join("\n").trim();
  if (!text) throw new Error("Copilot returned an empty reply");
  return text;
}

/**
 * Copilot discovers the existing GitHub credential helper through PATH, unlike its binary lookup.
 * SECURITY: `/usr/bin` on Windows would be a folder on the current drive that others may create (CWE-426; KWB-28).
 */
export function copilotEnvironment<T extends Record<string, string | undefined>>(env: T, executable: string): T & { PATH: string } {
  const last = process.platform === "win32" ? [] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  return { ...env, PATH: [...new Set([dirname(executable), ...candidateDirs("copilot", env), ...last])].join(delimiter) };
}

/** Leave room below macOS ARG_MAX for the environment and the other native CLI arguments. */
export const COPILOT_PROMPT_MAX_BYTES = 512 * 1024;
export function copilotPrompt(prompt: string): string {
  if (Buffer.byteLength(prompt, "utf8") > COPILOT_PROMPT_MAX_BYTES) throw new Error(`Copilot request exceeds ${COPILOT_PROMPT_MAX_BYTES} UTF-8 bytes; reduce the supplied context`);
  return prompt;
}
