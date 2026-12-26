// UniTriSat web page: second worker. Everything that could take long and is
// not the search itself happens here, so that the page stays responsive:
// reading the input text, reading the result lines of the program (which can
// be many megabytes), building the texts to copy or download and the
// geometry for the picture. The page keeps only one small record per polytope.
//
//   page -> helper                             helper -> page
//   {t:'parse', seq, text}                     {t:'parsed', seq, n, dims, counts, lo, hi, error}
//   {t:'reset', run}                           -
//   {t:'lines', run, lines}                    {t:'rows', run, items: [[index, status, points, triangulations, simplices, dim], …]}
//   {t:'view', seq, run, index, tri, fmt}      {t:'view', seq, …}   (points, simplices, f-vector, text, geometry)
//   {t:'export', id, what, …}                  {t:'export', id, blob}
//   {t:'dump', id, index}                      {t:'dump', id, line}  (tests)
'use strict';

var input = {text: '', starts: null, ends: null};    // character ranges of the records of the last parse
var store = {run: 0, res: []};                        // results of the current run, by index - 1
var out = [], outTimer = 0, lastFlush = 0;

// ------------------------------------------------------------------ input
// Mirrors the reader of the program closely enough for the summary: blocks of
// rows of integers, or one nested list per line; # starts a comment line.
// The program itself has the last word and prints its own message.
var INT = /^[+-]?[0-9]+$/;

function parseRecordText(text) {          // one record -> points
  var t = text.replace(/[\r\t\v\f]/g, ' ').trim();
  if (t[0] === '[') { try { return JSON.parse(t); } catch (e) { return []; } }
  return t.split('\n').map(function (l) { return l.trim().split(/ +/).map(Number); });
}

function parseInput(text) {
  var n = 0, dims = [], counts = [], starts = [], ends = [], error = null;
  var pos = 0, len = text.length, lineNo = 0, cur = null;
  var close = function (end) {
    if (!cur) return;
    dims.push(affineBasis(cur.pts).length); counts.push(cur.pts.length); starts.push(cur.start); ends.push(end); n++; cur = null;
  };
  while (pos < len && !error) {
    var nl = text.indexOf('\n', pos); if (nl < 0) nl = len;
    var raw = text.slice(pos, nl), line = raw.replace(/[\r\t\v\f]/g, ' ').trim();
    lineNo++;
    if (line === '' || line[0] === '#') close(pos);
    else if (line[0] === '[') {
      close(pos);
      var rows;
      try { rows = JSON.parse(line); } catch (e) { rows = null; }
      var ok = Array.isArray(rows) && rows.length > 0 && rows.every(function (r) {
        return Array.isArray(r) && r.length > 0 && r.length === rows[0].length && r.every(function (v) { return Number.isInteger(v); });
      });
      if (!ok) error = {line: lineNo, text: 'expected one polytope as a list of points, like [[0,0],[1,0],[0,1]]'};
      else { cur = {start: pos, pts: rows}; close(nl); }
    } else {
      var tok = line.split(/ +/), row = new Array(tok.length);
      for (var k = 0; k < tok.length; k++) {
        if (!INT.test(tok[k])) { error = {line: lineNo, text: '"' + tok[k].slice(0, 24) + '" is not an integer'}; break; }
        row[k] = Number(tok[k]);
      }
      if (!error) {
        if (!cur) cur = {start: pos, pts: []};
        else if (cur.pts[0].length !== row.length) {
          error = {line: lineNo, text: 'this point has ' + row.length + (row.length === 1 ? ' coordinate' : ' coordinates') + ', the polytope has ' + cur.pts[0].length +
            ' (a blank line starts a new polytope)'};
        }
        if (!error) cur.pts.push(row);
      }
    }
    pos = nl + 1;
  }
  if (!error) close(len);
  var lo = Infinity, hi = -Infinity;
  for (var i = 0; i < n; i++) { if (dims[i] < lo) lo = dims[i]; if (dims[i] > hi) hi = dims[i]; }
  input = {text: text, starts: starts, ends: ends};
  return {n: error ? 0 : n, dims: Uint8Array.from(error ? [] : dims), counts: Uint32Array.from(error ? [] : counts), lo: lo, hi: hi, error: error};
}

// Orthonormal basis of the directions of the affine hull (floating point).
function affineBasis(pts) {
  var basis = [], n = pts.length;
  if (!n) return basis;
  var d = pts[0].length, p0 = pts[0];
  for (var i = 1; i < n && basis.length < d; i++) {
    var v = new Array(d), norm0 = 0, k, b;
    for (k = 0; k < d; k++) { v[k] = pts[i][k] - p0[k]; norm0 += v[k] * v[k]; }
    if (!norm0) continue;
    for (var pass = 0; pass < 2; pass++) for (b = 0; b < basis.length; b++) {
      var dot = 0; for (k = 0; k < d; k++) dot += v[k] * basis[b][k];
      for (k = 0; k < d; k++) v[k] -= dot * basis[b][k];
    }
    var norm = 0; for (k = 0; k < d; k++) norm += v[k] * v[k];
    if (norm > 1e-9 * norm0) { norm = Math.sqrt(norm); for (k = 0; k < d; k++) v[k] /= norm; basis.push(v); }
  }
  return basis;
}

// ------------------------------------------------------------- geometry
// Coordinates for the picture: the points themselves if they span their
// space, otherwise their coordinates in an orthonormal basis of the affine hull.
function pictureCoords(points) {
  var basis = affineBasis(points), d = basis.length, amb = points.length ? points[0].length : 0;
  if (d < 2 || d > 3) return {dim: d, coords: null, projected: false};
  if (amb === d) return {dim: d, coords: points, projected: false};
  var p0 = points[0];
  return {dim: d, projected: true, coords: points.map(function (p) {
    return basis.map(function (b) { var s = 0; for (var k = 0; k < amb; k++) s += (p[k] - p0[k]) * b[k]; return s; });
  })};
}

var PALETTE = [
  [0.90, 0.62, 0.00], [0.34, 0.71, 0.91], [0.00, 0.62, 0.45], [0.80, 0.47, 0.65],
  [0.94, 0.89, 0.26], [0.00, 0.45, 0.70], [0.84, 0.37, 0.00], [0.58, 0.44, 0.86],
  [0.55, 0.80, 0.35], [0.90, 0.40, 0.45], [0.35, 0.80, 0.75], [0.72, 0.60, 0.42]
];

// Vertex buffers for plot.js. Points are scaled into the unit ball.
function buildGeometry(P, S, dim) {
  var n = P.length, i, k, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (i = 0; i < n; i++) for (k = 0; k < 3; k++) { var v = k < dim ? P[i][k] : 0; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
  if (!n) { lo = [0, 0, 0]; hi = [0, 0, 0]; }
  var c = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], r = 0;
  for (i = 0; i < n; i++) {
    var dx = P[i][0] - c[0], dy = P[i][1] - c[1], dz = (dim > 2 ? P[i][2] : 0) - c[2];
    r = Math.max(r, Math.sqrt(dx * dx + dy * dy + dz * dz));
  }
  r = r || 1;
  var M = new Float32Array(n * 3);
  for (i = 0; i < n; i++) { M[i * 3] = (P[i][0] - c[0]) / r; M[i * 3 + 1] = (P[i][1] - c[1]) / r; M[i * 3 + 2] = dim > 2 ? (P[i][2] - c[2]) / r : 0; }

  var ns = S.length, fps = dim === 3 ? 4 : 1, vpsL = dim === 3 ? 4 : 3;
  var F = new Float32Array(ns * fps * 3 * 13);      // pos3 cen3 nor3 col3 id1 per vertex
  var L = new Float32Array(ns * vpsL * 7);          // pos3 cen3 id1
  var faceCen = new Float32Array(ns * fps * 3), simCen = new Float32Array(ns * 3);
  var TF = [[0, 1, 2, 3], [0, 1, 3, 2], [0, 2, 3, 1], [1, 2, 3, 0]];   // face and opposite vertex
  var o = 0, lo2 = 0, s, f, j;
  for (s = 0; s < ns; s++) {
    var idx = S[s], cen = [0, 0, 0], col = PALETTE[s % PALETTE.length];
    for (j = 0; j <= dim; j++) for (k = 0; k < 3; k++) cen[k] += M[idx[j] * 3 + k] / (dim + 1);
    simCen[s * 3] = cen[0]; simCen[s * 3 + 1] = cen[1]; simCen[s * 3 + 2] = cen[2];
    for (f = 0; f < fps; f++) {
      var tri = dim === 3 ? TF[f] : [0, 1, 2, -1];
      var a = idx[tri[0]] * 3, b = idx[tri[1]] * 3, cc = idx[tri[2]] * 3;
      var ux = M[b] - M[a], uy = M[b + 1] - M[a + 1], uz = M[b + 2] - M[a + 2];
      var vx = M[cc] - M[a], vy = M[cc + 1] - M[a + 1], vz = M[cc + 2] - M[a + 2];
      var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      var nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
      var order = [a, b, cc];
      if (dim === 3) {                     // outward: away from the opposite vertex
        var d0 = idx[tri[3]] * 3;
        if (nx * (M[d0] - M[a]) + ny * (M[d0 + 1] - M[a + 1]) + nz * (M[d0 + 2] - M[a + 2]) > 0) { nx = -nx; ny = -ny; nz = -nz; order = [a, cc, b]; }
      } else { nx = 0; ny = 0; nz = 1; }
      var fi = (s * fps + f) * 3;
      faceCen[fi] = (M[a] + M[b] + M[cc]) / 3 - cen[0]; faceCen[fi + 1] = (M[a + 1] + M[b + 1] + M[cc + 1]) / 3 - cen[1]; faceCen[fi + 2] = (M[a + 2] + M[b + 2] + M[cc + 2]) / 3 - cen[2];
      for (j = 0; j < 3; j++) {
        var p = order[j];
        F[o++] = M[p]; F[o++] = M[p + 1]; F[o++] = M[p + 2];
        F[o++] = cen[0]; F[o++] = cen[1]; F[o++] = cen[2];
        F[o++] = nx; F[o++] = ny; F[o++] = nz;
        F[o++] = col[0]; F[o++] = col[1]; F[o++] = col[2];
        F[o++] = s;
      }
    }
    for (j = 0; j < vpsL; j++) {
      var q = idx[j] * 3;
      L[lo2++] = M[q]; L[lo2++] = M[q + 1]; L[lo2++] = M[q + 2];
      L[lo2++] = cen[0]; L[lo2++] = cen[1]; L[lo2++] = cen[2];
      L[lo2++] = s;
    }
  }
  return {dim: dim, nPoints: n, nSimplices: ns, model: M, faceData: F, lineData: L, faceCen: faceCen, simCen: simCen};
}

function fVector(tri) {
  if (!tri.length) return null;
  var k = tri[0].length;
  if (tri.length * Math.pow(2, k) > 2e7 || k > 16) return null;
  var sets = [], f = [], i, subsets = 1 << k;
  for (i = 0; i < k; i++) sets.push(new Set());
  for (var s = 0; s < tri.length; s++) {
    var simp = tri[s].slice().sort(function (a, b) { return a - b; });
    for (var mask = 1; mask < subsets; mask++) {
      var key = '', size = 0;
      for (i = 0; i < k; i++) if (mask & (1 << i)) { key += simp[i] + ','; size++; }
      sets[size - 1].add(key);
    }
  }
  for (i = 0; i < k; i++) f.push(sets[i].size);
  return f;
}

// ----------------------------------------------------------------- texts
function rowsOf(a, open, close, sep) { return a.map(function (r) { return open + r.join(sep) + close; }); }
function list(a) { return rowsOf(a, '[', ']', ','); }

function formatTri(fmt, index, P, Tn, k, total) {
  var head = 'polytope ' + index + ', triangulation ' + (k + 1) + ' of ' + total;
  switch (fmt) {
    case 'indices':
      return '# ' + head + '\n# one simplex per line, as indices (from 0) into the list of points below\n' + rowsOf(Tn, '', '', ' ').join('\n') +
        '\n\n# points\n' + P.map(function (p, i) { return '# ' + i + ': ' + p.join(' '); }).join('\n') + '\n';
    case 'coords':
      return '[' + Tn.map(function (s) { return '[' + s.map(function (i) { return '[' + P[i].join(',') + ']'; }).join(',') + ']'; }).join(',\n ') + ']\n';
    case 'json':
      return '{\n  "points": [' + list(P).join(',') + '],\n  "triangulation": [\n    ' + list(Tn).join(',\n    ') + '\n  ]\n}\n';
    case 'python':
      return '# ' + head + '\n# indices count from 0\npoints = [' + list(P).join(', ') + ']\ntriangulation = [' + list(Tn).join(', ') + ']\n';
    case 'sage':
      return '# ' + head + '\n# indices count from 0, in the order of the points of P\npoints = [' + list(P).join(', ') + ']\ntriangulation = [' + list(Tn).join(', ') +
        ']\nP = PointConfiguration(points)\n';
    case 'julia':
      return '# ' + head + '\n# the points are the rows of the matrix; indices count from 1\npoints = [' + rowsOf(P, '', '', ' ').join('; ') + ']\ntriangulation = [' +
        list(Tn.map(function (s) { return s.map(function (i) { return i + 1; }); })).join(', ') + ']\n';
    case 'polymake':
      return '# ' + head + '\n# homogeneous coordinates (leading 1); indices count from 0\n$points = new Matrix<Rational>([' + list(P.map(function (p) { return [1].concat(p); })).join(',') +
        ']);\n$triangulation = [' + list(Tn).join(',') + '];\n';
    case 'm2':
      return '-- ' + head + '\n-- the points are the columns of A; indices count from 0\nA = transpose matrix {' + rowsOf(P, '{', '}', ',').join(',') + '}\nT = {' + rowsOf(Tn, '{', '}', ',').join(',') + '}\n';
  }
  return '';
}
function lineOf(index, r) { return JSON.stringify({index: index, status: r.status, points: r.points, triangulations: r.tris}); }

// --------------------------------------------------------------- messages
function flush() {
  outTimer = 0; lastFlush = Date.now();
  if (out.length) { postMessage({t: 'rows', run: store.run, items: out}); out = []; }
}

function onLine(m) {
  if (m.run !== store.run) return;
  var j;
  try { j = JSON.parse(m.line); } catch (e) { postMessage({t: 'badline', run: m.run, message: String(e.message || e)}); return; }
  var tris = j.triangulations || [], pts = j.points || [];
  var r = store.res[j.index - 1] = {status: j.status, points: pts, tris: tris, dim: -1};
  r.dim = tris.length && tris[0].length ? tris[0][0].length - 1 : affineBasis(pts).length;
  out.push([j.index, j.status, pts.length, tris.length, tris.length ? tris[0].length : 0, r.dim]);
  if (Date.now() - lastFlush > 30) flush(); else if (!outTimer) outTimer = setTimeout(flush, 30);
}

function onView(m) {
  var reply = {t: 'view', seq: m.seq, index: m.index, tri: m.tri, kind: 'none'}, transfer = [];
  var r = m.run === store.run ? store.res[m.index - 1] : null, pts = null, tri = null;
  if (r) {
    pts = r.points; reply.kind = 'result'; reply.status = r.status; reply.nTris = r.tris.length; reply.nPoints = pts.length;
    if (r.tris.length) {
      var k = Math.min(Math.max(0, m.tri), r.tris.length - 1);
      tri = r.tris[k]; reply.tri = k;
      reply.fv = fVector(tri);
      reply.text = formatTri(m.fmt, m.index, pts, tri, k, r.tris.length);
      reply.k = tri[0].length;
      var flat = new Int32Array(tri.length * reply.k);
      for (var s = 0; s < tri.length; s++) for (var q = 0; q < reply.k; q++) flat[s * reply.k + q] = tri[s][q];
      reply.simplices = flat; transfer.push(flat.buffer);
    }
  } else if (input.starts && m.index >= 1 && m.index <= input.starts.length && m.withInput) {
    pts = parseRecordText(input.text.slice(input.starts[m.index - 1], input.ends[m.index - 1]));
    reply.kind = 'input'; reply.nPoints = pts.length;
  }
  if (pts && pts.length && !m.textOnly) {
    var pic = pictureCoords(pts), d = tri ? tri[0].length - 1 : pic.dim;
    reply.dim = d; reply.projected = pic.projected;
    if (pic.coords && d === pic.dim && (d === 2 || d === 3)) {
      var g = buildGeometry(pic.coords, tri || [], d);
      reply.geom = g; reply.points = pts.length <= 4000 ? pts : null;   // labels are drawn up to 4000 points
      transfer.push(g.model.buffer, g.faceData.buffer, g.lineData.buffer, g.faceCen.buffer, g.simCen.buffer);
    }
  }
  postMessage(reply, transfer);
}

function onExport(m) {
  var parts = [], type = 'text/plain', r, i;
  if (m.what === 'tri') {
    r = store.res[m.index - 1];
    if (r && r.tris.length) parts.push(formatTri(m.fmt, m.index, r.points, r.tris[m.tri], m.tri, r.tris.length));
  } else if (m.what === 'poly') {
    r = store.res[m.index - 1]; type = 'application/json';
    if (r) parts.push(lineOf(m.index, r) + '\n');
  } else if (m.what === 'all') {
    type = 'application/x-ndjson';
    for (i = 0; i < store.res.length; i++) if (store.res[i]) parts.push(lineOf(i + 1, store.res[i]) + '\n');
  }
  postMessage({t: 'export', id: m.id, blob: new Blob(parts, {type: type})});
}

onmessage = function (e) {
  var m = e.data;
  if (m.t === 'lines') { for (var i = 0; i < m.lines.length; i++) onLine({run: m.run, line: m.lines[i]}); }
  else if (m.t === 'parse') { var p = parseInput(m.text); p.t = 'parsed'; p.seq = m.seq; postMessage(p, [p.dims.buffer, p.counts.buffer]); }
  else if (m.t === 'reset') { flush(); store = {run: m.run, res: []}; }
  else if (m.t === 'view') onView(m);
  else if (m.t === 'export') onExport(m);
  else if (m.t === 'dump') { var r = store.res[m.index - 1]; postMessage({t: 'dump', id: m.id, line: r ? lineOf(m.index, r) : null}); }
};
postMessage({t: 'ready'});
