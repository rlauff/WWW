// UniTriSat web page: a small WebGL viewer for triangulations in dimension 2 and 3.
// No dependencies. Exposes one global, TriPlot.
//
//   const plot = new TriPlot(hostElement);
//   plot.setData({key, dim: 3, axes: true, points: [[x,y,z],…] | null, geom: buffers built by helper.js});
//   plot.set({explode: .2, opacity: 1, edges: true, points: true, labels: true, perSimplex: true, light: false});
//   plot.setHidden(Set), plot.setSelected(index | -1), plot.resetView(), plot.toBlob(cb)
//   plot.onPick = index => {};          // click on a simplex (-1: background)
'use strict';

(function () {
  // Twelve hues that stay apart on a dark and on a light ground (Okabe-Ito extended).
  var PALETTE = [
    [0.90, 0.62, 0.00], [0.34, 0.71, 0.91], [0.00, 0.62, 0.45], [0.80, 0.47, 0.65],
    [0.94, 0.89, 0.26], [0.00, 0.45, 0.70], [0.84, 0.37, 0.00], [0.58, 0.44, 0.86],
    [0.55, 0.80, 0.35], [0.90, 0.40, 0.45], [0.35, 0.80, 0.75], [0.72, 0.60, 0.42]
  ];
  var UNIFORM = [0.85, 0.64, 0.25];
  var FIT = 1.06;                      // half-height of the view, in radii of the point set

  var VS_FACE = [
    'attribute vec3 aPos, aCen, aNor, aCol;',
    'attribute float aId;',
    'uniform mat4 uMVP; uniform mat3 uRot;',
    'uniform float uShrink, uSel, uLit, uUni, uOpacity; uniform vec3 uUniCol;',
    'varying vec4 vCol;',
    'void main() {',
    '  vec3 p = aCen + uShrink * (aPos - aCen);',
    '  gl_Position = uMVP * vec4(p, 1.0);',
    '  vec3 n = normalize(uRot * aNor);',
    '  float l = mix(1.0, 0.46 + 0.54 * max(dot(n, normalize(vec3(0.30, 0.45, 0.84))), 0.0) + 0.10 * max(-n.x, 0.0), uLit);',
    '  vec3 c = mix(aCol, uUniCol, uUni);',
    '  float a = uOpacity;',
    '  if (uSel >= 0.0) {',
    '    if (abs(aId - uSel) < 0.5) { c = mix(c, vec3(1.0), 0.12); a = max(a, 0.92); }',
    '    else { c = mix(c, vec3(dot(c, vec3(0.33))), 0.55); a *= 0.22; }',
    '  }',
    '  vCol = vec4(c * l, a);',
    '}'
  ].join('\n');
  var FS_FACE = 'precision mediump float; varying vec4 vCol; void main() { gl_FragColor = vCol; }';

  var VS_LINE = [
    'attribute vec3 aPos, aCen; attribute float aId;',
    'uniform mat4 uMVP; uniform float uShrink, uSel; uniform vec4 uColor; uniform vec4 uSelColor;',
    'varying vec4 vCol;',
    'void main() {',
    '  vec3 p = aCen + uShrink * (aPos - aCen);',
    '  gl_Position = uMVP * vec4(p, 1.0);',
    '  gl_Position.z -= 0.00004 * gl_Position.w;',
    '  vCol = uColor;',
    '  if (uSel >= 0.0) { if (abs(aId - uSel) < 0.5) vCol = uSelColor; else vCol.a *= 0.35; }',
    '}'
  ].join('\n');

  var VS_POINT = [
    'attribute vec3 aPos; uniform mat4 uMVP; uniform float uSize;',
    'void main() { gl_Position = uMVP * vec4(aPos, 1.0); gl_Position.z -= 0.0015 * gl_Position.w; gl_PointSize = uSize; }'
  ].join('\n');
  var FS_POINT = [
    'precision mediump float; uniform vec3 uFill, uRing;',
    'void main() {',
    '  float d = length(gl_PointCoord - vec2(0.5));',
    '  if (d > 0.5) discard;',
    '  gl_FragColor = vec4(d > 0.33 ? uRing : uFill, 1.0);',
    '}'
  ].join('\n');

  // ---- small linear algebra (column-major 4x4) -----------------------------
  function mul4(a, b) {
    var o = new Float32Array(16);
    for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
    return o;
  }
  function inv4(m) {
    var a = new Float64Array(m), inv = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    for (var i = 0; i < 4; i++) {            // Gauss-Jordan on columns stored at [col*4+row]
      var p = i;
      for (var r = i + 1; r < 4; r++) if (Math.abs(a[i * 4 + r]) > Math.abs(a[i * 4 + p])) p = r;
      if (Math.abs(a[i * 4 + p]) < 1e-12) return null;
      if (p !== i) for (var c = 0; c < 4; c++) {
        var t = a[c * 4 + i]; a[c * 4 + i] = a[c * 4 + p]; a[c * 4 + p] = t;
        t = inv[c * 4 + i]; inv[c * 4 + i] = inv[c * 4 + p]; inv[c * 4 + p] = t;
      }
      var d = a[i * 4 + i];
      for (c = 0; c < 4; c++) { a[c * 4 + i] /= d; inv[c * 4 + i] /= d; }
      for (r = 0; r < 4; r++) if (r !== i) {
        var f = a[i * 4 + r];
        if (f !== 0) for (c = 0; c < 4; c++) { a[c * 4 + r] -= f * a[c * 4 + i]; inv[c * 4 + r] -= f * inv[c * 4 + i]; }
      }
    }
    return inv;
  }
  function qmul(a, b) {
    return [
      a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
      a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
      a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
      a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
    ];
  }
  function qaxis(x, y, z, ang) { var s = Math.sin(ang / 2); return [x * s, y * s, z * s, Math.cos(ang / 2)]; }
  function qnorm(q) { var l = Math.hypot(q[0], q[1], q[2], q[3]) || 1; return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]; }
  function qmat3(q) {
    var x = q[0], y = q[1], z = q[2], w = q[3];
    return new Float32Array([
      1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w),
      2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w),
      2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)
    ]);
  }
  // Data z points up on the screen, seen a little from above and from the side.
  function homeQuat() {
    return qnorm(qmul(qaxis(1, 0, 0, 0.36), qmul(qaxis(0, 1, 0, -0.62), qaxis(1, 0, 0, -Math.PI / 2))));
  }

  function TriPlot(host) {
    var self = this;
    this.host = host;
    this.opt = {explode: 0.12, opacity: 1, edges: true, points: true, labels: 'none', perSimplex: true, light: false};
    this.data = null; this.hidden = new Set(); this.selected = -1;
    this.onPick = null;
    this.q = homeQuat(); this.zoom = 1; this.pan = [0, 0];
    this.dirty = false; this.indexDirty = true; this.ok = false;

    var gc = this.glCanvas = document.createElement('canvas');
    var oc = this.overlay = document.createElement('canvas');
    gc.className = 'plot-gl'; oc.className = 'plot-overlay';
    gc.tabIndex = 0;
    gc.setAttribute('role', 'img');
    gc.setAttribute('aria-label', 'Picture of the triangulation. Drag to rotate, wheel to zoom, right drag or Shift drag to move, arrow keys to rotate, plus and minus to zoom, 0 to reset.');
    host.appendChild(gc); host.appendChild(oc);
    this.ctx2d = oc.getContext('2d');

    var attrs = {alpha: false, antialias: true, depth: true, preserveDrawingBuffer: false};
    var gl = gc.getContext('webgl2', attrs);
    this.uintIdx = !!gl;
    if (!gl) {
      gl = gc.getContext('webgl', attrs) || gc.getContext('experimental-webgl', attrs);
      if (gl) this.uintIdx = !!gl.getExtension('OES_element_index_uint');
    }
    this.gl = gl;
    if (!gl) return;
    try { this._initGL(); this.ok = true; } catch (e) { this.ok = false; this.error = String(e); return; }

    gc.addEventListener('webglcontextlost', function (e) { e.preventDefault(); self.lost = true; if (self.onLost) self.onLost(); });
    gc.addEventListener('webglcontextrestored', function () { self.lost = false; self._initGL(); if (self.data) self._upload(); self.redraw(); });

    this._bindInput();
    if (window.ResizeObserver) new ResizeObserver(function () { self.redraw(); }).observe(host);
    else window.addEventListener('resize', function () { self.redraw(); });
  }

  TriPlot.PALETTE = PALETTE;
  TriPlot.colorOf = function (i) { return PALETTE[i % PALETTE.length]; };

  TriPlot.prototype._program = function (vs, fs) {
    var gl = this.gl, p = gl.createProgram();
    [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].forEach(function (s) {
      var sh = gl.createShader(s[0]); gl.shaderSource(sh, s[1]); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
      gl.attachShader(p, sh);
    });
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    var info = {p: p, a: {}, u: {}}, i, n = gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES);
    for (i = 0; i < n; i++) { var a = gl.getActiveAttrib(p, i); info.a[a.name] = gl.getAttribLocation(p, a.name); }
    n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (i = 0; i < n; i++) { var u = gl.getActiveUniform(p, i); info.u[u.name] = gl.getUniformLocation(p, u.name); }
    return info;
  };

  TriPlot.prototype._initGL = function () {
    var gl = this.gl;
    this.pFace = this._program(VS_FACE, FS_FACE);
    this.pLine = this._program(VS_LINE, FS_FACE);
    this.pPoint = this._program(VS_POINT, FS_POINT);
    this.buf = {face: gl.createBuffer(), faceIdx: gl.createBuffer(), line: gl.createBuffer(), lineIdx: gl.createBuffer(), point: gl.createBuffer()};
  };

  // ---- data ------------------------------------------------------------------
  TriPlot.prototype.setData = function (d) {
    // d: {key, dim: 2|3, axes: bool, points: number[][]|null (for labels),
    //     geom: {nPoints, nSimplices, model, faceData, lineData, faceCen, simCen}}   (buffers from helper.js)
    var keepView = this.data && d && this.data.key !== undefined && this.data.key === d.key;
    this.data = d;
    this.hidden = new Set(); this.selected = -1;
    if (!d) { this.redraw(); return; }
    var g = d.geom, dim = d.dim;
    this.nP = g.nPoints; this.nS = g.nSimplices;
    this.model = g.model; this.faceData = g.faceData; this.lineData = g.lineData; this.faceCen = g.faceCen; this.simCen = g.simCen;
    this.fps = dim === 3 ? 4 : 1; this.vpsL = dim === 3 ? 4 : 3; this.faceCount = this.nS * this.fps;
    this.indexDirty = true;
    if (this.ok && !this.lost) this._upload();
    if (!keepView) this.resetView(true);
    this.redraw();
  };

  TriPlot.prototype._upload = function () {
    var gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf.face); gl.bufferData(gl.ARRAY_BUFFER, this.faceData, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf.line); gl.bufferData(gl.ARRAY_BUFFER, this.lineData, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf.point); gl.bufferData(gl.ARRAY_BUFFER, this.model, gl.STATIC_DRAW);
    this.indexDirty = true;
  };

  TriPlot.prototype._rebuildIndex = function () {
    var gl = this.gl, ns = this.nS, fps = this.fps, hidden = this.hidden, s, f;
    var Arr = this.uintIdx ? Uint32Array : Uint16Array;
    var vis = [];
    for (s = 0; s < ns; s++) if (!hidden.has(s)) vis.push(s);
    this.visFaces = new Uint32Array(vis.length * fps);
    for (s = 0; s < vis.length; s++) for (f = 0; f < fps; f++) this.visFaces[s * fps + f] = vis[s] * fps + f;
    this.faceIdx = new Arr(this.visFaces.length * 3);
    this._fillFaceIdx();
    var E = this.data.dim === 3 ? [0, 1, 0, 2, 0, 3, 1, 2, 1, 3, 2, 3] : [0, 1, 1, 2, 2, 0];
    var li = new Arr(vis.length * E.length), o = 0;
    for (s = 0; s < vis.length; s++) for (f = 0; f < E.length; f++) li[o++] = vis[s] * this.vpsL + E[f];
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buf.lineIdx); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, li, gl.STATIC_DRAW);
    this.lineIdxCount = li.length;
    this.indexDirty = false; this.sortedFor = null;
  };

  TriPlot.prototype._fillFaceIdx = function () {
    var gl = this.gl, vf = this.visFaces, ix = this.faceIdx;
    for (var i = 0; i < vf.length; i++) { var b = vf[i] * 3; ix[i * 3] = b; ix[i * 3 + 1] = b + 1; ix[i * 3 + 2] = b + 2; }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buf.faceIdx); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.DYNAMIC_DRAW);
  };

  // Back-to-front order of the visible faces, needed only while something is transparent.
  TriPlot.prototype._sortFaces = function (rot, shrink) {
    var key = rot[2] + ',' + rot[5] + ',' + rot[8] + ',' + shrink;
    if (this.sortedFor === key) return;
    this.sortedFor = key;
    var vf = this.visFaces, fc = this.faceCen, sc = this.simCen, fps = this.fps, n = vf.length;
    var depth = new Float32Array(this.faceCount);
    for (var i = 0; i < n; i++) {
      var f = vf[i], s = (f / fps | 0) * 3, g = f * 3;
      depth[f] = rot[2] * (sc[s] + shrink * fc[g]) + rot[5] * (sc[s + 1] + shrink * fc[g + 1]) + rot[8] * (sc[s + 2] + shrink * fc[g + 2]);
    }
    vf.sort(function (a, b) { return depth[a] - depth[b]; });
    this._fillFaceIdx();
  };

  // ---- options ---------------------------------------------------------------
  TriPlot.prototype.set = function (o) { for (var k in o) this.opt[k] = o[k]; this.redraw(); };
  TriPlot.prototype.setHidden = function (set) { this.hidden = set; this.indexDirty = true; this.redraw(); };
  TriPlot.prototype.setSelected = function (i) { this.selected = i; this.redraw(); };
  TriPlot.prototype.resetView = function (quiet) {
    this.q = homeQuat(); this.zoom = 1; this.pan = [0, 0];
    if (!quiet) this.redraw();
  };
  TriPlot.prototype.redraw = function () {
    if (this.dirty) return;
    this.dirty = true;
    var self = this;
    requestAnimationFrame(function () { self.dirty = false; self._draw(); });
  };

  // ---- camera ----------------------------------------------------------------
  TriPlot.prototype._matrices = function (w, h) {
    var is3 = this.data && this.data.dim === 3, aspect = w / h, z = this.zoom;
    var rot = is3 ? qmat3(this.q) : new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    var view = new Float32Array([
      rot[0] * z, rot[1] * z, rot[2] * z, 0, rot[3] * z, rot[4] * z, rot[5] * z, 0, rot[6] * z, rot[7] * z, rot[8] * z, 0,
      this.pan[0], this.pan[1], 0, 1]);
    var proj, fit = FIT / Math.min(1, aspect);     // half-height that keeps the unit ball inside
    if (is3) {
      var fov = 0.42, D = fit / Math.tan(fov / 2), near = Math.max(0.05, D - 6 * Math.max(1, z)), far = D + 6 * Math.max(1, z), t = 1 / Math.tan(fov / 2);
      view[14] = -D;
      proj = new Float32Array([t / aspect, 0, 0, 0, 0, t, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
    } else {
      proj = new Float32Array([1 / (fit * aspect), 0, 0, 0, 0, 1 / fit, 0, 0, 0, 0, -0.1, 0, 0, 0, 0, 1]);
    }
    return {mvp: mul4(proj, view), rot: rot};
  };

  TriPlot.prototype._size = function (scale) {
    var w = this.host.clientWidth, h = this.host.clientHeight;
    var dpr = (scale || 1) * Math.min(window.devicePixelRatio || 1, 2);
    var pw = Math.max(1, Math.round(w * dpr)), ph = Math.max(1, Math.round(h * dpr));
    [this.glCanvas, this.overlay].forEach(function (c) { if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; } });
    return {w: w, h: h, pw: pw, ph: ph, dpr: dpr};
  };

  TriPlot.prototype.colors = function () {
    return this.opt.light
      ? {bg: [1, 1, 1], edge: [0.08, 0.09, 0.12, 0.9], fill: [1, 1, 1], ring: [0.1, 0.11, 0.14], text: '#14161c', halo: 'rgba(255,255,255,.85)', dim: '#5a606b'}
      : {bg: [0.066, 0.078, 0.098], edge: [0.03, 0.035, 0.05, 0.9], fill: [0.93, 0.92, 0.89], ring: [0.05, 0.06, 0.08], text: '#eceae4', halo: 'rgba(13,15,19,.8)', dim: '#8b919c'};
  };

  // ---- drawing ---------------------------------------------------------------
  TriPlot.prototype._draw = function (scale) {
    if (!this.ok || this.lost) return;
    var gl = this.gl, sz = this._size(scale), col = this.colors(), o = this.opt, d = this.data;
    gl.viewport(0, 0, sz.pw, sz.ph);
    gl.clearColor(col.bg[0], col.bg[1], col.bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.ctx2d.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx2d.clearRect(0, 0, sz.pw, sz.ph);
    if (!d || !sz.w || !sz.h) return;
    var m = this._matrices(sz.w, sz.h); this.lastMVP = m.mvp; this.lastSize = sz;
    var shrink = 1 - o.explode, ns = this.nS, is3 = d.dim === 3;
    var sel = this.selected >= 0 && !this.hidden.has(this.selected) ? this.selected : -1;
    if (ns) {
      if (this.indexDirty) this._rebuildIndex();
      var blend = o.opacity < 0.999 || sel >= 0;
      var IT = this.uintIdx ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

      var drawLines = function (self) {
        var p = self.pLine; gl.useProgram(p.p);
        gl.bindBuffer(gl.ARRAY_BUFFER, self.buf.line);
        self._attr(p, 'aPos', 3, 28, 0); self._attr(p, 'aCen', 3, 28, 12); self._attr(p, 'aId', 1, 28, 24);
        gl.uniformMatrix4fv(p.u.uMVP, false, m.mvp); gl.uniform1f(p.u.uShrink, shrink); gl.uniform1f(p.u.uSel, sel);
        var faint = !o.light && (o.opacity < 0.55 || !is3 && o.opacity < 0.8);
        var e = faint ? [0.85, 0.86, 0.9, 0.75] : col.edge;
        gl.uniform4f(p.u.uColor, e[0], e[1], e[2], e[3]);
        if (o.light) gl.uniform4f(p.u.uSelColor, 0, 0, 0, 1); else gl.uniform4f(p.u.uSelColor, 1, 1, 1, 1);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, self.buf.lineIdx);
        gl.drawElements(gl.LINES, self.lineIdxCount, IT, 0);
        self._attrOff(p);
      };
      var drawFaces = function (self) {
        var p = self.pFace; gl.useProgram(p.p);
        gl.bindBuffer(gl.ARRAY_BUFFER, self.buf.face);
        self._attr(p, 'aPos', 3, 52, 0); self._attr(p, 'aCen', 3, 52, 12); self._attr(p, 'aNor', 3, 52, 24); self._attr(p, 'aCol', 3, 52, 36); self._attr(p, 'aId', 1, 52, 48);
        gl.uniformMatrix4fv(p.u.uMVP, false, m.mvp); gl.uniformMatrix3fv(p.u.uRot, false, m.rot);
        gl.uniform1f(p.u.uShrink, shrink); gl.uniform1f(p.u.uSel, sel); gl.uniform1f(p.u.uLit, is3 ? 1 : 0);
        gl.uniform1f(p.u.uUni, o.perSimplex ? 0 : 1); gl.uniform3f(p.u.uUniCol, UNIFORM[0], UNIFORM[1], UNIFORM[2]);
        gl.uniform1f(p.u.uOpacity, o.opacity);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, self.buf.faceIdx);
        gl.drawElements(gl.TRIANGLES, self.faceIdx.length, IT, 0);
        self._attrOff(p);
      };

      if (blend && is3) this._sortFaces(m.rot, shrink);
      if (!blend) {
        gl.depthMask(true);
        gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1);
        drawFaces(this);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        if (o.edges) drawLines(this);
      } else {
        gl.depthMask(true);
        if (o.edges) drawLines(this);
        gl.depthMask(false);
        gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1);
        drawFaces(this);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.depthMask(true);
      }
    }
    if (o.points && this.nP) {
      var pp = this.pPoint; gl.useProgram(pp.p);
      gl.enable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf.point);
      this._attr(pp, 'aPos', 3, 12, 0);
      gl.uniformMatrix4fv(pp.u.uMVP, false, m.mvp);
      var big = this.nP > 400 ? 5 : this.nP > 120 ? 6 : 7.5;
      gl.uniform1f(pp.u.uSize, big * sz.dpr);
      gl.uniform3f(pp.u.uFill, col.fill[0], col.fill[1], col.fill[2]); gl.uniform3f(pp.u.uRing, col.ring[0], col.ring[1], col.ring[2]);
      gl.drawArrays(gl.POINTS, 0, this.nP);
      this._attrOff(pp);
    }
    this._drawOverlay(this.ctx2d, m, sz, col);
  };

  TriPlot.prototype._attr = function (p, name, size, stride, off) {
    var gl = this.gl, loc = p.a[name];
    if (loc === undefined || loc < 0) return;
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, off);
  };
  TriPlot.prototype._attrOff = function (p) { for (var k in p.a) if (p.a[k] >= 0) this.gl.disableVertexAttribArray(p.a[k]); };

  TriPlot.prototype._project = function (mvp, x, y, z, sz) {
    var w = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
    if (w <= 1e-6) return null;
    return [((mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12]) / w * 0.5 + 0.5) * sz.pw,
            (0.5 - (mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13]) / w * 0.5) * sz.ph];
  };

  TriPlot.prototype._drawOverlay = function (ctx, m, sz, col) {
    var d = this.data, o = this.opt, M = this.model, dpr = sz.dpr, i;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (o.labels !== 'none' && d.points && d.points.length) {
      var fs = (d.points.length > 150 ? 10 : 11.5) * dpr;
      ctx.font = '500 ' + fs + 'px "IBM Plex Mono", ui-monospace, Menlo, monospace';
      ctx.textBaseline = 'bottom'; ctx.lineJoin = 'round';
      ctx.lineWidth = 3 * dpr; ctx.strokeStyle = col.halo; ctx.fillStyle = col.text;
      // a label is left out where an earlier one already sits; zooming in brings it back
      var taken = new Set(), ch = fs * 1.25, cw = fs * 0.62;
      for (i = 0; i < d.points.length; i++) {
        var s = this._project(m.mvp, M[i * 3], M[i * 3 + 1], M[i * 3 + 2], sz);
        if (!s || s[0] < -50 || s[1] < 0 || s[0] > sz.pw || s[1] > sz.ph + 20) continue;
        var t = o.labels === 'coords' ? '(' + d.points[i].join(',') + ')' : String(i);
        var gy = Math.round(s[1] / ch), g0 = Math.floor((s[0] + 6 * dpr) / cw), g1 = g0 + t.length + 1, free = true, g;
        for (g = g0; g <= g1 && free; g++) if (taken.has(gy * 100000 + g)) free = false;
        if (!free) continue;
        for (g = g0; g <= g1; g++) taken.add(gy * 100000 + g);
        ctx.strokeText(t, s[0] + 6 * dpr, s[1] - 4 * dpr); ctx.fillText(t, s[0] + 6 * dpr, s[1] - 4 * dpr);
      }
    }
    if (d.dim === 3 && d.axes) {          // orientation triad, bottom left
      var cx = 34 * dpr, cy = sz.ph - 34 * dpr, len = 22 * dpr, r = m.rot, names = ['x', 'y', 'z'];
      ctx.font = '500 ' + 11 * dpr + 'px "IBM Plex Mono", ui-monospace, monospace';
      ctx.textBaseline = 'middle'; ctx.textAlign = 'center'; ctx.lineWidth = 1.4 * dpr;
      var ax = [0, 1, 2].sort(function (a, b) { return r[a * 3 + 2] - r[b * 3 + 2]; });
      for (i = 0; i < 3; i++) {
        var k = ax[i], ex = r[k * 3], ey = -r[k * 3 + 1];
        ctx.globalAlpha = 0.55 + 0.45 * (r[k * 3 + 2] + 1) / 2;
        ctx.strokeStyle = col.dim; ctx.fillStyle = col.text;
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + ex * len, cy + ey * len); ctx.stroke();
        ctx.fillText(names[k], cx + ex * (len + 8 * dpr), cy + ey * (len + 8 * dpr));
      }
      ctx.globalAlpha = 1; ctx.textAlign = 'start';
    }
  };

  // ---- picking ---------------------------------------------------------------
  TriPlot.prototype.pick = function (cx, cy) {
    var d = this.data;
    if (!d || !this.nS || !this.lastMVP) return -1;
    if (this.indexDirty) this._rebuildIndex();
    var inv = inv4(this.lastMVP), sz = this.lastSize;
    if (!inv) return -1;
    var nx = cx / sz.w * 2 - 1, ny = 1 - cy / sz.h * 2;
    var un = function (z) {
      var x = inv[0] * nx + inv[4] * ny + inv[8] * z + inv[12], y = inv[1] * nx + inv[5] * ny + inv[9] * z + inv[13],
          zz = inv[2] * nx + inv[6] * ny + inv[10] * z + inv[14], w = inv[3] * nx + inv[7] * ny + inv[11] * z + inv[15];
      return [x / w, y / w, zz / w];
    };
    var o = un(-1), e = un(1), dir = [e[0] - o[0], e[1] - o[1], e[2] - o[2]];
    var F = this.faceData, shrink = 1 - this.opt.explode, best = Infinity, hit = -1, vf = this.visFaces;
    var v = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (var i = 0; i < vf.length; i++) {
      var base = vf[i] * 39;
      for (var j = 0; j < 3; j++) for (var k = 0; k < 3; k++) {
        var b = base + j * 13;
        v[j][k] = F[b + 3 + k] + shrink * (F[b + k] - F[b + 3 + k]);
      }
      var e1 = [v[1][0] - v[0][0], v[1][1] - v[0][1], v[1][2] - v[0][2]], e2 = [v[2][0] - v[0][0], v[2][1] - v[0][1], v[2][2] - v[0][2]];
      var px = dir[1] * e2[2] - dir[2] * e2[1], py = dir[2] * e2[0] - dir[0] * e2[2], pz = dir[0] * e2[1] - dir[1] * e2[0];
      var det = e1[0] * px + e1[1] * py + e1[2] * pz;
      if (Math.abs(det) < 1e-12) continue;
      var tx = o[0] - v[0][0], ty = o[1] - v[0][1], tz = o[2] - v[0][2];
      var u = (tx * px + ty * py + tz * pz) / det;
      if (u < 0 || u > 1) continue;
      var qx = ty * e1[2] - tz * e1[1], qy = tz * e1[0] - tx * e1[2], qz = tx * e1[1] - ty * e1[0];
      var w2 = (dir[0] * qx + dir[1] * qy + dir[2] * qz) / det;
      if (w2 < 0 || u + w2 > 1) continue;
      var t = (e2[0] * qx + e2[1] * qy + e2[2] * qz) / det;
      if (t < best) { best = t; hit = F[base + 12]; }
    }
    return hit;
  };

  // ---- mouse, touch, keyboard ------------------------------------------------
  TriPlot.prototype._rotate = function (dx, dy) {
    this.q = qnorm(qmul(qmul(qaxis(1, 0, 0, dy), qaxis(0, 1, 0, dx)), this.q));
  };
  TriPlot.prototype._zoomAt = function (f, cx, cy) {
    var sz = this.lastSize, nz = Math.min(40, Math.max(0.2, this.zoom * f));
    f = nz / this.zoom;
    if (sz && cx !== undefined) {         // keep the point under the cursor in place
      var fit = FIT / Math.min(1, sz.w / sz.h);
      var k = fit;                      // half-height of the view at the object, in both projections
      var wx = (cx / sz.w * 2 - 1) * k * (sz.w / sz.h), wy = (1 - cy / sz.h * 2) * k;
      this.pan[0] = wx - (wx - this.pan[0]) * f; this.pan[1] = wy - (wy - this.pan[1]) * f;
    }
    this.zoom = nz; this.redraw();
  };
  TriPlot.prototype._panBy = function (dx, dy) {
    var sz = this.lastSize; if (!sz) return;
    var k = 2 * FIT / Math.min(1, sz.w / sz.h) / sz.h;
    this.pan[0] += dx * k; this.pan[1] -= dy * k; this.redraw();
  };

  TriPlot.prototype._bindInput = function () {
    var self = this, c = this.glCanvas, ptrs = new Map(), moved = 0, mode = null, last = null;
    c.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    c.addEventListener('pointerdown', function (e) {
      c.setPointerCapture(e.pointerId);
      ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (ptrs.size === 1) {
        moved = 0;
        var is3 = self.data && self.data.dim === 3;
        mode = (e.button === 2 || e.button === 1 || e.shiftKey || !is3) ? 'pan' : 'rotate';
      } else { mode = 'pinch'; last = null; moved = 99; }
    });
    c.addEventListener('pointermove', function (e) {
      if (!ptrs.has(e.pointerId)) return;
      var p = ptrs.get(e.pointerId), dx = e.clientX - p[0], dy = e.clientY - p[1];
      ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (ptrs.size === 1) {
        moved += Math.abs(dx) + Math.abs(dy);
        if (moved < 4) return;
        if (mode === 'rotate') { self._rotate(dx * 0.008, dy * 0.008); self.redraw(); }
        else if (mode === 'pan') self._panBy(dx, dy);
      } else if (ptrs.size === 2) {
        var a = Array.from(ptrs.values()), dist = Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]);
        var mid = [(a[0][0] + a[1][0]) / 2, (a[0][1] + a[1][1]) / 2], r = c.getBoundingClientRect();
        if (last) {
          self._panBy(mid[0] - last.mid[0], mid[1] - last.mid[1]);
          if (last.dist > 0) self._zoomAt(dist / last.dist, mid[0] - r.left, mid[1] - r.top);
        }
        last = {dist: dist, mid: mid};
      }
    });
    var up = function (e) {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.delete(e.pointerId);
      if (ptrs.size === 0 && moved < 4 && e.type === 'pointerup' && self.onPick) {
        var r = c.getBoundingClientRect();
        self.onPick(self.pick(e.clientX - r.left, e.clientY - r.top));
      }
      if (ptrs.size < 2) last = null;
      if (ptrs.size === 1) { mode = 'none'; }
    };
    c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = c.getBoundingClientRect();
      self._zoomAt(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
    }, {passive: false});
    c.addEventListener('dblclick', function () { self.resetView(); });
    c.addEventListener('keydown', function (e) {
      var is3 = self.data && self.data.dim === 3, s = 0.12, k = e.key, used = true;
      if (k === 'ArrowLeft') is3 ? self._rotate(-s, 0) : self._panBy(20, 0);
      else if (k === 'ArrowRight') is3 ? self._rotate(s, 0) : self._panBy(-20, 0);
      else if (k === 'ArrowUp') is3 ? self._rotate(0, -s) : self._panBy(0, 20);
      else if (k === 'ArrowDown') is3 ? self._rotate(0, s) : self._panBy(0, -20);
      else if (k === '+' || k === '=') self._zoomAt(1.2);
      else if (k === '-' || k === '_') self._zoomAt(1 / 1.2);
      else if (k === '0' || k === 'Home') self.resetView();
      else used = false;
      if (used) { e.preventDefault(); self.redraw(); }
    });
  };

  // ---- export ----------------------------------------------------------------
  TriPlot.prototype.toBlob = function (cb) {
    if (!this.ok) { cb(null); return; }
    var scale = (window.devicePixelRatio || 1) >= 2 ? 1 : 2, self = this;
    this._draw(scale);                                  // synchronous, so the buffer is still valid below
    var out = document.createElement('canvas');
    out.width = this.glCanvas.width; out.height = this.glCanvas.height;
    var ctx = out.getContext('2d');
    ctx.drawImage(this.glCanvas, 0, 0); ctx.drawImage(this.overlay, 0, 0);
    out.toBlob(function (b) { self.redraw(); cb(b); }, 'image/png');
  };

  window.TriPlot = TriPlot;
})();
