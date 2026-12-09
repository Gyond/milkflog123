#!/usr/bin/env node
/* 上线后 MIME 自检：逐个 HEAD 站点上的文件，核对 Content-Type。
 *
 *   node deploy/check-mime.mjs https://example.com/            # 只查关键后缀
 *   node deploy/check-mime.mjs https://example.com/ --all      # manifest 里所有文件都查
 *   node deploy/check-mime.mjs http://127.0.0.1:8136/ --strict # 别名也算错
 *
 * 纯 Node fetch，零第三方依赖。任一文件不符合预期 → 退出码 1；
 * 连不上/拿不到 manifest → 退出码 2。
 * manifest 由 build-deploy.mjs 生成；拿不到时退回到内置的关键文件清单。 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentTypeFor, mimeMatches, needsCheck, extOf } from './mime-types.mjs';

export const DEFAULT_PATHS = [
  'index.html',
  'js/contract.js',
  'js/engine.js',
  'css/style.css',
  'vendor/tasks-vision/vision_wasm_internal.wasm',
  'vendor/tasks-vision/vision_wasm_internal.js',
  'vendor/models/pose_landmarker_lite.task'
];

export function joinUrl(base, p) {
  const root = String(base || '').endsWith('/') ? String(base) : String(base || '') + '/';
  return root + String(p).replace(/^\/+/, '');
}

/* HEAD 拿 Content-Type；405/501/其它异常时用 GET + Range: bytes=0-0 重试（不整包下载） */
export async function fetchHead(url, opts) {
  const o = opts || {};
  const timeoutMs = o.timeoutMs || 15000;
  const attempt = async (method) => {
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
    try {
      const res = await fetch(url, {
        method,
        cache: 'no-store',
        redirect: 'follow',
        headers: method === 'GET' ? { Range: 'bytes=0-0' } : {},
        signal: ac ? ac.signal : undefined
      });
      let ct = res.headers.get('content-type');
      if (method === 'GET' && res.body && res.body.cancel) {
        try { await res.body.cancel(); } catch (e) { /* noop */ }
      }
      return { ok: true, status: res.status, contentType: ct, method };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  try {
    return await attempt('HEAD');
  } catch (e) {
    try {
      return await attempt('GET');
    } catch (e2) {
      return { ok: false, status: 0, contentType: null, method: 'GET', error: (e2 && e2.message) || String(e2) };
    }
  }
}

/* 校验一条：返回 {path, url, status, expected, actual, ok, via, note} */
export async function checkOne(base, filePath, opts) {
  const o = opts || {};
  const url = joinUrl(base, filePath);
  const expected = contentTypeFor(filePath);
  let head;
  try {
    head = await fetchHead(url, o);
  } catch (e) {
    head = { ok: false, status: 0, contentType: null, error: (e && e.message) || String(e) };
  }
  if (!head.ok || head.status === 0) {
    return { path: filePath, url, status: head.status || 0, expected, actual: null, ok: false, via: '', note: '请求失败：' + (head.error || '网络错误') };
  }
  if (head.status >= 400) {
    return { path: filePath, url, status: head.status, expected, actual: head.contentType, ok: false, via: '', note: 'HTTP ' + head.status + '（文件不存在或路径错）' };
  }
  const m = mimeMatches(head.contentType, filePath, { strict: o.strict });
  return {
    path: filePath,
    url,
    status: head.status,
    expected,
    actual: m.actual || '',
    ok: m.ok,
    via: m.via,
    note: m.ok ? (m.via === 'alias' ? '通过（别名，实际 ' + m.actual + '）' : '') : 'Content-Type 不符'
  };
}

/* 从站点拉 manifest 的文件清单；拉不到返回 null */
export async function loadManifest(base, opts) {
  const o = opts || {};
  const url = joinUrl(base, 'deploy-manifest.json');
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), o.timeoutMs || 15000) : null;
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ac ? ac.signal : undefined });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !Array.isArray(data.files)) return null;
    return { url, manifest: data };
  } catch (e) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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

export function pickPaths(source, opts) {
  const o = opts || {};
  const all = !!(o.all && source && Array.isArray(source.files));
  if (all) return source.files.map((f) => f.path);
  const exts = o.exts ? String(o.exts).split(',').map((s) => s.trim()).filter(Boolean) : null;
  if (source && Array.isArray(source.files)) {
    const fromManifest = source.files.map((f) => f.path).filter((p) => needsCheck(p, exts));
    if (fromManifest.length) return fromManifest;
  }
  return DEFAULT_PATHS.filter((p) => needsCheck(p, exts));
}

export async function runCheck(base, opts) {
  const o = opts || {};
  const loaded = await loadManifest(base, o);
  const source = loaded ? loaded.manifest : null;
  const paths = pickPaths(source || { files: DEFAULT_PATHS.map((p) => ({ path: p })) }, o);
  const results = [];
  const lanes = Math.max(1, Math.min(8, Number(o.concurrency) || 4));
  let idx = 0;
  async function worker() {
    while (idx < paths.length) {
      const mine = paths[idx++];
      results.push(await checkOne(base, mine, o));
    }
  }
  await Promise.all(Array.from({ length: Math.min(lanes, paths.length) }, worker));
  const order = new Map(paths.map((p, i) => [p, i]));
  results.sort((a, b) => order.get(a.path) - order.get(b.path));
  return { base, manifestUrl: loaded ? loaded.url : null, usedManifest: !!source, paths, results };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = args._[0];
  if (!base) {
    console.error('用法：node deploy/check-mime.mjs <站点根 URL> [--all] [--strict] [--exts=.wasm,.task]');
    process.exitCode = 2;
    return;
  }
  const res = await runCheck(base, {
    all: !!args.all,
    strict: !!args.strict,
    exts: args.exts,
    timeoutMs: Number(args.timeout) || 15000
  });
  console.log('[check-mime] 站点：' + res.base);
  console.log('[check-mime] 清单来源：' + (res.usedManifest ? 'deploy-manifest.json（' + res.manifestUrl + '）' : '内置默认清单（未取到 manifest）'));
  console.log('[check-mime] 待查 ' + res.paths.length + ' 个文件');
  const pass = res.results.filter((r) => r.ok);
  const fail = res.results.filter((r) => !r.ok);
  for (const r of pass) {
    console.log('  PASS  ' + r.path + '\n        ' + r.expected + (r.via === 'alias' ? ' (等价 ' + r.actual + ')' : ''));
  }
  for (const r of fail) {
    console.log('  FAIL  ' + r.path + '\n        期望 ' + r.expected + '，实际 ' + (r.actual || '(无 Content-Type)') + (r.note ? ' — ' + r.note : ''));
  }
  console.log('[check-mime] 通过 ' + pass.length + ' / 失败 ' + fail.length);
  if (fail.length) {
    console.log('[check-mime] 修复：见 deploy/upload.md「Content-Type 必须是 application/wasm」一节');
    process.exitCode = 1;
  }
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
    console.error('[check-mime] 失败：' + (e && e.message ? e.message : e));
    process.exitCode = 2;
  });
}
