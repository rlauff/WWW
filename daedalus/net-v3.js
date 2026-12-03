// The browser's copy of the TRANSFORMER forward pass, weight file version 3.
//
// This replaces the 256-channel ResNet evaluator, which read version 2 and could
// not load anything this run produces. It is a FOURTH implementation of the same
// arithmetic -- train/train.py (torch), train/serve.py (NumpyBackend), src/net.rs
// (Rust) and this -- and the others exist to check it. Every constant below is
// shared with them on purpose: NORM_EPS, the sigma bounds and MARGIN_SCALE are a
// contract, and a disagreement makes the same snapshot play two different games
// depending on which build ran it.
//
// The tensor ORDER is train/serve.py's load_daed and nothing else. The header
// carries a tensor count and a float count and both are checked here, which is
// the whole reason version 3 exists: versions 1 and 2 were the same length as
// each other, so a file of one read as the other served a whole run with nothing
// looking wrong.
(function () {
  "use strict";

  const CELLS = 81;
  const PLANES = 12;
  const WEIGHT_VERSION = 3;
  const NORM_EPS = 1e-5;            // src/net.rs NORM_EPS, train.py RMSNorm
  const MARGIN_SCALE = 20.0;        // train/serve.py and selfplay::sample
  const LOG_SIGMA_MIN = Math.log(0.01);
  const LOG_SIGMA_MAX = Math.log(2.0);

  // Abramowitz and Stegun 7.1.26, the same series src/net.rs uses, good to about
  // 1.5e-7. torch has a real erf; the two agree far inside the half precision a
  // card serves in.
  function erf(x) {
    const A = [0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429];
    const P = 0.3275911;
    const sign = x < 0 ? -1 : 1;
    x = Math.abs(x);
    if (!Number.isFinite(x)) return sign;
    const t = 1 / (1 + P * x);
    const poly = t * (A[0] + t * (A[1] + t * (A[2] + t * (A[3] + t * A[4]))));
    return sign * (1 - poly * Math.exp(-x * x));
  }

  // The exact erf GELU, torch's default and what train.py uses.
  const gelu = x => 0.5 * x * (1 + erf(x / Math.SQRT2));

  function sigmaFromLogit(spread) {
    const t = 1 / (1 + Math.exp(-spread));
    return Math.exp(LOG_SIGMA_MIN + (LOG_SIGMA_MAX - LOG_SIGMA_MIN) * t);
  }

  // The value is read off the margin and the spread, not a head of its own:
  // erf(mu / (sigma * sqrt 2)).
  function valueFromSpread(mu, logSigma) {
    const sigma = sigmaFromLogit(logSigma);
    return erf(mu / (sigma * Math.SQRT2));
  }

  // ---- the file -----------------------------------------------------------

  function parseDaed(buffer) {
    const head = new DataView(buffer);
    const magic = String.fromCharCode(head.getUint8(0), head.getUint8(1),
                                      head.getUint8(2), head.getUint8(3));
    if (magic !== "DAED") throw new Error("not a weight file: the magic is wrong");
    const version = head.getUint32(4, true);
    if (version !== WEIGHT_VERSION) {
      throw new Error("weight file version " + version + ", this build reads "
        + WEIGHT_VERSION + (version < 3
          ? ". Versions 1 and 2 are a 256-channel ResNet and are not convertible."
          : ""));
    }
    const d_model   = head.getUint32(8, true);
    const layers    = head.getUint32(12, true);
    const heads     = head.getUint32(16, true);
    const mlp_ratio = head.getUint32(20, true);
    const planes    = head.getUint32(24, true);
    const actions   = head.getUint32(28, true);
    const hidden    = head.getUint32(32, true);
    const nTensors  = head.getUint32(36, true);
    const nFloats   = head.getUint32(40, true);

    if (planes !== PLANES) {
      throw new Error("the file wants " + planes + " planes, this build has " + PLANES);
    }
    if (d_model % heads !== 0) {
      throw new Error("d_model " + d_model + " does not divide into " + heads + " heads");
    }
    const flat = new Float32Array(buffer, 44);
    if (flat.length !== nFloats) {
      throw new Error("the file says it holds " + nFloats + " floats and holds " + flat.length);
    }

    let at = 0, seen = 0;
    const take = (...shape) => {
      const size = shape.reduce((a, b) => a * b, 1);
      if (at + size > flat.length) throw new Error("the file ran out of floats; the shapes do not match");
      const piece = flat.subarray(at, at + size);
      at += size; seen += 1;
      return piece;
    };
    const linear = (out, inp) => ({ weight: take(out, inp), bias: take(out), out, inp });

    const inner = mlp_ratio * d_model;
    const net = { version, d_model, layers, heads, mlp_ratio, actions, hidden, head: d_model / heads };
    net.embed = linear(d_model, PLANES);
    net.pos = take(CELLS, d_model);
    net.blocks = [];
    for (let i = 0; i < layers; i++) {
      net.blocks.push({
        norm1: take(d_model),
        qkv: linear(3 * d_model, d_model),
        out: linear(d_model, d_model),
        norm2: take(d_model),
        fc1: linear(inner, d_model),
        fc2: linear(d_model, inner),
      });
    }
    net.final = take(d_model);
    net.policy_proj = linear(2, d_model);
    net.policy_fc = linear(actions, 2 * CELLS);
    net.value_proj = linear(4, d_model);
    net.value_fc1 = linear(hidden, 4 * CELLS);
    net.value = linear(1, hidden);
    net.margin = linear(1, hidden);
    net.spread = linear(1, hidden);
    // In the file and read so the counts line up, but not needed to play.
    net.traversal = linear(2, d_model);
    net.wall_map = linear(2, d_model);

    if (at !== flat.length) {
      throw new Error("the file has " + (flat.length - at) + " floats left over; the shapes do not match");
    }
    // embed(2) + pos, ten a block, final, and nine head pairs -- serve.py's sum.
    const expected = 3 + 10 * layers + 1 + 2 * 9;
    if (expected !== nTensors) {
      throw new Error("the file says it holds " + nTensors + " tensors and this read " + expected);
    }
    return net;
  }

  // ---- small helpers on flat arrays ---------------------------------------

  /// rows x inp  ->  rows x out, with `weight` laid out [out][inp] as the
  /// trainer writes it. This is y = x @ W.T + b, the expression in every other
  /// implementation.
  function matmul(x, rows, layer, into) {
    const { weight, bias, out, inp } = layer;
    for (let r = 0; r < rows; r++) {
      const xo = r * inp, yo = r * out;
      for (let o = 0; o < out; o++) {
        let sum = bias[o];
        const wo = o * inp;
        for (let i = 0; i < inp; i++) sum += weight[wo + i] * x[xo + i];
        into[yo + o] = sum;
      }
    }
    return into;
  }

  /// In place, one row at a time, against a gain vector. No mean subtraction and
  /// no bias -- src/net.rs rmsnorm and serve.py's NumpyBackend.rmsnorm.
  function rmsnorm(x, rows, width, gain, into) {
    for (let r = 0; r < rows; r++) {
      const o = r * width;
      let sum = 0;
      for (let i = 0; i < width; i++) { const v = x[o + i]; sum += v * v; }
      const scale = 1 / Math.sqrt(sum / width + NORM_EPS);
      for (let i = 0; i < width; i++) into[o + i] = x[o + i] * scale * gain[i];
    }
    return into;
  }

  /// Version 3 has a REAL value head again, and it is tanh of its own linear
  /// layer -- not erf(mu / sigma) off the margin. The ResNet builds derived the
  /// value that way because versions 1 and 2 had no value head at all (see the
  /// message load_daed raises). Deriving it here instead would be a silently
  /// different evaluation, which is the one class of bug that never shows up in
  /// a log, so `value` is taken from the head exactly as train/serve.py does.
  function readHeads(logits, tower, net, out, index) {
    let v = net.value.bias[0], mu = net.margin.bias[0], logSigma = net.spread.bias[0];
    for (let i = 0; i < net.hidden; i++) {
      const t = tower[i];
      v += net.value.weight[i] * t;
      mu += net.margin.weight[i] * t;
      logSigma += net.spread.weight[i] * t;
    }
    out.values[index] = Math.tanh(v);
    // The wire carries these UNSCALED and the consumer multiplies, which is the
    // convention serve.py returns and the engine expects.
    out.margins[index] = mu * MARGIN_SCALE;
    out.sigmas[index] = sigmaFromLogit(logSigma) * MARGIN_SCALE;
  }

  // ---- the reference ------------------------------------------------------

  class CpuNet {
    constructor(net) {
      this.net = net;
      this.backend = "cpu";
      const { d_model, mlp_ratio } = net;
      const inner = mlp_ratio * d_model;
      // Scratch, allocated once: this runs per position inside a search.
      this.h = new Float32Array(CELLS * d_model);
      this.nrm = new Float32Array(CELLS * d_model);
      this.qkv = new Float32Array(CELLS * 3 * d_model);
      this.att = new Float32Array(CELLS * d_model);
      this.proj = new Float32Array(CELLS * d_model);
      this.mid = new Float32Array(CELLS * inner);
      this.mlp = new Float32Array(CELLS * d_model);
      this.scores = new Float32Array(CELLS);
      this.pol = new Float32Array(CELLS * 2);
      this.polFlat = new Float32Array(2 * CELLS);
      this.val = new Float32Array(CELLS * 4);
      this.valFlat = new Float32Array(4 * CELLS);
      this.tower = new Float32Array(net.hidden);
    }

    /// The trunk for ONE position. planes is [PLANES][CELLS], channel-major,
    /// which is how the engine hands it over; a token is a cell, so the read
    /// below is the transpose.
    trunk(planes) {
      const net = this.net, D = net.d_model, H = net.heads, hd = net.head;
      const h = this.h;
      // embed + position. One token a cell.
      const ew = net.embed.weight, eb = net.embed.bias, pos = net.pos;
      for (let t = 0; t < CELLS; t++) {
        const ho = t * D, po = t * D;
        for (let d = 0; d < D; d++) {
          let sum = eb[d] + pos[po + d];
          const wo = d * PLANES;
          for (let p = 0; p < PLANES; p++) sum += ew[wo + p] * planes[p * CELLS + t];
          h[ho + d] = sum;
        }
      }
      const inner = net.mlp_ratio * D;
      const scale = 1 / Math.sqrt(hd);
      for (const b of net.blocks) {
        // --- pre-norm attention, residual ---
        rmsnorm(h, CELLS, D, b.norm1, this.nrm);
        matmul(this.nrm, CELLS, b.qkv, this.qkv);
        const att = this.att;
        for (let hh = 0; hh < H; hh++) {
          const qBase = hh * hd, kBase = D + hh * hd, vBase = 2 * D + hh * hd;
          for (let t = 0; t < CELLS; t++) {
            const qo = t * 3 * D + qBase;
            let max = -Infinity;
            for (let s = 0; s < CELLS; s++) {
              const ko = s * 3 * D + kBase;
              let dot = 0;
              for (let i = 0; i < hd; i++) dot += this.qkv[qo + i] * this.qkv[ko + i];
              dot *= scale;
              this.scores[s] = dot;
              if (dot > max) max = dot;
            }
            let total = 0;
            for (let s = 0; s < CELLS; s++) { const e = Math.exp(this.scores[s] - max); this.scores[s] = e; total += e; }
            const norm = 1 / total;
            const ao = t * D + hh * hd;
            for (let i = 0; i < hd; i++) att[ao + i] = 0;
            for (let s = 0; s < CELLS; s++) {
              const w = this.scores[s] * norm, vo = s * 3 * D + vBase;
              for (let i = 0; i < hd; i++) att[ao + i] += w * this.qkv[vo + i];
            }
          }
        }
        matmul(att, CELLS, b.out, this.proj);
        for (let i = 0; i < CELLS * D; i++) h[i] += this.proj[i];
        // --- pre-norm MLP, residual ---
        rmsnorm(h, CELLS, D, b.norm2, this.nrm);
        matmul(this.nrm, CELLS, b.fc1, this.mid);
        for (let i = 0; i < CELLS * inner; i++) this.mid[i] = gelu(this.mid[i]);
        matmul(this.mid, CELLS, b.fc2, this.mlp);
        for (let i = 0; i < CELLS * D; i++) h[i] += this.mlp[i];
      }
      return rmsnorm(h, CELLS, D, net.final, this.nrm);
    }

    /// Channel-major flatten, which is what Net.forward does before the fully
    /// connected head: flat[c * CELLS + t], not flat[t * width + c]. Getting
    /// this the other way round produces a plausible-looking policy that is
    /// simply wrong, so it is written out rather than inlined.
    static flatten(rows, width, into) {
      for (let t = 0; t < CELLS; t++) {
        for (let c = 0; c < width; c++) into[c * CELLS + t] = rows[t * width + c];
      }
      return into;
    }

    forward(batch, planes, out) {
      const net = this.net;
      for (let b = 0; b < batch; b++) {
        const trunk = this.trunk(planes.subarray(b * PLANES * CELLS, (b + 1) * PLANES * CELLS));
        // policy: gelu BEFORE the flatten
        matmul(trunk, CELLS, net.policy_proj, this.pol);
        for (let i = 0; i < CELLS * 2; i++) this.pol[i] = gelu(this.pol[i]);
        CpuNet.flatten(this.pol, 2, this.polFlat);
        const logits = out.logits.subarray(b * net.actions, (b + 1) * net.actions);
        matmul(this.polFlat, 1, net.policy_fc, logits);
        // value tower: NO gelu before the flatten, gelu after value_fc1. The
        // asymmetry with the policy head is in every other implementation.
        matmul(trunk, CELLS, net.value_proj, this.val);
        CpuNet.flatten(this.val, 4, this.valFlat);
        matmul(this.valFlat, 1, net.value_fc1, this.tower);
        for (let i = 0; i < net.hidden; i++) this.tower[i] = gelu(this.tower[i]);
        readHeads(logits, this.tower, net, out, b);
      }
      return out;
    }

    /// The overlay's heads for one position. Raw outputs: the logistic is applied
    /// on the engine side so both builds squash with the same function.
    heads(planes) {
      const net = this.net;
      const trunk = this.trunk(planes.subarray(0, PLANES * CELLS));
      const traversal = new Float32Array(CELLS * 2);
      const walls = new Float32Array(CELLS * 2);
      matmul(trunk, CELLS, net.traversal, traversal);
      matmul(trunk, CELLS, net.wall_map, walls);
      matmul(trunk, CELLS, net.value_proj, this.val);
      CpuNet.flatten(this.val, 4, this.valFlat);
      matmul(this.valFlat, 1, net.value_fc1, this.tower);
      for (let i = 0; i < net.hidden; i++) this.tower[i] = gelu(this.tower[i]);
      let mu = net.margin.bias[0];
      for (let i = 0; i < net.hidden; i++) mu += net.margin.weight[i] * this.tower[i];
      // Channel-major, to match what the ResNet build handed the overlay.
      const trav = CpuNet.flatten(traversal, 2, new Float32Array(2 * CELLS));
      const wall = CpuNet.flatten(walls, 2, new Float32Array(2 * CELLS));
      return { traversal: trav, walls: wall, margin: mu * MARGIN_SCALE };
    }
  }

  const api = { parseDaed, CpuNet, readHeads, erf, gelu, rmsnorm, matmul,
                sigmaFromLogit, valueFromSpread, CELLS, PLANES, MARGIN_SCALE,
                NORM_EPS, WEIGHT_VERSION };
  if (typeof window !== "undefined") {
    // Both names point at the SAME object. DAEDALUS_NET is what app.js has always
    // asked for, so nothing downstream has to change; DAEDALUS_NET_V3 is the
    // explicit name the tests use. net-v3-gpu.js hangs GpuNet on it afterwards.
    // (In the Web Worker `self.window = self`, so this reaches the worker too.)
    window.DAEDALUS_NET_V3 = api;
    window.DAEDALUS_NET = api;
  }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
