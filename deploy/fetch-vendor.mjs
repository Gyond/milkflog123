#!/usr/bin/env node
/* vendor 大件抓取器：把 MediaPipe 运行时与两个模型下载到 vendor/，让站点可以彻底离线自洽。
 *
 *   node deploy/fetch-vendor.mjs              # 缺什么下什么（字节数正确的跳过）
 *   node deploy/fetch-vendor.mjs --force      # 全部重下
 *   node deploy/fetch-vendor.mjs --list       # 只打印清单，不下载
 *   node deploy/fetch-vendor.mjs --chunk=1048576 --only=pose_landmarker
 *
 * 为什么有这东西：普通一次性 fetch 抓 14.6MB 的 .wasm / 5.7MB 的 .task 时，
 * 链路抖一下整包重来（TypeError: terminated / fetch failed）。这里改成 HTTP Range 分片
 * （默认 1.5MB），单片失败指数退避重试，写完再核对字节数；落盘走 `.part` + rename，
 * 避免留下半截文件让构建脚本误判「已就绪」。
 *
 * 镜像策略（2026-11 实测，见 deploy/cloudflare.md 的「为什么不用 storage.googleapis.com」）：
 *   - storage.googleapis.com 在受限网络里直接 TCP 超时（连得上 DNS，连不上 443）；
 *   - jsDelivr / unpkg 能用，但**忽略 Range**（返回 200 整包），14.6MB 只能一次性拉完；
 *   - registry.npmmirror.com 的 /files/ 接口支持 Range（206 + Content-Range），
 *     但只对白名单包开放，所以只有 @mediapipe/tasks-vision 走它。
 * 每个 target 的 sources 按顺序尝试，前一个整体失败才换下一个。
 *
 * 只用 Node 内置模块（node:fs / node:path / node:url），零第三方依赖。
 * 注意：沙箱里 PowerShell 的 Invoke-WebRequest 走 HTTPS 会失败，Node 的全局 fetch 可用——
 * 所以这个脚本必须用 node 跑，别拿 curl/iwr 代替。
 *
 * 退出码：全部就绪 0；任一文件最终失败 1。 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* ---------------------------------------------------------------------
   常量与清单
   --------------------------------------------------------------------- */

export const NPM_MIRROR = 'https://registry.npmmirror.com';
export const JSDELIVR = 'https://cdn.jsdelivr.net/npm';
export const UNPKG = 'https://unpkg.com';

const TASKS_VISION = 'tasks-vision@1.2.3';

/* 分片大小 1.5MB：够大（10 片抓完 14.6MB）又够小（断了只重传一小片） */
export const DEFAULT_CHUNK = 1536 * 1024;
export const DEFAULT_RETRIES = 5;        // 每片最多尝试次数
export const DEFAULT_BACKOFF_MS = 300;   // 首次退避 300ms，之后翻倍
export const MAX_BACKOFF_MS = 10000;
export const MAX_ROUNDS = 3;             // 字节数不符时整文件最多重来几轮
export const DEFAULT_TIMEOUT_MS = 180000;

/* 清单：字节数是「判据」不是「参考」——大小不符一律视为没下完/版本漂移。
   .task 的真实文件头是 `00 00 PK\x03\x04`（MediaPipe 前缀 2 字节），不是裸 zip：
   magic 校验因此允许 0–7 的偏移，见 MAGIC_WINDOW。 */
export const VENDOR_TARGETS = [
  {
    path: 'vendor/tasks-vision/vision_bundle.mjs',
    bytes: 155990,
    kind: 'text',
    sources: [
      NPM_MIRROR + '/@mediapipe/tasks-vision/1.2.3/files/vision_bundle.mjs',
      JSDELIVR + '/@mediapipe/' + TASKS_VISION + '/vision_bundle.mjs',
      UNPKG + '/@mediapipe/' + TASKS_VISION + '/vision_bundle.mjs'
    ]
  },
  {
    path: 'vendor/tasks-vision/vision_wasm_internal.js',
    bytes: 336624,
    kind: 'text',
    sources: [
      NPM_MIRROR + '/@mediapipe/tasks-vision/1.2.3/files/wasm/vision_wasm_internal.js',
      JSDELIVR + '/@mediapipe/' + TASKS_VISION + '/wasm/vision_wasm_internal.js',
      UNPKG + '/@mediapipe/' + TASKS_VISION + '/wasm/vision_wasm_internal.js'
    ]
  },
  {
    path: 'vendor/tasks-vision/vision_wasm_internal.wasm',
    bytes: 14665716,
    kind: 'wasm',
    sources: [
      NPM_MIRROR + '/@mediapipe/tasks-vision/1.2.3/files/wasm/vision_wasm_internal.wasm',
      JSDELIVR + '/@mediapipe/' + TASKS_VISION + '/wasm/vision_wasm_internal.wasm',
      UNPKG + '/@mediapipe/' + TASKS_VISION + '/wasm/vision_wasm_internal.wasm'
    ]
  },
  {
    path: 'vendor/models/pose_landmarker_lite.task',
    bytes: 5777746,
    kind: 'zip',
    sources: [
      UNPKG + '/pose-landmarker-react-native@0.1.0/android/src/main/assets/models/pose_landmarker_lite.task',
      JSDELIVR + '/pose-landmarker-react-native@0.1.0/android/src/main/assets/models/pose_landmarker_lite.task'
    ]
  }
];

/* 文件头指纹：.task 是 zip 容器（PK\x03\x04），.wasm 是 \0asm */
export const MAGIC = {
  zip: [0x50, 0x4b, 0x03, 0x04],
  wasm: [0x00, 0x61, 0x73, 0x6d]
};

/* zip 允许在这段前缀里出现（MediaPipe .task 前面有 2 字节），wasm 必须卡在第 0 字节 */
export const MAGIC_WINDOW = 8;

/* ---------------------------------------------------------------------
   纯函数（测试直接喂数据，不碰网络/磁盘）
   --------------------------------------------------------------------- */

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / (1024 * 1024)).toFixed(2) + ' MB';
}

export function formatSeconds(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  return s < 60 ? s.toFixed(1) + 's' : Math.floor(s / 60) + 'm' + Math.round(s % 60) + 's';
}

/* 后缀 → 期望的文件头种类。.js/.mjs 是文本，不校验 magic。 */
export function kindForPath(p) {
  const s = String(p == null ? '' : p).toLowerCase();
  if (/\.wasm$/.test(s)) return 'wasm';
  if (/\.task$/.test(s)) return 'zip';
  return 'text';
}

export function magicFor(kind) {
  return MAGIC[kind] ? MAGIC[kind].slice() : null;
}

/* magic 在 head 里的起始偏移；文本类恒为 0，找不到返回 -1。
   head 可以是 Buffer / Uint8Array / number[]。 */
export function magicOffset(head, kind) {
  const magic = magicFor(kind);
  if (!magic) return 0;
  const arr = head || [];
  const last = Math.min(arr.length, MAGIC_WINDOW) - magic.length;
  for (let off = 0; off <= last; off++) {
    let hit = true;
    for (let i = 0; i < magic.length; i++) {
      if ((arr[off + i] & 0xff) !== magic[i]) { hit = false; break; }
    }
    if (hit) return off;
  }
  return -1;
}

/* 文件头是否可信：文本类永远 true；zip 允许窗口内偏移；wasm 必须在第 0 字节 */
export function magicOk(head, kind) {
  const off = magicOffset(head, kind);
  if (off < 0) return false;
  return kind === 'wasm' ? off === 0 : true;
}

/* 把总字节数切成 [start, end] 闭区间分片；末片按剩余收窄。
   total <= 0 返回空数组；chunkSize <= 0 直接抛错（防止调用方传错导致死循环）。 */
export function planChunks(total, chunkSize) {
  const n = Number(total) || 0;
  const size = chunkSize === undefined ? DEFAULT_CHUNK : Number(chunkSize);
  if (!(size > 0)) throw new Error('chunkSize 必须为正数：' + chunkSize);
  const out = [];
  for (let start = 0; start < n; start += size) {
    out.push({ index: out.length, start, end: Math.min(start + size, n) - 1 });
  }
  return out;
}

/* 解析 Content-Range: bytes 0-1572863/14665716 → {start, end, total}；无法解析返回 null。
   total 为 * 时记 null（服务器不知道总长）。 */
export function parseContentRange(value) {
  const m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(String(value == null ? '' : value));
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === '*' ? null : Number(m[3])
  };
}

/* 字节数核对结果（构建脚本 / 单测共用同一套判断） */
export function verifySize(actual, expected) {
  const a = Number(actual);
  const e = Number(expected);
  const ok = isFinite(a) && isFinite(e) && a === e;
  return { ok, actual: a, expected: e, delta: ok ? 0 : a - e };
}

/* 已存在且字节数完全一致就跳过（幂等）；--force 一律重下 */
export function shouldSkip(existingBytes, expected, force) {
  if (force) return false;
  if (existingBytes === null || existingBytes === undefined) return false;
  return verifySize(existingBytes, expected).ok;
}

/* 第 attempt 次失败后的等待时长：300 → 600 → 1200 → 2400 …，封顶 10s。
   attempt 从 1 开始（第一次失败后等 300ms）。 */
export function backoffDelay(attempt, baseMs) {
  const base = baseMs === undefined ? DEFAULT_BACKOFF_MS : Number(baseMs);
  const a = Math.max(1, Number(attempt) || 1);
  return Math.min(MAX_BACKOFF_MS, Math.round(base * Math.pow(2, a - 1)));
}

/* 下载进度百分比（0-100，保留一位小数）；边界一律钳住，不出现 NaN */
export function percentOf(done, total) {
  const d = Number(done) || 0;
  const t = Number(total) || 0;
  if (t <= 0) return 0;
  const p = (d / t) * 100;
  return Math.max(0, Math.min(100, Math.round(p * 10) / 10));
}

/* ---------------------------------------------------------------------
   下载实现
   --------------------------------------------------------------------- */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function shortErr(e) {
  const m = (e && e.message) || String(e);
  return m.length > 120 ? m.slice(0, 120) + '…' : m;
}

function cancelBody(res) {
  if (res && res.body && res.body.cancel) {
    return res.body.cancel().catch(() => {});
  }
  return Promise.resolve();
}

/* 统一请求头：我们要的是字节级一致的分片，别让中间层做内容编码协商 */
const BASE_HEADERS = { 'Accept-Encoding': 'identity' };

/* 探测远端：拿总字节数，并判断是否支持 Range（206） */
async function probe(url, timeoutMs) {
  const res = await fetch(url, {
    headers: Object.assign({ Range: 'bytes=0-0' }, BASE_HEADERS),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs)
  });
  const cr = parseContentRange(res.headers.get('content-range'));
  await cancelBody(res);
  if (res.status === 206 && cr) return { ranges: true, total: cr.total, status: 206 };
  if (res.status === 200) {
    return { ranges: false, total: Number(res.headers.get('content-length')) || 0, status: 200 };
  }
  throw new Error('探测失败：HTTP ' + res.status);
}

/* 抓一片。服务器忽略 Range（返回 200）时抛 RANGE_UNSUPPORTED，由调用方走整包路径。 */
async function requestChunk(url, start, end, timeoutMs) {
  const res = await fetch(url, {
    headers: Object.assign({ Range: 'bytes=' + start + '-' + end }, BASE_HEADERS),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (res.status === 200) {
    await cancelBody(res);
    const err = new Error('远端忽略 Range（返回 200）');
    err.code = 'RANGE_UNSUPPORTED';
    throw err;
  }
  if (res.status !== 206) {
    await cancelBody(res);
    throw new Error('HTTP ' + res.status);
  }
  const cr = parseContentRange(res.headers.get('content-range'));
  const buf = Buffer.from(await res.arrayBuffer());
  const want = end - start + 1;
  if (buf.length !== want) throw new Error('分片长度不符：收到 ' + buf.length + '，期望 ' + want);
  if (cr && cr.start !== start) throw new Error('Content-Range 起点不符：' + cr.start + ' ≠ ' + start);
  return buf;
}

/* 带重试地抓一片；每片最多 tries 次，失败指数退避 */
async function requestChunkWithRetry(url, start, end, ctx, label) {
  let last = null;
  for (let attempt = 1; attempt <= ctx.retries; attempt++) {
    try {
      return await requestChunk(url, start, end, ctx.timeoutMs);
    } catch (e) {
      if (e && e.code === 'RANGE_UNSUPPORTED') throw e;
      last = e;
      if (attempt === ctx.retries) break;
      const wait = backoffDelay(attempt, ctx.backoffMs);
      console.log('  · ' + label + ' 分片 ' + start + '-' + end + ' 第 ' + attempt +
        ' 次失败（' + shortErr(e) + '），' + wait + 'ms 后重试');
      await sleep(wait);
    }
  }
  throw last || new Error('分片下载失败');
}

/* 整包路径：远端不支持 Range 时的兜底（仍带重试与字节校验） */
async function downloadWhole(url, partPath, expected, ctx, label) {
  for (let attempt = 1; attempt <= ctx.retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: BASE_HEADERS,
        cache: 'no-store',
        signal: AbortSignal.timeout(ctx.timeoutMs)
      });
      if (!res.ok) {
        await cancelBody(res);
        throw new Error('HTTP ' + res.status);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      await fs.writeFile(partPath, buf);
      const v = verifySize(buf.length, expected);
      if (!v.ok) throw new Error('字节数不符：收到 ' + v.actual + '，期望 ' + v.expected);
      return;
    } catch (e) {
      if (attempt === ctx.retries) throw e;
      const wait = backoffDelay(attempt, ctx.backoffMs);
      console.log('  · ' + label + ' 整包第 ' + attempt + ' 次失败（' + shortErr(e) +
        '），' + wait + 'ms 后重试');
      await sleep(wait);
    }
  }
}

/* 分片写盘：按 start 定位写入 .part，避免内存里攒 14MB。
   任一片重试耗尽就整体失败，并打上 CHUNK_FAILED 记号——调用方据此改走整包路径
   （实测 unpkg 的 Range 会返回 206 但 body 偏短，分片模式在它上面永远凑不齐）。 */
async function downloadChunked(url, partPath, expected, ctx, label) {
  const chunks = planChunks(expected, ctx.chunkSize);
  const handle = await fs.open(partPath, 'w');
  let done = 0;
  const t0 = Date.now();
  try {
    for (const c of chunks) {
      let buf;
      try {
        buf = await requestChunkWithRetry(url, c.start, c.end, ctx, label);
      } catch (e) {
        const err = new Error('分片 ' + c.start + '-' + c.end + ' 重试耗尽：' + shortErr(e));
        err.code = e && e.code === 'RANGE_UNSUPPORTED' ? 'RANGE_UNSUPPORTED' : 'CHUNK_FAILED';
        throw err;
      }
      await handle.write(buf, 0, buf.length, c.start);
      done = c.end + 1;
      console.log('  · ' + label + ' ' + percentOf(done, expected) + '%（' +
        formatBytes(done) + ' / ' + formatBytes(expected) + '，' +
        formatSeconds(Date.now() - t0) + '）');
    }
  } finally {
    await handle.close();
  }
}

/* 读文件头 n 字节判 magic */
async function readHead(abs, n) {
  const handle = await fs.open(abs, 'r');
  try {
    const buf = Buffer.alloc(n || MAGIC_WINDOW);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function exists(abs) {
  try {
    const st = await fs.stat(abs);
    return st.isFile() ? st.size : null;
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

/* 单个来源：探测 → 分片/整包 → 字节校验（最多 MAX_ROUNDS 轮）→ magic → rename */
async function attemptSource(url, target, ctx, label) {
  const expected = Number(target.bytes);
  const kind = kindForPath(target.path);
  const abs = ctx.abs;
  const partPath = ctx.partPath;
  let lastError = null;
  /* 分片模式一旦翻车就切整包：某些镜像（unpkg）Range 返回 206 但 body 偏短，
     再试多少次分片都是白费时间，整包反而一次过。 */
  let forceWhole = !!ctx.forceWhole;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    if (round > 1) console.log('  · ' + label + ' 第 ' + (round - 1) + ' 轮没成，换策略重来');
    try {
      const head = await probe(url, ctx.timeoutMs);
      if (head.total && !verifySize(head.total, expected).ok) {
        throw new Error('远端大小 ' + head.total + ' 字节与期望 ' + expected + ' 不符（版本可能变了）');
      }
      const chunked = head.ranges && !forceWhole;
      console.log('  · ' + label + ' 来源 ' + hostOf(url) +
        (chunked ? '（支持 Range 分片）' : (forceWhole ? '（改走整包）' : '（不支持 Range，整包下载）')));
      if (chunked) {
        try {
          await downloadChunked(url, partPath, expected, ctx, label);
        } catch (e) {
          if (e && e.code === 'CHUNK_FAILED') {
            forceWhole = true;
            console.log('  · ' + label + ' 分片不可用（' + shortErr(e) + '），下一轮改整包');
          }
          throw e;
        }
      } else {
        await downloadWhole(url, partPath, expected, ctx, label);
      }
      const got = await exists(partPath);
      const v = verifySize(got, expected);
      if (!v.ok) {
        lastError = new Error('字节数不符：写到 ' + v.actual + '，期望 ' + v.expected);
        continue;
      }
      const headBytes = kind === 'text' ? null : await readHead(partPath, MAGIC_WINDOW);
      if (headBytes && !magicOk(headBytes, kind)) {
        await fs.rm(partPath, { force: true });
        await fs.rm(abs, { force: true });
        throw new Error('文件头不是 ' + kind + '（magic 校验失败），已删除');
      }
      await fs.rename(partPath, abs);
      return true;
    } catch (e) {
      lastError = e;
      /* magic / 远端大小这类错误重试也没用，直接抛出（换下一个源也一样错就一起失败） */
      if (/文件头|远端大小/.test((e && e.message) || '')) throw e;
    }
    await fs.rm(partPath, { force: true });
  }
  throw lastError || new Error('下载失败');
}

function hostOf(url) {
  try { return new URL(url).host; } catch (e) { return url; }
}

/* 单个文件：已就绪跳过；否则按 sources 顺序换源，全部失败才报错 */
export async function fetchTarget(target, ctx) {
  const o = ctx || {};
  const rootDir = path.resolve(o.root || process.cwd());
  const abs = path.join(rootDir, ...target.path.split('/'));
  const partPath = abs + '.part';
  const expected = Number(target.bytes);
  const label = path.basename(target.path);
  const sources = Array.isArray(target.sources) ? target.sources : (target.url ? [target.url] : []);

  const current = await exists(abs);
  if (shouldSkip(current, expected, !!o.force)) {
    return { path: target.path, bytes: current, skipped: true, elapsedMs: 0, source: '' };
  }
  if (current !== null) {
    console.log('  · ' + label + ' 现有 ' + current + ' 字节（期望 ' + expected + '），重下');
    await fs.rm(abs, { force: true });
  }

  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.rm(partPath, { force: true });

  const c = {
    chunkSize: o.chunkSize || DEFAULT_CHUNK,
    retries: o.retries || DEFAULT_RETRIES,
    backoffMs: o.backoffMs === undefined ? DEFAULT_BACKOFF_MS : o.backoffMs,
    timeoutMs: o.timeoutMs || DEFAULT_TIMEOUT_MS,
    abs,
    partPath
  };

  const t0 = Date.now();
  let lastError = null;
  for (let i = 0; i < sources.length; i++) {
    const url = sources[i];
    try {
      await attemptSource(url, target, c, label);
      const size = await exists(abs);
      return { path: target.path, bytes: size, skipped: false, elapsedMs: Date.now() - t0, source: hostOf(url) };
    } catch (e) {
      lastError = e;
      console.log('  · ' + label + ' 源 ' + hostOf(url) + ' 失败：' + shortErr(e) +
        (i + 1 < sources.length ? '，换下一个源' : ''));
      await fs.rm(partPath, { force: true });
    }
  }
  throw lastError || new Error('没有可用来源');
}

/* 逐个抓；任一失败继续抓其余的（一次跑完能看到全部问题），最后统一报错 */
export async function runFetch(opts) {
  const o = opts || {};
  const rootDir = path.resolve(o.root || process.cwd());
  const only = o.only ? String(o.only) : '';
  const targets = (o.targets || VENDOR_TARGETS).filter((t) => !only || t.path.indexOf(only) >= 0);
  const results = [];
  const failures = [];
  for (const t of targets) {
    console.log('\n[' + (results.length + failures.length + 1) + '/' + targets.length + '] ' + t.path +
      '（' + formatBytes(t.bytes) + '）');
    try {
      const r = await fetchTarget(t, o);
      results.push(r);
      console.log('  ' + (r.skipped ? '跳过（已存在且字节数正确）' : '完成') + '：' +
        r.bytes + ' 字节' + (r.skipped ? '' : '，耗时 ' + formatSeconds(r.elapsedMs)));
    } catch (e) {
      failures.push({ path: t.path, error: (e && e.message) || String(e) });
      console.log('  ✗ 失败：' + ((e && e.message) || e));
    }
  }
  return { rootDir, results, failures, targets };
}

/* ---------------------------------------------------------------------
   CLI
   --------------------------------------------------------------------- */

function parseArgs(argv) {
  const out = { _: [] };
  for (const a of argv) {
    const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
    if (m) {
      const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      out[key] = m[2] === undefined ? true : m[2];
    } else out._.push(a);
  }
  return out;
}

function usage() {
  console.log('用法：node deploy/fetch-vendor.mjs [选项]');
  console.log('  --force            已存在也重下');
  console.log('  --list             只打印清单（路径 / 期望字节 / 镜像），不下载');
  console.log('  --chunk=1572864    分片大小（字节，默认 1.5MB）');
  console.log('  --retries=5        每片最多尝试次数');
  console.log('  --backoff=300      首次退避毫秒（之后翻倍，封顶 10s）');
  console.log('  --timeout=180000   单次请求超时毫秒');
  console.log('  --only=<子串>      只下路径含该子串的文件，如 --only=pose_landmarker');
  console.log('  --root=<目录>      项目根（默认当前目录）');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { usage(); return; }
  if (args.list) {
    for (const t of VENDOR_TARGETS) {
      console.log(t.path + '  ' + t.bytes + ' 字节  ' + formatBytes(t.bytes));
      for (const u of t.sources) console.log('    ← ' + u);
    }
    return;
  }
  const t0 = Date.now();
  const res = await runFetch({
    root: args.root || process.cwd(),
    force: !!args.force,
    chunkSize: args.chunk ? Number(args.chunk) : undefined,
    retries: args.retries ? Number(args.retries) : undefined,
    backoffMs: args.backoff ? Number(args.backoff) : undefined,
    timeoutMs: args.timeout ? Number(args.timeout) : undefined,
    only: args.only || ''
  });
  const skipped = res.results.filter((r) => r.skipped).length;
  const downloaded = res.results.filter((r) => !r.skipped).length;
  console.log('\n[fetch-vendor] 共 ' + res.targets.length + ' 个文件：下载 ' + downloaded +
    '，跳过 ' + skipped + '，失败 ' + res.failures.length +
    '，总耗时 ' + formatSeconds(Date.now() - t0));
  for (const r of res.results) {
    console.log('  ' + (r.skipped ? '=' : '+') + ' ' + r.path + '  ' + r.bytes + ' 字节' +
      (r.source ? '  ← ' + r.source : ''));
  }
  for (const f of res.failures) console.log('  ✗ ' + f.path + '  ' + f.error);
  if (res.failures.length) process.exitCode = 1;
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch (e) {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((e) => {
    console.error('[fetch-vendor] 失败：' + ((e && e.message) || e));
    process.exitCode = 1;
  });
}
