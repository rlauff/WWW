// The WebGPU half of the version 3 transformer evaluator.
//
// net-v3.js holds the parser and the CPU forward pass; that CPU pass is verified
// against train/serve.py's NumpyBackend to 2.7e-5, so it is the ORACLE this file
// is checked against. Nothing here is trusted until web/tests/gpu-vs-cpu.mjs says
// the two agree.
//
// Six shaders, all elementwise or one-row-per-invocation, because the shapes are
// small: 81 tokens, d_model 384, batch at most 16. There is no tiling and no
// shared memory on purpose -- a 384x384 matmul over 81 rows is a few hundred
// microseconds on any card that supports WebGPU at all, and a tiled kernel would
// be a second implementation of the arithmetic to keep correct for no gain here.
//
// GELU carries its own erf: WGSL has no erf builtin, so the Abramowitz and Stegun
// 7.1.26 series from src/net.rs is transcribed below. The four implementations of
// this network have to agree, and an approximation that differs in the fifth
// decimal is exactly the kind of disagreement that never shows up in a log.
(function () {
  "use strict";

  const V3 = (typeof window !== "undefined" && window.DAEDALUS_NET_V3)
    || (typeof require !== "undefined" ? require("./net-v3.js") : null);
  if (!V3) throw new Error("net-v3.js must load before net-v3-gpu.js");
  const { CELLS, PLANES, NORM_EPS } = V3;

  // Shared by every shader that needs it. `act`: 0 none, 1 gelu.
  const PRELUDE = `
struct Dims { a: u32, b: u32, c: u32, d: u32, e: u32, f: u32, g: u32, h: u32 };

fn erf_as(x_in: f32) -> f32 {
  let sign = select(1.0, -1.0, x_in < 0.0);
  let x = abs(x_in);
  let t = 1.0 / (1.0 + 0.3275911 * x);
  let poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741
           + t * (-1.453152027 + t * 1.061405429))));
  return sign * (1.0 - poly * exp(-x * x));
}
fn gelu(x: f32) -> f32 { return 0.5 * x * (1.0 + erf_as(x * 0.70710678118)); }
fn act_of(x: f32, act: u32) -> f32 { if (act == 1u) { return gelu(x); } return x; }
`;

  // planes [B][PLANES][CELLS] -> h [B][CELLS][D], with bias and the position table.
  // The read is the transpose: a token is a cell.
  const EMBED_WGSL = PRELUDE + `
@group(0) @binding(0) var<storage, read> planes: array<f32>;
@group(0) @binding(1) var<storage, read> w: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read> pos: array<f32>;
@group(0) @binding(4) var<storage, read_write> out: array<f32>;
@group(0) @binding(5) var<uniform> dims: Dims;   // a=batch b=D c=PLANES d=CELLS
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let total = dims.a * dims.d * dims.b;
  if (gid.x >= total) { return; }
  let d = gid.x % dims.b;
  let rest = gid.x / dims.b;
  let t = rest % dims.d;
  let b = rest / dims.d;
  var sum = bias[d] + pos[t * dims.b + d];
  let wb = d * dims.c;
  let pb = b * dims.c * dims.d;
  for (var p = 0u; p < dims.c; p = p + 1u) {
    sum = sum + w[wb + p] * planes[pb + p * dims.d + t];
  }
  out[gid.x] = sum;
}`;

  // One invocation per row. No mean subtraction, no bias, one gain per channel.
  const RMSNORM_WGSL = PRELUDE + `
@group(0) @binding(0) var<storage, read> x: array<f32>;
@group(0) @binding(1) var<storage, read> gain: array<f32>;
@group(0) @binding(2) var<storage, read_write> out: array<f32>;
@group(0) @binding(3) var<uniform> dims: Dims;   // a=rows b=width
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= dims.a) { return; }
  let base = gid.x * dims.b;
  var sum = 0.0;
  for (var i = 0u; i < dims.b; i = i + 1u) { let v = x[base + i]; sum = sum + v * v; }
  let scale = 1.0 / sqrt(sum / f32(dims.b) + ${NORM_EPS});
  for (var i = 0u; i < dims.b; i = i + 1u) { out[base + i] = x[base + i] * scale * gain[i]; }
}`;

  // y = x @ W.T + b, W laid out [out][in] as the trainer writes it.
  const MATMUL_WGSL = PRELUDE + `
@group(0) @binding(0) var<storage, read> x: array<f32>;
@group(0) @binding(1) var<storage, read> w: array<f32>;
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read_write> out: array<f32>;
@group(0) @binding(4) var<uniform> dims: Dims;   // a=rows b=in c=out d=act
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let total = dims.a * dims.c;
  if (gid.x >= total) { return; }
  let o = gid.x % dims.c;
  let r = gid.x / dims.c;
  var sum = bias[o];
  let wb = o * dims.b;
  let xb = r * dims.b;
  for (var i = 0u; i < dims.b; i = i + 1u) { sum = sum + w[wb + i] * x[xb + i]; }
  out[gid.x] = act_of(sum, dims.d);
}`;

  // One invocation per (batch, head, token). qkv is [B][T][3D]: q at 0, k at D,
  // v at 2D. Softmax is shifted by the row max, as everywhere else.
  const ATTENTION_WGSL = PRELUDE + `
@group(0) @binding(0) var<storage, read> qkv: array<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<f32>;
@group(0) @binding(2) var<uniform> dims: Dims;  // a=batch b=heads c=hd d=tokens e=D
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let total = dims.a * dims.b * dims.d;
  if (gid.x >= total) { return; }
  let t = gid.x % dims.d;
  let rest = gid.x / dims.d;
  let hh = rest % dims.b;
  let b = rest / dims.b;
  let three = 3u * dims.e;
  let row = b * dims.d * three;
  let qo = row + t * three + hh * dims.c;
  let scale = 1.0 / sqrt(f32(dims.c));
  var scores: array<f32, ${CELLS}>;
  var top = -3.4e38;
  for (var s = 0u; s < dims.d; s = s + 1u) {
    let ko = row + s * three + dims.e + hh * dims.c;
    var dot = 0.0;
    for (var i = 0u; i < dims.c; i = i + 1u) { dot = dot + qkv[qo + i] * qkv[ko + i]; }
    dot = dot * scale;
    scores[s] = dot;
    top = max(top, dot);
  }
  var total_w = 0.0;
  for (var s = 0u; s < dims.d; s = s + 1u) {
    let e = exp(scores[s] - top);
    scores[s] = e;
    total_w = total_w + e;
  }
  let inv = 1.0 / total_w;
  let ob = b * dims.d * dims.e + t * dims.e + hh * dims.c;
  for (var i = 0u; i < dims.c; i = i + 1u) { out[ob + i] = 0.0; }
  for (var s = 0u; s < dims.d; s = s + 1u) {
    let wt = scores[s] * inv;
    let vo = row + s * three + 2u * dims.e + hh * dims.c;
    for (var i = 0u; i < dims.c; i = i + 1u) { out[ob + i] = out[ob + i] + wt * qkv[vo + i]; }
  }
}`;

  const ADD_WGSL = PRELUDE + `
@group(0) @binding(0) var<storage, read> addend: array<f32>;
@group(0) @binding(1) var<storage, read_write> acc: array<f32>;
@group(0) @binding(2) var<uniform> dims: Dims;   // a=count
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= dims.a) { return; }
  acc[gid.x] = acc[gid.x] + addend[gid.x];
}`;

  // [B][CELLS][C] -> [B][C*CELLS], channel major. Net.forward transposes before
  // flattening; doing it the other way round gives a plausible, wrong policy.
  const FLATTEN_WGSL = PRELUDE + `
@group(0) @binding(0) var<storage, read> x: array<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<f32>;
@group(0) @binding(2) var<uniform> dims: Dims;   // a=batch b=tokens c=channels
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let per = dims.b * dims.c;
  if (gid.x >= dims.a * per) { return; }
  let idx = gid.x % per;
  let b = gid.x / per;
  let c = idx / dims.b;
  let t = idx % dims.b;
  out[b * per + c * dims.b + t] = x[b * per + t * dims.c + c];
}`;

  class GpuNet {
    constructor(device, net, maxBatch) {
      this.device = device;
      this.net = net;
      this.maxBatch = Math.max(1, maxBatch || 8);
      this.backend = "webgpu";
      this.dims = new Map();
      this.build();
    }

    static async create(net, maxBatch) {
      if (!navigator.gpu) throw new Error("this browser has no WebGPU");
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("no WebGPU adapter; the card may be blocked");
      // The trunk's biggest single buffer is mlp_ratio * d_model * CELLS * batch
      // floats, which at 384 x 4 x 81 x 8 is 8 MB -- well inside the default
      // limits, so no special device descriptor is needed.
      const device = await adapter.requestDevice();
      return new GpuNet(device, net, maxBatch);
    }

    store(data) {
      const b = this.device.createBuffer({
        size: Math.max(4, data.byteLength),
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true,
      });
      new Float32Array(b.getMappedRange()).set(data);
      b.unmap();
      return b;
    }

    scratch(floats) {
      return this.device.createBuffer({
        size: Math.max(4, floats * 4),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
    }

    uniform(values) {
      const b = this.device.createBuffer({
        size: 32, usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true,
      });
      const view = new Uint32Array(b.getMappedRange());
      values.forEach((v, i) => { view[i] = v >>> 0; });
      b.unmap();
      return b;
    }

    dimsFor(key, values) {
      if (!this.dims.has(key)) this.dims.set(key, this.uniform(values));
      return this.dims.get(key);
    }

    pipe(code) {
      return this.device.createComputePipeline({
        layout: "auto",
        compute: { module: this.device.createShaderModule({ code }), entryPoint: "main" },
      });
    }

    build() {
      const d = this.device, net = this.net, B = this.maxBatch;
      const D = net.d_model, inner = net.mlp_ratio * D;

      this.pEmbed = this.pipe(EMBED_WGSL);
      this.pNorm = this.pipe(RMSNORM_WGSL);
      this.pMat = this.pipe(MATMUL_WGSL);
      this.pAttn = this.pipe(ATTENTION_WGSL);
      this.pAdd = this.pipe(ADD_WGSL);
      this.pFlat = this.pipe(FLATTEN_WGSL);

      const lin = l => ({ w: this.store(l.weight), b: this.store(l.bias), inp: l.inp, out: l.out });
      this.gEmbed = lin(net.embed);
      this.gPos = this.store(net.pos);
      this.gBlocks = net.blocks.map(bl => ({
        norm1: this.store(bl.norm1), qkv: lin(bl.qkv), out: lin(bl.out),
        norm2: this.store(bl.norm2), fc1: lin(bl.fc1), fc2: lin(bl.fc2),
      }));
      this.gFinal = this.store(net.final);
      for (const k of ["policy_proj", "policy_fc", "value_proj", "value_fc1",
                       "value", "margin", "spread", "traversal", "wall_map"]) {
        this["g_" + k] = lin(net[k]);
      }

      this.bPlanes = this.scratch(B * PLANES * CELLS);
      this.bH = this.scratch(B * CELLS * D);
      this.bNrm = this.scratch(B * CELLS * D);
      this.bQkv = this.scratch(B * CELLS * 3 * D);
      this.bAttn = this.scratch(B * CELLS * D);
      this.bProj = this.scratch(B * CELLS * D);
      this.bMid = this.scratch(B * CELLS * inner);
      this.bPol = this.scratch(B * CELLS * 2);
      this.bPolFlat = this.scratch(B * 2 * CELLS);
      this.bLogits = this.scratch(B * net.actions);
      this.bVal = this.scratch(B * CELLS * 4);
      this.bValFlat = this.scratch(B * 4 * CELLS);
      this.bTower = this.scratch(B * net.hidden);
      this.bValue = this.scratch(B);
      this.bMargin = this.scratch(B);
      this.bSpread = this.scratch(B);
      this.bAux = this.scratch(B * CELLS * 2);
      this.bAux2 = this.scratch(B * CELLS * 2);

      const read = n => d.createBuffer({ size: Math.max(4, n * 4),
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      this.rLogits = read(B * net.actions);
      this.rValue = read(B);
      this.rMargin = read(B);
      this.rSpread = read(B);
      this.rAux = read(B * CELLS * 2);
      this.rAux2 = read(B * CELLS * 2);
    }

    bind(pipeline, buffers, dims) {
      return this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: buffers.map((buffer, i) => ({ binding: i, resource: { buffer } }))
          .concat([{ binding: buffers.length, resource: { buffer: dims } }]),
      });
    }

    run(pass, pipeline, buffers, dims, threads) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.bind(pipeline, buffers, dims));
      pass.dispatchWorkgroups(Math.ceil(threads / 64));
    }

    mat(pass, layer, input, output, rows, act) {
      const dims = this.dimsFor(`m${layer.inp}:${layer.out}:${rows}:${act}`,
                                [rows, layer.inp, layer.out, act]);
      this.run(pass, this.pMat, [input, layer.w, layer.b, output], dims, rows * layer.out);
    }

    norm(pass, input, gain, output, rows, width) {
      const dims = this.dimsFor(`n${rows}:${width}`, [rows, width]);
      this.run(pass, this.pNorm, [input, gain, output], dims, rows);
    }

    add(pass, addend, acc, count) {
      this.run(pass, this.pAdd, [addend, acc], this.dimsFor(`a${count}`, [count]), count);
    }

    flat(pass, input, output, batch, channels) {
      const dims = this.dimsFor(`f${batch}:${channels}`, [batch, CELLS, channels]);
      this.run(pass, this.pFlat, [input, output], dims, batch * CELLS * channels);
    }

    /// The trunk, dispatched into `pass`. Leaves the normalised output in bNrm.
    trunk(pass, batch) {
      const net = this.net, D = net.d_model, rows = batch * CELLS;
      const inner = net.mlp_ratio * D;
      this.run(pass, this.pEmbed,
        [this.bPlanes, this.gEmbed.w, this.gEmbed.b, this.gPos, this.bH],
        this.dimsFor(`e${batch}`, [batch, D, PLANES, CELLS]), rows * D);
      for (const bl of this.gBlocks) {
        this.norm(pass, this.bH, bl.norm1, this.bNrm, rows, D);
        this.mat(pass, bl.qkv, this.bNrm, this.bQkv, rows, 0);
        this.run(pass, this.pAttn, [this.bQkv, this.bAttn],
          this.dimsFor(`t${batch}`, [batch, net.heads, net.head, CELLS, D]),
          batch * net.heads * CELLS);
        this.mat(pass, bl.out, this.bAttn, this.bProj, rows, 0);
        this.add(pass, this.bProj, this.bH, rows * D);
        this.norm(pass, this.bH, bl.norm2, this.bNrm, rows, D);
        this.mat(pass, bl.fc1, this.bNrm, this.bMid, rows, 1);   // gelu
        this.mat(pass, bl.fc2, this.bMid, this.bProj, rows, 0);
        this.add(pass, this.bProj, this.bH, rows * D);
      }
      this.norm(pass, this.bH, this.gFinal, this.bNrm, rows, D);
      return this.bNrm;
    }

    /// The two head towers. policy takes a gelu BEFORE the flatten; the value
    /// tower does NOT, and takes it after value_fc1. That asymmetry is in every
    /// other implementation of this network.
    headsInto(pass, trunk, batch) {
      const net = this.net, rows = batch * CELLS;
      this.mat(pass, this.g_policy_proj, trunk, this.bPol, rows, 1);
      this.flat(pass, this.bPol, this.bPolFlat, batch, 2);
      this.mat(pass, this.g_policy_fc, this.bPolFlat, this.bLogits, batch, 0);
      this.mat(pass, this.g_value_proj, trunk, this.bVal, rows, 0);
      this.flat(pass, this.bVal, this.bValFlat, batch, 4);
      this.mat(pass, this.g_value_fc1, this.bValFlat, this.bTower, batch, 1);
      this.mat(pass, this.g_value, this.bTower, this.bValue, batch, 0);
      this.mat(pass, this.g_margin, this.bTower, this.bMargin, batch, 0);
      this.mat(pass, this.g_spread, this.bTower, this.bSpread, batch, 0);
    }

    async forward(batch, planes, out) {
      const net = this.net, d = this.device;
      if (batch > this.maxBatch) throw new Error("batch above maxBatch");
      d.queue.writeBuffer(this.bPlanes, 0, planes, 0, batch * PLANES * CELLS);
      const enc = d.createCommandEncoder();
      const pass = enc.beginComputePass();
      const trunk = this.trunk(pass, batch);
      this.headsInto(pass, trunk, batch);
      pass.end();
      enc.copyBufferToBuffer(this.bLogits, 0, this.rLogits, 0, batch * net.actions * 4);
      enc.copyBufferToBuffer(this.bValue, 0, this.rValue, 0, batch * 4);
      enc.copyBufferToBuffer(this.bMargin, 0, this.rMargin, 0, batch * 4);
      enc.copyBufferToBuffer(this.bSpread, 0, this.rSpread, 0, batch * 4);
      d.queue.submit([enc.finish()]);
      await Promise.all([
        this.rLogits.mapAsync(GPUMapMode.READ, 0, batch * net.actions * 4),
        this.rValue.mapAsync(GPUMapMode.READ, 0, batch * 4),
        this.rMargin.mapAsync(GPUMapMode.READ, 0, batch * 4),
        this.rSpread.mapAsync(GPUMapMode.READ, 0, batch * 4),
      ]);
      const L = new Float32Array(this.rLogits.getMappedRange(0, batch * net.actions * 4));
      const V = new Float32Array(this.rValue.getMappedRange(0, batch * 4));
      const M = new Float32Array(this.rMargin.getMappedRange(0, batch * 4));
      const S = new Float32Array(this.rSpread.getMappedRange(0, batch * 4));
      out.logits.set(L.subarray(0, batch * net.actions));
      for (let b = 0; b < batch; b++) {
        // Squashed HERE and not in a shader, so the CPU and the card apply the
        // identical function -- tanh and the sigma logistic are cheap and the
        // agreement matters more than the microsecond.
        out.values[b] = Math.tanh(V[b]);
        out.margins[b] = M[b] * V3.MARGIN_SCALE;
        out.sigmas[b] = V3.sigmaFromLogit(S[b]) * V3.MARGIN_SCALE;
      }
      this.rLogits.unmap(); this.rValue.unmap(); this.rMargin.unmap(); this.rSpread.unmap();
      return out;
    }

    async heads(planes) {
      const net = this.net, d = this.device;
      d.queue.writeBuffer(this.bPlanes, 0, planes, 0, PLANES * CELLS);
      const enc = d.createCommandEncoder();
      const pass = enc.beginComputePass();
      const trunk = this.trunk(pass, 1);
      this.mat(pass, this.g_traversal, trunk, this.bAux, CELLS, 0);
      this.mat(pass, this.g_wall_map, trunk, this.bAux2, CELLS, 0);
      this.mat(pass, this.g_value_proj, trunk, this.bVal, CELLS, 0);
      this.flat(pass, this.bVal, this.bValFlat, 1, 4);
      this.mat(pass, this.g_value_fc1, this.bValFlat, this.bTower, 1, 1);
      this.mat(pass, this.g_margin, this.bTower, this.bMargin, 1, 0);
      pass.end();
      const flatA = this.scratch(2 * CELLS), flatB = this.scratch(2 * CELLS);
      const enc2 = d.createCommandEncoder();
      const p2 = enc2.beginComputePass();
      this.flat(p2, this.bAux, flatA, 1, 2);
      this.flat(p2, this.bAux2, flatB, 1, 2);
      p2.end();
      enc2.copyBufferToBuffer(flatA, 0, this.rAux, 0, 2 * CELLS * 4);
      enc2.copyBufferToBuffer(flatB, 0, this.rAux2, 0, 2 * CELLS * 4);
      enc2.copyBufferToBuffer(this.bMargin, 0, this.rMargin, 0, 4);
      d.queue.submit([enc.finish(), enc2.finish()]);
      await Promise.all([
        this.rAux.mapAsync(GPUMapMode.READ, 0, 2 * CELLS * 4),
        this.rAux2.mapAsync(GPUMapMode.READ, 0, 2 * CELLS * 4),
        this.rMargin.mapAsync(GPUMapMode.READ, 0, 4),
      ]);
      const traversal = new Float32Array(new Float32Array(this.rAux.getMappedRange(0, 2 * CELLS * 4)));
      const walls = new Float32Array(new Float32Array(this.rAux2.getMappedRange(0, 2 * CELLS * 4)));
      const margin = new Float32Array(this.rMargin.getMappedRange(0, 4))[0] * V3.MARGIN_SCALE;
      this.rAux.unmap(); this.rAux2.unmap(); this.rMargin.unmap();
      flatA.destroy(); flatB.destroy();
      return { traversal, walls, margin };
    }
  }

  const api = { GpuNet };
  if (typeof window !== "undefined") {
    // DAEDALUS_NET and DAEDALUS_NET_V3 are the same object, so one assignment
    // reaches both; app.js looks for GpuNet on DAEDALUS_NET.
    if (window.DAEDALUS_NET_V3) window.DAEDALUS_NET_V3.GpuNet = GpuNet;
    if (window.DAEDALUS_NET) window.DAEDALUS_NET.GpuNet = GpuNet;
    window.DAEDALUS_NET_V3_GPU = api;
  }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
