// The task's prompts.md (KAI-103, the maintainer's request): a plain Markdown list of the user's prompts,
// numbered per agent, next to the task's plan.md and data.md in `<support>/tasks/<KEY>/`. One
// `## <agent label> (`<agent_id>`)` section per agent; a prompt typed with no agent (New Task
// without a launch) goes under `## Task (no agent)`. Continuation lines are indented three spaces,
// so a prompt's own text can never start a heading or a new numbered item. Written only while
// `capture.store_user_prompts` is on. Not a context file: the M6 index ignores it (layout.ts).
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { replaceFile } from "@kairos/domain";

export const PROMPTS_FILE = "prompts.md";
const HEADER = "# User prompts\n\nEach agent's prompts in the order the user sent them.\n";
const NO_AGENT = "Task (no agent)";

export interface PromptEntry {
  /** The task's key, which names its context folder. */
  taskKey: string;
  agentId: string | null;
  /** The agent's title when it has one, else its provider. */
  agentLabel: string | null;
  text: string;
}

const sectionTag = (agentId: string | null) => (agentId === null ? NO_AGENT : `(\`${agentId}\`)`);

/** One numbered item: the number, then every line of the prompt, continuation lines indented. */
export function promptItem(n: number, text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
  return [`${n}. ${lines[0] ?? ""}`, ...lines.slice(1).map((line) => (line.trim() === "" ? "" : `   ${line}`))].join("\n");
}

/** The file's text with one prompt appended to its agent's section. Pure, for tests. */
export function appendPrompt(existing: string | null, entry: PromptEntry): string {
  const text = existing === null || existing.trim() === "" ? HEADER : existing.endsWith("\n") ? existing : `${existing}\n`;
  const lines = text.split("\n");
  const tag = sectionTag(entry.agentId);
  const start = lines.findIndex((line) => line.startsWith("## ") && line.includes(tag));
  if (start === -1) {
    const heading = entry.agentId === null ? `## ${NO_AGENT}` : `## ${(entry.agentLabel ?? "Agent").replace(/\s+/g, " ").trim()} ${tag}`;
    return `${text.replace(/\n+$/, "\n")}\n${heading}\n\n${promptItem(1, entry.text)}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (lines[i]!.startsWith("## ")) { end = i; break; }
  const count = lines.slice(start + 1, end).filter((line) => /^\d+\. /.test(line)).length;
  // Trim the section's trailing blank lines, add the item, and keep one blank line before the next section.
  let last = end;
  while (last > start + 1 && lines[last - 1]!.trim() === "") last--;
  const before = lines.slice(0, last);
  const after = lines.slice(end);
  const item = promptItem(count + 1, entry.text).split("\n");
  const joined = [...before, "", ...item, ...(after.length > 0 ? ["", ...after] : [""])];
  return joined.join("\n");
}

/** Appends prompts to `<support>/tasks/<KEY>/prompts.md`, one write at a time per file, atomically. */
export class PromptLog {
  readonly #support: string;
  readonly #chains = new Map<string, Promise<void>>();

  constructor(support: string) {
    this.#support = support;
  }

  pathFor(taskKey: string): string {
    return join(this.#support, "tasks", taskKey, PROMPTS_FILE);
  }

  append(entry: PromptEntry): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(entry.taskKey)) return Promise.reject(new Error("unsafe task key"));
    const path = this.pathFor(entry.taskKey);
    const previous = this.#chains.get(path) ?? Promise.resolve();
    const next = previous.then(async () => {
      let existing: string | null = null;
      try {
        existing = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, appendPrompt(existing, entry), { mode: 0o600, flag: "wx" });
        await replaceFile(temp, path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    });
    const settled = next.catch(() => undefined);
    this.#chains.set(path, settled);
    void settled.then(() => { if (this.#chains.get(path) === settled) this.#chains.delete(path); });
    return next;
  }

  /** Resolves when every write started so far has finished. */
  async settled(): Promise<void> {
    while (this.#chains.size > 0) await Promise.all([...this.#chains.values()]);
  }
}
