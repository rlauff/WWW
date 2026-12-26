// UniTriSat web page. Plain JavaScript, no build step.
// The search itself is the command-line program compiled to WebAssembly; it
// runs in a Web Worker (worker.js) and this file only talks to it:
//   page   -> worker  {type:'run', id, name, input, args, terminal:true}
//   worker -> page    ready | stdout | stderr | triangulations | done | crash     (contract version 2: output in batches)
'use strict';

(function () {
  var WORKER_URL = 'worker.js', HELPER_URL = 'helper.js';
  var $ = function (id) { return document.getElementById(id); };

  // ------------------------------------------------------------------ examples
  var cube = '0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n';
  var reeve = '0 0 0\n1 0 0\n0 1 0\n1 1 2\n';
  var EXAMPLES = [
    {id: 'cube', label: 'Unit cube', name: 'cube.txt', goal: 'unimodular', text: '# The unit cube\n' + cube},
    {id: 'triangle', label: 'Triangle, dilated 4 times (plane)', name: 'triangle4.txt', goal: 'regular',
      text: '# 4 times the standard triangle\n0 0\n4 0\n0 4\n'},
    {id: 'smooth', label: 'A smooth 3-polytope, 48 lattice points', name: 'smooth3.txt', goal: 'quadratic',
      text: '# A smooth 3-dimensional polytope with 14 vertices\n0 0 0\n0 1 0\n4 0 0\n5 1 0\n5 4 0\n4 4 0\n2 3 0\n0 0 2\n0 1 2\n2 0 2\n3 1 2\n3 2 2\n2 3 1\n1 2 2\n'},
    {id: 'reeve', label: 'Reeve tetrahedron: no unimodular triangulation', name: 'reeve.txt', goal: 'unimodular',
      text: '# Reeve tetrahedron: its only lattice points are the four vertices,\n# but its normalised volume is 2\n' + reeve},
    {id: 'fano', label: 'Fano matroid polytope: no quadratic triangulation (seconds)', name: 'fano.txt', goal: 'quadratic',
      text: '# Base polytope of the Fano matroid (dimension 6, 28 vertices).\n# It has unimodular triangulations, but no quadratic one.\n# The proof takes a few seconds.\n' +
        '0 1 0 0 0 1\n0 0 1 0 0 1\n0 0 0 1 0 1\n0 0 0 0 1 1\n1 0 0 0 1 0\n0 0 1 0 1 0\n0 0 0 1 1 0\n1 0 0 1 0 0\n0 1 0 1 0 0\n1 0 1 0 0 0\n0 1 1 0 0 0\n1 1 0 0 0 0\n1 0 0 0 1 1\n0 1 0 0 1 1\n0 0 0 1 1 1\n1 0 0 1 0 1\n0 0 1 1 0 1\n1 0 1 0 0 1\n0 1 1 0 0 1\n1 1 0 0 0 1\n0 1 0 1 1 0\n0 0 1 1 1 0\n1 0 1 0 1 0\n0 1 1 0 1 0\n1 1 0 0 1 0\n1 0 1 1 0 0\n0 1 1 1 0 0\n1 1 0 1 0 0\n'},
    {id: 'product', label: 'Product of simplices \u0394\u2083 \u00d7 \u0394\u2084 (dimension 7)', name: 'd3xd4.txt', goal: 'quadratic', text: null},
    {id: 'several', label: 'Seven polytopes in one file', name: 'seven.txt', goal: 'regular',
      text: '# Polytopes are separated by blank lines.\n\n# 1: unit square\n0 0\n1 0\n0 1\n1 1\n\n# 2: hexagon\n1 0\n2 0\n2 1\n1 2\n0 2\n0 1\n\n# 3: unit cube\n' + cube +
        '\n# 4: Reeve tetrahedron (no unimodular triangulation)\n' + reeve + '\n# 5: prism over a triangle of side 2\n0 0 0\n2 0 0\n0 2 0\n0 0 1\n2 0 1\n0 2 1\n' +
        '\n# 6: octahedron\n1 0 0\n-1 0 0\n0 1 0\n0 -1 0\n0 0 1\n0 0 -1\n\n# 7: twice the 4-dimensional simplex, as a nested list\n[[0,0,0,0],[2,0,0,0],[0,2,0,0],[0,0,2,0],[0,0,0,2]]\n'}
  ];
  (function () {                       // vertices of the product of two simplices
    var rows = ['# Product of a tetrahedron and a 4-simplex: 20 vertices in dimension 7'];
    for (var a = -1; a < 3; a++) for (var b = -1; b < 4; b++) {
      var r = [0, 0, 0, 0, 0, 0, 0];
      if (a >= 0) r[a] = 1;
      if (b >= 0) r[3 + b] = 1;
      rows.push(r.join(' '));
    }
    EXAMPLES[5].text = rows.join('\n') + '\n';
  })();

  var GOALS = {
    unimodular: {flags: [], noun: 'unimodular triangulation', hint: 'Every simplex has the smallest possible volume, so all lattice points are used.'},
    regular: {flags: ['--regular'], noun: 'regular unimodular triangulation', hint: 'Unimodular, and induced by a height function (coherent).'},
    flag: {flags: ['--flag'], noun: 'flag unimodular triangulation', hint: 'Unimodular, and every set of pairwise adjacent points spans a simplex.'},
    quadratic: {flags: ['--regular', '--flag'], noun: 'quadratic triangulation', hint: 'Regular, unimodular and flag: gives a quadratic Gr\u00f6bner basis.'}
  };
  var ST_TEXT = {found: 'found', none: 'none exists', stopped: 'stopped', undecided: 'undecided', skipped: 'skipped',
    failed: 'failed', running: 'running', cancelled: 'cancelled', queued: ''};
  var ST_TITLE = {
    none: 'The search was complete: no such triangulation exists',
    stopped: 'A limit ended the search before it was complete; counts are lower bounds',
    undecided: 'The limit on regularity tests was reached before a regular triangulation was seen',
    failed: 'See the program output'
  };

  // --------------------------------------------------------------------- state
  var S = {
    inputName: 'input.txt', bigText: null,     // bigText: an input too large for the text field
    parse: {n: 0, dims: null, counts: null, error: null, pending: false, seq: 0},
    rows: [],                                   // one small record per polytope, see makeRow
    c: {found: 0, none: 0, other: 0},           // how many rows have which result
    view: null, viewDirty: false,               // filtered row indices or null
    filter: 'all', sel: 0, tri: 0,
    run: null,                                  // the run whose results are shown
    active: null,                               // the run in progress (a search or --help)
    running: false, ready: false, engineFailed: null,
    sim: -1, hidden: new Set(), isolate: false, shown: null
  };
  var runSeq = 0, worker = null, helper = null, tickTimer = 0;
  var BIG = 200000;                             // characters; above this the text field shows an excerpt
  var TEXT_CAP = 30000;                         // characters of a triangulation shown in the text field

  // -------------------------------------------------------------- small helpers
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]; }); }
  function plural(n, w, ws) { return num(n) + ' ' + (n === 1 ? w : (ws || w + 's')); }
  function num(n) { return n.toLocaleString('en-US').replace(/,/g, '\u202f'); }
  function fmtMs(ms) {
    if (ms == null) return '';
    if (ms < 1) return '<1 ms';
    if (ms < 1000) return Math.round(ms) + ' ms';
    if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + ' s';
    var s = Math.round(ms / 1000);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + ' min';
  }
  function fmtSec(ms) { return ms < 60000 ? (ms / 1000).toFixed(1) + ' s' : fmtMs(ms); }
  var toastTimer = 0;
  function toast(t) {
    var el = $('toast'); el.textContent = t; el.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { el.classList.remove('on'); }, 1600);
  }
  function copyText(text, what) {
    var done = function () { toast(what + ' copied'); };
    var fallback = function () {
      var ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('Copying failed'); }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
  }
  function download(name, content, type) {
    var blob = content instanceof Blob ? content : new Blob([content], {type: type || 'text/plain'});
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }

  // --------------------------------------------------------------------- input
  // The text is read by helper.js (second worker); the page gets the summary.
  function currentText() { return S.bigText !== null ? S.bigText : $('input').value; }

  // Runs fn(from, to) over 0..n in slices that each take a few milliseconds.
  function sliced(n, fn, done) {
    var i = 0;
    (function step() {
      var t = performance.now();
      while (i < n && performance.now() - t < 6) { var to = Math.min(n, i + 2000); fn(i, to); i = to; }
      if (i < n) setTimeout(step, 0); else if (done) done();
    })();
  }

  var parseTimer = 0;
  function scheduleParse() { clearTimeout(parseTimer); parseTimer = setTimeout(refreshInput, 140); }
  function refreshInput() {
    clearTimeout(parseTimer); parseTimer = 0;
    var text = currentText();
    S.parse.pending = true; S.parse.seq++;
    helper.postMessage({t: 'parse', seq: S.parse.seq, text: text});
    $('run').disabled = S.running || !text.trim();
    updateCommand();
  }

  function onParsed(p) {
    if (p.seq !== S.parse.seq) return;                  // an older text
    p.pending = false; S.parse = p;
    var sum = $('summary'), msg = $('input-msg'), text = currentText();
    $('input').classList.toggle('bad', !!p.error);
    if (p.error) {
      sum.textContent = 'not valid'; sum.className = 'summary bad';
      msg.className = 'msg'; msg.textContent = 'Line ' + num(p.error.line) + ': ' + p.error.text;
    } else {
      sum.className = 'summary';
      sum.textContent = !p.n ? (text.trim() ? 'no points' : '') : plural(p.n, 'polytope') + ' \u00b7 dimension ' + (p.lo === p.hi ? p.lo : p.lo + '\u2013' + p.hi);
      if (S.bigText !== null) {
        msg.className = 'msg note';
        msg.innerHTML = esc(S.inputName) + ': ' + (S.bigText.length / 1048576).toFixed(1) + ' MB. The beginning is shown; all of it is used. <button type="button" class="inline-link" id="btn-unload">Remove</button>';
        $('btn-unload').onclick = function () { setInput('', 'input.txt'); $('input').focus(); };
      } else { msg.className = 'msg'; msg.textContent = ''; }
    }
    if (!S.run) { resetRows(); fillRows(p, function () { tableChanged(); showSelection(); }); }
    else if (S.run.wantParse === p.seq) fillRows(p, function () { tableChanged(); showSelection(); });
    markStale();
  }

  function makeRow(i) { return {idx: i + 1, dim: null, nIn: null, st: 'queued', got: false, n: null, nPts: null, nSimp: null, ms: null, status: null}; }
  function resetRows() { S.rows = []; S.c = {found: 0, none: 0, other: 0}; S.view = null; S.viewDirty = true; S.filter = 'all'; }
  function ensureRows(n) { while (S.rows.length < n) S.rows.push(makeRow(S.rows.length)); }
  // Adds what the input says (dimension, number of points entered) to the rows, in slices.
  function fillRows(p, done) {
    if (p.error) { if (done) done(); return; }
    var rows = S.rows;
    sliced(p.n, function (a, b) {
      if (rows !== S.rows) return;
      for (var i = a; i < b; i++) {
        if (!rows[i]) rows[i] = makeRow(i);
        if (rows[i].dim == null) rows[i].dim = p.dims[i];
        rows[i].nIn = p.counts[i];
      }
      tableChanged();
    }, function () { S.sel = Math.min(S.sel, Math.max(0, S.rows.length - 1)); if (done) done(); });
  }

  function setInput(text, name) {
    var ta = $('input');
    S.inputName = name || 'input.txt';
    if (text.length > BIG) {
      S.bigText = text;
      var cut = text.indexOf('\n', 20000);
      ta.value = text.slice(0, cut < 0 ? 20000 : cut) + '\n# \u2026 the rest of the file is not shown here, but it is used.\n';
      ta.readOnly = true;
    } else { S.bigText = null; ta.readOnly = false; ta.value = text; }
    ta.scrollTop = 0;
    if (!S.running) {                    // a new input replaces the old results
      S.run = null; S.sel = 0; banner(null);
      $('runstate').textContent = ''; $('stale').hidden = true;
    }
    refreshInput();
  }

  function loadFile(file) {
    if (!file) return;
    if (file.size > 64 * 1048576) { toast('This file is too large for the browser (over 64 MB)'); return; }
    var fr = new FileReader();
    fr.onload = function () { $('examples').value = ''; setInput(String(fr.result), file.name); toast(file.name + ' loaded'); };
    fr.onerror = function () { toast('The file could not be read'); };
    fr.readAsText(file);
  }

  // ------------------------------------------------------------------- options
  function radio(name) { var el = document.querySelector('input[name=' + name + ']:checked'); return el ? el.value : null; }
  function setRadio(name, value) { var el = document.querySelector('input[name=' + name + '][value=' + value + ']'); if (el) el.checked = true; }

  function splitArgs(s) {
    var out = [], re = /"([^"]*)"|'([^']*)'|(\S+)/g, m;
    while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
    return out;
  }

  function buildArgs() {
    var args = GOALS[radio('goal')].flags.slice(), notes = [];
    var all = radio('find') === 'all';
    if (all) {
      args.push('--all');
      var mx = $('maxsol').value.trim();
      if (mx !== '' && Number(mx) > 0) args.push('--max-solutions', String(Math.floor(Number(mx))));
    }
    if ($('solver').value !== 'picosat') args.push('--solver', $('solver').value);
    if ($('simplices').value !== 'unimodular') args.push('--simplices', $('simplices').value);
    var to = $('timeout').value.trim();
    if (to !== '' && Number(to) > 0) args.push('--timeout', String(Number(to)));
    var extra = splitArgs($('extra').value), skip = false;
    extra.forEach(function (a, i) {
      if (skip) { skip = false; return; }
      var name = a.split('=')[0];
      if (name === '--out' || name === '--print-triangulations') {
        notes.push(name + ' is set by this page and was left out.');
        if (name === '--out' && a.indexOf('=') < 0 && extra[i + 1] !== undefined) skip = true;
        return;
      }
      if (name === '--parallel') notes.push('--parallel has no effect here: the browser version has one thread.');
      if (name === '--checkpoint') notes.push('--checkpoint has no effect here: files do not outlive the run.');
      if (name === '--backend' || name === '--intersection-backend') notes.push('There is no GPU backend in the browser; the CPU is used.');
      if ((name === '--solver' && (a.split('=')[1] || extra[i + 1]) === 'kissat')) notes.push('Kissat is not part of the browser version.');
      if (name === '--output-format') notes.push('With --output-format=tsv the report moves to stderr; the table still works.');
      args.push(a);
    });
    return {args: args, notes: notes, all: all, goal: radio('goal')};
  }

  function shq(s) { return /^[A-Za-z0-9._\/+:=@%-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'"; }
  function commandText(args) { return ['unitrisat', shq(S.inputName)].concat(args.map(shq)).join(' '); }

  function updateCommand() {
    var b = buildArgs();
    $('cmd').innerHTML = 'unitrisat ' + esc(shq(S.inputName)) + b.args.map(function (a) { return ' <span class="fl">' + esc(shq(a)) + '</span>'; }).join('');
    $('cmd').dataset.text = commandText(b.args);
    var w = $('extra-warn'); w.hidden = !b.notes.length; w.textContent = b.notes.join(' ');
    if (b.notes.length) $('adv').open = true;
    var g = GOALS[b.goal];
    $('goal-hint').innerHTML = esc(g.hint) + ' <button type="button" class="inline-link" data-term="t-' + b.goal + '">More</button>';
    $('field-max').hidden = !b.all; $('all-warn').hidden = !b.all;
    markStale();
  }
  function markStale() {
    var stale = !!S.run && !S.running && (S.run.text !== currentText() || S.run.cmd !== $('cmd').dataset.text);
    $('stale').hidden = !stale;
  }

  // ------------------------------------------------------------------- workers
  function spawnHelper() {
    helper = new Worker(HELPER_URL);
    helper.onmessage = function (ev) { onHelper(ev.data); };
    helper.onerror = function (ev) {
      if (ev.preventDefault) ev.preventDefault();
      banner('<b>A part of this page could not be loaded</b> (helper.js). ' + (location.protocol === 'file:' ? 'Open the page through a web server, not as a local file.' : 'Reload the page to try again.'));
    };
  }
  var pendingExports = {}, exportSeq = 0;
  function onHelper(m) {
    if (m.t === 'parsed') onParsed(m);
    else if (m.t === 'rows') onRows(m);
    else if (m.t === 'view') onView(m);
    else if (m.t === 'export' || m.t === 'dump') { var cb = pendingExports[m.id]; delete pendingExports[m.id]; if (cb) cb(m); }
    else if (m.t === 'badline') termLine('e err', 'page: a result line could not be read (' + m.message + ')');
  }
  function helperAsk(msg, cb) { msg.id = ++exportSeq; pendingExports[msg.id] = cb; helper.postMessage(msg); }

  function spawn() {
    S.ready = false;
    try { worker = new Worker(WORKER_URL); }
    catch (e) { engineFailed('The program could not be started' + (location.protocol === 'file:' ? ': the page must be opened through a web server, not as a local file' : ': ' + e.message)); return; }
    var w = worker;
    w.onmessage = function (ev) { if (w === worker) onMessage(ev.data); };
    w.onerror = function (ev) {
      if (w !== worker) return;
      if (ev.preventDefault) ev.preventDefault();
      onMessage({type: 'crash', id: S.active ? S.active.id : null, message: 'The program could not be loaded' + (location.protocol === 'file:' ? ': the page must be opened through a web server, not as a local file.' : ev.message ? ': ' + ev.message : ': the file worker.js or unitrisat.js is missing.')});
    };
    setEngine('loading program\u2026');
  }
  function setEngine(text, bad) { var el = $('engine'); el.textContent = text; el.classList.toggle('bad', !!bad); }
  function engineFailed(message) {
    // browsers word a missing script very differently; say which file it is
    var f = /(unitrisat\.js|unitrisat\.wasm|worker\.js)/.exec(message || '');
    if (f && /importScripts|NetworkError|failed to load|HTTP \d+/i.test(message)) message = 'The file ' + f[1] + ' could not be loaded.';
    message = String(message || '').replace(/^(the program could not be loaded|cannot (load|start) the program)[.:]?\s*/i, '');
    message = message.charAt(0).toUpperCase() + message.slice(1);
    S.engineFailed = message; S.ready = false;
    setEngine('program not loaded', true);
    if (worker) { worker.terminate(); worker = null; }
  }

  function onMessage(m) {
    if (m.type === 'ready') {
      S.ready = true; S.engineFailed = null; S.version = m.version;
      setEngine(m.version + ' \u00b7 ready');
      $('about-version').textContent = m.version;
      return;
    }
    if (m.type === 'crash' && (m.id === null || m.id === undefined)) {
      engineFailed(m.message);
      if (S.running) finishRun('crash', S.engineFailed);
      else { banner('<b>The program could not be loaded.</b> ' + esc(S.engineFailed) + ' Reload the page to try again.'); }
      return;
    }
    var r = S.active;
    if (!r || m.id !== r.id) return;
    if (m.type === 'stdout') termWrite('o', m.text);
    else if (m.type === 'stderr') termWrite('e', m.text);
    else if (m.type === 'triangulations') { if (!r.help) onTriangulations(m.lines || [m.line]); }
    else if (m.type === 'done') finishRun('done', null, m);
    else if (m.type === 'crash') finishRun('crash', m.message);
  }

  // ----------------------------------------------------------------------- run
  function startRun(help) {
    if (S.running) return;
    if (S.engineFailed) { banner('<b>The program could not be loaded.</b> ' + esc(S.engineFailed) + ' Reload the page to try again.'); return; }
    if (!worker) spawn();
    var text = help ? '' : currentText(), b = help ? {args: ['--help'], all: false, goal: 'unimodular'} : buildArgs();
    if (!help && !text.trim()) { $('input').focus(); return; }
    banner(null);
    var id = ++runSeq, now = performance.now();
    var run = {id: id, help: !!help, args: b.args, goal: b.goal, all: b.all, text: text, cmd: help ? 'unitrisat --help' : commandText(b.args),
      nondeg: b.args.indexOf('nondegenerate') >= 0 || b.args.indexOf('--simplices=nondegenerate') >= 0,
      t0: now, mark: now, cur: 0, total: 0, nDone: 0, finished: false, errLine: null, end: null, name: S.inputName, wantParse: 0};
    if (!help) {
      if (parseTimer) refreshInput();                            // an edit not yet read
      resetRows(); S.tri = 0; S.run = run;
      if (S.parse.pending) run.wantParse = S.parse.seq;          // the rows get their dimensions when the helper answers
      else if (!S.parse.error) { ensureRowsSoon(S.parse); run.total = S.parse.n; }
      helper.postMessage({t: 'reset', run: id});
    }
    S.running = true; S.active = run;
    termLine('sys cmdline', '$ ' + run.cmd);
    worker.postMessage({type: 'run', id: id, name: help ? 'input.txt' : S.inputName, input: text, args: b.args, terminal: true});
    $('run').disabled = true; $('cancel').disabled = false;
    $('bar').hidden = false; $('bar').className = 'bar unknown'; $('bar').firstElementChild.style.width = '';
    $('stale').hidden = true;
    tick(); tickTimer = setInterval(tick, 100);
    if (!help) { tableChanged(); showSelection(); }
  }
  function ensureRowsSoon(p) { fillRows(p, function () { tableChanged(); }); }

  function tick() {
    var r = S.active; if (!r) return;
    var t = fmtSec(performance.now() - r.t0), el = $('runstate');
    el.className = 'runstate';
    if (r.help) el.textContent = 'running \u00b7 ' + t;
    else if (!S.ready && !r.cur) el.textContent = 'loading program \u00b7 ' + t;
    else el.textContent = (r.total > 1 ? 'polytope ' + num(Math.max(1, r.cur)) + ' of ' + num(r.total) + ' \u00b7 ' : 'searching \u00b7 ') + t;
  }

  // Result lines of the program, one per polytope, in batches. A line can be
  // many megabytes, so the page does not read it: it notes the index and the
  // time and hands the lines to the helper.
  var INDEX = /^\{"index":(\d+)/;
  function onTriangulations(lines) {
    var r = S.run, now = performance.now(), share = (now - r.mark) / lines.length;
    r.mark = now;
    for (var k = 0; k < lines.length; k++) {
      var line = lines[k], m = INDEX.exec(line.length > 40 ? line.slice(0, 40) : line);
      if (!m) continue;
      var index = Number(m[1]);
      ensureRows(index);
      var row = S.rows[index - 1];
      row.got = true; row.ms = share; row.approx = lines.length > 1;
      for (var i = index - 2; i >= 0 && !S.rows[i].got && S.rows[i].st !== 'failed'; i--) setSt(S.rows[i], 'failed');
      r.cur = Math.max(r.cur, index); r.nDone++;
    }
    if (r.total > 1) { $('bar').className = 'bar'; r.barDirty = true; }
    helper.postMessage({t: 'lines', run: r.id, lines: lines});
  }

  function setSt(row, st) {
    var cls = function (s) { return s === 'found' ? 'found' : s === 'none' ? 'none' : s === 'queued' || s === 'running' ? null : 'other'; };
    var a = cls(row.st), b = cls(st);
    if (a) S.c[a]--; if (b) S.c[b]++;
    row.st = st; S.viewDirty = true;
  }

  function onRows(m) {                         // summaries from the helper: [index, status, points, triangulations, simplices, dim]
    if (!S.run || m.run !== S.run.id) return;
    var touched = false;
    for (var k = 0; k < m.items.length; k++) {
      var it = m.items[k], row;
      ensureRows(it[0]); row = S.rows[it[0] - 1];
      row.status = it[1]; row.nPts = it[2]; row.n = it[3]; row.nSimp = it[4] || null; row.dim = it[5];
      setSt(row, it[1] === 'ok' || (it[1] === 'capped' && row.n) ? (row.n ? 'found' : 'none') : it[1] === 'capped' ? 'stopped' : it[1] === 'reglimit' ? 'undecided' : it[1] === 'skipped' ? 'skipped' : 'failed');
      if (it[0] - 1 === S.sel) touched = true;
    }
    tableChanged();
    if (touched) { S.tri = 0; showSelection(); }
  }

  function setRunning(index, total) {        // from the progress frames of the report
    var r = S.run;
    if (!r || S.active !== r) return;
    if (total && total !== r.total) r.total = total;
    ensureRows(index);
    var row = S.rows[index - 1];
    if (row && row.st === 'queued' && !row.got) { setSt(row, 'running'); r.cur = Math.max(r.cur, index); tableChanged(); if (index - 1 === S.sel) showSelection(); }
  }

  function finishRun(how, message, m) {
    var r = S.active; if (!r) return;
    clearInterval(tickTimer);
    S.running = false; S.active = null; r.finished = true;
    termFlushPartial();
    var ms = performance.now() - r.t0, el = $('runstate'), t = fmtMs(ms);
    r.end = how;
    if (!r.help) {
      if (r.total) ensureRows(Math.min(r.total, 2000000));
      var rows = S.rows, any = false;
      for (var i = 0; i < rows.length; i++) {          // rows without a result line
        var row = rows[i];
        if (row.got) { any = true; continue; }
        if (how === 'done' && r.sawFinish) setSt(row, 'failed');
        else if (row.st === 'running') setSt(row, how === 'cancel' ? 'cancelled' : 'failed');
      }
      r.anyResult = any;
    }
    if (how === 'done') {
      r.exitCode = m.exitCode;
      if (m.exitCode === 0) { el.className = 'runstate good'; el.textContent = 'finished in ' + t; }
      else {
        el.className = 'runstate bad';
        el.textContent = m.exitCode === 2 ? 'wrong flags: see the output' : 'failed: see the output';
        termLine('sys', '(exit code ' + m.exitCode + ')');
        if (!r.help) banner('<b>' + (m.exitCode === 2 ? 'The program did not accept the flags.' : r.sawFinish ? 'Some polytopes failed.' : 'The program did not accept the input.') + '</b> ' +
          esc((r.errLine || 'See the program output.').replace(/^error:\s*\/?/i, '')), m.exitCode !== 2 && r.sawFinish);
      }
    } else if (how === 'cancel') {
      el.className = 'runstate'; el.textContent = 'cancelled after ' + t;
      termLine('sys', '(cancelled after ' + t + ')');
    } else {
      el.className = 'runstate bad'; el.textContent = 'stopped unexpectedly after ' + t;
      termLine('e err', 'crash: ' + message);
      var oom = /memory/i.test(message);
      banner('<b>' + (oom ? 'Out of memory.' : 'The program stopped unexpectedly.') + '</b> ' + esc(message.replace(/^out of memory:\s*/i, '').replace(/^./, function (c) { return c.toUpperCase(); })) +
        (/[.!]$/.test(message) ? '' : '.') + ' Results up to this point are kept. This input is a case for the native program: <code>' + esc(r.cmd) + '</code>');
      if (worker) { worker.terminate(); worker = null; }
      if (!S.engineFailed) spawn();
    }
    $('cancel').disabled = true; $('bar').hidden = true;
    $('run').disabled = !currentText().trim();
    if (!r.help) {
      tableChanged(); showSelection(); markStale();
      if (window.matchMedia('(max-width: 700px)').matches && how !== 'cancel') document.querySelector('.pane-table').scrollIntoView({behavior: 'smooth', block: 'start'});
    }
  }

  function cancelRun() {
    if (!S.running) return;
    if (worker) { worker.terminate(); worker = null; }      // at once; what the program had sent before stays valid
    finishRun('cancel');
    spawn();
  }

  function banner(html, warnish) {
    var el = $('banner');
    el.hidden = !html; el.className = 'banner' + (warnish ? ' warnish' : '');
    el.innerHTML = html || '';
  }

  // ------------------------------------------------------------------ terminal
  // A line log that understands the two things the program's live report uses:
  // "cursor up n lines, erase below" (a redrawn progress frame) and its colours.
  var T = {lines: [], partial: {o: '', e: ''}, rendered: 0, dropped: 0, dirty: false, MAX: 3000, old: [], oldDropped: 0};   // old: text of the lines no longer on the page
  var FRAME = /\x1b\[(\d+)A\x1b\[J/;

  // The program's codes: 0 reset, 1 bold, 4 underlined, 31 red, 32 green, 33 yellow.
  var SGR = {'1': 'b', '4': 'u', '31': 'r', '32': 'g', '33': 'y'};
  function ansiHtml(s) {
    var out = '', on = {}, open = false, re = /\x1b\[([0-9;]*)m/g, last = 0, m;
    function span() {
      if (open) { out += '</span>'; open = false; }
      var c = Object.keys(on).join(' ');
      if (c) { out += '<span class="' + c + '">'; open = true; }
    }
    while ((m = re.exec(s))) {
      out += esc(s.slice(last, m.index)); last = re.lastIndex;
      var codes = m[1] === '' ? ['0'] : m[1].split(';');
      for (var i = 0; i < codes.length; i++) {
        var k = String(Number(codes[i]));
        if (k === '0') on = {};
        else if (SGR[k]) { if (k[0] === '3') { delete on.r; delete on.g; delete on.y; } on[SGR[k]] = 1; }
      }
      span();
    }
    out += esc(s.slice(last));
    return open ? out + '</span>' : out;
  }
  function plain(s) { return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''); }

  function pushLine(cls, raw) {
    var text = plain(raw);
    T.lines.push({c: cls, t: text, h: raw.indexOf('\x1b') >= 0 ? ansiHtml(raw.replace(/\x1b\[(?![0-9;]*m)[0-9;]*[A-Za-z]/g, '')) : null});
    if (T.lines.length > T.MAX + 1000) {                // keep the page light; the full log stays available for Copy and Save
      var gone = T.lines.splice(0, T.lines.length - T.MAX), texts = new Array(gone.length);
      for (var g = 0; g < gone.length; g++) texts[g] = gone[g].t;
      T.old.push(texts.join('\n') + '\n'); T.dropped += gone.length; T.rendered = 0; T.reset = true;
      if (T.old.length > 4000) { T.old.splice(0, 1000); T.oldDropped++; }
    }
    return text;
  }
  function termLine(cls, text) { pushLine(cls, text); termDirty(); }
  function termDirty() { if (!T.dirty) { T.dirty = true; requestAnimationFrame(termFlush); } }

  function dropStdout(n) {
    T.partial.o = '';
    for (var i = T.lines.length - 1; i >= 0 && n > 0; i--) {
      if (T.lines[i].c === 'o') { T.lines.splice(i, 1); n--; T.rendered = Math.min(T.rendered, i); }
      else if (T.lines[i].c.indexOf('sys') === 0) break;
    }
  }

  function termWrite(stream, text) {
    var r = S.active;
    if (r && !r.started) { r.started = true; r.mark = performance.now(); }
    if (text.length > 200000) {                // a flood in one piece: read it in slices
      var parts = [], at = 0;
      while (at < text.length) { var nl = text.indexOf('\n', at + 100000); if (nl < 0) nl = text.length - 1; parts.push(text.slice(at, nl + 1)); at = nl + 1; }
      (function next(i) { if (i < parts.length && S.active === r) { termWrite(stream, parts[i]); setTimeout(function () { next(i + 1); }, 0); } })(0);
      return;
    }
    if (stream === 'o') {
      var parts = text.split(FRAME);                // [text, n, text, n, text …]
      for (var i = 0; i < parts.length; i++) {
        if (i % 2) { dropStdout(Number(parts[i])); continue; }
        if (parts[i]) appendText('o', parts[i], r);
      }
    } else appendText('e', text, r);
    termDirty();
  }
  function appendText(stream, text, r) {
    var buf = T.partial[stream] + text, lines = buf.split('\n');
    T.partial[stream] = lines.pop();
    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i].replace(/\r$/, ''), cls = stream;
      if (stream === 'e') { if (/^\s*(error|crash|panic|thread .* panicked)/i.test(plain(raw))) cls = 'e err'; else if (T.errOpen && /^\s/.test(raw)) cls = 'e err'; T.errOpen = cls === 'e err'; }
      var t = pushLine(cls, raw);
      if (!r || r.help) continue;
      if (stream === 'o') {
        var m = /^Polytope: (\d+)\/(\d+)/.exec(t);
        if (m) setRunning(Number(m[1]), Number(m[2]));
        else if (t.indexOf('Run finished') === 0) r.sawFinish = true;
      } else if (!r.errLine) { if (/^\s*error/i.test(t)) { r.errLine = t.trim(); r.errMore = 1; } }
      else if (r.errMore && /^\s+\S/.test(t)) { r.errLine += (/[.:]$/.test(r.errLine) ? ' ' : ': ') + t.trim(); r.errMore = 0; }   // the line that says where
      else r.errMore = 0;
    }
  }
  function termFlushPartial() {
    ['o', 'e'].forEach(function (s) { if (T.partial[s]) { pushLine(s, T.partial[s]); T.partial[s] = ''; } });
    termDirty();
  }
  function termFlush() {
    T.dirty = false;
    var el = $('term'), stick = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (S.run && S.run.barDirty) { S.run.barDirty = false; $('bar').firstElementChild.style.width = (100 * S.run.nDone / S.run.total).toFixed(1) + '%'; }
    if (T.reset) {
      el.textContent = ''; T.reset = false; T.rendered = 0;
      if (T.dropped) { var note = document.createElement('div'); note.className = 'sys note'; note.textContent = '[' + num(T.dropped) + ' earlier lines are not shown; Copy and Save include them]'; el.appendChild(note); }
    }
    var ph = el.querySelector('.ph'); if (ph && T.lines.length) ph.remove();
    var extra = T.dropped ? 1 : 0;
    while (el.childElementCount > T.rendered + extra) el.lastElementChild.remove();
    var frag = document.createDocumentFragment();
    for (var i = T.rendered; i < T.lines.length; i++) {
      var l = T.lines[i], d = document.createElement('div');
      d.className = l.c;
      if (l.h !== null) d.innerHTML = l.h; else d.textContent = l.t;
      frag.appendChild(d);
    }
    el.appendChild(frag); T.rendered = T.lines.length;
    if (!T.lines.length) termPlaceholder();
    if (stick) el.scrollTop = el.scrollHeight;
  }
  function termPlaceholder() {
    $('term').innerHTML = '<div class="ph">The report of the program appears here while it runs,\nexactly as in a terminal.</div>';
  }
  function termParts() {
    var cur = new Array(T.lines.length);
    for (var i = 0; i < cur.length; i++) cur[i] = T.lines[i].t;
    return (T.oldDropped ? ['[the oldest lines of this log were dropped]\n'] : []).concat(T.old, [cur.join('\n') + '\n']);
  }
  function termClear() { T.lines = []; T.old = []; T.oldDropped = 0; T.partial = {o: '', e: ''}; T.rendered = 0; T.dropped = 0; T.reset = true; termDirty(); }

  // --------------------------------------------------------------------- table
  var ROWH = 26, tableDirty = false;
  function tableChanged() { if (!tableDirty) { tableDirty = true; requestAnimationFrame(renderTable); } }

  function inFilter(row) {
    var st = row.st;
    return S.filter === 'all' || (S.filter === 'found' ? st === 'found' : S.filter === 'none' ? st === 'none' : st !== 'found' && st !== 'none' && st !== 'queued' && st !== 'running');
  }
  var viewBuilt = 0;
  function buildView(force) {
    if (S.filter === 'all') { S.view = null; S.viewDirty = false; return; }
    if (!force && (!S.viewDirty || performance.now() - viewBuilt < 250)) return;       // not on every frame of a run
    var v = [], rows = S.rows;
    for (var i = 0; i < rows.length; i++) if (inFilter(rows[i])) v.push(i);
    S.view = v; S.viewDirty = false; viewBuilt = performance.now();
  }
  function viewLen() { return S.view ? S.view.length : S.rows.length; }
  function viewRow(k) { return S.view ? S.view[k] : k; }
  function viewPos(i) {            // the view is sorted
    if (!S.view) return i;
    var lo = 0, hi = S.view.length - 1;
    while (lo <= hi) { var mid = (lo + hi) >> 1; if (S.view[mid] === i) return mid; if (S.view[mid] < i) lo = mid + 1; else hi = mid - 1; }
    return -1;
  }

  function renderChips() {
    var c = {all: S.rows.length, found: S.c.found, none: S.c.none, other: S.c.other}, el = $('chips'), html = '';
    if (S.run && (c.found + c.none + c.other > 0) && c.all > 1) {
      [['all', 'all', c.all], ['found', 'found', c.found], ['none', 'none', c.none], ['other', 'other', c.other]].forEach(function (x) {
        if (x[0] !== 'all' && !x[2] && S.filter !== x[0]) return;
        html += '<button type="button" class="chip s-' + x[0] + '" data-f="' + x[0] + '" aria-pressed="' + (S.filter === x[0]) + '"' +
          (x[0] === 'other' ? ' title="stopped, failed, skipped or cancelled"' : '') + '>' + (x[0] === 'all' ? '' : '<i></i>') + x[1] + ' <b>' + num(x[2]) + '</b></button>';
      });
    }
    if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  }

  function renderTable() {
    tableDirty = false;
    var body = $('tbody');
    ROWH = parseFloat(getComputedStyle(body).getPropertyValue('--rowh')) || 26;
    if (S.filter !== 'all') { buildView(false); if (S.viewDirty) setTimeout(tableChanged, 260); }
    renderChips();
    var n = viewLen(), top = body.scrollTop, h = body.clientHeight || 300;
    $('tspacer').style.height = n * ROWH + 'px';
    var digits = String(S.rows.length).length;
    if (digits !== body._digits) { body._digits = digits; body.parentNode.style.setProperty('--idxw', Math.max(32, Math.ceil(digits * 7.3) + 11) + 'px'); }
    body.style.setProperty('--rows-h', Math.max(64, n * ROWH + 4) + 'px');
    var empty = $('table-empty');
    empty.hidden = n > 0;
    if (!n) empty.textContent = S.rows.length ? 'No polytope with this result.' : S.parse.error ? 'The input is not valid yet: see line ' + S.parse.error.line + '.' : 'Enter points on the left, or pick an example.';
    var a = Math.max(0, Math.floor(top / ROWH) - 4), b = Math.min(n, Math.ceil((top + h) / ROWH) + 4), html = '';
    for (var k = a; k < b; k++) {
      var i = viewRow(k), r = S.rows[i], simp = r.nSimp, has = r.nPts != null;
      var pts = has ? r.nPts : r.nIn;
      html += '<div class="trow st-' + r.st + (i === S.sel ? ' cur' : '') + '" role="option" id="row-' + i + '" aria-selected="' + (i === S.sel) + '" data-i="' + i + '"' +
        (r.status === 'capped' && r.n ? ' title="A limit ended the search: there may be more triangulations"' : ST_TITLE[r.st] ? ' title="' + ST_TITLE[r.st] + '"' : '') + '>' +
        '<span class="c-idx">' + r.idx + '</span><span class="c-dim">' + (r.dim == null ? '' : r.dim) + '</span>' +
        '<span class="c-pts"' + (has ? '' : ' title="points entered; the lattice points are counted by the search"') + '>' + (pts == null ? '' : has ? num(pts) : '<i class="pre">' + num(pts) + '</i>') + '</span>' +
        '<span class="c-sim">' + (simp == null ? '' : num(simp)) + '</span>' +
        '<span class="c-status">' + (ST_TEXT[r.st] || (S.run ? '\u2013' : 'not run yet')) + '</span>' +
        '<span class="c-n">' + (r.n == null ? '' : (r.status === 'capped' && r.n ? '\u2265\u202f' : '') + num(r.n)) + '</span>' +
        '<span class="c-time">' + (r.approx && r.ms != null ? '~' : '') + fmtMs(r.ms) + '</span></div>';
    }
    var rows = $('trows');
    rows.style.transform = 'translateY(' + a * ROWH + 'px)';
    rows.innerHTML = html;
    body.setAttribute('aria-activedescendant', S.rows.length ? 'row-' + S.sel : '');
  }

  function select(i, scroll) {
    if (i < 0 || i >= S.rows.length) return;
    S.sel = i; S.tri = 0;
    if (scroll) {
      var body = $('tbody'), k = viewPos(i);
      if (k >= 0) {
        if (k * ROWH < body.scrollTop) body.scrollTop = k * ROWH;
        else if ((k + 1) * ROWH > body.scrollTop + body.clientHeight) body.scrollTop = (k + 1) * ROWH - body.clientHeight;
      }
    }
    tableChanged(); showSelection();
  }

  // -------------------------------------------------------------------- viewer
  // The page knows the summary of the selected polytope and shows it at once;
  // points, simplices, text and picture buffers come from the helper (onView).
  var plot = null, viewSeq = 0;
  function nounFor(run) {
    var g = GOALS[run ? run.goal : radio('goal')].noun;
    return run && run.nondeg ? g.replace('unimodular ', '').replace('quadratic', 'regular flag') : g;
  }
  function stageMsg(html) { $('stage').classList.add('has-msg'); $('stage-msg').innerHTML = html; }
  function stagePlot() { $('stage').classList.remove('has-msg'); }
  function facts(row, nSimp) {
    var bits = [];
    if (row.dim != null) bits.push('dimension ' + row.dim);
    if (row.nPts != null) bits.push(plural(row.nPts, 'lattice point'));
    else if (row.nIn != null) bits.push(plural(row.nIn, 'point') + ' entered');
    if (nSimp) bits.push(plural(nSimp, 'simplex', 'simplices'));
    $('view-facts').innerHTML = bits.join(' <span class="dimmed">\u00b7</span> ');
  }
  function askView(row, textOnly, withInput) {
    helper.postMessage({t: 'view', seq: ++viewSeq, run: S.run ? S.run.id : 0, index: row.idx, tri: S.tri, fmt: $('fmt').value, textOnly: !!textOnly, withInput: !!withInput});
  }
  function clearView() {
    S.shown = null; S.sim = -1; S.hidden = new Set(); S.isolate = false;
    $('tools').classList.add('off'); $('plot-note').textContent = ''; setText('');
  }

  function showSelection() {
    var row = S.rows[S.sel], r = S.run, title = $('view-title');
    var hasTri = !!(row && row.n);
    $('tri-stepper').hidden = !(hasTri && row.n > 1);
    viewSeq++;                                                  // answers still on their way are out of date
    if (!row) {
      title.textContent = 'Triangulation'; $('view-facts').textContent = '';
      clearView();
      if (plot) plot.setData(null);
      if (S.parse.error) { stageMsg('<p class="big">The input is not valid yet</p><p>Line ' + num(S.parse.error.line) + ': ' + esc(S.parse.error.text) + '</p>'); return; }
      if (S.parse.pending && currentText().trim()) { stageMsg('<p class="big">Reading the input\u2026</p>'); return; }
      stageMsg('<p class="big">Triangulations of lattice polytopes</p><ol><li>Enter the vertices of a polytope, or pick an example.</li><li>Choose the kind of triangulation and press <b>Run</b>.</li><li>Turn the result here, or copy it in the format you need.</li></ol>');
      return;
    }
    title.textContent = 'Polytope ' + num(row.idx);
    facts(row, hasTri ? row.nSimp : 0);
    if (hasTri) {
      S.tri = Math.min(S.tri, row.n - 1);
      $('tri-num').value = S.tri + 1; $('tri-num').max = row.n;
      $('tri-of').textContent = 'of ' + num(row.n) + (row.status === 'capped' ? '+' : '');
      askView(row);                                             // the old picture stays until the new one is ready
      return;
    }
    clearView();
    var st = row.st, noun = nounFor(r);
    if (st === 'none') {
      stageMsg('<p class="big bad">No ' + noun + ' exists</p><p>The search was complete, so this is a proof and not a timeout.' +
        (r && r.goal !== 'unimodular' ? ' The polytope may still have a triangulation of a weaker kind: choose another target and run again.' : '') + '</p>');
    } else if (st === 'stopped') {
      stageMsg('<p class="big warnish">Stopped before an answer</p><p>The time limit ended the search for a ' + noun + '. Nothing is known about this polytope yet: raise the limit, or use the native program.</p>');
    } else if (st === 'undecided') {
      stageMsg('<p class="big warnish">Undecided</p><p>The limit on regularity tests was reached before a ' + noun + ' was found.</p>');
    } else if (st === 'failed' || st === 'skipped') {
      stageMsg('<p class="big bad">This polytope ' + (st === 'failed' ? 'failed' : 'was skipped') + '</p><p>The program output says why.</p>');
    } else if (st === 'cancelled') {
      stageMsg('<p class="big">Cancelled</p><p>The search for this polytope was cancelled.</p>');
    } else if (row.got) {
      stageMsg('<p class="big">Reading the result\u2026</p>');
    } else if (st === 'running' || (S.running && S.active === r && st === 'queued')) {
      stageMsg('<p class="big">' + (st === 'running' ? 'Searching\u2026' : 'Waiting for its turn') + '</p><p>Looking for a ' + noun + ' of polytope ' + num(row.idx) + '.</p>');
    } else if (r && r.finished && r.end === 'done') {
      stageMsg('<p class="big">No result</p><p>The run ended before polytope ' + num(row.idx) + ' was searched. The program output says why.</p>');
    } else if (r && r.finished) {
      stageMsg('<p class="big">Not searched</p><p>The run ended before it reached polytope ' + num(row.idx) + '.</p>');
    } else if (plot && plot.ok && (row.dim === 2 || row.dim === 3)) {
      askView(row, false, true);                                // the points as entered
    } else {
      stageMsg('<p class="big">Not run yet</p><p>' + (row.dim > 3 ? 'Polytope ' + num(row.idx) + ' has dimension ' + row.dim + ': there will be no picture, but the triangulation as text.' : 'Press Run to search for a ' + noun + '.') + '</p>');
    }
  }

  function onView(v) {
    if (v.seq !== viewSeq) return;
    var row = S.rows[S.sel];
    if (!row || row.idx !== v.index) return;
    if (v.textOnly || (S.shown && S.shown.textOnlyPending)) { /* fall through: the text is set below */ }
    var drawable = !!v.geom && plot && plot.ok, r = S.run;
    if (v.kind === 'input') {
      clearView();
      if (!drawable) { stageMsg('<p class="big">Not run yet</p><p>Press Run to search for a ' + nounFor(r) + '.</p>'); return; }
      stagePlot();
      plot.setData({key: 'in:' + v.index, dim: v.dim, axes: !v.projected, points: v.points, geom: v.geom});
      $('plot-note').textContent = 'the points you entered, not yet triangulated';
      $('stage').classList.add('bare');
      return;
    }
    if (v.kind !== 'result' || !v.simplices) return;
    var nS = v.simplices.length / v.k, d = v.k - 1, keep = S.shown && S.shown.idx === v.index && S.shown.tri === v.tri && S.shown.run === (r ? r.id : 0);
    if (!keep) { S.sim = -1; S.hidden = new Set(); S.isolate = false; }
    S.shown = {idx: v.index, run: r ? r.id : 0, tri: v.tri, k: v.k, n: nS, simplices: v.simplices, fv: v.fv, text: v.text, total: v.nTris};
    facts(row, nS);
    setText(v.text);
    if (v.geom === undefined && keep) return;                  // only the format changed
    $('tools').classList.toggle('off', !drawable);
    if (drawable) {
      stagePlot();
      plot.setData({key: S.shown.run + ':' + v.index, dim: d, axes: !v.projected, points: v.points, geom: v.geom});
      $('plot-note').textContent = (v.projected ? 'drawn in its affine hull (orthogonal projection)' + (v.fv ? ' \u00b7 ' : '') : '') + (v.fv ? 'f-vector (' + v.fv.join(', ') + ')' : '');
      $('stage').classList.remove('bare');
      syncSimplex();
    } else {
      $('plot-note').textContent = '';
      var why = d > 3 ? 'No picture in dimension ' + d : d < 2 ? 'Nothing to draw in dimension ' + d : 'The picture needs WebGL, which this browser does not provide';
      stageMsg('<p class="big">' + why + '</p><p>' + (d > 3 ? 'A triangulation of a ' + d + '-dimensional polytope cannot be drawn faithfully. Its data are below, ready to copy.' : 'The simplices are listed below.') + '</p>' +
        '<dl class="kv"><dt>lattice points</dt><dd>' + num(v.nPoints) + '</dd><dt>simplices</dt><dd>' + num(nS) + ' with ' + v.k + ' vertices each</dd>' +
        (v.fv ? '<dt>f-vector</dt><dd>(' + v.fv.join(', ') + ')</dd>' : '') +
        (v.nTris > 1 ? '<dt>triangulations</dt><dd>' + num(v.nTris) + (row.status === 'capped' ? ' or more' : '') + '</dd>' : '') + '</dl>');
    }
  }

  function setText(t) {
    var long = t.length > TEXT_CAP;
    $('tri-text').value = long ? t.slice(0, t.lastIndexOf('\n', TEXT_CAP) + 1) + '\u2026 (' + num(t.length - TEXT_CAP) + ' more characters: Copy and Download give all of it)\n' : t;
    var off = !t;
    $('btn-copy-tri').disabled = off; $('btn-dl-tri').disabled = off;
    $('btn-dl-poly').disabled = !S.shown;
    $('btn-dl-all').disabled = $('btn-dl-table').disabled = !(S.run && (S.c.found + S.c.none + S.c.other > 0));
    $('tri-text').placeholder = S.rows.length ? 'The triangulation of the selected polytope appears here.' : '';
  }

  var EXT = {indices: 'txt', coords: 'json', json: 'json', julia: 'jl', python: 'py', sage: 'sage', polymake: 'pl', m2: 'm2'};
  function baseName() { return 'unitrisat-' + ((S.run && S.run.name) || 'input').replace(/\.[A-Za-z0-9]+$/, '').replace(/[^A-Za-z0-9_-]+/g, '_'); }

  // -------------------------------------------------------- simplices in the plot
  function simplexAt(i) { var sh = S.shown; return Array.prototype.slice.call(sh.simplices, i * sh.k, (i + 1) * sh.k); }
  function syncSimplex() {
    var sh = S.shown, n = sh ? sh.n : 0, of = $('sim-of'), v = $('sim-verts');
    if (!plot || !sh) return;
    if (S.isolate && S.sim >= 0) { S.hidden = new Set(); for (var i = 0; i < n; i++) if (i !== S.sim) S.hidden.add(i); }
    plot.setHidden(S.hidden); plot.setSelected(S.sim);
    var hid = S.isolate ? 0 : S.hidden.size;
    of.textContent = S.sim >= 0 ? num(S.sim + 1) + ' of ' + num(n) : 'none';
    if (S.sim >= 0) {
      var c = TriPlot.colorOf(S.sim).map(function (x) { return Math.round(x * 255); });
      v.innerHTML = '<i style="background:rgb(' + c.join(',') + ')"></i>points ' + simplexAt(S.sim).join(' ');
    } else v.textContent = hid ? plural(hid, 'simplex', 'simplices') + ' hidden' : 'click a simplex';
    $('sim-hide').disabled = S.sim < 0 || S.isolate || S.hidden.has(S.sim);
    $('sim-iso').disabled = S.sim < 0; $('sim-iso').setAttribute('aria-pressed', String(S.isolate));
    $('sim-all').disabled = !S.hidden.size && !S.isolate;
  }
  function stepSimplex(dir) {
    var sh = S.shown; if (!sh || !sh.n) return;
    var n = sh.n, i = S.sim;
    for (var tries = 0; tries < n; tries++) {
      i = i < 0 ? (dir > 0 ? 0 : n - 1) : (i + dir + n) % n;
      if (S.isolate || !S.hidden.has(i)) break;
    }
    S.sim = i; syncSimplex();
  }
  function stepTri(to) {
    var row = S.rows[S.sel]; if (!row || !row.n) return;
    S.tri = ((to % row.n) + row.n) % row.n;
    showSelection();
  }

  // ---------------------------------------------------------------------- wire
  function openTerms(id) {
    var d = $('dlg-terms');
    d.querySelectorAll('dt.mark').forEach(function (x) { x.classList.remove('mark'); });
    if (!d.open) d.showModal();
    var t = id && $(id);
    if (t) { t.classList.add('mark'); t.scrollIntoView({block: 'start'}); } else d.scrollTop = 0;
  }

  function init() {
    var ex = $('examples');
    ex.innerHTML = '<option value="">Examples\u2026</option>' + EXAMPLES.map(function (e) { return '<option value="' + e.id + '">' + esc(e.label) + '</option>'; }).join('');
    ex.addEventListener('change', function () {
      var e = EXAMPLES.filter(function (x) { return x.id === ex.value; })[0];
      if (!e) return;
      setRadio('goal', e.goal); setRadio('find', 'first');
      setInput(e.text, e.name);
    });
    $('btn-open').addEventListener('click', function () { $('file').click(); });
    $('file').addEventListener('change', function () { loadFile(this.files[0]); this.value = ''; });
    $('input').addEventListener('input', function () { if ($('examples').value) { $('examples').value = ''; S.inputName = 'input.txt'; } scheduleParse(); });

    var depth = 0, drop = $('drop');
    var hasFiles = function (e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0; };
    document.addEventListener('dragenter', function (e) { if (hasFiles(e)) { depth++; drop.classList.add('dragging'); e.preventDefault(); } });
    document.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
    document.addEventListener('dragleave', function (e) { if (hasFiles(e) && --depth <= 0) { depth = 0; drop.classList.remove('dragging'); } });
    document.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; drop.classList.remove('dragging');
      loadFile(e.dataTransfer.files[0]);
    });

    ['goal', 'find'].forEach(function (n) { document.querySelectorAll('input[name=' + n + ']').forEach(function (el) { el.addEventListener('change', updateCommand); }); });
    ['solver', 'simplices', 'timeout', 'maxsol', 'extra'].forEach(function (id) { $(id).addEventListener('input', updateCommand); });
    document.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('[data-term]');
      if (t) openTerms(t.dataset.term);
      var m = $('dl-menu');
      if (m.open && !m.contains(e.target)) m.open = false;
    });
    $('btn-terms').addEventListener('click', function () { openTerms(null); });
    var about = function () { $('dlg-about').showModal(); };
    $('btn-about').addEventListener('click', about);
    document.querySelectorAll('dialog').forEach(function (d) { d.addEventListener('click', function (e) { if (e.target === d) d.close(); }); });
    $('btn-help').addEventListener('click', function () { startRun(true); $('term').scrollIntoView({block: 'nearest'}); });

    $('btn-copy-cmd').addEventListener('click', function () { copyText($('cmd').dataset.text, 'Command'); });
    $('run').addEventListener('click', function () { startRun(false); });
    $('cancel').addEventListener('click', cancelRun);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); startRun(false); return; }
      if (e.target.closest && e.target.closest('input, textarea, select, dialog')) return;
      if (e.key === ']') stepSimplex(1); else if (e.key === '[') stepSimplex(-1);
    });

    // table
    var body = $('tbody');
    body.addEventListener('scroll', tableChanged, {passive: true});
    body.addEventListener('click', function (e) { var r = e.target.closest('.trow'); if (r) select(Number(r.dataset.i)); });
    body.addEventListener('keydown', function (e) {
      var n = viewLen(), k = viewPos(S.sel), page = Math.max(1, Math.floor(body.clientHeight / ROWH) - 1), to = null;
      if (!n) return;
      if (e.key === 'ArrowDown') to = k < 0 ? 0 : k + 1; else if (e.key === 'ArrowUp') to = k < 0 ? 0 : k - 1;
      else if (e.key === 'PageDown') to = k + page; else if (e.key === 'PageUp') to = k - page;
      else if (e.key === 'Home') to = 0; else if (e.key === 'End') to = n - 1;
      if (to === null) return;
      e.preventDefault();
      select(viewRow(Math.max(0, Math.min(n - 1, to))), true);
    });
    $('chips').addEventListener('click', function (e) {
      var b = e.target.closest('.chip'); if (!b) return;
      S.filter = b.dataset.f; buildView(true); body.scrollTop = 0;
      if (S.view && S.view.length && viewPos(S.sel) < 0) select(S.view[0]);
      tableChanged();
    });
    if (window.ResizeObserver) new ResizeObserver(tableChanged).observe(body);

    // terminal
    $('btn-copy-term').addEventListener('click', function () { copyText(termParts().join(''), 'Output'); });
    $('btn-clear-term').addEventListener('click', termClear);
    termPlaceholder();

    // viewer
    plot = new TriPlot($('plot'));
    plot.onPick = function (i) { if (!S.shown) return; S.sim = i; if (i < 0 && S.isolate) { S.isolate = false; S.hidden = new Set(); } syncSimplex(); };
    var opts = function () {
      plot.set({explode: Number($('o-explode').value), opacity: Number($('o-opacity').value), edges: $('o-edges').checked, points: $('o-points').checked,
        labels: $('o-labels').value, perSimplex: $('o-colors').checked, light: $('o-light').checked});
      $('stage').classList.toggle('light', $('o-light').checked);
    };
    ['o-explode', 'o-opacity', 'o-edges', 'o-points', 'o-labels', 'o-colors', 'o-light'].forEach(function (id) { $(id).addEventListener('input', opts); });
    opts();
    $('btn-reset').addEventListener('click', function () { plot.resetView(); });
    $('btn-png').addEventListener('click', function () {
      var row = S.rows[S.sel];
      plot.toBlob(function (b) { if (b && row) download(baseName() + '-p' + row.idx + (S.shown ? '-t' + (S.shown.tri + 1) : '') + '.png', b); else toast('The picture could not be saved'); });
    });
    $('sim-prev').addEventListener('click', function () { stepSimplex(-1); });
    $('sim-next').addEventListener('click', function () { stepSimplex(1); });
    $('sim-hide').addEventListener('click', function () {
      if (S.sim < 0) return;
      S.hidden.add(S.sim);
      var was = S.sim; stepSimplex(1); if (S.sim === was || S.hidden.has(S.sim)) S.sim = -1;
      syncSimplex();
    });
    $('sim-iso').addEventListener('click', function () { S.isolate = !S.isolate; if (!S.isolate) S.hidden = new Set(); syncSimplex(); });
    $('sim-all').addEventListener('click', function () { S.isolate = false; S.hidden = new Set(); syncSimplex(); });
    $('tri-prev').addEventListener('click', function () { stepTri(S.tri - 1); });
    $('tri-next').addEventListener('click', function () { stepTri(S.tri + 1); });
    $('tri-num').addEventListener('change', function () { var v = Math.floor(Number(this.value)), row = S.rows[S.sel]; if (v >= 1 && row && row.n) stepTri(Math.min(v, row.n) - 1); });

    $('fmt').addEventListener('change', function () { var row = S.rows[S.sel]; if (S.shown && row) { viewSeq++; askView(row, true); } });
    $('btn-copy-tri').addEventListener('click', function () { if (S.shown) copyText(S.shown.text, 'Triangulation'); });
    $('btn-dl-tri').addEventListener('click', function () {
      if (S.shown) download(baseName() + '-p' + S.shown.idx + '-t' + (S.shown.tri + 1) + '.' + EXT[$('fmt').value], S.shown.text);
    });
    $('btn-dl-poly').addEventListener('click', function () {
      var sh = S.shown; $('dl-menu').open = false;
      if (sh) helperAsk({t: 'export', what: 'poly', index: sh.idx}, function (m) { download(baseName() + '-p' + sh.idx + '.json', m.blob); });
    });
    $('btn-dl-all').addEventListener('click', function () {
      $('dl-menu').open = false; toast('Preparing the file\u2026');
      helperAsk({t: 'export', what: 'all'}, function (m) { download(baseName() + '.jsonl', m.blob); });
    });
    $('btn-dl-table').addEventListener('click', function () {
      var parts = ['# idx\tdim\tpoints\tsimplices\tresult\tfound\tms\n'], rows = S.rows, name = baseName() + '.tsv';
      $('dl-menu').open = false;
      sliced(rows.length, function (a, b) {
        var out = '';
        for (var i = a; i < b; i++) {
          var r = rows[i];
          out += [r.idx, r.dim == null ? '' : r.dim, r.nPts == null ? '' : r.nPts, r.nSimp || '', ST_TEXT[r.st] || 'not run', r.n == null ? '' : r.n, r.ms == null ? '' : r.ms.toFixed(1)].join('\t') + '\n';
        }
        parts.push(out);
      }, function () { download(name, new Blob(parts, {type: 'text/tab-separated-values'})); });
    });
    $('btn-save-term').addEventListener('click', function () { download(baseName() + '-log.txt', new Blob(termParts(), {type: 'text/plain'})); });

    // start with the cube, so that Run does something at once
    ex.value = 'cube'; setRadio('goal', EXAMPLES[0].goal);
    spawnHelper();
    setInput(EXAMPLES[0].text, EXAMPLES[0].name);
    spawn();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  // for the browser console and the tests
  window.__unitrisat = {state: S, term: T, plot: function () { return plot; },
    dump: function (index) { return new Promise(function (res) { helperAsk({t: 'dump', index: index}, function (m) { res(m.line); }); }); }};
})();
