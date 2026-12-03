// Async bridge: no wasm or neural-network work runs on the UI thread.
(() => {
  let worker, next = 0, ready = false, netReady = false, netStatus = "";
  const pending = new Map();
  const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
  function fail(message) {
    if (worker) worker.terminate();
    ready = false;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(message)); }
    pending.clear();
    emit("analysis-error", { message });
  }
  function command(line) {
    if (!ready) return Promise.reject(new Error("Engine unavailable. Reload the page to restart it."));
    return new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => fail("The engine stopped responding. Reload the page to restart it."), 120000);
      pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, line });
    });
  }
  window.DAEDALUS_BOOT = new Promise(resolve => {
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(bootTimer);
      if (error) { worker?.terminate(); window.DAEDALUS_ERROR = error; window.DAEDALUS_WASM = null; }
      resolve();
    };
    const bootTimer = setTimeout(() => finish("Engine startup timed out"), 20000);
    try {
      worker = new Worker("engine-worker.js");
      worker.onerror = event => {
        const message = event.message || "Engine worker failed";
        fail(message); finish(message);
      };
      worker.onmessage = ({ data }) => {
        if (data.type === "ready") {
          ready = true;
          window.DAEDALUS_WASM = { single: true, command, snapshot: () => command("__snapshot"),
            netReady: () => netReady, netStatus: () => netStatus };
          finish();
        } else if (data.type === "boot-error") finish(data.message);
        else if (data.type === "reply") {
          const request = pending.get(data.id);
          if (!request) return;
          clearTimeout(request.timer); pending.delete(data.id);
          if (data.netReady !== undefined) { netReady = data.netReady; netStatus = data.netStatus; }
          if (data.error) request.reject(new Error(data.error)); else request.resolve(data.answer);
        } else if (data.type === "progress") emit("engine-progress", data.detail);
        else if (data.type === "analysis-error") emit("analysis-error", { message: data.message });
        else if (data.type === "snapshot") emit("analysis-snapshot", data.snap);
      };
    } catch (error) { finish(error.message); }
  });
})();
