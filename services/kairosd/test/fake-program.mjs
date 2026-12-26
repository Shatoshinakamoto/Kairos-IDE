// Programs that a test puts in place of an agent, in a form that the system can start (KWB-08).
// Added in this fork on 2026-12-26 (KWB-08). Only tests import it.
//
// Purpose: a fake written as `#!/usr/bin/env node` starts on macOS and Linux. Windows knows no such first line. There
//   an agent that npm installed is a .cmd file, and kairosd starts the program that the file names (src/windows-command.ts).
//   So the fake is exactly that on Windows, and the test goes the way of a real installation.
// Inputs: a folder of the test's own, a name, and JavaScript (CommonJS) for the program. Outputs: files in that
//   folder, and the path that a search for the program would find.
// Security: the files run with the rights of the test. Nothing from outside the test gets into them.
// Dependencies: node: modules, and conformance/lib/system.mjs for the system's name.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

/** What npm writes for a program of its own, as far as kairosd reads it. */
const npmCommand = (script) => `@ECHO off\r\nSET "_prog=node"\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\${script}" %*\r\n`;

/**
 * Writes a program and returns its path.
 * @param {string} dir a folder that the test made; it is created when it is missing
 * @param {string} name the program's name without an ending
 * @param {string} source JavaScript, as a CommonJS module; `process.argv.slice(2)` are the arguments
 */
export function nodeProgram(dir, name, source) {
  mkdirSync(dir, { recursive: true });
  if (IS_WINDOWS) {
    writeFileSync(join(dir, `${name}.cjs`), source);
    const command = join(dir, `${name}.cmd`);
    writeFileSync(command, npmCommand(`${name}.cjs`));
    return command;
  }
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}\n${source}`);
  chmodSync(path, 0o755);
  return path;
}
