/* 后缀 → 预期 Content-Type 的唯一真源。
   build-deploy.mjs 用它写 manifest，check-mime.mjs 用它校验线上响应，
   tests 直接 import 它断言。零第三方依赖（纯 Node 内置模块都不需要）。 */

/* aliases：同一语义的等价写法。线上若返回别名，check-mime 记「通过（别名）」，
   加 --strict 则一律按主类型判失败。application/wasm 故意没有别名：
   instantiateStreaming 只认 application/wasm，配错会退化成整包缓冲下载。 */
export const MIME_TABLE = {
  '.wasm': { type: 'application/wasm', aliases: [] },
  '.js': { type: 'text/javascript', aliases: ['application/javascript', 'text/ecmascript', 'application/ecmascript'] },
  '.mjs': { type: 'text/javascript', aliases: ['application/javascript', 'text/ecmascript', 'application/ecmascript'] },
  '.css': { type: 'text/css', aliases: [] },
  '.task': { type: 'application/octet-stream', aliases: ['binary/octet-stream'] },
  '.gif': { type: 'image/gif', aliases: [] },
  '.png': { type: 'image/png', aliases: [] },
  '.jpg': { type: 'image/jpeg', aliases: [] },
  '.jpeg': { type: 'image/jpeg', aliases: [] },
  '.webp': { type: 'image/webp', aliases: [] },
  '.svg': { type: 'image/svg+xml', aliases: [] },
  '.ico': { type: 'image/x-icon', aliases: ['image/vnd.microsoft.icon'] },
  '.html': { type: 'text/html', aliases: [] },
  '.json': { type: 'application/json', aliases: [] },
  '.txt': { type: 'text/plain', aliases: [] },
  '.md': { type: 'text/markdown', aliases: ['text/plain'] },
  '.bat': { type: 'text/plain', aliases: ['application/octet-stream'] }
};

/* 需要带 charset=utf-8 才不产生乱码的文本类型 */
export const CHARSET_TYPES = ['text/html', 'text/javascript', 'text/css', 'application/json', 'text/plain', 'image/svg+xml'];

/* 上线前必须逐个核对的「错了就白屏/白下 14.6MB」的后缀 */
export const CRITICAL_EXTENSIONS = ['.wasm', '.task', '.js', '.css', '.html'];

export function extOf(p) {
  const s = String(p == null ? '' : p).split('#')[0].split('?')[0];
  const base = s.slice(s.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  if (i <= 0) return '';
  return base.slice(i).toLowerCase();
}

/* 期望的 Content-Type（不含 charset）；未知后缀返回 application/octet-stream */
export function contentTypeFor(p) {
  const hit = MIME_TABLE[extOf(p)];
  return hit ? hit.type : 'application/octet-stream';
}

export function fullContentTypeFor(p) {
  const t = contentTypeFor(p);
  return CHARSET_TYPES.indexOf(t) >= 0 ? t + '; charset=utf-8' : t;
}

export function aliasesFor(p) {
  const hit = MIME_TABLE[extOf(p)];
  return hit ? hit.aliases.slice() : [];
}

/* 只取 mime/type 部分并小写，去掉 charset 等参数与首尾空白 */
export function normalizeMime(value) {
  const s = String(value == null ? '' : value);
  const head = s.split(';')[0].trim().toLowerCase();
  return head;
}

/* 判断线上 Content-Type 是否满足期望。
   返回 {ok, exact, expected, actual, via}；via 为 'exact' | 'alias' | ''。 */
export function mimeMatches(actual, p, opts) {
  const strict = !!(opts && opts.strict);
  const expected = contentTypeFor(p);
  const actualNorm = normalizeMime(actual);
  if (actualNorm === expected) return { ok: true, exact: true, expected, actual: actualNorm, via: 'exact' };
  if (!strict && aliasesFor(p).indexOf(actualNorm) >= 0) {
    return { ok: true, exact: false, expected, actual: actualNorm, via: 'alias' };
  }
  return { ok: false, exact: false, expected, actual: actualNorm, via: '' };
}

/* 从 manifest 条目里挑出需要校验的：默认只要关键后缀 */
export function needsCheck(p, exts) {
  const list = exts && exts.length ? exts : CRITICAL_EXTENSIONS;
  return list.indexOf(extOf(p)) >= 0;
}

export default { MIME_TABLE, contentTypeFor, fullContentTypeFor, mimeMatches, normalizeMime, extOf, needsCheck, CRITICAL_EXTENSIONS };
