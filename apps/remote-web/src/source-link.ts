// The link to the source code of a build, for the About page, the phone page and the web page (KWB-05).
// AGPL-3.0 section 13: whoever uses this program over a network must be offered the source of exactly the
// version that runs. The version carries its commit: 0.1.0-dev.7+0123456789ab (scripts/version.mjs).
//
// Input: the version text of the build. Output: an address and an honest sentence about it.
// Trust boundary: the version comes from a build variable, so it is checked before it becomes part of a link.
// SECURITY: only 12 or 40 lower-case hex digits of the version ever go into the address, and everything else
// of the address is a constant of this program (CWE-601, CWE-79, NIST SI-10).
// Dependencies: the fork's name and repository from @kairos/domain. No DOM and no React, so node tests drive it.
import { REPOSITORY } from "@kairos/domain/fork-identity";

/** exact: the address shows the very source of this build. changed and unknown: it shows the repository only. */
export type SourceLink = { kind: "exact" | "changed" | "unknown"; url: string; note: string };

/** 1: the commit. 2: set when the source had changes that no commit holds, with or without a hash that tells two such builds apart. */
const BUILT_FROM = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+([0-9a-f]{40}|[0-9a-f]{12})(\.dirty(?:\.[0-9a-f]{8})?)?$/;

const NOTES: Readonly<Record<SourceLink["kind"], string>> = {
  exact: "The link shows the exact source code of this version.",
  changed: "This version was built from source code with changes that are not published, so its exact source is unknown. The link shows the repository.",
  unknown: "This build does not say which source code it was made from, so its exact source is unknown. The link shows the repository.",
};

/** Where the source of the build with this version is. Anything that is not such a version gives the repository. */
export function sourceLink(version: unknown): SourceLink {
  const built = typeof version === "string" && version.length <= 200 ? BUILT_FROM.exec(version) : null;
  const kind = built === null ? "unknown" : built[2] === undefined ? "exact" : "changed";
  return { kind, url: kind === "exact" ? `${REPOSITORY}/tree/${built![1]}` : REPOSITORY, note: NOTES[kind] };
}

/** The version of the page this module is built into, or null. Vite puts it in (scripts/page-version.mjs); node has none. */
export const PAGE_VERSION: string | null = ((value) => (typeof value === "string" && value !== "" ? value : null))(
  (import.meta as { env?: { VITE_KAIROS_APP_VERSION?: unknown } }).env?.VITE_KAIROS_APP_VERSION,
);
