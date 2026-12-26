// KAI-118: the M20 iMessage channel, macOS only, through the Messages script bridge. The handle
// and the text travel as osascript arguments (argv), never spliced into the script, so no agent
// text can change what the script does. The first send asks macOS for permission to control
// Messages; until the user allows it, sends fail with that message and the receipt says failed.
import { execFile } from "node:child_process";
import type { NotifySettings } from "@kairos/domain/notifications";
import { offReason } from "@kairos/domain/platform-features";
import type { ChannelSender, OutboundMessage } from "./dispatcher.js";

export const OSASCRIPT = "/usr/bin/osascript";
export const IMESSAGE_TIMEOUT_MS = 20_000;
/** iMessage bodies stay short; the phone shows the rest in Kairos. */
export const IMESSAGE_MAX_CHARS = 600;

export const IMESSAGE_SCRIPT = [
  "on run argv",
  "  set theHandle to item 1 of argv",
  "  set theText to item 2 of argv",
  '  tell application "Messages"',
  "    set theService to 1st account whose service type = iMessage",
  "    send theText to participant theHandle of theService",
  "  end tell",
  "end run",
].join("\n");

export type ScriptRunner = (file: string, args: readonly string[], timeoutMs: number) => Promise<void>;

const runScript: ScriptRunner = (file, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(file, [...args], { timeout: timeoutMs }, (error, _stdout, stderr) => {
    if (error === null) { resolve(); return; }
    const said = String(stderr).trim().split("\n").at(-1)?.slice(0, 200) ?? "";
    reject(new Error(`Messages did not send${said === "" ? "" : `: ${said}`}`));
  });
});

/** The osascript arguments for one message: the script, then the handle and text as argv. */
export function imessageArgs(handle: string, text: string): string[] {
  const body = [...text].length > IMESSAGE_MAX_CHARS ? `${[...text].slice(0, IMESSAGE_MAX_CHARS - 1).join("")}…` : text;
  return ["-e", IMESSAGE_SCRIPT, handle, body];
}

export function imessageSender(run: ScriptRunner = runScript, platform: NodeJS.Platform = process.platform): ChannelSender {
  return {
    async send(settings: NotifySettings, message: OutboundMessage): Promise<void> {
      const handle = settings["notify.imessage.to"];
      if (handle === null) throw new Error("iMessage is not configured");
      if (platform !== "darwin") throw new Error(offReason("imessage", platform) ?? "iMessage needs macOS");
      await run(OSASCRIPT, imessageArgs(handle, message.text), IMESSAGE_TIMEOUT_MS);
    },
  };
}
