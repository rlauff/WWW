// Owns the one engine session. Every command, search and prediction is serialized.
self.window = self;
self.DAEDALUS_PROGRESS = detail => postMessage({ type: "progress", detail });
self.DAEDALUS_ON_BROKEN = message => postMessage({ type: "analysis-error", message });
// net-v3.js then net-v3-gpu.js: the GPU module hangs GpuNet onto the object the
// first one creates, so the order matters. The old net.js was a 256-channel
// ResNet that read weight version 2 and could not load anything this run makes.
importScripts("net-v3.js", "net-v3-gpu.js", "app.js");
let engine, pending = [], working = false, timer = null, live = false;
const progress = (seen, total) => {
  const mb = n => (n / 1e6).toFixed(0);
  postMessage({ type: "progress", detail: { phase: "loading", seen, total,
    message: "Loading network · " + mb(seen) + (total ? " of " + mb(total) : "") + " MB" } });
};
const check = answer => {
  if (answer && answer.ok === false) throw new Error(answer.error || "Engine command failed");
  return answer;
};
function schedule() {
  clearTimeout(timer);
  if (live && !working && !pending.length) timer = setTimeout(slice, 40);
}
async function slice() {
  if (!engine || working || !live || pending.length) return;
  working = true;
  try {
    await engine.analysisSlice(progress);
    const snap = engine.snapshot();
    if (snap.outcome !== null || snap.full) live = false;
    postMessage({ type: "snapshot", snap });
  } catch (error) {
    live = false;
    engine.cmd("analyze off");
    postMessage({ type: "analysis-error", message: error.message });
  } finally { working = false; drain(); }
}
async function execute(line) {
  const words = line.trim().split(/\s+/), word = words[0];
  if (word === "analyze") {
    const on = !["off", "0", "false"].includes(words[1]);
    if (on && engine.usingNet()) await engine.loadNetwork(progress);
    const answer = check(engine.cmd(line));
    live = !!answer.searching;
    return answer;
  }
  if (word === "genmove" || word === "hint") {
    // The UI broadcasts the chosen move exactly once after the search.
    return check(engine.usingNet() ? await engine.searchMove(false, 0, progress) : engine.cmd("hint"));
  }
  if (word === "heads" && engine.usingNet()) return check(await engine.headsNow());
  const answer = check(engine.cmd(line));
  if (["newgame", "moves", "position", "brain", "play"].includes(word)) live = false;
  return answer;
}
async function drain() {
  if (!engine || working) return;
  clearTimeout(timer);
  working = true;
  while (pending.length) {
    const request = pending.shift();
    try {
      const answer = request.line === "__snapshot" ? engine.snapshot() : await execute(request.line);
      postMessage({ type: "reply", id: request.id, answer,
        netReady: engine.netReady(), netStatus: engine.netStatus() });
    } catch (error) {
      postMessage({ type: "reply", id: request.id, error: error.message });
    }
  }
  working = false;
  schedule();
}
self.onmessage = ({ data }) => {
  pending.push(data);
  // Stop a live slice at its next completed batch before mutating the tree.
  if (working && live && engine) engine.requestStop();
  drain();
};
self.DAEDALUS_BOOT.then(() => {
  engine = self.DAEDALUS_WASM;
  if (!engine) throw new Error(self.DAEDALUS_ERROR || "Engine did not start");
  postMessage({ type: "ready" });
  drain();
}).catch(error => postMessage({ type: "boot-error", message: error.message }));
