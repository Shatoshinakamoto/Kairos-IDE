// Stand-ins for a program that the code under test starts by its full path. Added in this fork on 2026-12-26 (KWB-08).
// On macOS and Linux such a stand-in is a shell script. Windows starts no script without a shell, so there it is a
// second name for this Node, and a small module that Node loads first plays the program. That works because the
// code under test passes its environment on, and because the first word it passes is not an option.
//
// Inputs: a folder of the test's own, a name and the text of the module. Outputs: files in that folder and, on
// Windows, NODE_OPTIONS of this test process until the test ends. Dependencies: node: modules only.
// SECURITY: only tests import this. The module acts only in the program with that name, never in another Node (CWE-829).
import { copyFileSync, linkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Makes `<dir>\<name>.exe` for Windows. Call it only there.
 * @param {import("node:test").TestContext} t puts NODE_OPTIONS back when it ends
 * @param {string} dir a folder of the test's own
 * @param {string} name the program's name without ".exe"
 * @param {string} body module code with `args`, the program's own arguments; it must end the process
 * @returns {string} the program's full path
 */
export function fakeWindowsProgram(t, dir, name, body) {
  const program = join(dir, `${name}.exe`);
  // A second name for the same file costs nothing; another drive needs a copy.
  try { linkSync(process.execPath, program); } catch { copyFileSync(process.execPath, program); }
  const module = join(dir, `${name}-stand-in.mjs`);
  // Node took the first word for a script and made it a full path; its last part is the word again.
  writeFileSync(module, `import { basename } from "node:path";
if (basename(process.execPath).toLowerCase() === ${JSON.stringify(`${name}.exe`.toLowerCase())}) {
  const args = [basename(process.argv[1] ?? ""), ...process.argv.slice(2)];
  ${body}
}
`);
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [before, `--import=${pathToFileURL(module).href}`].filter(Boolean).join(" ");
  t.after(() => {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  });
  return program;
}
