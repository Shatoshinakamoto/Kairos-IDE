// A throwaway controller process for driver-death tests (M2-C11). It spawns
// counter sessions, subscribes, and records what it has seen until killed.
// Usage: node subdriver.mjs <endpoint> <token> <epoch> <out.json> <sessions>
import { Client } from "./client.mjs";
import { spawnChild } from "./harness.mjs";
import { writeResult } from "./result-file.mjs";

const [endpoint, token, epoch, out, count] = process.argv.slice(2);
const c = await Client.connect(endpoint, { token, epoch: Number(epoch) });
const kids = [];
for (let i = 0; i < Number(count); i += 1) {
  kids.push(await spawnChild(c, "counter", [20]));
}
const record = () => {
  const state = kids.map((kid) => ({ key: kid.key, mark: kid.mark, lastSeq: kid.stream.lastSeq, text: kid.stream.text }));
  writeResult(out, { state, audit: c.auditErrors });
};
setInterval(record, 20);
record();
