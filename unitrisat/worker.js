// Runs the unitrisat command-line program in a web worker (also in a Node
// worker thread, for tests). The messages are described in web/CONTRACT.md.
'use strict';

const inNode = typeof process === 'object' && !!process.versions?.node;
const threads = inNode ? require('node:worker_threads') : null;
const port = inNode ? threads.parentPort : self;
const listen = (target, receive) => {
  if (inNode) target.on('message', receive);
  else target.onmessage = ({ data }) => receive(data);
};

// This file runs twice: the page's worker only passes messages on, in batches,
// and starts a second one that computes. While the program runs its thread
// cannot serve timers, so it could not send a held-back last batch itself.
const COMPUTE = 'unitrisat-compute';
if ((inNode ? threads.workerData : self.name) === COMPUTE) compute();
else relay();

function relay() {
  const DELAY = 50; // ms
  const SIZE = 65536; // characters
  let held = []; // {type: 'stdout' | 'stderr', id, text: string[]}, in order
  let lines = [];
  let size = 0;
  let timer = null;
  let sent = -Infinity;

  const flush = (id) => {
    clearTimeout(timer);
    timer = null;
    for (const { type, text } of held) port.postMessage({ type, id, text: text.join('') });
    if (lines.length) port.postMessage({ type: 'triangulations', id, lines });
    held = [];
    lines = [];
    size = 0;
    sent = performance.now();
  };

  const receive = (message) => {
    const { type, id } = message;
    if (type === 'line') {
      lines.push(message.line);
      size += message.line.length;
    } else if (type === 'stdout' || type === 'stderr') {
      if (held.at(-1)?.type === type) held.at(-1).text.push(message.text);
      else held.push({ type, text: [message.text] });
      size += message.text.length;
    } else {
      flush(id);
      port.postMessage(message);
      return;
    }
    const wait = DELAY - (performance.now() - sent);
    if (size >= SIZE || wait <= 0) flush(id);
    else timer ??= setTimeout(flush, wait, id);
  };

  const failed = (error) => port.postMessage({
    type: 'crash',
    id: null,
    message: `cannot start the program: ${error?.message ?? error}`,
  });
  try {
    const worker = inNode
      ? new threads.Worker(__filename, { workerData: COMPUTE })
      : new Worker(self.location.href, { name: COMPUTE });
    if (inNode) worker.on('error', failed);
    else worker.onerror = failed;
    listen(worker, receive);
    listen(port, (message) => worker.postMessage(message));
  } catch (error) {
    failed(error);
  }
}

function compute() {
  const post = (message) => port.postMessage(message);
  const OUT = '/dev/triangulations';

  let factory;
  if (inNode) factory = require('./unitrisat.js');
  else {
    importScripts('unitrisat.js');
    factory = self.createUnitrisat;
  }

  async function compile() {
    if (inNode) {
      const path = require('node:path').join(__dirname, 'unitrisat.wasm');
      return WebAssembly.compile(require('node:fs').readFileSync(path));
    }
    const response = await fetch(new URL('unitrisat.wasm', self.location.href));
    if (!response.ok) throw new Error(`unitrisat.wasm: HTTP ${response.status}`);
    // Streaming needs the right MIME type, which a plain host may not send.
    if (response.headers.get('content-type') === 'application/wasm') {
      return WebAssembly.compileStreaming(response);
    }
    return WebAssembly.compile(await response.arrayBuffer());
  }

  /** Runs the program once in a fresh instance; resolves to its exit code. */
  async function execute(module, args, file, terminal, sinks) {
    let memory;
    const program = await factory({
      thisProgram: 'unitrisat',
      instantiateWasm(imports, done) {
        WebAssembly.instantiate(module, imports).then((instance) => {
          memory = Object.values(instance.exports).find((e) => e instanceof WebAssembly.Memory);
          done(instance, module);
        }, (error) => failed(error));
        return {};
      },
    });
    const { FS } = program;
    const device = (path, major, write) => {
      const dev = FS.makedev(major, 0);
      FS.registerDevice(dev, {
        open(stream) {
          stream.seekable = false;
          // Only its presence matters: isatty() then says yes.
          if (terminal && major !== 90) stream.tty = { ops: {} };
        },
        close() {},
        read: () => 0,
        write(stream, buffer, offset, length) {
          // A copy: TextDecoder refuses views of growable memory.
          write(buffer.slice(offset, offset + length));
          return length;
        },
      });
      FS.mkdev(path, 0o666, dev);
    };
    // Whole lines only: the program may write a line in many small pieces.
    const flushes = [];
    const whole = (sink) => {
      const decoder = new TextDecoder();
      let pending = [];
      flushes.push(() => {
        if (pending.length) sink(pending.join(''));
        pending = [];
      });
      return (bytes) => {
        const chunk = decoder.decode(bytes, { stream: true });
        const end = chunk.lastIndexOf('\n') + 1;
        if (end) {
          pending.push(chunk.slice(0, end));
          sink(pending.join(''));
          pending = [];
        }
        if (end < chunk.length) pending.push(chunk.slice(end));
      };
    };
    device(OUT, 90, whole((text) => {
      for (const line of text.split('\n')) if (line) sinks.line(line);
    }));
    device('/dev/output', 91, whole(sinks.stdout));
    device('/dev/errors', 92, whole(sinks.stderr));
    for (const [fd, path] of [[1, '/dev/output'], [2, '/dev/errors']]) {
      FS.close(FS.getStream(fd));
      const { fd: got } = FS.open(path, 'w');
      if (got !== fd) throw new Error('cannot redirect the output');
    }
    let argv = args;
    if (file) {
      let path = '/' + (file.name || '').replace(/^.*[/\\]/, '').replace(/[\0-\x1f]/g, '_');
      if (path === '/' || FS.analyzePath(path).exists) path = '/input.txt';
      FS.writeFile(path, file.input);
      argv = [...args, '--out', OUT, path];
    }
    try {
      return program.callMain(argv);
    } catch (error) {
      if (error?.name === 'ExitStatus') return error.status;
      throw describe(error, memory, sinks);
    } finally {
      flushes.forEach((flush) => flush());
    }
  }

  let failed;
  const loading = new Promise((_, reject) => { failed = reject; });

  function describe(error, memory, sinks) {
    const text = String(error?.message ?? error);
    const bytes = memory?.buffer.byteLength ?? 0;
    let full = bytes >= 2 ** 31 || sinks.exhausted?.();
    try {
      memory?.grow(256);
    } catch {
      full = true;
    }
    if (/call stack|out of bounds/i.test(text)) {
      return new Error(`the program needed more stack than it has (${text})`);
    }
    if (full) {
      return new Error('out of memory: this input needs more than a browser gives a program '
        + `(at most 4 GB; ${(bytes / 2 ** 30).toFixed(1)} GB were in use)`);
    }
    return new Error(`the program stopped unexpectedly (${text})`);
  }

  async function run(module, { id, input, args, name, terminal }) {
    const started = performance.now();
    let exhausted = false;
    try {
      const exitCode = await Promise.race([loading, execute(module, (args ?? []).map(String),
        { name, input: String(input ?? '') }, !!terminal, {
          stdout: (text) => post({ type: 'stdout', id, text }),
          stderr: (text) => {
            exhausted ||= /memory allocation of \d+ bytes failed/.test(text);
            post({ type: 'stderr', id, text });
          },
          line: (line) => post({ type: 'line', id, line }),
          exhausted: () => exhausted,
        })]);
      const seconds = Math.round(performance.now() - started) / 1000;
      post({ type: 'done', id, exitCode, seconds });
    } catch (error) {
      post({ type: 'crash', id, message: String(error?.message ?? error) });
    }
  }

  const ready = (async () => {
    const module = await compile();
    let version = '';
    const add = (text) => { version += text; };
    await Promise.race([loading, execute(module, ['--version'], null, false,
      { stdout: add, stderr: add, line: add })]);
    post({ type: 'ready', version: version.trim() });
    return module;
  })();
  ready.catch((error) => {
    post({ type: 'crash', id: null, message: `cannot load the program: ${error?.message ?? error}` });
  });

  // One run at a time, in the order of the messages.
  let queue = ready;
  listen(port, (data) => {
    if (data?.type !== 'run') return;
    queue = queue.then(async (module) => {
      await run(module, data);
      return module;
    });
    queue.catch(() => {});
  });
}
