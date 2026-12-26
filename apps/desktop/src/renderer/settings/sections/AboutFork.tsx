// Settings, General, About (KWB-05): what this program is, its licence, its source code, and what it does not
// protect. AGPL-3.0 section 0 calls the licence part "Appropriate Legal Notices": the copyright, that there is
// no warranty, that you may pass the program on, and how to read the licence. Section 5d asks for them on screen.
//
// Inputs: the version of this build and the operating system of the computer that runs Kairos.
// Output: text and two links. Trust boundary: the links leave the app.
// SECURITY: both addresses are constants, plus a commit that source-link.ts has checked (CWE-601). In the app
// they are buttons that ask the Rust side, which has its own list of allowed addresses, so that the app's own
// window never goes to a web page. In a browser they are plain links that give the new tab no handle on this
// page (CWE-1022).
// Dependencies: the fork's names from @kairos/domain, and the link rule that the phone's web page uses too.
import { useState, type ReactNode } from "react";
import { PRODUCT, UPSTREAM } from "@kairos/domain/fork-identity";
import { remoteHostOs, type HostOs } from "@kairos/domain/host";
import { sourceLink } from "@kairos/remote-web/source-link";
import type { KairosBridge } from "../../bridge.js";
import { copyText } from "../../remote/RemotePanel.js";
import { SettingCaption } from "../primitives.js";

/** What this program is and under which terms, one paragraph each. */
export function aboutTexts(os: HostOs): string[] {
  return [
    "An unofficial, modified fork of Kairos. Not affiliated with haelyra.",
    "Copyright © 2026 Haelyra. Modified by the authors of this fork.",
    "Licence: GNU Affero General Public License, version 3 only (AGPL-3.0-only). You may use, change and pass on this program under that licence. There is no warranty, to the extent permitted by applicable law.",
    `The full text of the licence is the file LICENSE in the source code.${os === "windows" ? ` An installed ${PRODUCT} also has it on the PC: open the folder "licenses" in the program's folder. The notices of all other software inside are there too.` : ""}`,
  ];
}

/** What this program does not protect. Plain facts, always shown; there is nothing to dismiss. */
export function aboutWarnings(os: HostOs): string[] {
  return [
    "Kairos adds no sandbox. Agents run with your rights: they can read, change and delete everything that you can.",
    // KWB-29 closes the pipe; this line goes away with it.
    ...(os === "windows" ? ["Other accounts on the PC that runs Kairos can open the pipe of its background services. Until a later version closes the pipe, only a secret token protects it."] : []),
  ];
}

/** Opens `url` in the system's browser. If that fails, copies it. Returns what to tell the person, or null when the browser opened. */
export async function openOutside(shell: NonNullable<KairosBridge["shell"]>, url: string, copy: (text: string) => Promise<boolean> = copyText): Promise<string | null> {
  try { await shell.openExternal(url); return null; } catch { /* Refused or failed: the person still gets the address. */ }
  return await copy(url).catch(() => false) ? "The browser did not open. The address is copied, so you can paste it there." : "The browser did not open. Select the address and copy it.";
}

function AboutLink(props: { bridge: KairosBridge; label: string; url: string; children: ReactNode }) {
  const [problem, setProblem] = useState<string | null>(null);
  const shell = props.bridge.shell;
  return (
    <div className="general-path">
      <div className="general-path-head">
        <span>{props.label}</span>
        {shell === undefined
          ? <a href={props.url} target="_blank" rel="noopener noreferrer" aria-label={`Open: ${props.label}`}>Open</a>
          : <button type="button" aria-label={`Open in the browser: ${props.label}`} onClick={() => { void openOutside(shell, props.url).then(setProblem); }}>Open in the browser</button>}
      </div>
      <code className="general-code">{props.url}</code>
      <SettingCaption tone={problem === null ? "muted" : "warning"}>{problem ?? props.children}</SettingCaption>
    </div>
  );
}

/** `version` is the text that About shows; `os` is for tests. */
export function AboutFork(props: { bridge: KairosBridge; version: string; os?: HostOs }) {
  const os = props.os ?? remoteHostOs();
  const source = sourceLink(props.version);
  return (
    <>
      <div className="general-about">{aboutTexts(os).map((text) => <p key={text}>{text}</p>)}</div>
      <AboutLink bridge={props.bridge} label={source.kind === "exact" ? "Source code of this version" : "Source code"} url={source.url}>{source.note}</AboutLink>
      <AboutLink bridge={props.bridge} label="The original Kairos" url={UPSTREAM}>This program is built on it, with thanks to its authors. Please do not report problems with this fork there.</AboutLink>
      <div className="general-about general-about-warning" role="note" aria-label="What Kairos does not protect">{aboutWarnings(os).map((text) => <p key={text}>{text}</p>)}</div>
    </>
  );
}
