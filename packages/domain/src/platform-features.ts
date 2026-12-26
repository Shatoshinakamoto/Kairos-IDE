// What this fork switches off on Windows, in one table (KWB-18, docs/fork/features/windows-switched-off.md).
//
// Purpose: some parts of Kairos need macOS and would fail, or be unsafe, on Windows. Each one has a row
//   here with one sentence for people. kairosd refuses a switched-off feature with that sentence, which is
//   the real control, because the command line and agents reach kairosd without the window. The window
//   hides the feature, or shows the same sentence.
// Inputs: the operating system of the computer the services run on: process.platform in kairosd, hello's
//   `host_os` in the window, the phone and the CLI. Never the system of a browser that only shows the page.
// Outputs: constant text. No I/O, so it runs in Node and in the web view.
// Trust boundary: none here. The callers that refuse are services/kairosd/src/platform-gate.ts and the
//   services it names.
// Security: SECURITY: switched off means refused by the services, not only hidden (CWE-602, NIST CM-7).
// Dependencies: host.ts, for the operating system's name.
import { hostOs, remoteHostOs, type HostOs } from "./host.js";

/** One part of Kairos that can be off on a system. */
export type PlatformFeature =
  | "vault"
  | "latex"
  | "openrouter"
  | "schedule_commands"
  | "email_password"
  | "imessage"
  | "keep_awake"
  | "restart_hold"
  | "canvas"
  | "html_preview"
  | "orchestrator_chat"
  | "remote_access"
  | "sync"
  | "nodes"
  | "liquid_glass"
  | "worktree_trash";

/** A switched-off feature: its name, and one sentence that says what is off and why. */
export type FeatureOff = { readonly title: string; readonly reason: string };

const WINDOWS: Readonly<Record<PlatformFeature, FeatureOff>> = Object.freeze({
  vault: {
    title: "Vault",
    reason: "The Vault is switched off on Windows, because its key would be a plain file next to the locked data.",
  },
  latex: {
    title: "LaTeX documents as PDF",
    reason: "LaTeX documents are not turned into PDF on Windows, because nothing there limits what the LaTeX program can do.",
  },
  openrouter: {
    title: "OpenRouter (Ori) agents",
    reason: "OpenRouter (Ori) agents are switched off on Windows, because Kairos cannot talk to the Ori program there.",
  },
  schedule_commands: {
    title: "Scheduled shell commands",
    reason: "Scheduled shell commands are not available on Windows. Schedule an agent instead.",
  },
  email_password: {
    title: "Email with a password",
    reason: "Email that needs a password is not available on Windows, because Kairos has no safe place for the password there. A mail server that needs no sign-in works.",
  },
  imessage: {
    title: "iMessage",
    reason: "Notices through iMessage work only on a Mac.",
  },
  keep_awake: {
    title: "Keep the computer awake",
    reason: "Kairos cannot keep a Windows PC awake. Its power settings decide when it sleeps.",
  },
  restart_hold: {
    title: "Closing agents before a restart",
    reason: "Windows ends running agents at once when it restarts, shuts down or signs you out. Kairos cannot close them first.",
  },
  canvas: {
    title: "Prototype canvas",
    reason: "The prototype canvas is switched off on Windows, because its preview would stay blank.",
  },
  html_preview: {
    title: "Running HTML pages",
    reason: "On Windows an HTML file is shown without its scripts, and the Design view is off, because a running page would stay blank.",
  },
  orchestrator_chat: {
    title: "Orchestrator chat",
    reason: "The Orchestrator chat is switched off on Windows until it can run only a fixed list of commands.",
  },
  remote_access: {
    title: "Phone access",
    reason: "Access from a phone through Tailscale is not available on Windows yet.",
  },
  sync: {
    title: "Sync between computers",
    reason: "Sync between computers is not available on Windows, because Kairos has no safe place for its key there.",
  },
  nodes: {
    title: "Cluster nodes and screen sharing",
    reason: "Cluster nodes and screen sharing are not available on Windows yet.",
  },
  liquid_glass: {
    title: "Liquid Glass window",
    reason: "The Liquid Glass window works only on a Mac.",
  },
  worktree_trash: {
    title: "Finished worktrees in the Trash",
    reason: "On Windows a finished worktree is deleted at once and does not go to the Recycle Bin. Files that Git ignores, such as .env, are lost.",
  },
});

/** Every feature the table knows, in the order of the documentation page. */
export const PLATFORM_FEATURES = Object.freeze(Object.keys(WINDOWS)) as readonly PlatformFeature[];

/**
 * The row of `feature` when it is off on `platform`, or null when it is on.
 *
 * @param feature the part of Kairos to look up
 * @param platform the system the services run on: process.platform, hello's `host_os`, or a HostOs
 * @returns the title and the sentence to refuse with or to show, or null
 */
export function featureOff(feature: PlatformFeature, platform: string): FeatureOff | null {
  // macOS and Linux behave as in the original program, so only Windows has rows.
  // Object.hasOwn: a name that is not in the table must read as "no row", not as an inherited property.
  return hostOs(platform) === "windows" && Object.hasOwn(WINDOWS, feature) ? WINDOWS[feature] : null;
}

/** Why `feature` is off on `platform`, as one sentence, or null when it is on. */
export const offReason = (feature: PlatformFeature, platform: string): string | null => featureOff(feature, platform)?.reason ?? null;

/**
 * Why `feature` is off on the computer the services run on, or null. For the window, the phone and the
 * remote page: ask it while drawing, not once at the start, because hello brings the system's name.
 */
export const offHere = (feature: PlatformFeature): string | null => offReason(feature, remoteHostOs());

/** Every feature that is off on `platform`, in the table's order. Empty on macOS and Linux. */
export function featuresOff(platform: HostOs | (string & {})): (FeatureOff & { feature: PlatformFeature })[] {
  return PLATFORM_FEATURES.flatMap((feature) => {
    const off = featureOff(feature, platform);
    return off === null ? [] : [{ feature, ...off }];
  });
}

/**
 * What an assistant that explains and drives Kairos must know about `platform`: the rows of the table, or
 * "" where nothing is off. Its general instructions are written for a system where everything works, so
 * the note says that it comes first.
 */
export function switchedOffNote(platform: string): string {
  const off = featuresOff(platform);
  return off.length === 0 ? "" : "Switched off on this system, whatever the instructions above say. kairosd refuses these; tell the user the reason, and do not work around it:\n"
    + off.map((row) => `- ${row.title}: ${row.reason}`).join("\n");
}

/** The provider whose agents the "openrouter" row switches off. */
export const OPENROUTER_PROVIDER = "openrouter";

/** Why agents of `provider` cannot run on `platform`, or null. */
export const providerOffReason = (provider: unknown, platform: string): string | null =>
  provider === OPENROUTER_PROVIDER ? offReason("openrouter", platform) : null;
