// Asks kairosd for this computer's live agents, through the `kairos` command of a runtime.
// kairos-services uses it before it removes the services. Ships with the payload.
//
// Inputs: the command's JSON answer. Outputs: the sessions that are not ended.
// SECURITY: agents are ended only after the user agreed, so an answer that cannot be read is an error
//   or null, never "no agents" (fail closed, NIST SI-17).

/** Session states that no longer own a process (M1 section 8). */
const ENDED = new Set(["exited", "failed"]);

/**
 * This computer's live sessions (a linked Mac's are in the plain list too), or null when kairosd does not answer.
 *
 * @param {string} support the data folder
 * @param {(args: string[]) => { code: number, out: string }} kairos runs the command
 */
export function liveSessionsIn(support, kairos) {
  const listed = kairos(["session", "list", "--host", "this", "--all", "--json", "--support", support]);
  if (listed.code === 5) return null;
  if (listed.code !== 0) throw new Error(`kairos session list failed (${listed.code}): ${listed.out}`);
  return JSON.parse(listed.out).sessions.filter((session) => !ENDED.has(session.state));
}
