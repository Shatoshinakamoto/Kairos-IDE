// A stand-in for an agent's command line program, in a form that the system can start.
// Added in this fork on 2026-12-26 (KWB-08).
//
// Purpose: the tests replace `codex`, `kimi` and others with small scripts. Mac and Linux start a script by its
// first line (`#!`). Windows cannot, so there the script gets the batch file that npm writes beside a program.
// kairosd (src/windows-command.ts) and the terminal host read that file and start the script with Node.
// Inputs: a path in the test's own folder and JavaScript text. Output: the path to hand to the program.
// Security: only tests import this; the text comes from the test itself. Dependencies: node: modules.
import { chmodSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

/** The batch file that npm's cmd-shim writes for a script of this name in the same folder. */
const shim = (name) => [
  "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${name}" %*`, "",
].join("\r\n");

/**
 * Writes the program and returns its path: `path` itself, on Windows `path` with ".cmd" at its end.
 * @param {string} path without an extension; the folder must exist
 * @param {string} source JavaScript, run by the Node of this test
 */
export function fakeProgram(path, source) {
  writeFileSync(path, `#!${process.execPath}\n${source}\n`);
  chmodSync(path, 0o755);
  if (!IS_WINDOWS) return path;
  writeFileSync(`${path}.cmd`, shim(basename(path)));
  return `${path}.cmd`;
}

/** A program that answers `--version` with `text` and otherwise waits, like an agent that is open. */
export const fakeCli = (path, text) => fakeProgram(path, `if (process.argv.includes("--version")) console.log(${JSON.stringify(text)}); else setInterval(() => {}, 1_000);`);
