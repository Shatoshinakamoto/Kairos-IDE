// The services' refusal of what this fork switches off on Windows (KWB-18).
//
// Purpose: one place, in front of every KSP handler, that answers a request for a switched-off feature
//   with the table's sentence. The table is @kairos/domain/platform-features; what each row covers for
//   people is in docs/fork/features/windows-switched-off.md.
// Inputs: the handler registry once every handler is in it, the platform kairosd runs on, and request
//   bodies. A body is untrusted: a wrong shape is passed on, and the handler behind refuses it.
// Outputs: an `E_REFUSED` answer with details { reason: "switched_off", feature, platform }, and one trace
//   line with the message type and the feature's name (never the body, which may hold a secret).
// Trust boundary: every client's requests: the window, the command line, agents, paired devices, and
//   kairosd's own callers that look a handler up in the registry.
// Security: SECURITY: the window only hides a feature. This is the control, because the command line and
//   agents do not go through the window (CWE-602, NIST SP 800-53 CM-7). It installs nothing on macOS and
//   Linux. What starts without a request (services, schedules, resumes) checks the table itself.
// Dependencies: @kairos/domain for the table, @kairos/ksp for the error's shape.
import { featureOff, OPENROUTER_PROVIDER, type PlatformFeature } from "@kairos/domain/platform-features";
import { hostOs } from "@kairos/domain/host";
import { kspError, type KspErr } from "@kairos/ksp/ksp";
import { KspFailure, type HandlerRegistry } from "./ksp/handlers.js";

/** Message types that belong whole to one feature. A type ending in "." covers every type below it. */
const TYPES: readonly (readonly [type: string, feature: PlatformFeature])[] = [
  ["vault.", "vault"],
  ["file.compile_latex", "latex"],
  ["canvas.", "canvas"],
  ["remote.", "remote_access"],
  ["device.", "remote_access"],
  ["settings.device.", "remote_access"],
  ["sync.", "sync"],
  ["peer.", "sync"],
  ["owner.", "sync"],
  ["node.", "nodes"],
];

const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** An agent's launch options, wherever a request carries them: OpenRouter agents, and work on a cluster node. */
function launchFeature(launch: Record<string, unknown>): PlatformFeature | null {
  if (launch["provider"] === OPENROUTER_PROVIDER) return "openrouter";
  const node = object(launch["provider_options"])["node"];
  return node === undefined || node === null ? null : "nodes";
}

/** A settings change that would switch something on. Clearing or switching off is always allowed. */
function settingsFeature(changes: Record<string, unknown>): PlatformFeature | null {
  for (const [key, value] of Object.entries(changes)) {
    const off = value === null || value === false || value === "";
    if (off) continue;
    if (key === "notify.imessage.to" || /^notify\..+\.imessage$/.test(key)) return "imessage";
    if (key === "notify.email.user") return "email_password";
    if (key === "qchat.orchestrator.watch") return "orchestrator_chat";
  }
  return null;
}

/** Message types where the body decides. */
const BODIES: Readonly<Record<string, (body: Record<string, unknown>) => PlatformFeature | null>> = {
  "session.create": launchFeature,
  "schedule.add": (body) => launchFeature(object(body["schedule"])),
  "capacity.get": (body) => (body["node"] === undefined || body["node"] === null ? null : "nodes"),
  "settings.update": (body) => settingsFeature(object(body["changes"])),
};

/** The feature a message type belongs to whole, or null. */
export const featureOfType = (type: string): PlatformFeature | null =>
  TYPES.find(([prefix]) => (prefix.endsWith(".") ? type.startsWith(prefix) : type === prefix))?.[1] ?? null;

/**
 * The error that refuses `feature` on `platform`, or null when it is on there.
 *
 * @param feature the part of Kairos that was asked for
 * @param platform the system kairosd runs on (process.platform)
 */
export function switchedOff(feature: PlatformFeature, platform: string): KspErr | null {
  const off = featureOff(feature, platform);
  return off === null ? null : kspError("E_REFUSED", off.reason, { reason: "switched_off", feature, platform: hostOs(platform) });
}

/** The refusal for an agent launch or resume with these options, or null. The launch pipeline asks this for launches no request names. */
export function launchSwitchedOff(launch: { provider?: unknown; provider_options?: unknown }, platform: string): KspErr | null {
  const feature = launchFeature(launch as Record<string, unknown>);
  return feature === null ? null : switchedOff(feature, platform);
}

/**
 * Puts the refusal in front of every handler that serves a switched-off feature. Call it once, after
 * the last handler is registered. On a system with nothing switched off no handler is changed.
 *
 * @param handlers kairosd's registry
 * @param platform the system kairosd runs on
 * @param refused told of each refusal, for the log
 */
export function installPlatformGate(handlers: HandlerRegistry, platform: string, refused: (fields: { type: string; feature: PlatformFeature }) => void = () => {}): void {
  for (const type of handlers.types()) {
    const whole = featureOfType(type);
    const ofBody = Object.hasOwn(BODIES, type) ? BODIES[type]! : null;
    if (whole === null && ofBody === null) continue;
    if (whole !== null && featureOff(whole, platform) === null) continue;
    if (whole === null && hostOs(platform) !== "windows") continue;
    handlers.wrap(type, (inner) => (request, body) => {
      const feature = whole ?? ofBody!(body);
      const error = feature === null ? null : switchedOff(feature, platform);
      if (error === null) return inner(request, body);
      refused({ type, feature: feature! });
      // SECURITY: refused before the handler, so nothing was read, started or stored (fail closed).
      throw new KspFailure(error);
    });
  }
}
