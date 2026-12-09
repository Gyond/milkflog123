/* =========================================================================
   「你是奶蛙吗？」·识别引擎  engine.js  v1.0.0
   ---------------------------------------------------------------------
   纯前端本地推理：MediaPipe Tasks Vision（Pose）+ 自研评分。
   照片只在浏览器内存里，不上传服务器。
   本版不计表情维度：已彻底移除 FaceLandmarker / 面部 blendshapes，只保留姿势 + 外形两个维度。

   对外契约（一字不差）：
     window.MilkFrogEngine = {
       version, status,
       init({onProgress}) -> Promise<void>,
       probe(input) -> {ok, coverage, hasPerson, hasFace, message},
       analyze(input, {targetPoseId, samples}) -> Promise<AnalyzeResult>,
       dispose()
     }
   资源解析（v1.1 起）：
     window.MILK_FROG_ENGINE_CONFIG = { assetBase: './vendor/', allowRemoteFallback: true }
     本地 vendor → jsDelivr → unpkg 依次尝试（bundle 与 wasm 目录成对切换）；
     模型同理：vendor/models/*.task → storage.googleapis.com/.../float16/1/ → .../float16/latest/。
   依赖 js/contract.js 的 window.MILK_FROG_POSES / MILK_FROG_WEIGHTS（懒读取）。
   本文件是普通脚本：没有顶层 import / export，ESM 用运行时 await import() 取。
   加载本文件不产生网络请求；只有 init()（或 analyze() 首次自动 init）才下载模型。
   ========================================================================= */
(function () {
  'use strict';

  /* Node 下也能加载（单元测试用），此时 G 是 globalThis */
  var G = typeof window !== 'undefined' ? window : globalThis;

  /* ---------------------------------------------------------------------
     1. 常量（可调）
     --------------------------------------------------------------------- */
  var VERSION = '1.0.0';
  var POSE_MODEL = 'lite';            // 'lite'（快，默认）| 'full'（准，慢）

  var DEFAULT_SAMPLES = 10;           // 视频抽帧数
  var MAX_SAMPLES = 24;
  var INIT_TIMEOUT_MS = 30000;        // init 超时
  var ANALYZE_TIMEOUT_MS = 20000;     // analyze 超时

  var VIS_THRESHOLD = 0.5;            // 关键点可见性阈值
  var MAX_EDGE = 1024;                // 工作画布最长边

  /* 资源解析：本地 vendor 优先，CDN 兜底。
     window.MILK_FROG_ENGINE_CONFIG = { assetBase: './vendor/', allowRemoteFallback: true }
       assetBase         本地资源目录（相对页面或绝对 URL），留空/置 null 表示跳过本地源
       allowRemoteFallback === false 时只用本地 vendor（国内生产可关掉，彻底不碰外网）
     页面加载本文件时**不发任何网络请求**：只有显式 init()（或 analyze() 首次自动 init）
     才会真正下载。见 _internals.capabilities()（纯能力检测，零下载）。 */
  var DEFAULT_ASSET_BASE = './vendor/';

  /* vendor 目录内的相对路径（与 deploy/build-deploy.mjs 的拷贝规则一致） */
  var ASSET_PATHS = {
    bundle: 'tasks-vision/vision_bundle.mjs',
    wasmDir: 'tasks-vision',
    poseLite: 'models/pose_landmarker_lite.task',
    poseFull: 'models/pose_landmarker_full.task'
  };

  var CDN_PRIMARY = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3';
  var CDN_FALLBACK = 'https://unpkg.com/@mediapipe/tasks-vision@1.2.3';
  var MODEL_ROOT = 'https://storage.googleapis.com/mediapipe-models/';

  /* 已知体积，仅用于给 UI 报「总量」，不是伪造的下载进度 */
  var MODEL_BYTES = { wasm: 14665716, poseLite: 5777746, poseFull: 9398198 };

  var FALLBACK_WEIGHTS = { pose: 0.6, appearance: 0.4 };

  /* 33 点索引（左右 = 被摄者本人） */
  var L_SHOULDER = 11, R_SHOULDER = 12;
  var L_ELBOW = 13, R_ELBOW = 14;
  var L_WRIST = 15, R_WRIST = 16;
  var L_HIP = 23, R_HIP = 24;
  var L_KNEE = 25, R_KNEE = 26;
  var L_ANKLE = 27, R_ANKLE = 28;

  /* ---------------------------------------------------------------------
     2. 小工具
     --------------------------------------------------------------------- */
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function num(v, dflt) {
    var n = Number(v);
    return isFinite(n) ? n : (dflt === undefined ? 0 : dflt);
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* 中位数：空数组返回 0；忽略非数值 */
  function median(arr) {
    if (!arr || !arr.length) return 0;
    var a = [];
    for (var i = 0; i < arr.length; i++) if (isFinite(arr[i])) a.push(arr[i]);
    if (!a.length) return 0;
    a.sort(function (x, y) { return x - y; });
    var m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  function mean(arr) {
    var s = 0, n = 0;
    for (var i = 0; i < arr.length; i++) if (isFinite(arr[i])) { s += arr[i]; n++; }
    return n ? s / n : 0;
  }

  /* ---------------------------------------------------------------------
     3. 错误（内部一律 throw CodedError，对外转成 {ok:false}）
     --------------------------------------------------------------------- */
  var ERROR_CODES = {
    MODEL_LOAD_FAILED: 1, UNSUPPORTED_ENV: 1, FILE_PROTOCOL: 1, IMAGE_DECODE_FAILED: 1,
    NO_PERSON: 1, PARTIAL_BODY: 1, NO_FACE: 1, CAMERA_PERMISSION_DENIED: 1,
    CAMERA_NOT_FOUND: 1, CAMERA_BUSY: 1, SUPERSEDED: 1, TIMEOUT: 1
  };

  function coded(code, message, url) {
    var e = new Error(message || code || 'ENGINE_ERROR');
    e.code = ERROR_CODES[code] ? code : 'UNSUPPORTED_ENV';
    e.engineCode = code;
    if (url) e.url = url;
    return e;
  }

  function errResult(code, message) {
    return { ok: false, error: { code: ERROR_CODES[code] ? code : 'UNSUPPORTED_ENV', message: String(message || '') }, warnings: [] };
  }

  function toErrorResult(e) {
    if (!e) return errResult('UNSUPPORTED_ENV', '未知错误');
    if (e.code && ERROR_CODES[e.code]) {
      var msg = e.message || e.code;
      if (e.url) msg += '（' + e.url + '）';
      return errResult(e.code, msg);
    }
    return errResult('UNSUPPORTED_ENV', '识别过程出错：' + (e.message || String(e)));
  }

  /* ---------------------------------------------------------------------
     4. 环境 / 契约（懒读取）
     --------------------------------------------------------------------- */
  function isFileProtocol() {
    try { return typeof location !== 'undefined' && location && location.protocol === 'file:'; }
    catch (e) { return false; }
  }

  function envOk() {
    if (typeof WebAssembly === 'undefined') return false;
    if (typeof Promise === 'undefined') return false;
    if (typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') return false;
    return true;
  }

  function getPoses() {
    var p = G.MILK_FROG_POSES;
    return (p && p.length) ? p : null;
  }

  /* 两个维度：pose / appearance。契约给的权重会先归一化（和恒为 1），
     缺键或非法值时退回 FALLBACK_WEIGHTS，绝不产出 NaN 权重。 */
  function baseWeights() {
    var w = G.MILK_FROG_WEIGHTS;
    if (w && isFinite(w.pose) && isFinite(w.appearance)) {
      var s = num(w.pose) + num(w.appearance);
      if (s > 0 && w.pose >= 0 && w.appearance >= 0) {
        return { pose: num(w.pose) / s, appearance: num(w.appearance) / s };
      }
    }
    return { pose: FALLBACK_WEIGHTS.pose, appearance: FALLBACK_WEIGHTS.appearance };
  }

  /* 唯一一处 DOM 接触：造离屏画布（引擎不碰任何页面元素） */
  function createCanvas(w, h) {
    var c = null;
    if (typeof OffscreenCanvas !== 'undefined') {
      try { c = new OffscreenCanvas(w, h); } catch (e) { c = null; }
    }
    if (!c && typeof document !== 'undefined' && document.createElement) {
      try { c = document.createElement('canvas'); } catch (e) { c = null; }
    }
    if (!c) return null;
    c.width = w; c.height = h;
    return c;
  }

  /* ---------------------------------------------------------------------
     5. 几何
     --------------------------------------------------------------------- */
  function dist(a, b) {
    var dx = a.x - b.x, dy = a.y - b.y;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function mid(a, b) {
    return {
      x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (num(a.z) + num(b.z)) / 2,
      nx: (a.nx + b.nx) / 2, ny: (a.ny + b.ny) / 2, v: Math.min(num(a.v, 1), num(b.v, 1))
    };
  }

  /* 三点夹角（度），b 为顶点 */
  function angleAt(a, b, c) {
    var v1x = a.x - b.x, v1y = a.y - b.y;
    var v2x = c.x - b.x, v2y = c.y - b.y;
    var n1 = Math.sqrt(v1x * v1x + v1y * v1y);
    var n2 = Math.sqrt(v2x * v2x + v2y * v2y);
    if (!(n1 > 1e-6) || !(n2 > 1e-6)) return NaN;
    var cos = (v1x * v2x + v1y * v2y) / (n1 * n2);
    return Math.acos(clamp(cos, -1, 1)) * 180 / Math.PI;
  }

  /* 躯干与竖直方向的夹角（度）：0 = 完全竖直，90 = 完全水平 */
  function torsoAngleDeg(ctx) {
    if (!ctx.shMid || !ctx.hipMid) return null;
    var dx = ctx.shMid.x - ctx.hipMid.x;
    var dy = ctx.shMid.y - ctx.hipMid.y;
    if (!isFinite(dx) || !isFinite(dy)) return null;
    if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return 0;
    return Math.abs(Math.atan2(Math.abs(dx), Math.abs(dy))) * 180 / Math.PI;
  }

  /* 归一化坐标下的包围盒（只统计大致在画面内、可见度不极低的点） */
  function bboxOf(pts) {
    if (!pts || !pts.length) return null;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i];
      if (!p || !isFinite(p.nx) || !isFinite(p.ny)) continue;
      if (p.v != null && p.v < 0.3) continue;
      if (p.nx < -0.15 || p.nx > 1.15 || p.ny < -0.15 || p.ny > 1.15) continue;
      if (p.nx < x0) x0 = p.nx;
      if (p.nx > x1) x1 = p.nx;
      if (p.ny < y0) y0 = p.ny;
      if (p.ny > y1) y1 = p.ny;
      n++;
    }
    if (!n) return null;
    return {
      x0: x0, y0: y0, x1: x1, y1: y1,
      w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0),
      cx: (x0 + x1) / 2, cy: (y0 + y1) / 2
    };
  }

  /* 凸包面积（monotone chain），返回 >= 0 */
  function convexHullArea(points) {
    if (!points || points.length < 3) return 0;
    var P = [], i;
    for (i = 0; i < points.length; i++) {
      var p = points[i];
      if (p && isFinite(p.x) && isFinite(p.y)) P.push(p);
    }
    if (P.length < 3) return 0;
    P.sort(function (a, b) { return (a.x - b.x) || (a.y - b.y); });
    function cross(o, a, b) { return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x); }
    var lower = [], upper = [];
    for (i = 0; i < P.length; i++) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], P[i]) <= 0) lower.pop();
      lower.push(P[i]);
    }
    for (i = P.length - 1; i >= 0; i--) {
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], P[i]) <= 0) upper.pop();
      upper.push(P[i]);
    }
    lower.pop(); upper.pop();
    var hull = lower.concat(upper);
    if (hull.length < 3) return 0;
    var area = 0;
    for (i = 0; i < hull.length; i++) {
      var j = (i + 1) % hull.length;
      area += hull[i].x * hull[j].y - hull[j].x * hull[i].y;
    }
    return Math.abs(area) / 2;
  }

  /* ---------------------------------------------------------------------
     6. 关键点：归一化 / 镜像 / 取值
     --------------------------------------------------------------------- */
  function normalizeLandmarks(landmarks, width, height) {
    var w = (isFinite(width) && width > 0) ? width : 1;
    var h = (isFinite(height) && height > 0) ? height : 1;
    var out = [];
    var n = (landmarks && landmarks.length) ? landmarks.length : 0;
    for (var i = 0; i < n; i++) {
      var p = landmarks[i] || {};
      var nx = num(p.x, 0), ny = num(p.y, 0), nz = num(p.z, 0);
      out.push({
        x: nx * w, y: ny * h, z: nz * w,
        v: (p.visibility == null) ? 1 : clamp(num(p.visibility, 1), 0, 1),
        nx: nx, ny: ny
      });
    }
    return out;
  }

  /* 左右成对的六个索引：11/12 13/14 15/16 23/24 25/26 27/28 */
  var MIRROR_PAIRS = [
    [L_SHOULDER, R_SHOULDER], [L_ELBOW, R_ELBOW], [L_WRIST, R_WRIST],
    [L_HIP, R_HIP], [L_KNEE, R_KNEE], [L_ANKLE, R_ANKLE]
  ];

  /* 交换左右标签后重算（不是对角度取绝对值，见 README 说明） */
  function mirrorLandmarks(pts) {
    if (!pts || !pts.length) return pts || [];
    var out = [];
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i];
      out.push({ x: p.x, y: p.y, z: p.z, v: p.v, nx: p.nx, ny: p.ny });
    }
    for (var k = 0; k < MIRROR_PAIRS.length; k++) {
      var a = MIRROR_PAIRS[k][0], b = MIRROR_PAIRS[k][1];
      if (out[a] && out[b]) { var t = out[a]; out[a] = out[b]; out[b] = t; }
    }
    return out;
  }

  /* 取一个「可信」的关键点：存在、可见度够、大致在画面里 */
  function pAt(pts, i) {
    if (!pts) return null;
    var p = pts[i];
    if (!p || !isFinite(p.x) || !isFinite(p.y)) return null;
    if (p.v != null && p.v < VIS_THRESHOLD) return null;
    if (isFinite(p.nx) && (p.nx < -0.1 || p.nx > 1.1)) return null;
    if (isFinite(p.ny) && (p.ny < -0.1 || p.ny > 1.1)) return null;
    return p;
  }

  /* ---------------------------------------------------------------------
     7. 特征（尺度 S、躯干 T、bbox）
     --------------------------------------------------------------------- */
  function extractFeatures(pts) {
    var lsh = pAt(pts, L_SHOULDER), rsh = pAt(pts, R_SHOULDER);
    var lhip = pAt(pts, L_HIP), rhip = pAt(pts, R_HIP);
    var bbox = bboxOf(pts) || { x0: 0, y0: 0, x1: 1, y1: 1, w: 1, h: 1, cx: 0.5, cy: 0.5 };

    var S = null, d;
    if (lsh && rsh) { d = dist(lsh, rsh); if (d > 1e-3) S = d; }
    if (S == null && lhip && rhip) { d = dist(lhip, rhip) * 1.4; if (d > 1e-3) S = d; }
    if (S == null && bbox.w > 1e-3) S = bbox.w;
    if (S == null || !isFinite(S) || S <= 1e-3) S = 1;

    var shMid = (lsh && rsh) ? mid(lsh, rsh) : (lsh || rsh || null);
    var hipMid = (lhip && rhip) ? mid(lhip, rhip) : (lhip || rhip || null);

    var T = (shMid && hipMid) ? dist(shMid, hipMid) : 0;
    if (!isFinite(T) || T <= 1e-3) T = S * 1.4;

    /* 腹部基准点（≈ 肚脐）：髋中点沿躯干轴向上 30% 躯干长。髋中点本身比肚脐低 0.08H
       （≈0.28T），拿它当参照点时，真人把手贴在肚脐两侧就已经吃光 [0,0.28] 的全部配额，
       真捧肚也拿不到分。0.30 让基准点落在脐高。shMid/hipMid 缺一个就没有基准点。 */
    var bellyMid = (shMid && hipMid) ? {
      x: hipMid.x + 0.30 * (shMid.x - hipMid.x),
      y: hipMid.y + 0.30 * (shMid.y - hipMid.y)
    } : null;

    return { S: S, T: T, bbox: bbox, shMid: shMid, hipMid: hipMid, bellyMid: bellyMid };
  }

  /* 每帧的评分上下文。本版没有表情维度，所以只吃关键点 + 画布宽高。 */
  function createFrameContext(pts, width, height) {
    var f = extractFeatures(pts);
    return {
      pts: pts,
      width: width || 1, height: height || 1,
      S: f.S, T: f.T, bbox: f.bbox, shMid: f.shMid, hipMid: f.hipMid, bellyMid: f.bellyMid
    };
  }

  /* ---------------------------------------------------------------------
     8. 评分原语
     --------------------------------------------------------------------- */
  /* 目标区间 + 容差 → 0..1；落在区间内即 1，超出后线性衰减 */
  function scoreMeasure(value, target, tol) {
    var v = Number(value);
    if (!isFinite(v) || !target || !isFinite(target[0]) || !isFinite(target[1])) return 0;
    var lo = Math.min(target[0], target[1]);
    var hi = Math.max(target[0], target[1]);
    var t = (isFinite(tol) && tol > 1e-9) ? tol : 1e-9;
    var d = v < lo ? (lo - v) : (v > hi ? (v - hi) : 0);
    return clamp(1 - d / t, 0, 1);
  }

  function bandScore(v, lo, hi, tol) { return scoreMeasure(v, [lo, hi], tol); }

  /* 黄色占比：0.02 以下=0，0.15~0.50 满分，0.80 归零 */
  function yellowScore(y) {
    var r = clamp(num(y), 0, 1);
    if (r < 0.02) return 0;
    if (r < 0.15) return clamp((r - 0.02) / 0.13, 0, 1);
    if (r <= 0.5) return 1;
    return clamp(1 - (r - 0.5) / 0.3, 0, 1);
  }

  /* 外形维度：yellowRatio / roundness / bboxAreaRatio 按 0.6 / 0.25 / 0.15 合成 */
  function scoreAppearance(input) {
    var i = input || {};
    var y = clamp(num(i.yellowRatio), 0, 1);
    var r = Number(i.roundness);
    var b = Number(i.bboxAreaRatio);
    var ys = yellowScore(y);
    var rs = isFinite(r) ? bandScore(r, 0.45, 0.75, 0.25) : 0;
    var bs = isFinite(b) ? bandScore(b, 0.25, 0.6, 0.2) : 0;
    var score = Math.round(100 * clamp(0.6 * ys + 0.25 * rs + 0.15 * bs, 0, 1));
    return {
      score: score,
      yellowScore: ys, roundnessScore: rs, bboxScore: bs,
      yellowRatio: y, roundness: isFinite(r) ? r : 0, bboxAreaRatio: isFinite(b) ? b : 0
    };
  }

  /* 姿势维度：raw = Σ(w·s)/Σw（只算 evaluated），score = round(100·raw^0.8) */
  function scorePoseFromMeasures(measures) {
    var list = measures || [];
    var totalW = 0, availW = 0, acc = 0, allHigh = list.length > 0, i, m, w, s;
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (!m) continue;
      w = num(m.weight, 1);
      if (w <= 0) continue;
      totalW += w;
      if (m.evaluated === false) { allHigh = false; continue; }
      s = clamp(num(m.score), 0, 1);
      availW += w;
      acc += w * s;
      if (s < 0.9) allHigh = false;
    }
    var coverage = totalW > 0 ? availW / totalW : 0;
    var raw = availW > 0 ? acc / availW : 0;
    var score = Math.round(100 * Math.pow(clamp(raw, 0, 1), 0.8));
    if (!allHigh) score = Math.min(score, 95);
    var lowConfidence = false, capped = false;
    if (coverage < 0.5) { score = Math.min(score, 60); lowConfidence = true; capped = true; }
    return { score: clamp(score, 0, 100), raw: raw, coverage: coverage, lowConfidence: lowConfidence, capped: capped };
  }

  /* 总分：按 weightsApplied 加权；某维度没评估就把它的权重按比例并给另一个维度。
     两个维度都在时 = 契约里的 0.6 / 0.4；只剩一个时可评估维度就吃满 1.0。 */
  function combineTotals(input) {
    var i = input || {};
    var base = baseWeights();
    var parts = [
      { key: 'pose', score: i.pose, weight: base.pose },
      { key: 'appearance', score: i.appearance, weight: base.appearance }
    ];
    var wsum = 0, acc = 0, k;
    function has(v) { return typeof v === 'number' && isFinite(v); }
    for (k = 0; k < parts.length; k++) {
      var p = parts[k];
      if (has(p.score) && p.weight > 0) wsum += p.weight;
    }
    var applied = { pose: 0, appearance: 0 };
    if (wsum <= 0) return { score: 0, weightsApplied: applied };
    for (k = 0; k < parts.length; k++) {
      var q = parts[k];
      if (has(q.score) && q.weight > 0) {
        applied[q.key] = q.weight / wsum;
        acc += q.weight * clamp(num(q.score), 0, 100);
      }
    }
    return { score: clamp(Math.round(acc / wsum), 0, 100), weightsApplied: applied };
  }

  /* 两维度对外的统一形状（dimensions 只有 pose / appearance 两个键）。
     未评估的维度一律 evaluated:false + weight:0 + weightsApplied 里为 0，
     score 仍保持数字 0（不改 null —— UI 用 typeof d.score === 'number' 判断，字段类型也保持不变）。
     未评估维度的权重由 combineTotals 按比例并给另一个维度，所以展示出来的维度权重仍占满 100%。 */
  function scoreDimensions(input) {
    var i = input || {};
    var has = function (v) { return typeof v === 'number' && isFinite(v); };
    var poseOk = i.poseEvaluated !== false && has(i.pose);
    var appOk = has(i.appearance);
    var totals = combineTotals({
      pose: poseOk ? i.pose : null,
      appearance: appOk ? i.appearance : null
    });
    function dim(ok, v, w) {
      return { score: ok ? num(v) : 0, weight: ok ? w : 0, evaluated: ok };
    }
    return {
      score: totals.score,
      weightsApplied: totals.weightsApplied,
      dimensions: {
        pose: dim(poseOk, i.pose, totals.weightsApplied.pose),
        appearance: dim(appOk, i.appearance, totals.weightsApplied.appearance)
      }
    };
  }

  /* ---------------------------------------------------------------------
     9. 各个 measure 的定义
        run(ctx) 返回 number，或 {value, score}，或 null（= 这一项没测到）
     --------------------------------------------------------------------- */
  function minWristTo(ctx, idx) {
    var target = pAt(ctx.pts, idx);
    if (!target) return null;
    var w1 = pAt(ctx.pts, L_WRIST), w2 = pAt(ctx.pts, R_WRIST);
    var vals = [];
    if (w1) vals.push(dist(w1, target) / ctx.S);
    if (w2) vals.push(dist(w2, target) / ctx.S);
    return vals.length ? Math.min.apply(null, vals) : null;
  }

  function minWristToPoint(ctx, pt) {
    if (!pt) return null;
    var w1 = pAt(ctx.pts, L_WRIST), w2 = pAt(ctx.pts, R_WRIST);
    var vals = [];
    if (w1) vals.push(dist(w1, pt) / ctx.S);
    if (w2) vals.push(dist(w2, pt) / ctx.S);
    return vals.length ? Math.min.apply(null, vals) : null;
  }

  /* 「双手」类 measure 的共同前提：两只手腕都必须可见可估。
     缺一只手就 return null（这一项算没测到），绝不用「任一只手靠近」当成两只手都做到。 */
  function bothWrists(ctx) {
    var w1 = pAt(ctx.pts, L_WRIST), w2 = pAt(ctx.pts, R_WRIST);
    return (w1 && w2) ? [w1, w2] : null;
  }

  /* 两腕相对躯干中轴（髋中点）的横向偏移，取**最差那只手**，按肩宽 S 归一化 */
  function wristLateral(ctx, ws) {
    if (!ctx.hipMid || !(ctx.S > 1e-6)) return Infinity;
    return Math.max(Math.abs(ws[0].x - ctx.hipMid.x), Math.abs(ws[1].x - ctx.hipMid.x)) / ctx.S;
  }

  /* 「双手」类 measure 的区间/容差/前置阈值。定义与 run 里的打分共用这一份，避免两处漂移；
     README §6 的表格就是照这里写的。 */
  var BOTH_HANDS = {
    belly:    { target: [0, 0.28], tol: 0.14, lateral: 0.55, bandRatio: 0.18 },
    hipFront: { target: [0, 0.22], tol: 0.12, lateral: 0.50 },
    floor:    { target: [0, 0.12], tol: 0.10 }
  };

  var MEASURE_DEFS = {
    /* ---- 01 一字马思考 ---- */
    legSpread: {
      label: '开腿幅度', weight: 1, target: [1.2, 3.0], tol: 0.6, deps: [27, 28],
      run: function (c) {
        var a = pAt(c.pts, L_ANKLE), b = pAt(c.pts, R_ANKLE);
        if (!a || !b) return null;
        return dist(a, b) / c.S;
      }
    },
    kneeStraight: {
      label: '膝盖伸直', weight: 1, target: [150, 180], tol: 25, deps: [11, 12, 25, 26, 27, 28],
      run: function (c) {
        var vals = [];
        var sides = [[L_SHOULDER, L_KNEE, L_ANKLE], [R_SHOULDER, R_KNEE, R_ANKLE]];
        for (var i = 0; i < sides.length; i++) {
          var ps = pAt(c.pts, sides[i][0]), pk = pAt(c.pts, sides[i][1]), pa = pAt(c.pts, sides[i][2]);
          if (ps && pk && pa) { var a = angleAt(ps, pk, pa); if (isFinite(a)) vals.push(a); }
        }
        return vals.length ? Math.min.apply(null, vals) : null;
      }
    },
    handToChin: {
      label: '手托下巴', weight: 1, target: [0, 0.6], tol: 0.25, deps: [0, 15, 16],
      run: function (c) { return minWristTo(c, 0); }
    },
    torsoUpright: {
      label: '上身直立', weight: 1, target: [0, 25], tol: 20, deps: [11, 12, 23, 24],
      run: function (c) { return torsoAngleDeg(c); }
    },

    /* ---- 02 双手交叉比心 ---- */
    wristsCloseHigh: {
      label: '双手胸前并拢', weight: 1, target: [0, 0.5], tol: 0.2, deps: [11, 12, 15, 16, 23, 24],
      run: function (c) {
        var a = pAt(c.pts, L_WRIST), b = pAt(c.pts, R_WRIST);
        if (!a || !b || !c.shMid) return null;
        var value = dist(a, b) / c.S;
        var top = c.shMid.ny - 0.02;
        var bottom = c.hipMid ? Math.max(c.shMid.ny, c.hipMid.ny)
          : (c.shMid.ny + Math.max(0.15, c.T / Math.max(1, c.height)));
        var inBand = a.ny >= top && a.ny <= bottom && b.ny >= top && b.ny <= bottom;
        return { value: value, score: inBand ? scoreMeasure(value, [0, 0.5], 0.2) : 0 };
      }
    },
    elbowOut: {
      label: '手肘外张', weight: 1, target: [0.25, 0.8], tol: 0.2, deps: [11, 12, 13, 14],
      run: function (c) {
        if (!c.shMid) return null;
        var vals = [];
        var e1 = pAt(c.pts, L_ELBOW), e2 = pAt(c.pts, R_ELBOW);
        if (e1) vals.push(Math.abs(e1.x - c.shMid.x) / c.S);
        if (e2) vals.push(Math.abs(e2.x - c.shMid.x) / c.S);
        return vals.length ? mean(vals) : null;
      }
    },
    fingersDown: {
      label: '手指朝下', weight: 1, target: [150, 180], tol: 30, deps: [11, 12, 13, 14, 15, 16],
      run: function (c) {
        var vals = [];
        var arms = [[L_SHOULDER, L_ELBOW, L_WRIST], [R_SHOULDER, R_ELBOW, R_WRIST]];
        for (var i = 0; i < arms.length; i++) {
          var ps = pAt(c.pts, arms[i][0]), pe = pAt(c.pts, arms[i][1]), pw = pAt(c.pts, arms[i][2]);
          if (ps && pe && pw) { var a = angleAt(ps, pe, pw); if (isFinite(a)) vals.push(a); }
        }
        return vals.length ? Math.min.apply(null, vals) : null;
      }
    },

    /* ---- 03 捧腹大笑 ---- */
    handsOnHipFront: {
      label: '手捂肚子', weight: 1, target: BOTH_HANDS.hipFront.target, tol: BOTH_HANDS.hipFront.tol, deps: [15, 16, 23, 24],
      run: function (c) {
        if (!c.bellyMid || !(c.T > 1e-6)) return null;
        var ws = bothWrists(c);
        if (!ws) return null;
        /* 两只手都得放在肚子上 → 取**最差那只手**到腹部基准点（脐高）的距离 */
        var value = Math.max(dist(ws[0], c.bellyMid), dist(ws[1], c.bellyMid)) / c.T;
        /* 前置：两只手都要贴在中轴旁；手臂垂在身侧时横向明显超限 → 直接 0（不是「差一点」） */
        var onAxis = wristLateral(c, ws) <= BOTH_HANDS.hipFront.lateral;
        return {
          value: value,
          score: onAxis ? scoreMeasure(value, BOTH_HANDS.hipFront.target, BOTH_HANDS.hipFront.tol) : 0
        };
      }
    },
    torsoLean: {
      label: '身体前倾', weight: 1, target: [8, 40], tol: 15, deps: [11, 12, 23, 24],
      run: function (c) { return torsoAngleDeg(c); }
    },

    /* ---- 04 马步推掌 ---- */
    horseStance: {
      label: '马步蹲姿', weight: 1, target: [85, 125], tol: 20, deps: [23, 24, 25, 26, 27, 28],
      run: function (c) {
        var vals = [];
        var sides = [[L_HIP, L_KNEE, L_ANKLE], [R_HIP, R_KNEE, R_ANKLE]];
        for (var i = 0; i < sides.length; i++) {
          var ph = pAt(c.pts, sides[i][0]), pk = pAt(c.pts, sides[i][1]), pa = pAt(c.pts, sides[i][2]);
          if (ph && pk && pa) { var a = angleAt(ph, pk, pa); if (isFinite(a)) vals.push(a); }
        }
        return vals.length ? Math.min.apply(null, vals) : null;
      }
    },
    palmPush: {
      label: '推掌到位', weight: 1, target: [0.35, 1.2], tol: 0.25, deps: [11, 12, 15, 16],
      run: function (c) {
        if (!c.shMid) return null;
        var arms = [[L_SHOULDER, L_WRIST], [R_SHOULDER, R_WRIST]], best = null;
        for (var i = 0; i < arms.length; i++) {
          var ps = pAt(c.pts, arms[i][0]), pw = pAt(c.pts, arms[i][1]);
          if (!ps || !pw) continue;
          var value = dist(pw, ps) / c.S;
          var above = pw.y < ps.y;
          var outward = Math.abs(pw.x - c.shMid.x) / c.S > 0.3;
          var sc = (above && outward) ? scoreMeasure(value, [0.35, 1.2], 0.25) : 0;
          if (!best || sc > best.score) best = { value: value, score: sc };
        }
        return best;
      }
    },
    elbowStraight: {
      label: '手臂伸直', weight: 1, target: [150, 180], tol: 25, deps: [11, 12, 13, 14, 15, 16],
      run: function (c) {
        var vals = [];
        var arms = [[L_SHOULDER, L_ELBOW, L_WRIST], [R_SHOULDER, R_ELBOW, R_WRIST]];
        for (var i = 0; i < arms.length; i++) {
          var ps = pAt(c.pts, arms[i][0]), pe = pAt(c.pts, arms[i][1]), pw = pAt(c.pts, arms[i][2]);
          if (ps && pe && pw) { var a = angleAt(ps, pe, pw); if (isFinite(a)) vals.push(a); }
        }
        return vals.length ? Math.max.apply(null, vals) : null;
      }
    },

    /* ---- 05 站立捧肚 ---- */
    handsOnBelly: {
      label: '双手捧肚', weight: 1, target: BOTH_HANDS.belly.target, tol: BOTH_HANDS.belly.tol, deps: [15, 16, 23, 24],
      run: function (c) {
        if (!c.bellyMid || !(c.T > 1e-6)) return null;
        var ws = bothWrists(c);
        if (!ws) return null;
        /* 两只手都得放在肚子上 → 取**最差那只手**到腹部基准点（脐高）的距离（旧实现取最小值，一只手靠近就满分） */
        var value = Math.max(dist(ws[0], c.bellyMid), dist(ws[1], c.bellyMid)) / c.T;
        /* 前置①：两只手都要贴在中轴旁。手臂自然下垂时 |腕.x-髋.x| ≈ 0.67S，远超 0.55S */
        var onAxis = wristLateral(c, ws) <= BOTH_HANDS.belly.lateral;
        /* 前置②：两只手都要在髋线上下 18% 体高以内（手举到下巴或垂到腿侧都不算「把手放肚子上」）。
           真捧肚的两腕在脐高 ≈ 髋线以上 0.08H，落在带内，所以这条带不必跟着基准点抬高。 */
        var band = BOTH_HANDS.belly.bandRatio * ((c.bbox && isFinite(c.bbox.h) && c.bbox.h > 1e-6) ? c.bbox.h : 1);
        var atHipLine = Math.abs(ws[0].ny - c.hipMid.ny) <= band && Math.abs(ws[1].ny - c.hipMid.ny) <= band;
        return {
          value: value,
          score: (onAxis && atHipLine) ? scoreMeasure(value, BOTH_HANDS.belly.target, BOTH_HANDS.belly.tol) : 0
        };
      }
    },

    /* ---- 06 盘腿点赞 ---- */
    crossLeg: {
      label: '盘腿交叉', weight: 1, target: [1.0, 2.0], tol: 0.5, deps: [25, 26, 27, 28],
      run: function (c) {
        var k1 = pAt(c.pts, L_KNEE), k2 = pAt(c.pts, R_KNEE);
        var a1 = pAt(c.pts, L_ANKLE), a2 = pAt(c.pts, R_ANKLE);
        if (!k1 || !k2 || !a1 || !a2) return null;
        var kneeGap = dist(k1, k2) / c.S;
        var ankleGap = dist(a1, a2) / c.S;
        var kneeScore = clamp((kneeGap - 0.6) / 0.4, 0, 1);
        var ankleScore = (ankleGap <= 0.9) ? 1 : clamp(1 - (ankleGap - 0.9) / 0.35, 0, 1);
        return { value: kneeGap, score: clamp(0.5 * kneeScore + 0.5 * ankleScore, 0, 1) };
      }
    },
    hipLow: {
      label: '重心压低', weight: 1, target: [0.55, 1.0], tol: 0.3, deps: [23, 24],
      run: function (c) {
        if (!c.hipMid || !c.bbox || !(c.bbox.h > 1e-6)) return null;
        return (c.hipMid.ny - c.bbox.y0) / c.bbox.h;
      }
    },
    handAboveShoulder: {
      label: '手举过肩', weight: 1, target: [0.05, 1.5], tol: 0.3, deps: [11, 12, 15, 16],
      run: function (c) {
        if (!c.shMid) return null;
        var w1 = pAt(c.pts, L_WRIST), w2 = pAt(c.pts, R_WRIST), vals = [];
        if (w1) vals.push((c.shMid.y - w1.y) / c.S);
        if (w2) vals.push((c.shMid.y - w2.y) / c.S);
        return vals.length ? Math.max.apply(null, vals) : null;
      }
    },

    /* ---- 07 趴地托腮 ---- */
    bodyHorizontal: {
      label: '身体放平', weight: 1, target: [0, 25], tol: 20, deps: [11, 12, 23, 24],
      run: function (c) {
        var a = torsoAngleDeg(c);
        return (a == null) ? null : Math.abs(90 - a);
      }
    },
    handOnFace: {
      label: '手贴着脸', weight: 1, target: [0, 0.5], tol: 0.25, deps: [0, 15, 16],
      run: function (c) { return minWristTo(c, 0); }
    },
    elbowSupport: {
      label: '手肘撑地', weight: 1, target: [30, 100], tol: 30, deps: [11, 12, 13, 14, 15, 16],
      run: function (c) {
        var vals = [];
        var arms = [[L_SHOULDER, L_ELBOW, L_WRIST], [R_SHOULDER, R_ELBOW, R_WRIST]];
        for (var i = 0; i < arms.length; i++) {
          var ps = pAt(c.pts, arms[i][0]), pe = pAt(c.pts, arms[i][1]), pw = pAt(c.pts, arms[i][2]);
          if (ps && pe && pw) { var a = angleAt(ps, pe, pw); if (isFinite(a)) vals.push(a); }
        }
        return vals.length ? mean(vals) : null;
      }
    },

    /* ---- 08 剪刀手 ---- */
    handBesideFace: {
      label: '手在脸旁', weight: 1, target: [0, 0.6], tol: 0.25, deps: [7, 8, 15, 16],
      run: function (c) {
        var ears = [], ws = [];
        var e1 = pAt(c.pts, 7), e2 = pAt(c.pts, 8);
        var w1 = pAt(c.pts, L_WRIST), w2 = pAt(c.pts, R_WRIST);
        if (e1) ears.push(e1);
        if (e2) ears.push(e2);
        if (w1) ws.push(w1);
        if (w2) ws.push(w2);
        if (!ears.length || !ws.length) return null;
        var best = Infinity;
        for (var i = 0; i < ws.length; i++) {
          for (var j = 0; j < ears.length; j++) best = Math.min(best, dist(ws[i], ears[j]));
        }
        return best / c.S;
      }
    },

    /* ---- 09 跪坐撑地 ---- */
    handsOnFloor: {
      label: '双手撑地', weight: 1, target: BOTH_HANDS.floor.target, tol: BOTH_HANDS.floor.tol, deps: [15, 16],
      run: function (c) {
        if (!c.bbox || !(c.bbox.h > 1e-6)) return null;
        var ws = bothWrists(c);
        if (!ws) return null;
        /* 每只手离「地面」（人体框底边 ≈ 脚/膝高度）的距离，按体高归一化，取**较高的那只手**：
           语义是「两只手都得撑到地上」，一只手贴地、另一只手举着不算 */
        var d1 = (c.bbox.y1 - ws[0].ny) / c.bbox.h;
        var d2 = (c.bbox.y1 - ws[1].ny) / c.bbox.h;
        var value = Math.max(d1, d2);
        return { value: value, score: scoreMeasure(value, BOTH_HANDS.floor.target, BOTH_HANDS.floor.tol) };
      }
    },

    /* ---- 10 侧躺托腮 ---- */
    handNearEar: {
      label: '手靠近耳朵', weight: 1, target: [0, 0.5], tol: 0.25, deps: [7, 8, 15, 16],
      run: function (c) {
        var ears = [], ws = [];
        var e1 = pAt(c.pts, 7), e2 = pAt(c.pts, 8);
        var w1 = pAt(c.pts, L_WRIST), w2 = pAt(c.pts, R_WRIST);
        if (e1) ears.push(e1);
        if (e2) ears.push(e2);
        if (w1) ws.push(w1);
        if (w2) ws.push(w2);
        if (!ears.length || !ws.length) return null;
        var best = Infinity;
        for (var i = 0; i < ws.length; i++) {
          for (var j = 0; j < ears.length; j++) best = Math.min(best, dist(ws[i], ears[j]));
        }
        return best / c.S;
      }
    },
    legsStacked: {
      label: '双腿并拢叠放', weight: 1, target: [0, 0.5], tol: 0.25, deps: [27, 28],
      run: function (c) {
        var a = pAt(c.pts, L_ANKLE), b = pAt(c.pts, R_ANKLE);
        if (!a || !b) return null;
        return dist(a, b) / c.S;
      }
    },

    /* ---- 11 惊讶踢腿 ---- */
    legAboveHip: {
      label: '腿踢过髋部', weight: 1, target: [0.15, 1.5], tol: 0.35, deps: [23, 24, 27, 28],
      run: function (c) {
        if (!c.hipMid) return null;
        var a1 = pAt(c.pts, L_ANKLE), a2 = pAt(c.pts, R_ANKLE), vals = [];
        if (a1) vals.push((c.hipMid.y - a1.y) / c.S);
        if (a2) vals.push((c.hipMid.y - a2.y) / c.S);
        return vals.length ? Math.max.apply(null, vals) : null;
      }
    },
    armsUp: {
      label: '双手举起', weight: 1, target: [0.1, 1.2], tol: 0.3, deps: [11, 12, 15, 16],
      run: function (c) {
        if (!c.shMid) return null;
        var w1 = pAt(c.pts, L_WRIST), w2 = pAt(c.pts, R_WRIST), vals = [];
        if (w1) vals.push((c.shMid.y - w1.y) / c.S);
        if (w2) vals.push((c.shMid.y - w2.y) / c.S);
        return vals.length ? Math.min.apply(null, vals) : null;
      }
    }
  };

  /* 评价单个 measure */
  function evalMeasure(id, def, ctx) {
    var base = {
      id: id, label: def.label, weight: num(def.weight, 1),
      target: def.target ? [def.target[0], def.target[1]] : [0, 1],
      tol: num(def.tol, 0.2),
      value: null, score: 0, evaluated: false
    };
    var r;
    try { r = def.run(ctx); } catch (e) { r = null; }
    if (r == null) return base;

    var value, score;
    if (typeof r === 'number') {
      value = r;
      score = scoreMeasure(value, base.target, base.tol);
    } else {
      value = Number(r.value);
      score = (r.score != null && isFinite(r.score)) ? clamp(num(r.score), 0, 1) : scoreMeasure(value, base.target, base.tol);
    }
    if (!isFinite(value)) return base;
    base.value = value;
    base.score = clamp(num(score), 0, 1);
    base.evaluated = true;
    return base;
  }

  function evaluatePoseMeasures(ctx, pose) {
    var ids = (pose && pose.measures) || [], out = [], i;
    for (i = 0; i < ids.length; i++) {
      var def = MEASURE_DEFS[ids[i]];
      if (!def) continue;
      out.push(evalMeasure(ids[i], def, ctx));
    }
    return out;
  }

  /* 便捷入口（测试用）：关键点 → 指定动作的 measure 列表 */
  function evaluateMeasures(pts, pose, width, height) {
    return evaluatePoseMeasures(createFrameContext(pts, width, height), pose);
  }

  /* ---------------------------------------------------------------------
     10. 多帧聚合（同一 measure 取中位数）
     --------------------------------------------------------------------- */
  function aggregateMeasures(frameMeasureLists, pose) {
    var ids = (pose && pose.measures) || [];
    var list = frameMeasureLists || [];
    var n = Math.max(1, list.length);
    var need = Math.max(1, Math.ceil(n / 2));
    var out = [];

    for (var i = 0; i < ids.length; i++) {
      var id = ids[i], def = MEASURE_DEFS[id];
      if (!def) continue;
      var values = [], scores = [], evaluatedCount = 0;
      for (var f = 0; f < list.length; f++) {
        var frame = list[f] || [], found = null;
        for (var k = 0; k < frame.length; k++) { if (frame[k] && frame[k].id === id) { found = frame[k]; break; } }
        if (!found || found.evaluated === false) continue;
        evaluatedCount++;
        if (isFinite(found.value)) values.push(found.value);
        if (isFinite(found.score)) scores.push(found.score);
      }
      var evaluated = evaluatedCount >= need;
      out.push({
        id: id,
        label: def.label,
        weight: num(def.weight, 1),
        target: def.target ? [def.target[0], def.target[1]] : [0, 1],
        tol: num(def.tol, 0.2),
        value: values.length ? median(values) : null,
        score: evaluated ? clamp(median(scores), 0, 1) : 0,
        evaluated: evaluated
      });
    }
    return out;
  }

  /* ---------------------------------------------------------------------
     11. 建议文案
     --------------------------------------------------------------------- */
  var ADVICE_TEXT = {
    legSpread: function (m) { return (m.value != null && m.value < 1.2) ? '腿再打开一点' : '腿自然打开就好，不用硬撑'; },
    kneeStraight: '把膝盖伸直，别弯着',
    handToChin: '把一只手托到下巴上',
    torsoUpright: '上身坐直一点，别歪',
    wristsCloseHigh: '双手在胸前并到一起，手指朝下',
    elbowOut: '手肘往两边张开',
    fingersDown: '让手指朝着地面',
    handsOnHipFront: '双手捂在肚子前面',
    torsoLean: '身体再往前倾一点',
    horseStance: '蹲成马步，膝盖弯到接近 90 度',
    palmPush: '把一只手往侧面推出去，高过肩膀',
    elbowStraight: '推出去的那条手臂伸直',
    handsOnBelly: '双手捧住肚子（肚脐附近）',
    crossLeg: '把腿盘起来，膝盖向两侧打开',
    hipLow: '坐低一点，把重心压下去',
    handAboveShoulder: '把一只手举到肩膀以上',
    bodyHorizontal: '把身体放平，趴下或躺下',
    handOnFace: '把手放到脸旁边，托住下巴',
    elbowSupport: '用手肘撑住地面',
    handBesideFace: '把手放到脸旁边、耳朵的高度',
    handsOnFloor: '双手撑到地上，放在身体两侧',
    handNearEar: '把手放在耳朵旁边',
    legsStacked: '两条腿并拢叠在一起',
    legAboveHip: '把一条腿踢高过髋部',
    armsUp: '双手都举过头顶'
  };

  function buildAdvice(measures) {
    var list = [], i;
    for (i = 0; i < (measures || []).length; i++) {
      var m = measures[i];
      if (m && m.evaluated !== false && isFinite(m.score)) list.push(m);
    }
    if (!list.length) return '这次没看清动作细节，离镜头远一点、把全身放进画面再试一次。';
    list.sort(function (a, b) { return a.score - b.score; });
    var weak = [];
    for (i = 0; i < list.length && weak.length < 2; i++) if (list[i].score < 0.85) weak.push(list[i]);
    if (!weak.length) return '动作已经很到位了，奶蛙本人看了都会点头！';
    var tips = [];
    for (i = 0; i < weak.length; i++) {
      var t = ADVICE_TEXT[weak[i].id];
      var text = (typeof t === 'function') ? t(weak[i]) : t;
      if (text) tips.push(text);
    }
    return tips.length ? tips.join('；') + '。' : '再对着参考图微调一下动作。';
  }

  /* ---------------------------------------------------------------------
     12. 外形：像素统计
     --------------------------------------------------------------------- */
  function hsvOf(r, g, b) {
    var rn = r / 255, gn = g / 255, bn = b / 255;
    var max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn), d = max - min;
    var h = 0;
    if (d > 1e-6) {
      if (max === rn) h = ((gn - bn) / d) % 6;
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    return { h: h, s: max <= 0 ? 0 : d / max, v: max };
  }

  /* 只统计人体 bbox 内像素；返回 scoreAppearance 的结果 */
  function measureAppearance(ctx2d, cw, ch, pts) {
    var bb = bboxOf(pts);
    if (!bb || bb.w <= 0 || bb.h <= 0) return null;
    var x0 = clamp(Math.floor(bb.x0 * cw), 0, cw - 1);
    var y0 = clamp(Math.floor(bb.y0 * ch), 0, ch - 1);
    var x1 = clamp(Math.ceil(bb.x1 * cw), x0 + 1, cw);
    var y1 = clamp(Math.ceil(bb.y1 * ch), y0 + 1, ch);
    var rw = x1 - x0, rh = y1 - y0;
    if (rw < 2 || rh < 2) return null;

    var data;
    try { data = ctx2d.getImageData(x0, y0, rw, rh).data; }
    catch (e) { return null; }

    var step = (rw * rh > 250000) ? 2 : 1;
    var total = 0, yellow = 0, x, y;
    for (y = 0; y < rh; y += step) {
      for (x = 0; x < rw; x += step) {
        var i = (y * rw + x) * 4;
        var hsv = hsvOf(data[i], data[i + 1], data[i + 2]);
        total++;
        if (hsv.h >= 40 && hsv.h <= 70 && hsv.s > 0.3 && hsv.v > 0.35) yellow++;
      }
    }
    var yellowRatio = total ? yellow / total : 0;

    var hullPts = [];
    for (var k = 0; k < pts.length; k++) hullPts.push({ x: pts[k].nx * cw, y: pts[k].ny * ch });
    var hullArea = convexHullArea(hullPts);
    var roundness = hullArea / Math.max(1, rw * rh);
    var bboxAreaRatio = (rw * rh) / Math.max(1, cw * ch);

    return scoreAppearance({ yellowRatio: yellowRatio, roundness: roundness, bboxAreaRatio: bboxAreaRatio });
  }

  /* ---------------------------------------------------------------------
     14. 模型 URL / 加载
     --------------------------------------------------------------------- */
  /* --- 配置读写 ---------------------------------------------------------
     默认值在脚本加载时写回 window，排障时可在控制台直接改：
       MILK_FROG_ENGINE_CONFIG.assetBase = 'https://cdn.example.com/vendor/'
       MILK_FROG_ENGINE_CONFIG.allowRemoteFallback = false
     每次解析资源都重读一次，改完再 init() 即可生效（已 init 过的要刷新）。 */
  function defaultConfig() {
    return { assetBase: DEFAULT_ASSET_BASE, allowRemoteFallback: true };
  }

  function ensureConfig() {
    var cur = G.MILK_FROG_ENGINE_CONFIG;
    if (!cur || typeof cur !== 'object') {
      G.MILK_FROG_ENGINE_CONFIG = defaultConfig();
      return G.MILK_FROG_ENGINE_CONFIG;
    }
    if (cur.assetBase === undefined) cur.assetBase = DEFAULT_ASSET_BASE;
    if (cur.allowRemoteFallback === undefined) cur.allowRemoteFallback = true;
    return cur;
  }

  /* 脚本加载时就把默认配置暴露到 window，排障时直接在控制台改即可
     （页面若在 engine.js 之前设了值，这里原样保留）。 */
  ensureConfig();

  /* 规范化：去空白、补结尾斜杠；空值表示「不用本地源」 */
  function normalizeAssetBase(value) {
    var s = (value === null || value === undefined) ? '' : String(value).trim();
    if (!s) return '';
    return /\/$/.test(s) ? s : s + '/';
  }

  function getConfig() {
    var raw = ensureConfig();
    return {
      assetBase: normalizeAssetBase(raw.assetBase),
      /* 只有显式 false 才关掉兜底；未设置/其他值都按开启处理 */
      allowRemoteFallback: raw.allowRemoteFallback !== false
    };
  }

  function joinAsset(assetBase, rel) {
    var b = normalizeAssetBase(assetBase);
    if (!b) return '';
    return b + String(rel || '').replace(/^\/+/, '');
  }

  function hasScheme(u) {
    return /^[a-z][a-z0-9+.-]*:/i.test(u) || /^\/\//.test(u);
  }

  /* 文档基准 URL：动态 import() 的说明符按脚本 URL 解析，相对路径必须自己
     用 document.baseURI 转成绝对地址，否则 js/engine.js 里的 './vendor/...'
     会被解析成 js/vendor/...（404 后再静默回退 CDN，看起来像「本地永远不生效」）。 */
  function siteBaseHref() {
    try {
      if (typeof document !== 'undefined' && document && document.baseURI) return String(document.baseURI);
      if (typeof location !== 'undefined' && location && location.href) return String(location.href);
    } catch (e) { /* noop */ }
    return '';
  }

  function absolutize(url) {
    var u = String(url || '');
    if (!u || hasScheme(u)) return u;
    var base = siteBaseHref();
    if (!base) return u;                       // Node（测试）里保持原样
    try { return new URL(u, base).href; } catch (e) { return u; }
  }

  /* --- 运行时（vision_bundle + wasm 目录）：本地 → jsDelivr → unpkg ---- */
  var POSE_BYTES = { lite: MODEL_BYTES.poseLite, full: MODEL_BYTES.poseFull };

  function poseBytes() { return POSE_BYTES[POSE_MODEL] || MODEL_BYTES.poseLite; }

  function poseModelName() { return 'pose_landmarker_' + POSE_MODEL; }

  /* bundle 与 wasmDir 必须来自同一个 base（成对切换，不许本地 bundle + CDN wasm） */
  function bundleSources() {
    var cfg = getConfig();
    var list = [];
    if (cfg.assetBase) {
      var localBundle = joinAsset(cfg.assetBase, ASSET_PATHS.bundle);
      var localWasm = joinAsset(cfg.assetBase, ASSET_PATHS.wasmDir);
      list.push({ origin: 'local', base: localWasm, bundle: localBundle, wasmDir: localWasm });
    }
    if (cfg.allowRemoteFallback) {
      list.push({
        origin: 'jsdelivr', base: CDN_PRIMARY,
        bundle: CDN_PRIMARY + '/vision_bundle.mjs', wasmDir: CDN_PRIMARY + '/wasm'
      });
      list.push({
        origin: 'unpkg', base: CDN_FALLBACK,
        bundle: CDN_FALLBACK + '/vision_bundle.mjs', wasmDir: CDN_FALLBACK + '/wasm'
      });
    }
    return list;
  }

  /* 模型：本地 vendor → storage float16/1 → storage float16/latest
     （远程 URL 的 /float16/1/ 段不许丢：这是 Google 的版本化目录） */
  function poseModelSources() {
    var cfg = getConfig();
    var name = poseModelName();
    var bytes = poseBytes();
    var list = [];
    if (cfg.assetBase) {
      list.push({
        origin: 'local',
        url: joinAsset(cfg.assetBase, POSE_MODEL === 'full' ? ASSET_PATHS.poseFull : ASSET_PATHS.poseLite),
        bytes: bytes
      });
    }
    if (cfg.allowRemoteFallback) {
      list.push({ origin: 'storage', url: MODEL_ROOT + 'pose_landmarker/' + name + '/float16/1/' + name + '.task', bytes: bytes });
      list.push({ origin: 'storage-latest', url: MODEL_ROOT + 'pose_landmarker/' + name + '/float16/latest/' + name + '.task', bytes: bytes });
    }
    return list;
  }

  function poseModelUrls() {
    return poseModelSources().map(function (s) { return s.url; });
  }

  var status = 'idle';
  var epoch = 0;              // dispose 代次，防止 dispose 后异步回填
  var initPromise = null;
  var poseLm = null;
  var progressSinks = [];
  var lastFailUrl = '';
  var lastError = null;
  var lastAttempts = [];      // 最近一次全部源失败时尝试过的 URL 清单（排障用）

  var lastProgress = 0;

  /* 把分阶段的 (loaded/total) 折算成一个 0-1 的总进度，额外附带 progress 字段。
     契约里的 phase/loaded/total/message 原样保留，progress 只是给 UI 画进度条用的便利值。 */
  function progressFor(phase, loaded, total) {
    if (phase === 'ready') return 1;
    var order = ['wasm', 'pose'];
    var bytes = {
      wasm: MODEL_BYTES.wasm,
      pose: POSE_MODEL === 'full' ? MODEL_BYTES.poseFull : MODEL_BYTES.poseLite
    };
    var idx = order.indexOf(phase);
    if (idx < 0) return 0;
    var totalAll = bytes.wasm + bytes.pose;
    var before = 0;
    for (var i = 0; i < idx; i++) before += bytes[order[i]];
    var frac = (isFinite(total) && total > 0) ? clamp(num(loaded, 0) / total, 0, 1) : 0;
    return clamp((before + frac * bytes[order[idx]]) / totalAll, 0, 1);
  }

  function overallProgress(p) {
    if (!p) return lastProgress;
    return Math.max(lastProgress, progressFor(p.phase, p.loaded, p.total));
  }

  function emitProgress(p) {
    if (p && typeof p === 'object') {
      var v = overallProgress(p);
      lastProgress = v;
      if (typeof p.progress !== 'number') p.progress = v;
    }
    var sinks = progressSinks.slice();
    for (var i = 0; i < sinks.length; i++) {
      try { sinks[i](p); } catch (e) { /* 监听者自己出错不影响引擎 */ }
    }
  }

  function withTimeout(promise, ms, code, message) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(coded(code, message));
      }, ms);
      Promise.resolve(promise).then(function (v) {
        if (done) return;
        done = true; clearTimeout(timer); resolve(v);
      }, function (e) {
        if (done) return;
        done = true; clearTimeout(timer); reject(e);
      });
    });
  }

  /* 失败清单：只在全部源都失败时用于拼 error.message */
  function originLabel(o) {
    var map = {
      local: '本地 vendor', jsdelivr: 'jsDelivr', unpkg: 'unpkg',
      storage: 'storage.googleapis.com', 'storage-latest': 'storage.googleapis.com(latest)'
    };
    return map[o] || String(o || '未知源');
  }

  function reasonOf(err) {
    var m = (err && err.message) ? String(err.message) : String(err || '失败');
    return m.length > 120 ? m.slice(0, 120) + '…' : m;
  }

  function describeAttempts(attempts) {
    var parts = [];
    for (var i = 0; i < attempts.length; i++) {
      parts.push((i + 1) + ') ' + originLabel(attempts[i].origin) + ' ' + attempts[i].url +
        '（' + (attempts[i].reason || '失败') + '）');
    }
    return parts.join('；');
  }

  /* 全部源失败才报错，message 必须带「尝试过的 URL 列表」，方便用户截图反馈 */
  function modelLoadError(label, attempts) {
    lastAttempts = attempts.slice();
    var msg = attempts.length
      ? label + '加载失败（已尝试 ' + attempts.length + ' 个源）：' + describeAttempts(attempts)
      : label + '加载失败：没有可用的资源源（assetBase 为空且 allowRemoteFallback=false）';
    var e = coded('MODEL_LOAD_FAILED', msg, attempts.length ? attempts[attempts.length - 1].url : '');
    e.attempted = lastAttempts;
    return e;
  }

  /* 运行时：本地 vendor → jsDelivr → unpkg（bundle 与 wasm 目录成对切换） */
  function loadVisionLib() {
    var candidates = bundleSources();
    var attempts = [];
    var idx = 0;
    var lastOrigin = '';

    function tryNext() {
      if (idx >= candidates.length) return Promise.reject(modelLoadError('识别运行时', attempts));
      var c = candidates[idx++];
      var entry = { origin: c.origin, url: c.bundle, wasmUrl: c.wasmDir, reason: '' };
      attempts.push(entry);
      lastOrigin = c.origin;
      emitProgress({
        phase: 'wasm', loaded: 0, total: MODEL_BYTES.wasm,
        message: '正在加载识别运行时（' + originLabel(c.origin) + '，约 14 MB）…'
      });
      return import(absolutize(c.bundle)).then(function (mod) {
        if (!mod || !mod.FilesetResolver) throw new Error('vision_bundle 结构异常（缺少 FilesetResolver）');
        return mod.FilesetResolver.forVisionTasks(absolutize(c.wasmDir)).then(function (fs) {
          emitProgress({
            phase: 'wasm', loaded: MODEL_BYTES.wasm, total: MODEL_BYTES.wasm,
            message: '识别运行时就绪（' + originLabel(c.origin) + '）'
          });
          return { mod: mod, fileset: fs, base: c.bundle, origin: c.origin, wasmDir: c.wasmDir };
        });
      }).catch(function (err) {
        /* 本地 404 / 网络错 / wasm 目录 404 都静默换下一个源 */
        entry.reason = reasonOf(err);
        lastError = err;
        lastFailUrl = c.bundle;
        return tryNext();
      });
    }
    return tryNext();
  }

  async function createPoseLandmarker(mod, fs) {
    var sources = poseModelSources();
    var total = poseBytes();
    var attempts = [];
    emitProgress({ phase: 'pose', loaded: 0, total: total, message: '正在加载姿势模型（约 5.5 MB）…' });
    for (var i = 0; i < sources.length; i++) {
      var s = sources[i];
      try {
        var lm = await mod.PoseLandmarker.createFromOptions(fs, {
          baseOptions: { modelAssetPath: absolutize(s.url), delegate: 'CPU' },
          runningMode: 'IMAGE',
          numPoses: 1,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5
        });
        emitProgress({ phase: 'pose', loaded: total, total: total, message: '姿势模型就绪（' + originLabel(s.origin) + '）' });
        return lm;
      } catch (err) {
        attempts.push({ origin: s.origin, url: s.url, reason: reasonOf(err) });
        lastError = err;
        lastFailUrl = s.url;
      }
    }
    throw modelLoadError('姿势模型', attempts);
  }

  /* 阶段划分（首屏不下载，init 之后才走这里）：
       ① wasm+bundle（本地/jsDelivr/unpkg 成对）
       ② 姿势模型（本地 → storage float16/1 → latest） */
  async function runInit() {
    var myEpoch = epoch;
    var lib = await loadVisionLib();
    if (myEpoch !== epoch) throw coded('SUPERSEDED', '已被 dispose');
    var pose = await createPoseLandmarker(lib.mod, lib.fileset);
    if (myEpoch !== epoch) {
      try { pose.close(); } catch (e) { /* noop */ }
      throw coded('SUPERSEDED', '已被 dispose');
    }
    poseLm = pose;
    return true;
  }

  function init(opts) {
    var o = opts || {};
    if (typeof o.onProgress === 'function') progressSinks.push(o.onProgress);

    if (status === 'ready' && poseLm) {
      try { o.onProgress && o.onProgress({ phase: 'ready', loaded: 1, total: 1, progress: 1, message: '识别引擎已就绪' }); } catch (e) { /* noop */ }
      return Promise.resolve();
    }
    if (initPromise) return initPromise;

    if (!getPoses()) {
      status = 'unsupported';
      return Promise.reject(coded('UNSUPPORTED_ENV', 'contract.js 未加载'));
    }
    if (!envOk()) {
      status = 'unsupported';
      return Promise.reject(coded('UNSUPPORTED_ENV', '当前环境不支持（需要新版 Chrome/Edge，且通过 http:// 打开）'));
    }

    status = 'loading';
    lastProgress = 0;
    initPromise = (async function () {
      try {
        await withTimeout(runInit(), INIT_TIMEOUT_MS, 'TIMEOUT', '模型加载超时（30 秒），请检查网络后刷新页面重试');
        status = 'ready';
        emitProgress({ phase: 'ready', loaded: 1, total: 1, message: '识别引擎就绪' });
        progressSinks = [];
      } catch (e) {
        status = 'error';
        lastError = e;
        initPromise = null;
        progressSinks = [];
        throw e;
      }
    })();

    return initPromise;
  }

  /* 能力检测：纯同步、**零网络**。首屏想知道「这台机器行不行」就调它，
     不要为了检测去 init()（那会把 24 MB 拉下来）。 */
  function capabilities() {
    var cfg = getConfig();
    var lib = bundleSources();
    var contractOk = !!getPoses();
    var fileProto = isFileProtocol();
    var dom = (typeof document !== 'undefined' && !!document) || typeof OffscreenCanvas !== 'undefined';
    return {
      supported: envOk() && !fileProto && contractOk,
      wasm: typeof WebAssembly !== 'undefined',
      promise: typeof Promise !== 'undefined',
      dom: dom,
      fileProtocol: fileProto,
      contract: contractOk,
      protocol: (function () {
        try { return (typeof location !== 'undefined' && location && location.protocol) || ''; } catch (e) { return ''; }
      })(),
      status: status,
      ready: !!(poseLm && status === 'ready'),
      downloaded: !!poseLm,     // 首屏检查用：false 表示还没下过任何模型
      config: cfg,
      sources: {
        runtime: lib.map(function (c) { return { origin: c.origin, bundle: c.bundle, wasm: c.wasmDir }; }),
        pose: poseModelSources().map(function (s) { return { origin: s.origin, url: s.url }; })
      }
    };
  }

  /* ---------------------------------------------------------------------
     15. 输入 → 可绘制源
     --------------------------------------------------------------------- */
  function tagOf(el) {
    return (el && el.tagName) ? String(el.tagName).toUpperCase() : '';
  }

  function waitImage(el, timeout) {
    return new Promise(function (resolve, reject) {
      if (el.complete && el.naturalWidth > 0) return resolve();
      var done = false;
      var timer = setTimeout(function () {
        if (done) return; done = true; cleanup();
        reject(coded('IMAGE_DECODE_FAILED', '图片加载超时'));
      }, timeout || 8000);
      function cleanup() {
        clearTimeout(timer);
        el.removeEventListener('load', onLoad);
        el.removeEventListener('error', onError);
      }
      function onLoad() { if (done) return; done = true; cleanup(); resolve(); }
      function onError() { if (done) return; done = true; cleanup(); reject(coded('IMAGE_DECODE_FAILED', '图片解码失败')); }
      el.addEventListener('load', onLoad);
      el.addEventListener('error', onError);
    });
  }

  function loadImageUrl(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.decoding = 'async';
      img.onload = function () {
        if (!img.naturalWidth) return reject(coded('IMAGE_DECODE_FAILED', '图片没有内容'));
        resolve(img);
      };
      img.onerror = function () { reject(coded('IMAGE_DECODE_FAILED', '图片解码失败')); };
      img.src = url;
    });
  }

  async function decodeBlob(blob) {
    if (typeof createImageBitmap === 'function') {
      try {
        var bmp = await createImageBitmap(blob);
        if (bmp && bmp.width) return { el: bmp, width: bmp.width, height: bmp.height, cleanup: function () { try { bmp.close(); } catch (e) { /* noop */ } } };
      } catch (e) { /* 退化到 <img> */ }
    }
    var url = URL.createObjectURL(blob);
    try {
      var img = await loadImageUrl(url);
      return { el: img, width: img.naturalWidth, height: img.naturalHeight, cleanup: function () { try { URL.revokeObjectURL(url); } catch (e) { /* noop */ } } };
    } catch (e) {
      try { URL.revokeObjectURL(url); } catch (e2) { /* noop */ }
      throw coded('IMAGE_DECODE_FAILED', '图片解码失败，换一张 JPG/PNG 试试');
    }
  }

  async function resolveSource(input) {
    if (!input) throw coded('IMAGE_DECODE_FAILED', '没有收到图片或视频');
    var tag = tagOf(input);

    if (tag === 'VIDEO') {
      if (!input.videoWidth || input.readyState < 2) {
        try { await waitImage(input, 6000); } catch (e) { /* 继续检查 */ }
      }
      if (!input.videoWidth) throw coded('IMAGE_DECODE_FAILED', '视频还没准备好（没有画面）');
      return {
        type: 'video', el: input, width: input.videoWidth, height: input.videoHeight,
        seekable: !!(input.paused && isFinite(input.duration) && input.duration > 0.3),
        duration: isFinite(input.duration) ? input.duration : 0,
        restoreTime: input.paused ? input.currentTime : null,
        cleanup: null
      };
    }
    if (tag === 'CANVAS') {
      if (!input.width || !input.height) throw coded('IMAGE_DECODE_FAILED', '画布是空的');
      return { type: 'image', el: input, width: input.width, height: input.height, cleanup: null };
    }
    if (tag === 'IMG') {
      await waitImage(input, 8000);
      return { type: 'image', el: input, width: input.naturalWidth, height: input.naturalHeight, cleanup: null };
    }
    if (typeof ImageBitmap !== 'undefined' && input instanceof ImageBitmap) {
      return { type: 'image', el: input, width: input.width, height: input.height, cleanup: null };
    }
    if (typeof Blob !== 'undefined' && input instanceof Blob) {
      var decoded = await decodeBlob(input);
      return { type: 'image', el: decoded.el, width: decoded.width, height: decoded.height, cleanup: decoded.cleanup };
    }
    if (typeof input === 'string') {
      if (isFileProtocol()) throw coded('FILE_PROTOCOL', 'file:// 下读不到图片，请用 start.bat 起服务再从 http:// 打开');
      var img2 = await loadImageUrl(input);
      return { type: 'image', el: img2, width: img2.naturalWidth, height: img2.naturalHeight, cleanup: null };
    }
    throw coded('IMAGE_DECODE_FAILED', '不认识的输入类型，请传 File / Blob / 图片 / 画布 / 视频');
  }

  function seekTo(video, t) {
    return new Promise(function (resolve) {
      if (!video || !isFinite(video.duration)) return resolve(false);
      var target = clamp(t, 0, Math.max(0, video.duration - 0.05));
      if (Math.abs(video.currentTime - target) < 0.02) return resolve(true);
      var done = false;
      function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { video.removeEventListener('seeked', onSeeked); } catch (e) { /* noop */ }
        resolve(ok);
      }
      function onSeeked() { finish(true); }
      var timer = setTimeout(function () { finish(false); }, 1500);
      try { video.addEventListener('seeked', onSeeked); video.currentTime = target; }
      catch (e) { finish(false); }
    });
  }

  /* ---------------------------------------------------------------------
     16. 探测（同步、轻量）
     --------------------------------------------------------------------- */
  function probe(input) {
    var base = { ok: false, coverage: 0, hasPerson: false, hasFace: false, message: '' };
    try {
      if (isFileProtocol()) {
        base.message = '当前是 file:// 打开，模型加载不了，请双击 start.bat 用 http:// 打开';
        return base;
      }
      if (!envOk()) { base.message = '当前环境不支持（需要新版 Chrome/Edge + WebAssembly）'; return base; }
      if (!poseLm || status !== 'ready') { base.message = '识别引擎还没就绪，稍等几秒再试'; return base; }
      var tag = tagOf(input);
      var drawable = null, w = 0, h = 0;
      if (tag === 'VIDEO' && input.videoWidth && input.readyState >= 2) { drawable = input; w = input.videoWidth; h = input.videoHeight; }
      else if (tag === 'CANVAS' && input.width && input.height) { drawable = input; w = input.width; h = input.height; }
      else if (tag === 'IMG' && input.complete && input.naturalWidth) { drawable = input; w = input.naturalWidth; h = input.naturalHeight; }
      else if (typeof ImageBitmap !== 'undefined' && input instanceof ImageBitmap) { drawable = input; w = input.width; h = input.height; }
      if (!drawable) { base.message = 'probe 只接受已经解码的画面（视频/画布/图片），File 请先交给 analyze'; return base; }

      var scale = Math.min(1, 640 / Math.max(w, h));
      var cw = Math.max(2, Math.round(w * scale)), ch = Math.max(2, Math.round(h * scale));
      var canvas = createCanvas(cw, ch);
      if (!canvas) { base.message = '画布不可用'; return base; }
      var ctx = canvas.getContext('2d');
      if (!ctx) { base.message = '2D 画布不可用'; return base; }
      ctx.drawImage(drawable, 0, 0, cw, ch);

      var out = poseLm.detect(canvas);
      var lm = (out && out.landmarks && out.landmarks[0]) || null;
      if (!lm) {
        base.ok = true;
        base.message = '画面里没看到人，把人放进取景框中间试试';
        return base;
      }

      var pts = normalizeLandmarks(lm, cw, ch);
      var poses = getPoses() || [];
      var totalW = 0, availW = 0;
      for (var i = 0; i < poses.length; i++) {
        var ctxF = createFrameContext(pts, cw, ch);
        var ms = evaluatePoseMeasures(ctxF, poses[i]);
        for (var k = 0; k < ms.length; k++) {
          totalW += ms[k].weight;
          if (ms[k].evaluated) availW += ms[k].weight;
        }
      }
      var coverage = totalW > 0 ? availW / totalW : 0;

      base.ok = true;
      base.hasPerson = true;
      base.hasFace = false;     // 已移除人脸模型，hasFace 仅保留字段兼容，恒为 false
      base.coverage = clamp(coverage, 0, 1);
      base.message = coverage >= 0.8
        ? '人找到了，全身都看得比较清楚'
        : (coverage >= 0.5 ? '人找到了，但有些部位被挡住或出画了' : '只看到一部分身体，建议退后一点拍全身');
      return base;
    } catch (e) {
      base.ok = false;
      base.message = '探测失败：' + ((e && e.message) || '未知错误');
      return base;
    }
  }

  /* ---------------------------------------------------------------------
     17. analyze
     --------------------------------------------------------------------- */
  var generation = 0;
  var activeHandle = null;

  function analyze(input, options) {
    var opts = options || {};
    var gen = ++generation;

    if (activeHandle) { activeHandle.supersede(); }
    activeHandle = null;

    var resolveOuter;
    var handle = {
      gen: gen,
      finished: false,
      timer: null,
      promise: new Promise(function (res) { resolveOuter = res; }),
      settle: function (result) {
        if (handle.finished) return;
        handle.finished = true;
        if (handle.timer) clearTimeout(handle.timer);
        resolveOuter(result);
      },
      supersede: function () {
        handle.settle(errResult('SUPERSEDED', '有新的分析开始了，这次结果作废'));
      }
    };
    activeHandle = handle;
    handle.timer = setTimeout(function () {
      handle.settle(errResult('TIMEOUT', '分析超时（20 秒），换一张更清楚的照片或重试一次'));
    }, ANALYZE_TIMEOUT_MS);

    (async function () {
      var result;
      try {
        result = await runAnalyze(input, opts, gen);
      } catch (e) {
        result = toErrorResult(e);
      }
      if (gen === generation) handle.settle(result);
      if (activeHandle === handle) activeHandle = null;
    })();

    return handle.promise;
  }

  async function runAnalyze(input, opts, gen) {
    function checkAbort() {
      if (gen !== generation) throw coded('SUPERSEDED', '有新的分析请求，本次结果作废');
    }

    if (isFileProtocol()) {
      return errResult('FILE_PROTOCOL', '现在是 file:// 直接打开的，模型加载不了。请双击 start.bat（或运行 python -m http.server），再从 http://127.0.0.1:8123 打开。');
    }
    if (!envOk()) {
      return errResult('UNSUPPORTED_ENV', '当前环境不支持：需要新版 Chrome/Edge（WebAssembly），并通过 http:// 打开');
    }
    var poses = getPoses();
    if (!poses) return errResult('UNSUPPORTED_ENV', 'contract.js 未加载');

    if (status !== 'ready' || !poseLm) {
      try {
        await init();
      } catch (e) {
        if (e && e.code === 'UNSUPPORTED_ENV') return errResult('UNSUPPORTED_ENV', e.message);
        return errResult('MODEL_LOAD_FAILED',
          '识别模型加载失败' + (e && e.url ? '（' + e.url + '）' : '') + '：' + ((e && e.message) || '请检查网络后刷新页面'));
      }
    }
    checkAbort();

    var targetPoseId = (typeof opts.targetPoseId === 'string' && opts.targetPoseId) ? opts.targetPoseId : null;
    var samples = clamp(Math.round(num(opts.samples, DEFAULT_SAMPLES)), 1, MAX_SAMPLES);

    var src;
    try {
      src = await resolveSource(input);
    } catch (e) {
      if (e && e.code) throw e;
      throw coded('IMAGE_DECODE_FAILED', '图片解码失败，换一张 JPG/PNG 试试');
    }
    checkAbort();

    try {
      return await analyzeSource(src, { targetPoseId: targetPoseId, samples: samples }, gen, poses);
    } finally {
      try {
        if (src && src.cleanup) src.cleanup();
        if (src && src.type === 'video' && src.restoreTime != null) {
          try { src.el.currentTime = src.restoreTime; } catch (e) { /* noop */ }
        }
      } catch (e2) { /* noop */ }
    }
  }

  /* 若干帧 → 一个动作的聚合 measure 与姿势分。只算一遍：
     28 条 measure 全是左右对称的集合函数（min/max/mean/abs(dx)），
     用 mirrorLandmarks 交换左右标签后每一帧的值、每一项的分都恒等，第二遍纯属白烧一半 CPU。
     mirrored 字段保留恒 false（结果对象属于对外契约，UI 可能读这个字段）。 */
  function scorePoseFromFrames(frameList, pose, width, height) {
    var per = [], i;
    for (i = 0; i < (frameList || []).length; i++) {
      var fr = frameList[i];
      if (!fr || !fr.pts) continue;
      per.push(evaluatePoseMeasures(createFrameContext(fr.pts, width, height), pose));
    }
    var measures = aggregateMeasures(per, pose);
    return { pose: pose, measures: measures, info: scorePoseFromMeasures(measures), mirrored: false };
  }

  async function analyzeSource(src, opts, gen, poses) {
    function checkAbort() {
      if (gen !== generation) throw coded('SUPERSEDED', '有新的分析请求，本次结果作废');
    }

    checkAbort();

    var scale = Math.min(1, MAX_EDGE / Math.max(src.width, src.height));
    var cw = Math.max(2, Math.round(src.width * scale));
    var ch = Math.max(2, Math.round(src.height * scale));
    var canvas = createCanvas(cw, ch);
    if (!canvas) return errResult('UNSUPPORTED_ENV', '这台设备创建不了画布');
    var ctx2d = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx2d) return errResult('UNSUPPORTED_ENV', '这台设备拿不到 2D 绘图上下文');

    var frameCount = (src.type === 'video') ? opts.samples : 1;
    var frames = [];
    var appearance = null;

    for (var i = 0; i < frameCount; i++) {
      checkAbort();
      if (src.type === 'video' && frameCount > 1) {
        if (src.seekable) await seekTo(src.el, src.duration * (i + 0.5) / frameCount);
        else await sleep(Math.max(60, Math.round(900 / frameCount)));
        checkAbort();
      }
      try {
        ctx2d.drawImage(src.el, 0, 0, cw, ch);
      } catch (e) {
        throw coded('IMAGE_DECODE_FAILED', '画面读不出来（可能是跨域图片或视频还没起播）');
      }

      var poseOut = poseLm.detect(canvas);
      var lm = (poseOut && poseOut.landmarks && poseOut.landmarks[0]) || null;
      var pts = lm ? normalizeLandmarks(lm, cw, ch) : null;

      if (pts && !appearance) {
        try { appearance = measureAppearance(ctx2d, cw, ch, pts); }
        catch (e) { appearance = null; }
      }

      frames.push({ pts: pts });
    }

    var anyPose = false;
    for (var f = 0; f < frames.length; f++) if (frames[f].pts) { anyPose = true; break; }
    if (!anyPose) {
      return errResult('NO_PERSON', '照片里没找到人。把人放进取景框中间、光线亮一点，或者换一张全身照再试。');
    }

    /* 11 个动作各算一遍。25 条 measure 全是左右对称的集合函数（min/max/mean/abs(dx)），
       交换左右标签后每一项的值与分都恒等，所以不做镜像第二遍计算（见 README §6）。 */
    var results = [];
    for (var p = 0; p < poses.length; p++) {
      checkAbort();
      results.push(scorePoseFromFrames(frames, poses[p], cw, ch));
    }

    var best = results[0];
    for (var r = 1; r < results.length; r++) if (results[r].info.score > best.info.score) best = results[r];

    var chosen = null;
    if (opts.targetPoseId) {
      for (var t = 0; t < results.length; t++) if (results[t].pose.id === opts.targetPoseId) { chosen = results[t]; break; }
    }
    if (!chosen) chosen = best;

    /* 下半身是否真的看得到（full / floor 动作必须） */
    var lowerOk = false, lowerVals = [];
    for (var lf = 0; lf < frames.length; lf++) {
      if (!frames[lf].pts) continue;
      var q = frames[lf].pts;
      var ids = [L_KNEE, R_KNEE, L_ANKLE, R_ANKLE];
      for (var qq = 0; qq < ids.length; qq++) {
        var lm2 = q[ids[qq]];
        if (lm2 && isFinite(lm2.v)) lowerVals.push(lm2.v);
      }
      if (lowerVals.length) break;
    }
    lowerOk = lowerVals.length > 0 && mean(lowerVals) >= VIS_THRESHOLD;

    var requires = chosen.pose.requires || 'full';
    if ((requires === 'full' || requires === 'floor') && !lowerOk) {
      return errResult('PARTIAL_BODY',
        '只看到上半身，而「' + (chosen.pose.name || chosen.pose.id) + '」需要拍到全身。把手机放低（或放地上）、退后一步，把腿和脚也拍进来。');
    }

    var measures = chosen.measures;
    var poseInfo = chosen.info;

    /* 外形维度 */
    var appearanceScore = appearance ? appearance.score : null;

    /* 两维度汇总：未评估的维度统一 evaluated:false / weight:0（见 scoreDimensions） */
    var dims = scoreDimensions({
      pose: poseInfo.score,
      poseEvaluated: poseInfo.coverage > 0,
      appearance: appearanceScore
    });

    var warnings = [];
    if (poseInfo.coverage < 0.5) {
      warnings.push({ code: 'LOW_COVERAGE', message: '画面里能看清的部位太少，分数偏低是正常的' });
    }

    /* 姿势置信度：取该动作依赖点的平均可见性 */
    var poseConf = 0;
    try { poseConf = poseConfidence(measures, frames); } catch (e) { poseConf = 0; }

    var outMeasures = [];
    for (var oI = 0; oI < measures.length; oI++) {
      var mm = measures[oI];
      outMeasures.push({
        id: mm.id, label: mm.label,
        value: (mm.value == null ? null : Math.round(mm.value * 10000) / 10000),
        target: mm.target,
        score: Math.round(clamp(mm.score, 0, 1) * 1000) / 1000,
        evaluated: mm.evaluated !== false
      });
    }

    return {
      ok: true,
      mode: 'model',
      score: dims.score,
      poseId: chosen.pose.id,
      pose: chosen.pose,
      dimensions: dims.dimensions,
      weightsApplied: dims.weightsApplied,
      confidence: {
        pose: clamp(poseConf, 0, 1),
        face: 0,                             // 已移除人脸模型，字段保留兼容，恒为 0
        coverage: clamp(poseInfo.coverage, 0, 1)
      },
      lowConfidence: !!poseInfo.lowConfidence,
      measures: outMeasures,
      warnings: warnings,
      advice: buildAdvice(measures),
      mirrored: !!chosen.mirrored,
      bestMatchPoseId: best.pose.id,
      bestMatchScore: best.info.score
    };
  }

  function poseConfidence(measures, frames) {
    var idx = {}, any = false;
    for (var i = 0; i < measures.length; i++) {
      var def = MEASURE_DEFS[measures[i].id];
      if (!def || !def.deps) continue;
      for (var k = 0; k < def.deps.length; k++) { idx[def.deps[k]] = 1; any = true; }
    }
    if (!any) return 0.8;
    var pts = null;
    for (var f = 0; f < frames.length; f++) if (frames[f].pts) { pts = frames[f].pts; break; }
    if (!pts) return 0;
    var s = 0, n = 0;
    for (var key in idx) {
      if (!Object.prototype.hasOwnProperty.call(idx, key)) continue;
      var p = pts[Number(key)];
      if (p && isFinite(p.v)) { s += p.v; n++; }
    }
    return n ? s / n : 0;
  }

  /* ---------------------------------------------------------------------
     18. dispose
     --------------------------------------------------------------------- */
  function dispose() {
    epoch++;
    generation++;
    if (activeHandle) { try { activeHandle.supersede(); } catch (e) { /* noop */ } }
    activeHandle = null;
    try { if (poseLm && poseLm.close) poseLm.close(); } catch (e) { /* noop */ }
    poseLm = null;
    initPromise = null;
    progressSinks = [];
    status = 'idle';
  }

  /* ---------------------------------------------------------------------
     19. 导出
     --------------------------------------------------------------------- */
  var internals = {
    VERSION: VERSION,
    POSE_MODEL: POSE_MODEL,
    MEASURE_DEFS: MEASURE_DEFS,
    MIRROR_PAIRS: MIRROR_PAIRS,
    FALLBACK_WEIGHTS: FALLBACK_WEIGHTS,
    clamp: clamp,
    num: num,
    median: median,
    mean: mean,
    scoreMeasure: scoreMeasure,
    bandScore: bandScore,
    yellowScore: yellowScore,
    scoreAppearance: scoreAppearance,
    scorePoseFromMeasures: scorePoseFromMeasures,
    combineTotals: combineTotals,
    scoreDimensions: scoreDimensions,
    scorePoseFromFrames: scorePoseFromFrames,
    buildAdvice: buildAdvice,
    mirrorLandmarks: mirrorLandmarks,
    normalizeLandmarks: normalizeLandmarks,
    bboxOf: bboxOf,
    convexHullArea: convexHullArea,
    extractFeatures: extractFeatures,
    createFrameContext: createFrameContext,
    evaluateMeasures: evaluateMeasures,
    evaluatePoseMeasures: evaluatePoseMeasures,
    aggregateMeasures: aggregateMeasures,
    hsvOf: hsvOf,
    getWeights: baseWeights,
    getPoses: getPoses,
    progressFor: progressFor,
    capabilities: capabilities,
    getConfig: getConfig,
    normalizeAssetBase: normalizeAssetBase,
    joinAsset: joinAsset,
    absolutize: absolutize,
    hasScheme: hasScheme,
    bundleSources: bundleSources,
    poseModelSources: poseModelSources,
    poseModelUrls: poseModelUrls,
    DEFAULT_ASSET_BASE: DEFAULT_ASSET_BASE,
    ASSET_PATHS: ASSET_PATHS,
    CDN_PRIMARY: CDN_PRIMARY,
    CDN_FALLBACK: CDN_FALLBACK,
    MODEL_ROOT: MODEL_ROOT,
    MODEL_BYTES: MODEL_BYTES,
    describeAttempts: describeAttempts,
    modelLoadError: modelLoadError,
    urls: function () {
      return {
        config: getConfig(),
        bundles: bundleSources().map(function (c) {
          return { origin: c.origin, bundle: c.bundle, wasm: c.wasmDir };
        }),
        wasmBytes: MODEL_BYTES.wasm,
        pose: poseModelUrls(),
        poseBytes: poseBytes()
      };
    }
  };

  var engine = {
    version: VERSION,
    get status() { return status; },
    init: init,
    probe: probe,
    analyze: analyze,
    dispose: dispose,
    /* v1.1 追加（不改上面五个契约成员）：同步能力检测，零下载。
       首屏只想知道「能不能跑」时用它，别为了检测去 init()。 */
    capabilities: capabilities
  };
  engine._internals = internals;

  G.MilkFrogEngine = engine;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { _internals: internals, MilkFrogEngine: engine };
  }
})();
