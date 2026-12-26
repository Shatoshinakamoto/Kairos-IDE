// The small print of the phone's web page (KWB-05): what this program is, its licence, and its source code.
// AGPL-3.0 section 13 asks for a link to the source where people who use the program over the network see it,
// so it stands on the pair screen, below the task list and on "This device".
// SECURITY: the address is a constant plus a checked commit (source-link.ts). The new tab gets no handle on
// this page and no referrer (CWE-1022). The link sends nothing by itself: it is only text until a person taps it.
import { PRODUCT } from "@kairos/domain/fork-identity";
import { PAGE_VERSION, sourceLink } from "../source-link.js";

/** `version` is for tests; the page passes nothing and gets its own. */
export function SourceNote(props: { version?: string | null }) {
  const version = props.version === undefined ? PAGE_VERSION : props.version;
  const source = sourceLink(version);
  return (
    <p className="fine dim source-note">
      {PRODUCT}{version === null ? "" : ` ${version}`}: an unofficial, modified fork of Kairos. Not affiliated with haelyra.
      Licence: AGPL-3.0-only, with no warranty. <a href={source.url} target="_blank" rel="noopener noreferrer">Source code</a>
      {source.kind === "exact" ? null : ` ${source.note}`}
    </p>
  );
}
