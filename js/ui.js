/* =========================================================
   奶蛙鉴定所 — 界面与流程
   依赖：js/contract.js（冻结契约）、js/camera.js
   js/engine.js 可能缺失 / 加载失败，全程都要容错。
   ========================================================= */
(function () {
  'use strict';

  /* ---------------- 契约（只读） ---------------- */

  var WEIGHTS = window.MILK_FROG_WEIGHTS || { pose: 0.6, appearance: 0.4 };
  var STORE = window.MILK_FROG_STORAGE || {
    leaderboardKey: 'milkfrog.leaderboard.v1',
    nicknameKey: 'milkfrog.nickname.v1',
    maxEntries: 100
  };
  var POSES = Array.isArray(window.MILK_FROG_POSES) ? window.MILK_FROG_POSES.slice() : [];
  var POSE_MAP = {};
  POSES.forEach(function (p) { POSE_MAP[p.id] = p; });

  var REQUIRE_LABEL = { full: '全身机位', upper: '半身机位', floor: '地面机位' };
  var MAX_NICK = 12;
  var MAX_FILE_BYTES = 12 * 1024 * 1024;
  var SLOW_HINT_MS = 8000;
  var HARD_TIMEOUT_MS = 25000;
  var RING_CIRCUMFERENCE = 2 * Math.PI * 52;
  /* 手机 / 微信相关：等模型就绪的轮询间隔、开摄像头最多等多久 */
  var ENGINE_WAIT_POLL_MS = 500;
  var CAMERA_OPEN_TIMEOUT_MS = 9000;

  var SCREENS = ['home', 'nickname', 'challenge', 'analyzing', 'result', 'leaderboard'];
  var MANUAL_DESC = '自评模式：只算外形分，不计名次。';

  // 维度顺序与中文名：标签、汇总文案、折算说明共用，避免三处文案各写一套。
  // 表情维度已下线：最终分只由「姿势 60% + 外形 40%」构成，这里不再有 expression。
  var DIM_KEYS = ['pose', 'appearance'];
  var DIM_LABEL = { pose: '姿势', appearance: '外形' };
  var DIM_CLASS = { pose: 'dim--pose', appearance: 'dim--appearance' };
  var WEIGHT_EPS = 0.005;

  /* ---------------- 状态 ---------------- */

  var state = {
    screen: 'home',
    nickname: '',
    targetPoseId: null,
    freeMode: false,
    photo: null,
    result: null,
    resultEntryId: null,
    savedResult: false,
    resultSave: null,
    resultAnimate: true,
    boardReturn: 'home',
    analyzing: false,
    analyzeToken: 0,
    waitKind: null,
    engine: { api: null, status: 'missing', message: '', progress: 0, phase: '', announced: -1 },
    enginePoll: null,
    cameraFacing: 'user',
    cameraMode: 'system',
    lastFocused: null
  };

  var timers = { progress: null, slow: null, watchdog: null, engineWait: null };
  var confirmCallback = null;
  var toastTimer = null;

  /* ---------------- 工具 ---------------- */

  function $(id) { return document.getElementById(id); }

  function on(el, ev, fn, opts) {
    if (el) el.addEventListener(ev, fn, opts);
  }

  function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

  function prefersReduced() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
    catch (e) { return false; }
  }

  // 首屏 1.1MB 的动图：省流量 / 弱网 / 拒绝动效时换成静态图，先把页面和按钮给出来
  function preferStillHero() {
    if (prefersReduced()) return true;
    try {
      var c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (!c) return false;
      if (c.saveData) return true;
      return /^(slow-)?2g$|^3g$/.test(String(c.effectiveType || ''));
    } catch (e) { return false; }
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function fmtTime(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function stars(n) {
    var full = clamp(Number(n) || 0, 0, 3);
    return '★'.repeat(full) + '<span class="off">' + '★'.repeat(3 - full) + '</span>';
  }

  function toast(msg, ms) {
    var t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, ms || 2600);
  }

  function safeGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function safeSet(key, value) {
    try { localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }
  function safeRemove(key) {
    try { localStorage.removeItem(key); } catch (e) { /* noop */ }
  }

  function poseNameById(id) {
    return POSE_MAP[id] ? POSE_MAP[id].name : '';
  }
  function poseEmojiById(id) {
    return POSE_MAP[id] ? POSE_MAP[id].emoji : '🐸';
  }

  /* ---------------- 图片兜底 ---------------- */

  function markBroken(img) {
    if (!img || img.dataset.broken === '1') return;

    if (img.id === 'heroImg' && img.dataset.fallbackTried !== '1') {
      img.dataset.fallbackTried = '1';
      img.src = 'assets/poses/03_belly_laugh.png';
      img.classList.add('hero__bounce');
      return;
    }

    img.dataset.broken = '1';
    img.classList.add('is-broken');
    img.removeAttribute('src');
    var wrap = img.parentElement;
    if (wrap && !wrap.querySelector('.img-fallback')) {
      var fb = document.createElement('span');
      fb.className = 'img-fallback';
      fb.setAttribute('aria-hidden', 'true');
      fb.textContent = img.dataset.fallback || '🐸';
      wrap.appendChild(fb);
    }
  }

  document.addEventListener('error', function (e) {
    var target = e.target;
    if (target && target.tagName === 'IMG') markBroken(target);
  }, true);

  /* ---------------- 排行榜存储 ---------------- */

  // D6：缺失 time 时不再现取 Date.now()，改用「读取时的原始下标」做稳定兜底，
  // 这样同一份数据无论读多少次，排序结果都一样。
  function readBoard() {
    var raw = safeGet(STORE.leaderboardKey);
    if (!raw) return [];
    try {
      var arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      var out = [];
      for (var i = 0; i < arr.length; i++) {
        var it = arr[i];
        if (!it || typeof it.score !== 'number' || !isFinite(it.score)) continue;
        var hasTime = typeof it.time === 'number' && isFinite(it.time) && it.time > 0;
        out.push({
          id: String(it.id || ('e' + i)).slice(0, 64),
          nickname: String(it.nickname || '匿名奶蛙').slice(0, MAX_NICK),
          score: clamp(Math.round(it.score), 0, 100),
          poseId: typeof it.poseId === 'string' ? it.poseId : '',
          poseName: it.poseName || poseNameById(it.poseId) || '自由发挥',
          emoji: it.emoji || poseEmojiById(it.poseId),
          mode: it.mode === 'manual' ? 'manual' : 'model',
          time: hasTime ? it.time : 0,
          seq: out.length
        });
      }
      return out;
    } catch (e) {
      return [];
    }
  }

  // D3：识别成绩与自评成绩分开排序，自评不进识别榜名次。
  function sortRanked(list) {
    return list.slice().sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (a.time !== b.time) return a.time - b.time;
      return a.seq - b.seq;
    });
  }

  function sortManual(list) {
    return list.slice().sort(function (a, b) {
      if (b.time !== a.time) return b.time - a.time;
      return b.seq - a.seq;
    });
  }

  function splitBoard(list) {
    var ranked = [];
    var manual = [];
    list.forEach(function (it) {
      if (it.mode === 'manual') manual.push(it);
      else ranked.push(it);
    });
    return { ranked: sortRanked(ranked), manual: sortManual(manual) };
  }

  // 落盘顺序固定为「识别榜在前、自评在后」，两段各自最多 maxEntries 条。
  function trimBoard(list) {
    var parts = splitBoard(list);
    return parts.ranked.slice(0, STORE.maxEntries)
      .concat(parts.manual.slice(0, STORE.maxEntries));
  }

  // 返回写入结果，供结果页区分「进了榜 / 没进前 N / 根本没存上」三种情况（D5）。
  function pushEntry(entry) {
    var next = trimBoard(readBoard().concat([entry]));
    var saved = safeSet(STORE.leaderboardKey, JSON.stringify(next));
    if (!saved) {
      toast('浏览器存不下成绩了（可能是隐私模式），榜单这次不会保留', 3600);
    }
    var parts = splitBoard(next);
    var info = {
      saved: saved,
      rank: 0,
      manualIndex: 0,
      rankedTotal: parts.ranked.length,
      manualTotal: parts.manual.length,
      total: parts.ranked.length + parts.manual.length,
      wiped: false
    };
    var i;
    for (i = 0; i < parts.ranked.length; i++) {
      if (parts.ranked[i].id === entry.id) { info.rank = i + 1; break; }
    }
    for (i = 0; i < parts.manual.length; i++) {
      if (parts.manual[i].id === entry.id) { info.manualIndex = i + 1; break; }
    }
    return info;
  }

  function boardRow(it, rank) {
    var li = document.createElement('li');
    li.className = 'board__row';
    if (it.mode === 'manual') li.classList.add('board__row--manual');
    if (state.resultEntryId && it.id === state.resultEntryId) li.classList.add('board__row--mine');
    li.innerHTML =
      (rank > 0 ? '<span class="board__rank">' + rank + '</span>' : '') +
      '<span class="board__who">' +
        '<span class="board__name">' + esc(it.nickname) + '</span>' +
        '<span class="board__meta">' +
          '<span class="board__pose">' + esc((it.emoji || '🐸') + ' ' + (it.poseName || '自由发挥')) + '</span>' +
          (it.time ? '<span class="board__time">' + fmtTime(it.time) + '</span>' : '') +
          (it.mode === 'manual' ? '<span class="board__tag">自评</span>' : '') +
        '</span>' +
      '</span>' +
      '<span class="board__score">' + it.score + '<small>分</small></span>';
    return li;
  }

  function renderBoard() {
    var ol = $('boardList');
    var manualList = $('boardManualList');
    var empty = $('boardEmpty');
    var foot = $('boardFoot');
    var rankedHead = $('boardRankedHead');
    var manualHead = $('boardManualHead');
    if (!ol || !empty || !foot) return;

    var parts = splitBoard(readBoard());
    var ranked = parts.ranked.slice(0, STORE.maxEntries);
    var manual = parts.manual.slice(0, STORE.maxEntries);
    var allEmpty = ranked.length === 0 && manual.length === 0;

    ol.innerHTML = '';
    if (manualList) manualList.innerHTML = '';

    empty.hidden = !allEmpty;
    if (rankedHead) rankedHead.hidden = allEmpty;
    if (manualHead) manualHead.hidden = allEmpty;
    ol.hidden = !ranked.length;

    if (allEmpty) {
      foot.textContent = '还没有成绩，先来一局吧';
      return;
    }

    var frag = document.createDocumentFragment();
    ranked.forEach(function (it, i) { frag.appendChild(boardRow(it, i + 1)); });
    ol.appendChild(frag);

    if (manualList) {
      if (manual.length) {
        var mfrag = document.createDocumentFragment();
        manual.forEach(function (it) { mfrag.appendChild(boardRow(it, 0)); });
        manualList.appendChild(mfrag);
      }
      manualList.hidden = !manual.length;
    }

    var rankedEmpty = $('boardRankedEmpty');
    if (rankedEmpty) rankedEmpty.hidden = ranked.length > 0;
    var manualEmpty = $('boardManualEmpty');
    if (manualEmpty) manualEmpty.hidden = manual.length > 0;

    var rankedCount = $('rankedCount');
    if (rankedCount) rankedCount.textContent = String(ranked.length);
    var manualCount = $('manualCount');
    if (manualCount) manualCount.textContent = String(manual.length);

    foot.textContent = '识别榜 ' + ranked.length + ' 条 · 自评 ' + manual.length + ' 条 · 同分先到者靠前 · 识别榜最多保留 ' +
      STORE.maxEntries + ' 条';
  }

  function refreshHomeStat() {
    var el = $('homeStat');
    if (!el) return;
    var parts = splitBoard(readBoard());
    var total = parts.ranked.length + parts.manual.length;
    if (!total) {
      el.textContent = '还没有人上榜，等你来当第一只奶蛙';
      return;
    }
    var best = parts.ranked[0];
    if (!best) {
      el.innerHTML = '已有 <b>' + total + '</b> 次记录（都是自评）· 等你来留下第一个识别成绩';
      return;
    }
    el.innerHTML = '已有 <b>' + total + '</b> 次挑战 · 最高 <b>' + best.score + '</b> 分（' +
      esc(best.nickname) + '）';
  }

  /* ---------------- 运行环境（微信 / 安全上下文） ---------------- */

  function ua() {
    try { return String((navigator && navigator.userAgent) || ''); } catch (e) { return ''; }
  }

  function isWechat() {
    return /MicroMessenger/i.test(ua());
  }

  function isIos() {
    var u = ua();
    return /iP(hone|ad|od)/.test(u) || (/Macintosh/.test(u) && /Mobile/.test(u));
  }

  function secureContext() {
    try {
      if (window.isSecureContext === true) return true;
      if (location.protocol === 'https:') return true;
      var h = String(location.hostname || '');
      return h === '' || h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
    } catch (e) {
      return false;
    }
  }

  /* 摄像头能不能真的出实时画面：模板块会给判定，没模块就直接算不可用 */
  function cameraPreflight() {
    var C = window.MilkFrogCamera;
    if (C && typeof C.preflight === 'function') {
      var r = C.preflight();
      if (r && typeof r === 'object') return r;
    }
    if (C && typeof C.canLive === 'function') {
      return C.canLive()
        ? { ok: true, reason: '', desc: null }
        : { ok: false, reason: 'CAMERA_UNSUPPORTED', desc: null };
    }
    return { ok: false, reason: 'CAMERA_UNSUPPORTED', desc: null };
  }

  function detectEnv() {
    try { document.body.classList.toggle('is-wechat', isWechat()); } catch (e) { /* noop */ }
  }

  /* ---------------- 分享 / 复制链接 ---------------- */

  // 链接一律从 location 动态算，不在文案里写死任何地址；顺手去掉 #screen 尾巴，
  // 免得朋友点开直接落在结果页（结果页没有数据会弹回首页）。
  function shareUrl() {
    var href = '';
    try { href = String(location.href || ''); } catch (e) { href = ''; }
    var cut = href.indexOf('#');
    var clean = cut >= 0 ? href.slice(0, cut) : href;
    return clean || href;
  }

  function copyFallback(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    var ok = false;
    try {
      ta.select();
      if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, ta.value.length);
      ok = (typeof document.execCommand === 'function') ? !!document.execCommand('copy') : false;
    } catch (e) {
      ok = false;
    }
    try { document.body.removeChild(ta); } catch (e) { /* noop */ }
    return ok;
  }

  // 永远 resolve 成 boolean：调用方不需要 try/catch，微信里 clipboard 被拦也不炸
  function copyText(text) {
    var p = null;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        p = navigator.clipboard.writeText(text);
      }
    } catch (e) {
      p = null;
    }
    if (!p || typeof p.then !== 'function') return Promise.resolve(copyFallback(text));
    return p.then(function () { return true; }, function () { return copyFallback(text); });
  }

  var SHARE_TARGETS = [
    { url: 'homeShareUrl', btn: 'btnHomeShareCopy', tip: 'homeShareTip' },
    { url: 'resultShareUrl', btn: 'btnResultShareCopy', tip: 'resultShareTip' }
  ];

  function syncShare() {
    var url = shareUrl();
    SHARE_TARGETS.forEach(function (t) {
      var input = $(t.url);
      if (input) {
        if (input.value !== url) input.value = url;
        input.title = url;
      }
      var btn = $(t.btn);
      if (btn && !btn.dataset.busy) btn.textContent = '复制链接';
      var tip = $(t.tip);
      if (tip) tip.textContent = '';
    });
  }

  function copyShare(t) {
    var url = shareUrl();
    var btn = $(t.btn);
    var tip = $(t.tip);
    var input = $(t.url);
    if (input && input.value !== url) input.value = url;
    if (btn) {
      btn.dataset.busy = '1';
      btn.textContent = '复制中…';
    }
    copyText(url).then(function (ok) {
      if (btn) {
        btn.dataset.busy = '';
        btn.textContent = ok ? '已复制 ✓' : '长按链接复制';
        setTimeout(function () {
          if (btn && !btn.dataset.busy) btn.textContent = '复制链接';
        }, 2400);
      }
      if (tip) {
        tip.textContent = ok
          ? '链接复制好了，切到微信群里粘贴一下就行'
          : '这台机器不让脚本复制，长按上面的链接手动复制也一样';
      }
      if (ok) {
        toast('链接已复制');
      } else if (input) {
        try { input.focus(); input.select(); } catch (e) { /* noop */ }
      }
    });
  }

  /* ---------------- 屏幕切换 ---------------- */

  function screenEl(name) { return $('screen-' + name); }

  function applyScreen(name, opts) {
    opts = opts || {};
    if (SCREENS.indexOf(name) < 0) name = 'home';

    // 没有进行中的分析，却回到分析屏 → 拉回挑战
    if (name === 'analyzing' && !state.analyzing) name = 'challenge';
    // 没有结果却回到结果屏 → 回首页
    if (name === 'result' && !state.result) name = 'home';

    SCREENS.forEach(function (key) {
      var el = screenEl(key);
      if (!el) return;
      var active = key === name;
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-hidden', active ? 'false' : 'true');
    });

    state.screen = name;

    var back = $('btnTopBack');
    if (back) back.hidden = ['nickname', 'challenge', 'leaderboard'].indexOf(name) < 0;

    if (!opts.keepScroll) {
      if (window.scrollTo) window.scrollTo(0, 0);
    }

    var current = screenEl(name);
    if (current && current.focus) {
      try { current.focus({ preventScroll: true }); } catch (e) { /* 老浏览器 */ }
    }

    onEnterScreen(name);
  }

  function navigate(name, opts) {
    opts = opts || {};
    if (SCREENS.indexOf(name) < 0) name = 'home';
    if (!opts.fromHistory) {
      try {
        if (opts.replace) history.replaceState({ s: name }, '', '#' + name);
        else history.pushState({ s: name }, '', '#' + name);
      } catch (e) { /* file:// 某些浏览器不让改 history */ }
    }
    applyScreen(name, opts);
  }

  function onEnterScreen(name) {
    if (name === 'home') {
      refreshHomeStat();
      syncEngineCard();
      syncShare();
    } else if (name === 'nickname') {
      syncNicknameUI();
      var input = $('nicknameInput');
      if (input) setTimeout(function () { input.focus({ preventScroll: true }); }, 60);
    } else if (name === 'challenge') {
      renderPoseGrid();
      syncChallengeScreen();
      syncCameraMode();
    } else if (name === 'result') {
      // D7：从历史（浏览器后退）回到结果页也要重渲染，用缓存的结果与写入信息恢复。
      if (state.result) {
        renderResult(state.result, { animate: state.resultAnimate });
        state.resultAnimate = false;
      }
      syncShare();
    } else if (name === 'leaderboard') {
      renderBoard();
    }
  }

  function backTarget() {
    if (state.screen === 'leaderboard') {
      return state.boardReturn === 'result' && state.result ? 'result' : 'home';
    }
    return 'home';
  }

  /* ---------------- 昵称 ---------------- */

  function syncNicknameUI() {
    var input = $('nicknameInput');
    var count = $('nicknameCount');
    var btn = $('btnNickSubmit');
    if (!input || !count || !btn) return;
    var len = input.value.length;
    count.textContent = len + '/' + MAX_NICK;
    btn.disabled = input.value.trim().length === 0;
  }

  function showNicknameError(msg) {
    var box = $('nicknameError');
    var input = $('nicknameInput');
    if (!box) return;
    box.textContent = msg;
    box.hidden = false;
    if (input) input.classList.add('is-invalid');
  }

  function clearNicknameError() {
    var box = $('nicknameError');
    var input = $('nicknameInput');
    if (box) box.hidden = true;
    if (input) input.classList.remove('is-invalid');
  }

  function initNickname() {
    var saved = safeGet(STORE.nicknameKey) || '';
    if (saved) state.nickname = saved.slice(0, MAX_NICK);
    var input = $('nicknameInput');
    if (input && !input.value && state.nickname) input.value = state.nickname;
    syncNicknameUI();
  }

  function submitNickname(e) {
    if (e) e.preventDefault();
    var input = $('nicknameInput');
    if (!input) return;
    var value = input.value.trim();
    if (!value) {
      showNicknameError('昵称不能为空，随便写一个也行');
      input.focus();
      return;
    }
    if (value.length > MAX_NICK) {
      showNicknameError('最多 ' + MAX_NICK + ' 个字');
      return;
    }
    clearNicknameError();
    state.nickname = value;
    safeSet(STORE.nicknameKey, value);
    navigate('challenge');
  }

  /* ---------------- 挑战屏 ---------------- */

  function renderPoseGrid() {
    var grid = $('poseGrid');
    if (!grid || grid.dataset.built === '1') return;

    if (!POSES.length) {
      grid.innerHTML = '<p class="screen__sub">动作数据没加载上，刷新页面再试试。</p>';
      return;
    }

    var frag = document.createDocumentFragment();
    POSES.forEach(function (pose) {
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'pose-card';
      card.dataset.poseId = pose.id;
      card.setAttribute('aria-pressed', 'false');
      card.innerHTML =
        '<span class="pose-card__thumb">' +
          '<img src="' + esc(pose.image) + '" alt="奶蛙「' + esc(pose.name) + '」参考图" loading="lazy" decoding="async">' +
          '<span class="pose-card__tag">' + (REQUIRE_LABEL[pose.requires] || '全身机位') + '</span>' +
          '<span class="pose-card__emoji" aria-hidden="true">' + esc(pose.emoji) + '</span>' +
        '</span>' +
        '<span class="pose-card__body">' +
          '<span class="pose-card__name">' + esc(pose.name) + '</span>' +
          '<span class="pose-card__meta" aria-label="难度 ' + pose.difficulty + ' 星">' + stars(pose.difficulty) + '</span>' +
          '<span class="pose-card__tip">' + esc(pose.tip) + '</span>' +
        '</span>';
      card.addEventListener('click', function () { selectPose(pose.id); });
      frag.appendChild(card);
    });
    grid.appendChild(frag);
    grid.dataset.built = '1';
    updatePoseSelection();
  }

  function updatePoseSelection() {
    var grid = $('poseGrid');
    if (!grid) return;
    var cards = grid.querySelectorAll('.pose-card');
    for (var i = 0; i < cards.length; i++) {
      var isOn = cards[i].dataset.poseId === state.targetPoseId;
      cards[i].classList.toggle('is-selected', isOn);
      cards[i].setAttribute('aria-pressed', isOn ? 'true' : 'false');
    }
  }

  function selectPose(id) {
    if (!POSE_MAP[id]) return;
    state.targetPoseId = id;
    state.freeMode = false;
    updatePoseSelection();
    syncFreeModeButton();
    renderTargetCard(true);
    syncAnalyzeButton();
  }

  function syncFreeModeButton() {
    var btn = $('btnFreeMode');
    if (!btn) return;
    btn.setAttribute('aria-pressed', state.freeMode ? 'true' : 'false');
  }

  function renderTargetCard(pop) {
    var card = $('targetCard');
    var empty = $('targetEmpty');
    var body = $('targetBody');
    var emptyText = $('targetEmptyText');
    if (!card || !empty || !body) return;

    var pose = state.targetPoseId ? POSE_MAP[state.targetPoseId] : null;

    if (!pose) {
      empty.hidden = false;
      body.hidden = true;
      card.classList.remove('is-filled');
      if (emptyText) {
        emptyText.innerHTML = state.freeMode
          ? '自由发挥模式<br>随便摆个姿势，看看你最像哪只奶蛙'
          : '还没选动作，下面挑一个<br>或者点「随机一个」';
      }
      return;
    }

    empty.hidden = true;
    body.hidden = false;
    card.classList.add('is-filled');

    var img = $('targetImg');
    if (img) {
      img.src = pose.image;
      img.alt = '奶蛙「' + pose.name + '」参考图';
    }
    var tag = $('targetTag');
    if (tag) tag.textContent = (REQUIRE_LABEL[pose.requires] || '全身机位') + ' · 难度 ' + pose.difficulty + '/3';
    var name = $('targetName');
    if (name) name.textContent = pose.emoji + ' ' + pose.name;
    var starBox = $('targetStars');
    if (starBox) starBox.innerHTML = stars(pose.difficulty);
    var tip = $('targetTip');
    if (tip) tip.textContent = '模仿要点：' + pose.tip;
    var alt = $('targetAlt');
    if (alt) alt.hidden = !pose.altImage;

    if (pop) {
      card.classList.remove('is-pop');
      void card.offsetWidth;
      card.classList.add('is-pop');
    }
  }

  function randomPose() {
    if (!POSES.length) {
      toast('动作数据没加载上，刷新试试');
      return;
    }
    var pool = POSES.filter(function (p) { return p.id !== state.targetPoseId; });
    var pick = (pool.length ? pool : POSES)[Math.floor(Math.random() * (pool.length ? pool.length : POSES.length))];
    selectPose(pick.id);
    toast('这次挑战「' + pick.name + '」');
  }

  function toggleFreeMode() {
    state.freeMode = !state.freeMode;
    if (state.freeMode) {
      state.targetPoseId = null;
      updatePoseSelection();
    }
    syncFreeModeButton();
    renderTargetCard(false);
    syncAnalyzeButton();
    toast(state.freeMode ? '自由发挥：随便摆，看看你像谁' : '回到动作挑战');
  }

  function syncChallengeScreen() {
    var who = $('challengeEyebrow');
    if (who) who.textContent = '挑战者：' + (state.nickname || '匿名奶蛙');
    syncFreeModeButton();
    renderTargetCard(false);
    renderPhotoArea();
    syncEngineNotice();
    syncAnalyzeButton();
  }

  function syncAnalyzeButton() {
    var btn = $('btnAnalyze');
    var hint = $('analyzeHint');
    if (!btn || !hint) return;

    var hasPose = !!state.targetPoseId || state.freeMode;
    var hasPhoto = !!state.photo;
    var confirmed = hasPhoto && !state.photo.pending;

    btn.disabled = state.analyzing || !(hasPose && confirmed);

    if (!hasPose) hint.textContent = '先挑一个动作（或点「自由发挥」）';
    else if (!hasPhoto) hint.textContent = '还差一张模仿照';
    else if (!confirmed) hint.textContent = '预览没问题的话，点「用这张」';
    else hint.textContent = state.freeMode ? '随便摆的也算，开始分析' : '准备好了，开始分析';
  }

  /* ---------------- 照片 ---------------- */

  function renderPhotoArea() {
    var empty = $('shootEmpty');
    var preview = $('shootPreview');
    var img = $('previewImg');
    if (!empty || !preview) return;

    if (state.photo) {
      empty.hidden = true;
      preview.hidden = false;
      if (img) {
        img.src = state.photo.url;
        img.alt = '你拍的照片预览';
      }
    } else {
      empty.hidden = false;
      preview.hidden = true;
      if (img) img.removeAttribute('src');
    }
  }

  function setPhoto(photo) {
    if (state.photo && state.photo.url && state.photo.url !== photo.url) {
      try { URL.revokeObjectURL(state.photo.url); } catch (e) { /* noop */ }
    }
    state.photo = {
      file: photo.file || null,
      url: photo.url,
      source: photo.source || 'upload',
      pending: true
    };
    renderPhotoArea();
    syncAnalyzeButton();
  }

  function clearPhoto() {
    if (state.photo && state.photo.url) {
      try { URL.revokeObjectURL(state.photo.url); } catch (e) { /* noop */ }
    }
    state.photo = null;
    renderPhotoArea();
    syncAnalyzeButton();
  }

  function acceptFile(file, source) {
    if (!file) return;
    // 清空 input：同一张照片连选两次也要能触发 change
    var pick = (source === 'camera') ? $('cameraInput') : $('fileInput');
    if (pick) { try { pick.value = ''; } catch (e) { /* noop */ } }
    if (!/^image\//.test(file.type || '')) {
      toast('只能选图片（JPG / PNG / HEIC 转出来的都行）');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      toast('这张图有点大，换一张 12MB 以内的');
      return;
    }
    var from = source || 'album';
    var url = URL.createObjectURL(file);
    var probe = new Image();
    probe.onload = function () {
      setPhoto({ file: file, url: url, source: from });
      toast(from === 'camera' ? '拍好了，看看像不像' : '照片放好了，看清预览再点「用这张」');
    };
    probe.onerror = function () {
      try { URL.revokeObjectURL(url); } catch (e) { /* noop */ }
      toast('这张图打不开，换一张试试');
    };
    probe.src = url;
  }

  /* ---------------- 拍照 / 上传（双通道） ---------------- */

  var SHOOT_TEXT = {
    live: '可以开实时预览，摆姿势时看得见自己',
    system: '这里直接用手机系统相机拍，一样的算法，一样能算分',
    insecure: '这个打开方式给不了实时预览；用系统相机拍一张，一样能算分'
  };

  function setShootModeUI(mode, note) {
    state.cameraMode = (mode === 'live') ? 'live' : 'system';
    var live = state.cameraMode === 'live';
    var cam = $('btnCamera');
    var modeEl = $('shootMode');
    var noteEl = $('shootNote');

    if (cam) {
      cam.textContent = live ? '📷 用摄像头拍' : '📷 拍一张（系统相机）';
      cam.setAttribute('aria-label', live ? '打开实时预览，用摄像头拍照' : '打开手机系统相机拍一张');
    }
    if (modeEl) {
      modeEl.hidden = false;
      modeEl.textContent = note || (live ? SHOOT_TEXT.live : SHOOT_TEXT.system);
    }
    if (noteEl) {
      noteEl.textContent = live
        ? '站远一点，让全身进到画面里；穿浅色衣服更好认'
        : '拍完自动回到这里，不用另外存图';
    }
  }

  // 按运行环境决定默认走哪条通道；只影响入口文案，不影响真实性
  function syncCameraMode() {
    var info = cameraPreflight();
    if (info.ok) { setShootModeUI('live'); return; }
    var note = (info.reason === 'INSECURE_CONTEXT' || info.reason === 'FILE_PROTOCOL')
      ? SHOOT_TEXT.insecure
      : SHOOT_TEXT.system;
    setShootModeUI('system', note);
  }

  function openSystemCamera() {
    var input = $('cameraInput');
    if (!input) return;
    try { input.click(); } catch (e) { /* noop */ }
  }

  function openGallery() {
    var input = $('fileInput');
    if (!input) return;
    try { input.click(); } catch (e) { /* noop */ }
  }

  function clearCameraGuard() {
    if (timers.cameraGuard) {
      clearTimeout(timers.cameraGuard);
      timers.cameraGuard = null;
    }
  }

  function setCameraStatus(text) {
    var el = $('cameraStatus');
    if (el) el.textContent = text || '';
  }

  function showCameraError(info) {
    var box = $('cameraError');
    var title = $('cameraErrorTitle');
    var text = $('cameraErrorText');
    var shoot = $('btnShoot');
    if (title) title.textContent = info.title || '摄像头打不开';
    if (text) text.textContent = info.message || '';
    if (box) box.hidden = false;
    if (shoot) shoot.disabled = true;
  }

  function hideCameraError() {
    var box = $('cameraError');
    if (box) box.hidden = true;
  }

  /* 实时预览真的起不来时：收起视频框（不摆假预览），换成「用系统相机拍」的说明卡 */
  function setCameraFallback(info) {
    var C = window.MilkFrogCamera;
    clearCameraGuard();
    if (C && typeof C.stop === 'function') { try { C.stop(); } catch (e) { /* noop */ } }

    var modal = $('cameraModal');
    if (modal) modal.classList.add('is-fallback');
    var box = $('cameraFallback');
    if (box) box.hidden = false;
    var title = $('cameraFallbackTitle');
    if (title) title.textContent = (info && info.title) || '实时预览用不了';
    var text = $('cameraFallbackText');
    if (text) {
      text.textContent = ((info && info.message) || '用系统相机拍一张，一样能算分。')
        + ' 拍完在这里核对一下就行。';
    }

    hideCameraError();
    var shoot = $('btnShoot');
    if (shoot) shoot.disabled = true;
    var flip = $('btnFlipCamera');
    if (flip) flip.disabled = true;
    setCameraStatus('已改用系统相机');
    setShootModeUI('system', SHOOT_TEXT.system);

    var go = $('btnCameraFallbackShoot');
    if (go && typeof go.focus === 'function') { try { go.focus(); } catch (e) { /* noop */ } }
  }

  function openCamera() {
    var C = window.MilkFrogCamera;
    var info = cameraPreflight();

    // 预检就知道不行 → 直接唤起系统相机：不弹窗、不报错、不摆假预览
    if (!C || typeof C.start !== 'function' || !info.ok) {
      setShootModeUI('system');
      syncShootModeNote(info);
      openSystemCamera();
      return;
    }

    openModal('cameraModal');
    var modal = $('cameraModal');
    if (modal) modal.classList.remove('is-fallback');
    var fb = $('cameraFallback');
    if (fb) fb.hidden = true;
    hideCameraError();
    var shoot = $('btnShoot');
    if (shoot) shoot.disabled = true;
    var flip = $('btnFlipCamera');
    if (flip) flip.disabled = false;
    setCameraStatus('正在打开摄像头…');

    state.cameraFacing = 'user';
    var settled = false;

    // 双保险：start 自己会超时，这里再兜一层，免得按钮永远灰着
    clearCameraGuard();
    timers.cameraGuard = setTimeout(function () {
      if (settled) return;
      settled = true;
      setCameraFallback(C.describe({ cameraCode: 'CAMERA_TIMEOUT' }));
    }, CAMERA_OPEN_TIMEOUT_MS + 1500);

    C.start({
      video: $('cameraVideo'),
      facingMode: 'user',
      timeoutMs: CAMERA_OPEN_TIMEOUT_MS,
      onEnd: function (endInfo) {
        if (!isModalOpen('cameraModal')) return;
        showCameraError(C.describe({ cameraCode: 'CAMERA_BUSY' }) || endInfo);
        setCameraStatus('摄像头断开了，换成系统相机也行');
        setCameraFallback(C.describe({ cameraCode: 'CAMERA_BUSY' }));
      }
    }).then(function (started) {
      settled = true;
      clearCameraGuard();
      if (!isModalOpen('cameraModal')) { C.stop(); return; }
      state.cameraFacing = started.facingMode || 'user';
      hideCameraError();
      if (shoot) shoot.disabled = false;
      setCameraStatus('摄像头就绪 · 站远一点，让全身进到虚线里');
    }).catch(function (err) {
      settled = true;
      clearCameraGuard();
      setCameraFallback(C.describe(err));
    });
  }

  function syncShootModeNote(info) {
    var modeEl = $('shootMode');
    if (!modeEl || !info || info.ok) return;
    if (info.reason === 'INSECURE_CONTEXT' || info.reason === 'FILE_PROTOCOL') {
      modeEl.textContent = SHOOT_TEXT.insecure;
    }
  }

  function flipCamera() {
    var C = window.MilkFrogCamera;
    if (!C || typeof C.start !== 'function') return;
    var next = state.cameraFacing === 'user' ? 'environment' : 'user';
    var shoot = $('btnShoot');
    if (shoot) shoot.disabled = true;
    setCameraStatus('换个镜头…');
    hideCameraError();
    C.stop();
    C.start({
      video: $('cameraVideo'),
      facingMode: next,
      timeoutMs: CAMERA_OPEN_TIMEOUT_MS
    }).then(function (started) {
      state.cameraFacing = started.facingMode || next;
      if (shoot) shoot.disabled = false;
      setCameraStatus('摄像头就绪 · 站远一点，让全身进到虚线里');
    }).catch(function (err) {
      setCameraFallback(C.describe(err));
    });
  }

  function shootPhoto() {
    var C = window.MilkFrogCamera;
    if (!C) return;
    var btn = $('btnShoot');
    if (btn) btn.disabled = true;
    setCameraStatus('咔嚓…');
    C.capture({ mirror: state.cameraFacing === 'user' }).then(function (shot) {
      closeCameraModal();
      setPhoto({ file: shot.file, url: shot.url, source: 'camera' });
      toast('拍好了，看看像不像');
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      var desc = C.describe(err);
      showCameraError(desc);
      setCameraStatus(desc.title);
    });
  }

  function closeCameraModal() {
    clearCameraGuard();
    var C = window.MilkFrogCamera;
    if (C && typeof C.stop === 'function') { try { C.stop(); } catch (e) { /* noop */ } }
    var modal = $('cameraModal');
    if (modal) modal.classList.remove('is-fallback');
    var fb = $('cameraFallback');
    if (fb) fb.hidden = true;
    hideCameraError();
    closeModal('cameraModal');
  }

  /* ---------------- 引擎 ---------------- */

  function engineReady() {
    return !!(state.engine.api && state.engine.api.status === 'ready');
  }

  function applyEngineStatus() {
    var api = state.engine.api;
    if (!api || typeof api.status !== 'string') return;
    if (api.status !== 'idle') state.engine.status = api.status;
  }

  var PHASE_LABEL = {
    wasm: '正在下载识别运行时',
    pose: '正在加载姿势模型',
    ready: '识别模型就绪'
  };

  /* progress 恒为 0–1 的数字；任何脏值都夹到 [0,100] 整数，界面里绝不出现 NaN/undefined */
  function enginePct() {
    var v = Number(state.engine.progress);
    if (!isFinite(v)) v = 0;
    if (v < 0) v = 0;
    if (v > 1) v = 1;
    return Math.round(v * 100);
  }

  function announceEngine(text) {
    var live = $('engineLive');
    if (live) live.textContent = text;
  }

  // 只按 25% 台阶播报，避免读屏器被每次进度回调刷屏
  function announceEngineProgress() {
    var st = state.engine.status;
    var pct = enginePct();
    if (st === 'ready') {
      if (state.engine.announced !== 100) {
        state.engine.announced = 100;
        announceEngine('识别模型加载好了，可以开始挑战');
      }
      return;
    }
    if (st === 'error' || st === 'unsupported') {
      if (state.engine.announced !== -2) {
        state.engine.announced = -2;
        announceEngine('识别模型没加载上，可以先用自评模式');
      }
      return;
    }
    var step = Math.floor(pct / 25) * 25;
    if (step > state.engine.announced && step > 0 && step < 100) {
      state.engine.announced = step;
      announceEngine('识别模型加载到 ' + step + '%');
    }
  }

  function detectEngine() {
    var E = window.MilkFrogEngine;
    if (!E || typeof E.analyze !== 'function') {
      state.engine.api = null;
      state.engine.status = 'missing';
      state.engine.message = '没有找到 js/engine.js';
      syncEngineNotice();
      return;
    }
    state.engine.api = E;
    applyEngineStatus();
    startEngine();
  }

  /* 真正发起 init；失败过（engine 内部把 initPromise 置空）后可以再次调用 */
  function startEngine() {
    var E = state.engine.api;
    if (!E || typeof E.init !== 'function') {
      syncEngineNotice();
      return false;
    }
    if (E.status === 'loading') {
      syncEngineNotice();
      return false;
    }
    if (E.status === 'ready') {
      state.engine.status = 'ready';
      state.engine.progress = 1;
      syncEngineNotice();
      syncAnalyzeButton();
      return false;
    }
    state.engine.status = 'loading';
    state.engine.progress = 0;
    state.engine.phase = 'wasm';
    state.engine.message = '';
    state.engine.announced = -1;
    syncEngineNotice();

    try {
      var ret = E.init({ onProgress: handleEngineProgress });
      if (ret && typeof ret.then === 'function') {
        ret.then(function () {
          state.engine.status = 'ready';
          syncEngineNotice();
          syncAnalyzeButton();
          resumeEngineWait();
        }).catch(function (err) {
          var st = (state.engine.api && state.engine.api.status) || 'error';
          state.engine.status = (st === 'ready') ? 'ready' : (st === 'unsupported' ? 'unsupported' : 'error');
          state.engine.message = (err && err.message) || '初始化失败';
          syncEngineNotice();
          syncAnalyzeButton();
          resumeEngineWait();
        });
      }
    } catch (err) {
      state.engine.status = 'error';
      state.engine.message = (err && err.message) || '初始化异常';
      syncEngineNotice();
    }

    startEnginePoll();
    return true;
  }

  function retryEngine() {
    var E = state.engine.api;
    if (!E || typeof E.init !== 'function') {
      toast('这次真的没有识别引擎，先用自评模式吧');
      return false;
    }
    if (state.engine.status === 'unsupported') {
      toast('这台设备跑不动识别模型，用自评模式一样能玩');
      return false;
    }
    if (E.status === 'loading') {
      toast('模型正在加载，再等几秒');
      return false;
    }
    toast('重新加载识别模型…');
    return startEngine();
  }

  function handleEngineProgress(p) {
    var value = null;
    if (typeof p === 'number') value = p;
    else if (p && typeof p.progress === 'number') value = p.progress;

    if (p && typeof p === 'object') {
      if (typeof p.phase === 'string' && p.phase) state.engine.phase = p.phase;
      if (typeof p.message === 'string' && p.message) state.engine.message = p.message;
    }
    if (value === null || !isFinite(value)) {
      syncEngineNotice();
      return;
    }
    state.engine.progress = clamp(value > 1 ? value / 100 : value, 0, 1);
    applyEngineStatus();
    syncEngineNotice();
    if (state.waitKind === 'engine') paintEngineWait();
    if (state.engine.phase === 'ready') state.engine.progress = 1;
  }

  function startEnginePoll() {
    stopEnginePoll();
    if (!state.engine.api) return;
    var tries = 0;
    state.enginePoll = setInterval(function () {
      tries += 1;
      var api = state.engine.api;
      if (!api) { stopEnginePoll(); return; }
      applyEngineStatus();
      syncEngineNotice();
      if (api.status === 'ready' || api.status === 'error' || api.status === 'unsupported' || tries > 45) {
        stopEnginePoll();
      }
    }, 700);
  }

  function stopEnginePoll() {
    if (state.enginePoll) {
      clearInterval(state.enginePoll);
      state.enginePoll = null;
    }
  }

  function renderProgress(barId, boxId, pct) {
    var bar = $(barId);
    var box = $(boxId);
    var v = clamp(Math.round(Number(pct) || 0), 0, 100);
    if (bar) bar.style.width = v + '%';
    if (box) box.setAttribute('aria-valuenow', String(v));
  }

  /* 首页那张「模型在后台加载」的小卡片：先出画面和按钮，进度放这儿 */
  function syncEngineCard() {
    var card = $('engineCard');
    if (!card) return;
    var st = state.engine.status;
    var pct = enginePct();
    var loading = (st === 'idle' || st === 'loading');
    var fail = (st === 'error');
    var visible = loading || fail;
    card.hidden = !visible;
    if (!visible) return;

    card.classList.toggle('engine-card--fail', fail);
    var label = $('engineCardLabel');
    var pctEl = $('engineCardPct');
    var note = $('engineCardNote');
    var retry = $('btnEngineRetry');
    var barBox = $('engineCardProgress');

    if (label) label.textContent = loading ? (PHASE_LABEL[state.engine.phase] || '识别模型准备中') : '识别模型没加载上';
    if (pctEl) {
      pctEl.hidden = !loading;
      pctEl.textContent = pct + '%';
    }
    if (barBox) barBox.hidden = !loading;
    if (loading) renderProgress('engineCardBar', 'engineCardProgress', pct);
    if (note) {
      note.textContent = loading
        ? '先挑动作、拍照都不耽误，模型好了才能自动打分'
        : '多半是网络不给力：点「重新加载」再试一次，或先用自评模式';
    }
    if (retry) retry.hidden = loading;
  }

  function syncEngineNotice() {
    var box = $('engineNotice');
    var title = $('engineNoticeTitle');
    var text = $('engineNoticeText');
    if (!box || !title || !text) return;

    var st = state.engine.status;
    var loading = (st === 'idle' || st === 'loading');
    var pct = enginePct();
    var retry = $('btnNoticeRetry');
    var prog = $('engineNoticeProgress');

    if (st === 'ready') {
      box.hidden = true;
      if (prog) prog.hidden = true;
      syncEngineCard();
      announceEngineProgress();
      return;
    }
    box.hidden = false;

    if (st === 'missing') {
      title.textContent = '识别引擎未就绪';
      text.textContent = '没找到 js/engine.js，这次没法自动识别。先用「自评模式」也能玩，结果会明确标注「自评」。';
    } else if (st === 'error') {
      title.textContent = '识别模型没加载上';
      text.textContent = '多半是网络不给力（第一次要下十几 MB）。点「重新加载」再来一次，或者先用自评模式玩一局。';
    } else if (st === 'unsupported') {
      title.textContent = '这台设备跑不动识别模型';
      text.textContent = '换台设备或换新版 Chrome / Edge / Safari 试试，也可以先用「自评模式」。';
    } else {
      title.textContent = '识别模型正在加载…';
      text.textContent = pct > 0
        ? '已经加载 ' + pct + '%，先挑动作不耽误。'
        : '第一次打开要下载十几 MB，先挑动作不耽误。';
    }

    if (prog) {
      prog.hidden = !loading;
      if (loading) renderProgress('engineNoticeBar', 'engineNoticeProgress', pct);
    }
    if (retry) retry.hidden = loading || st === 'missing' || st === 'unsupported';

    syncEngineCard();
    announceEngineProgress();
  }

  /* ---------------- 分析 ---------------- */

  function setProgress(p) {
    var bar = $('analyzingBar');
    var box = $('analyzingProgress');
    var v = clamp(Math.round(p), 0, 100);
    if (bar) bar.style.width = v + '%';
    if (box) box.setAttribute('aria-valuenow', String(v));
  }

  function resetAnalyzingUI() {
    var busy = $('analyzingBusy');
    var err = $('analyzingError');
    var slow = $('analyzingSlow');
    if (busy) busy.hidden = false;
    if (err) err.hidden = true;
    if (slow) slow.hidden = true;
    setProgress(4);
  }

  function clearAnalyzeTimers() {
    clearInterval(timers.progress);
    clearTimeout(timers.slow);
    clearTimeout(timers.watchdog);
    clearInterval(timers.engineWait);
    timers.progress = null;
    timers.slow = null;
    timers.watchdog = null;
    timers.engineWait = null;
  }

  function canAnalyze() {
    return !!state.photo && !state.photo.pending && (!!state.targetPoseId || state.freeMode);
  }

  /* 模型没就绪时的等待态：不报错，就等它；就绪后自动接着分析 */
  function paintEngineWait() {
    var pct = enginePct();
    renderProgress('analyzingBar', 'analyzingProgress', pct);
    var hint = $('analyzingWaitHint');
    if (hint) {
      hint.hidden = false;
      hint.textContent = '模型加载 ' + pct + '% · 好了马上自动开始';
    }
  }

  function leaveEngineWait() {
    clearInterval(timers.engineWait);
    timers.engineWait = null;
    if (state.waitKind === 'engine') state.waitKind = null;
    var busy = $('analyzingBusy');
    if (busy) busy.classList.remove('is-waiting');
    var hint = $('analyzingWaitHint');
    if (hint) hint.hidden = true;
    var manual = $('btnWaitManual');
    if (manual) manual.hidden = true;
  }

  function enterEngineWait(token) {
    state.waitKind = 'engine';
    if (state.screen !== 'analyzing') navigate('analyzing');
    resetAnalyzingUI();

    var busy = $('analyzingBusy');
    if (busy) busy.classList.add('is-waiting');
    var title = $('analyzingTitle');
    if (title) title.textContent = '识别模型还在加载';
    var sub = $('analyzingSub');
    if (sub) sub.textContent = '第一次打开要下载十几 MB，加载好就自动给你打分，不用再点一次';
    var slow = $('analyzingSlow');
    if (slow) slow.hidden = true;
    var manual = $('btnWaitManual');
    if (manual) manual.hidden = false;
    paintEngineWait();

    clearInterval(timers.engineWait);
    timers.engineWait = setInterval(function () {
      if (token !== state.analyzeToken) { clearInterval(timers.engineWait); timers.engineWait = null; return; }
      applyEngineStatus();
      if (engineReady()) { runEngineAnalysis(token); return; }
      if (state.engine.status === 'error' || state.engine.status === 'unsupported') {
        failAnalysis({ code: state.engine.status === 'unsupported' ? 'UNSUPPORTED_ENV' : 'MODEL_LOAD_FAILED' });
        return;
      }
      paintEngineWait();
    }, ENGINE_WAIT_POLL_MS);
  }

  // init 的 promise 落定时调用：把等待态接上（或接出）
  function resumeEngineWait() {
    if (state.waitKind !== 'engine') return;
    var token = state.analyzeToken;
    if (engineReady()) { runEngineAnalysis(token); return; }
    if (state.engine.status === 'error' || state.engine.status === 'unsupported') {
      failAnalysis({ code: state.engine.status === 'unsupported' ? 'UNSUPPORTED_ENV' : 'MODEL_LOAD_FAILED' });
    }
  }

  function startAnalysis() {
    if (state.analyzing) return;

    if (!canAnalyze()) {
      toast('还差一步：选动作 + 确认照片');
      return;
    }
    if (!state.engine.api) {
      openManualDialog('识别引擎没加载上，先用自评：只算外形分，不计名次。');
      return;
    }

    var token = ++state.analyzeToken;
    state.analyzing = true;
    state.savedResult = false;

    // 没就绪 → 进等待态（不是报错）；就绪 → 直接分析
    if (!engineReady()) {
      enterEngineWait(token);
      return;
    }
    runEngineAnalysis(token);
  }

  function runEngineAnalysis(token) {
    if (token !== state.analyzeToken) return;
    if (!canAnalyze() || !engineReady()) {
      failAnalysis({ code: 'MODEL_LOAD_FAILED' });
      return;
    }
    leaveEngineWait();
    state.waitKind = 'run';
    if (state.screen !== 'analyzing') navigate('analyzing');
    resetAnalyzingUI();

    var hint = $('analyzingTitle');
    if (hint) hint.textContent = '正在对比你和奶蛙';
    var sub = $('analyzingSub');
    if (sub) sub.textContent = '看看姿势、外形差多少';

    var p = 4;
    timers.progress = setInterval(function () {
      p = Math.min(92, p + Math.max(1, (92 - p) * 0.14));
      setProgress(p);
    }, 160);

    timers.slow = setTimeout(function () {
      if (token !== state.analyzeToken) return;
      var slow = $('analyzingSlow');
      if (slow) slow.hidden = false;
    }, SLOW_HINT_MS);

    timers.watchdog = setTimeout(function () {
      if (token !== state.analyzeToken) return;
      failAnalysis({ code: 'TIMEOUT' });
    }, HARD_TIMEOUT_MS);

    var input = state.photo.file || state.photo.url;
    var payload = { targetPoseId: state.targetPoseId || undefined, samples: 10 };

    Promise.resolve()
      .then(function () {
        return state.engine.api.analyze(input, payload);
      })
      .then(function (res) {
        if (token !== state.analyzeToken) return;
        if (!res || res.ok !== true) {
          failAnalysis((res && res.error) || { code: 'ANALYZE_FAILED' });
          return;
        }
        succeedAnalysis(res);
      })
      .catch(function (err) {
        if (token !== state.analyzeToken) return;
        var nested = err && err.error;
        failAnalysis({
          code: (err && (err.code || err.cameraCode)) || (nested && nested.code) || 'ANALYZE_FAILED',
          message: (err && err.message) || (nested && nested.message)
        });
      });
  }

  function succeedAnalysis(res) {
    clearAnalyzeTimers();
    setProgress(100);
    var token = state.analyzeToken;
    setTimeout(function () {
      if (token !== state.analyzeToken) return;
      state.analyzing = false;
      showResult(res);
    }, prefersReduced() ? 40 : 320);
  }

  function explainError(info) {
    var code = (info && info.code) || 'UNKNOWN';
    var raw = info && info.message ? String(info.message) : '';
    var map = {
      NO_PERSON: ['照片里没看到人', '别离太远，把全身放进画面中间，光线亮一点再拍一张。'],
      PARTIAL_BODY: ['身体只进来一半', '退后一步，或让别人帮你拍，把全身都放进画面。'],
      IMAGE_DECODE_FAILED: ['这张图读不出来', '换成 JPG / PNG 再试，或者重新拍一张。'],
      FILE_PROTOCOL: ['打开方式不对', '摄像头和模型都要 https 或本机 http 环境，用部署好的链接打开。'],
      UNSUPPORTED_ENV: ['这个浏览器跑不动模型', '换新版 Chrome / Edge / Safari，或者改用自评模式。'],
      MODEL_LOAD_FAILED: ['识别模型没加载上', '检查网络后点「重新加载」；不想等就用自评模式，结果一样能存。'],
      TIMEOUT: ['这次等太久了', '模型可能还在下载，点「重新加载」再来一次；不想等就用自评模式。'],
      SUPERSEDED: ['这次分析被取消了', '重新来一次就好。'],
      CAMERA_PERMISSION_DENIED: ['摄像头权限被拒绝', '允许摄像头权限后重试，或者用系统相机拍一张，一样能算分。'],
      CAMERA_NOT_FOUND: ['没找到摄像头', '用系统相机拍一张，一样能算分。'],
      CAMERA_BUSY: ['摄像头被占用了', '关掉其他用摄像头的程序，或者用系统相机拍一张。'],
      CAMERA_TIMEOUT: ['摄像头没响应', '用系统相机拍一张，一样能算分。'],
      CAMERA_UNSUPPORTED: ['这里打不开实时预览', '用系统相机拍一张，一样能算分。'],
      INSECURE_CONTEXT: ['这个链接拿不到实时预览', '用系统相机拍一张，一样能算分。'],
      ANALYZE_FAILED: ['分析没成功', raw || '再试一次，或者改用自评模式。']
    };
    var hit = map[code];
    if (!hit) {
      return {
        title: '这次没认出来',
        text: raw || '换个角度再拍一张，或者改用自评模式。'
      };
    }
    return { title: hit[0], text: hit[1] };
  }

  function failAnalysis(info) {
    clearAnalyzeTimers();
    leaveEngineWait();
    state.waitKind = null;
    if (state.analyzeToken === 0) return;
    // D4：失败时让当前这一轮 token 失效，迟到的 ok 结果（watchdog 之后才 settle）
    // 会在 succeedAnalysis 的 token 校验处被丢弃，不会覆盖错误页。
    state.analyzeToken += 1;
    state.analyzing = false;
    var busy = $('analyzingBusy');
    var errBox = $('analyzingError');
    var title = $('analyzingErrorTitle');
    var text = $('analyzingErrorText');
    if (busy) busy.hidden = true;
    if (errBox) errBox.hidden = false;
    var desc = explainError(info);
    if (title) title.textContent = desc.title;
    if (text) text.textContent = desc.text;
    var retry = $('btnAnalyzeRetry');
    if (retry) {
      retry.disabled = !canAnalyze();
      retry.textContent = '重新加载模型再试';
    }
  }

  function cancelAnalysis() {
    if (!state.analyzing) {
      leaveEngineWait();
      navigate('challenge', { replace: true });
      return;
    }
    state.analyzeToken += 1;
    state.analyzing = false;
    clearAnalyzeTimers();
    leaveEngineWait();
    state.waitKind = null;
    toast('已取消这次分析');
    if (history.state && history.state.s === 'analyzing') {
      history.back();
    } else {
      navigate('challenge', { replace: true });
    }
  }

  /* ---------------- 结果 ---------------- */

  function scoreHeadline(score) {
    if (score >= 95) return '就是本蛙了';
    if (score >= 85) return '奶蛙认证通过';
    if (score >= 70) return '有内味儿了';
    if (score >= 55) return '三分形似';
    if (score >= 35) return '勉强算个亲戚';
    return '你比奶蛙更独特';
  }

  function defaultAdvice(score, pose) {
    var base = pose ? ('「' + pose.name + '」的要点是：' + pose.tip + '。') : '';
    if (score >= 85) return base + '这已经是奶蛙本蛙的水平了，保持住！';
    if (score >= 65) return base + '姿势挺到位，再放松一点会更像。';
    if (score >= 45) return base + '形似已经有了，再把动作角度和重心调一调会更像。';
    return base + '别急，先把动作摆准，多拍两张就有感觉了。';
  }

  function normalizeResult(raw) {
    raw = raw || {};
    var poseId = raw.poseId || (raw.pose && raw.pose.id) || state.targetPoseId || '';
    var pose = (raw.pose && raw.pose.id) ? raw.pose : (POSE_MAP[poseId] || null);
    var score = clamp(Math.round(Number(raw.score) || 0), 0, 100);
    var rawDims = raw.dimensions || {};
    var rawApplied = raw.weightsApplied || {};

    var dims = {};
    DIM_KEYS.forEach(function (key) {
      var d = rawDims[key] || {};
      var s = typeof d.score === 'number' && isFinite(d.score) ? clamp(Math.round(d.score), 0, 100) : null;
      dims[key] = {
        score: s,
        // d.weight 是引擎重归一后的权重（某一维未评估时可能是 1/0）；
        // 标签恒用契约权重 60/40，这里保留 d.weight 只作为对照信息（D2）。
        weight: typeof d.weight === 'number' && isFinite(d.weight) ? d.weight : WEIGHTS[key],
        evaluated: s !== null && d.evaluated !== false
      };
    });

    // 引擎实际折算用的权重；缺失时退回契约权重。
    var applied = {};
    DIM_KEYS.forEach(function (key) {
      var w = Number(rawApplied[key]);
      applied[key] = (rawApplied[key] !== undefined && rawApplied[key] !== null && isFinite(w) && w >= 0)
        ? w
        : WEIGHTS[key];
    });

    var warnings = Array.isArray(raw.warnings) ? raw.warnings.filter(function (w) {
      return w && typeof w.message === 'string' && w.message.trim();
    }) : [];

    return {
      mode: raw.mode === 'manual' ? 'manual' : 'model',
      score: score,
      poseId: pose ? pose.id : poseId,
      pose: pose,
      dimensions: dims,
      weightsApplied: applied,
      lowConfidence: !!raw.lowConfidence,
      advice: typeof raw.advice === 'string' && raw.advice.trim() ? raw.advice.trim() : defaultAdvice(score, pose),
      warnings: warnings,
      measures: Array.isArray(raw.measures) ? raw.measures : []
    };
  }

  function showResult(raw) {
    var result = normalizeResult(raw);
    state.result = result;
    // 每次新结果都从「最新一次写入」开始算，历史回放时才不会重复入榜。
    state.savedResult = false;
    state.resultSave = null;
    state.resultEntryId = null;
    state.resultAnimate = true;
    state.analyzing = false;
    // 渲染交给 onEnterScreen('result')，保证「新结果」和「浏览器后退回来」
    // 走同一条渲染路径，不会出现两次渲染/两套动画。
    navigate('result');
  }

  function renderResult(r, opts) {
    opts = opts || {};
    var animate = opts.animate !== false && !prefersReduced();
    var scoreEl = $('scoreValue');
    var ring = $('ringProgress');
    var title = $('resultTitle');
    var tagline = $('resultTagline');
    var badge = $('lowConfidenceBadge');

    if (title) title.textContent = scoreHeadline(r.score);
    if (tagline) {
      // D1：未评估的维度在汇总里显示「未评估」，绝不显示 0。
      // 维度顺序/名称统一走 DIM_KEYS，删维度时不会再漏掉一处文案。
      var summary = DIM_KEYS.map(function (key) {
        return DIM_LABEL[key] + ' ' + fmtDim(r.dimensions[key]);
      }).join(' / ');
      tagline.textContent = '综合 ' + r.score + ' 分 · ' + summary;
    }
    if (badge) badge.hidden = !r.lowConfidence;

    if (ring) {
      var offset = RING_CIRCUMFERENCE * (1 - r.score / 100);
      if (animate) {
        ring.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
        requestAnimationFrame(function () {
          requestAnimationFrame(function () {
            ring.style.strokeDashoffset = String(offset);
          });
        });
      } else {
        ring.style.strokeDashoffset = String(offset);
      }
    }
    animateNumber(scoreEl, r.score, animate ? 960 : 0);

    renderDimensions(r, { animate: animate });
    renderMatch(r);
    renderNotes(r);
    renderAdvice(r);
    renderWarnings(r);
    renderRank(r);
  }

  // D5：三种情况分开说——存上了且进了榜 / 存上了但没进前 N / 根本没存上。
  function ensureSaved(r) {
    if (state.resultSave) return state.resultSave;
    state.resultSave = saveResult(r);
    return state.resultSave;
  }

  function renderRank(r) {
    var el = $('resultRank');
    if (!el) return;
    var info = ensureSaved(r);
    el.hidden = false;
    if (!info) {
      el.hidden = true;
      return;
    }
    if (info.wiped) {
      el.textContent = '这条成绩已随榜单清空，不再有名次';
      return;
    }
    if (!info.saved) {
      el.textContent = '这次成绩没存上（浏览器存储不可用）';
      return;
    }
    if (r.mode === 'manual') {
      el.textContent = '自评成绩 · 不计入识别榜名次' +
        (info.manualTotal > 1 ? ' · 已记录 ' + info.manualTotal + ' 条自评' : ' · 已记入自评成绩');
      return;
    }
    if (info.rank > 0) {
      el.textContent = '本次排名第 ' + info.rank + ' 名' +
        (info.rankedTotal > 1 ? ' · 共 ' + info.rankedTotal + ' 条识别成绩' : '');
      return;
    }
    el.textContent = '本次成绩没进前 ' + STORE.maxEntries + ' 名';
  }

  // 统一的「这一维有没有被真正评估过」判据：不是靠 score > 0（真实 0 分是可能的），
  // 而是看引擎给的 evaluated 标记（D1）。
  function dimEvaluated(d) {
    return !!(d && d.evaluated !== false && typeof d.score === 'number' && isFinite(d.score));
  }

  function fmtDim(d) {
    return dimEvaluated(d) ? String(Math.round(d.score)) : '未评估';
  }

  function animateNumber(el, target, duration) {
    if (!el) return;
    if (!duration) { el.textContent = String(target); return; }
    var startTs = null;
    function step(ts) {
      if (startTs === null) startTs = ts;
      var p = Math.min(1, (ts - startTs) / duration);
      var eased = 1 - Math.pow(1 - p, 3);
      el.textContent = String(Math.round(target * eased));
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  // 把一组权重摊成加起来正好 100 的整数百分比（最大余数法），
  // 避免出现「62% / 38% 但写成 63% / 37% 加起来 100」这类自相矛盾的说明。
  function sharePercents(keys, weights) {
    var out = {};
    var sum = 0;
    var i;
    for (i = 0; i < keys.length; i++) {
      sum += Math.max(0, Number(weights[keys[i]]) || 0);
    }
    if (!(sum > 0)) {
      var even = keys.length ? Math.floor(100 / keys.length) : 0;
      for (i = 0; i < keys.length; i++) out[keys[i]] = even;
      return out;
    }
    var used = 0;
    var rem = [];
    for (i = 0; i < keys.length; i++) {
      var raw = Math.max(0, Number(weights[keys[i]]) || 0) / sum * 100;
      var floor = Math.floor(raw);
      out[keys[i]] = floor;
      used += floor;
      rem.push({ key: keys[i], frac: raw - floor });
    }
    rem.sort(function (a, b) { return b.frac - a.frac; });
    var left = 100 - used;
    for (i = 0; i < rem.length && left > 0; i++) {
      out[rem[i].key] += 1;
      left -= 1;
    }
    return out;
  }

  // 维度标签上的百分比：恒由契约权重算出（0.6 / 0.4 → 60% / 40%），
  // **不**读引擎重归一后的 dimensions[k].weight。某一维未评估时标签也不重归一：
  // 标签说明「固定权重」，本次实际折算比例放在 #dimNote 里解释。
  var DIM_PCT = null;
  function dimPercents() {
    if (DIM_PCT) return DIM_PCT;
    var w = {};
    DIM_KEYS.forEach(function (key) { w[key] = Number(WEIGHTS[key]) || 0; });
    DIM_PCT = sharePercents(DIM_KEYS, w);
    return DIM_PCT;
  }

  // D2：标签恒显示契约权重（60/40）；只有引擎真的换了折算比例、或某一维没评估，
  // 才用实际 weightsApplied 追加一行小字说明。
  function buildDimNote(r) {
    var applied = r.weightsApplied || WEIGHTS;
    var evaluated = [];
    var skipped = [];
    DIM_KEYS.forEach(function (key) {
      if (dimEvaluated(r.dimensions[key])) evaluated.push(key);
      else skipped.push(DIM_LABEL[key]);
    });
    if (!evaluated.length) return '姿势和外形都没有可用的判断依据，这次只看总分。';
    var differs = DIM_KEYS.some(function (key) {
      return Math.abs((Number(applied[key]) || 0) - (Number(WEIGHTS[key]) || 0)) > WEIGHT_EPS;
    });
    if (!skipped.length && !differs) return '';
    // 最大余数法：折算比例加起来永远是 100%。
    var pcts = sharePercents(evaluated, applied);
    var parts = evaluated.map(function (key) {
      return DIM_LABEL[key] + ' ' + pcts[key] + '%';
    }).join(' / ');
    var head = skipped.length
      ? skipped.join('、') + '未评估'
      : '折算比例和固定权重不同';
    return head + '，本次按' + parts + ' 折算。';
  }

  function renderDimNote(r) {
    var el = $('dimNote');
    if (!el) return;
    var text = buildDimNote(r);
    el.textContent = text;
    el.hidden = !text;
  }

  function renderDimensions(r, opts) {
    opts = opts || {};
    var animate = opts.animate !== false;
    var box = $('dimensionList');
    if (!box) return;
    box.innerHTML = '';

    var pct = dimPercents();
    var items = DIM_KEYS.map(function (key) {
      return { key: key, label: DIM_LABEL[key], cls: DIM_CLASS[key] || '' };
    });

    items.forEach(function (item) {
      var d = r.dimensions[item.key] || {};
      var ok = dimEvaluated(d);
      var row = document.createElement('div');
      row.className = 'dim ' + item.cls + (ok ? '' : ' is-unevaluated');
      // 权重标签读契约权重（60/40），不读引擎重归一后的 d.weight（D2）。
      var weightPct = pct[item.key] !== undefined
        ? pct[item.key]
        : Math.round((Number(WEIGHTS[item.key]) || 0) * 100);
      row.innerHTML =
        '<div class="dim__top">' +
          '<span class="dim__name">' + item.label + '</span>' +
          '<span class="dim__weight">' + weightPct + '%</span>' +
          '<span class="dim__score">' + (ok ? d.score + '<small>分</small>' : '未评估') + '</span>' +
        '</div>' +
        '<div class="dim__track"><div class="dim__fill"></div></div>';
      box.appendChild(row);

      if (!ok) return;
      var fill = row.querySelector('.dim__fill');
      var width = clamp(Number(d.score) || 0, 0, 100);
      if (!animate) {
        if (fill) fill.style.width = width + '%';
        return;
      }
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          if (fill) fill.style.width = width + '%';
        });
      });
    });

    renderDimNote(r);
  }

  function renderMatch(r) {
    var img = $('resultPoseImg');
    var name = $('resultPoseName');
    var emoji = $('resultPoseEmoji');
    var mode = $('resultModeTag');
    var photoWrap = $('yourPhotoWrap');
    var photo = $('yourPhoto');

    if (img) {
      img.src = r.pose ? r.pose.image : 'assets/poses/03_belly_laugh.png';
      img.alt = r.pose ? '奶蛙「' + r.pose.name + '」参考图' : '奶蛙参考图';
    }
    if (name) name.textContent = r.pose ? r.pose.name : '未匹配到动作';
    if (emoji) emoji.textContent = r.pose ? r.pose.emoji : '🐸';
    if (mode) mode.textContent = r.mode === 'manual' ? '自评' : 'AI 识别';

    if (state.photo && state.photo.url && photo && photoWrap) {
      photo.src = state.photo.url;
      photoWrap.hidden = false;
    } else if (photoWrap) {
      photoWrap.hidden = true;
    }
  }

  function renderNotes(r) {
    var note = $('mismatchNote');
    if (!note) return;
    var picked = state.targetPoseId ? POSE_MAP[state.targetPoseId] : null;
    if (picked && r.pose && picked.id !== r.pose.id) {
      note.hidden = false;
      note.textContent = '你选的是「' + picked.name + '」，我们觉得你更像「' + r.pose.name + '」';
    } else {
      note.hidden = true;
    }
  }

  function renderAdvice(r) {
    var el = $('adviceText');
    if (el) el.textContent = r.advice;
  }

  function renderWarnings(r) {
    var list = $('warningList');
    if (!list) return;
    var seen = {};
    var messages = [];
    r.warnings.forEach(function (w) {
      var msg = w.message.trim();
      if (seen[msg]) return;
      seen[msg] = 1;
      messages.push(msg);
    });
    if (!messages.length) {
      list.hidden = true;
      list.innerHTML = '';
      return;
    }
    list.hidden = false;
    list.innerHTML = messages.slice(0, 5).map(function (m) {
      return '<li>' + esc(m) + '</li>';
    }).join('');
  }

  // 返回 pushEntry 的写入信息（存上没、排第几、各段条数），由 renderRank 决定文案。
  function saveResult(r) {
    if (state.savedResult) return null;
    state.savedResult = true;

    var entry = {
      id: 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      nickname: state.nickname || '匿名奶蛙',
      score: r.score,
      poseId: r.pose ? r.pose.id : '',
      poseName: r.pose ? r.pose.name : '自由发挥',
      emoji: r.pose ? r.pose.emoji : '🐸',
      mode: r.mode,
      time: Date.now()
    };
    state.resultEntryId = entry.id;
    return pushEntry(entry);
  }

  /* ---------------- 自评模式 ---------------- */

  function manualSlideValue(id) {
    var el = $(id);
    var v = el ? Number(el.value) : NaN;
    return isFinite(v) ? clamp(Math.round(v), 0, 100) : 60;
  }

  function updateManualTotal() {
    // 自评只计外形分：姿势没有识别依据，这一维在结果页显示「未评估」，
    // #dimNote 会说明「本次按外形 100% 折算」，所以这里不做加权。
    var a = manualSlideValue('manualAppearanceRange');
    var av = $('manualAppearanceVal');
    var tv = $('manualTotal');
    if (av) av.textContent = String(a);
    if (tv) tv.textContent = String(a);
    return { appearance: a, total: a };
  }

  function openManualDialog(reason) {
    if (!POSES.length) {
      toast('动作数据没加载上，刷新页面再试');
      return;
    }
    var sel = $('manualPoseSelect');
    if (sel) {
      sel.innerHTML = POSES.map(function (p) {
        return '<option value="' + esc(p.id) + '">' + esc(p.emoji + ' ' + p.name) + '</option>';
      }).join('');
      sel.value = state.targetPoseId || POSES[0].id;
    }
    var range = $('manualAppearanceRange');
    if (range) range.value = '60';
    updateManualTotal();

    var desc = $('manualDesc');
    if (desc) desc.textContent = reason || MANUAL_DESC;

    openModal('manualDialog');
  }

  function submitManual() {
    var values = updateManualTotal();
    var select = $('manualPoseSelect');
    var pose = POSE_MAP[select && select.value] || POSES[0];
    var score = values.total;

    var shapeTip = values.appearance >= 70
      ? '这个外形已经有奶蛙的软乎劲儿了。'
      : '身形再对一对：肚子放松、肩膀别耸，跟奶蛙一样软一点。';

    var result = {
      ok: true,
      mode: 'manual',
      score: score,
      poseId: pose ? pose.id : '',
      pose: pose || null,
      dimensions: {
        // 自评只评外形：姿势这一维保持「未评估」，走和识别模式一样的虚线胶囊 +
        // 折算说明，不编一个姿势分出来。
        pose: { score: null, weight: WEIGHTS.pose, evaluated: false },
        appearance: { score: values.appearance, weight: WEIGHTS.appearance, evaluated: true }
      },
      weightsApplied: { pose: 0, appearance: 1 },
      confidence: { pose: 0, coverage: 0 },
      lowConfidence: true,
      measures: [],
      warnings: [{ code: 'MANUAL_MODE', message: '自评模式：只算外形分，不计名次。' }],
      advice: '自评记录已存好（只算外形分，不计名次）。' + shapeTip
    };

    closeModal('manualDialog');
    state.savedResult = false;
    showResult(result);
  }

  /* ---------------- 弹层 ---------------- */

  function openModal(id) {
    var modal = $(id);
    if (!modal || !modal.hidden) return;
    state.lastFocused = document.activeElement;
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    var focusable = modal.querySelector('[data-autofocus]') ||
      modal.querySelector('button:not([disabled]), [href], input:not([disabled]), select, textarea');
    if (focusable && focusable.focus) {
      setTimeout(function () {
        try { focusable.focus({ preventScroll: true }); } catch (e) { /* noop */ }
      }, 40);
    }
  }

  function isModalOpen(id) {
    var modal = $(id);
    return !!modal && !modal.hidden;
  }

  function closeModal(id) {
    var modal = $(id);
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    if (id === 'cameraModal' && window.MilkFrogCamera) window.MilkFrogCamera.stop();
    if (!document.querySelector('.modal:not([hidden])')) {
      document.body.style.overflow = '';
    }
    var back = state.lastFocused;
    state.lastFocused = null;
    if (back && back.focus) {
      try { back.focus({ preventScroll: true }); } catch (e) { /* noop */ }
    }
  }

  function topOpenModal() {
    var modals = document.querySelectorAll('.modal:not([hidden])');
    return modals.length ? modals[modals.length - 1] : null;
  }

  function askConfirm(opts, cb) {
    confirmCallback = cb;
    var title = $('confirmTitle');
    var text = $('confirmText');
    var ok = $('btnConfirmOk');
    if (title) title.textContent = opts.title || '确定吗？';
    if (text) text.textContent = opts.text || '';
    if (ok) ok.textContent = opts.okText || '确定';
    openModal('confirmDialog');
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindEvents() {
    on($('btnTopBack'), 'click', function () { navigate(backTarget()); });
    on($('brandHome'), 'click', function () { navigate('home'); });

    on($('btnStart'), 'click', function () { navigate('nickname'); });
    on($('btnHomeRank'), 'click', function () {
      state.boardReturn = 'home';
      navigate('leaderboard');
    });

    on($('nicknameForm'), 'submit', submitNickname);
    on($('nicknameInput'), 'input', function () {
      clearNicknameError();
      syncNicknameUI();
    });
    on($('nicknameInput'), 'blur', function () {
      var input = $('nicknameInput');
      if (input && input.value.trim().length === 0 && input.value.length > 0) {
        showNicknameError('只有空格可不行');
      }
    });

    on($('btnRandomPose'), 'click', randomPose);
    on($('btnFreeMode'), 'click', toggleFreeMode);
    on($('btnManualMode'), 'click', function () { openManualDialog(); });

    on($('btnUpload'), 'click', openGallery);
    on($('btnCamera'), 'click', openCamera);
    on($('fileInput'), 'change', function (e) {
      var file = e.target.files && e.target.files[0];
      try { e.target.value = ''; } catch (err) { /* noop */ }
      acceptFile(file, 'album');
    });
    // 系统相机专用入口：capture="environment" 直接唤起后置摄像头
    on($('cameraInput'), 'change', function (e) {
      var file = e.target.files && e.target.files[0];
      try { e.target.value = ''; } catch (err) { /* noop */ }
      acceptFile(file, 'camera');
    });
    on($('btnUsePhoto'), 'click', function () {
      if (!state.photo) return;
      state.photo.pending = false;
      syncAnalyzeButton();
      toast('照片定了，可以开始分析');
    });
    on($('btnRetake'), 'click', function () {
      clearPhoto();
      toast('换一张吧');
    });

    on($('btnAnalyze'), 'click', startAnalysis);
    on($('btnCancelAnalyze'), 'click', cancelAnalysis);
    on($('btnAnalyzeRetry'), 'click', function () {
      if (!canAnalyze()) { navigate('challenge'); return; }
      if (state.engine.status === 'unsupported') {
        toast('这台设备跑不动模型，改自评模式吧');
        return;
      }
      // 失败多半是没下载完：重新拉一次模型，再接着分析
      retryEngine();
      startAnalysis();
    });
    on($('btnAnalyzeManual'), 'click', function () {
      navigate('challenge', { replace: true });
      openManualDialog('识别没成功，换成自评外形分吧（不计名次）。');
    });
    on($('btnAnalyzeBack'), 'click', function () { navigate('challenge', { replace: true }); });

    on($('btnRetry'), 'click', function () {
      clearPhoto();
      syncAnalyzeButton();
      navigate('challenge');
      toast('换个姿势再来一次');
    });
    on($('btnResultRank'), 'click', function () {
      state.boardReturn = 'result';
      navigate('leaderboard');
    });

    on($('btnClearBoard'), 'click', function () {
      askConfirm({
        title: '清空排行榜？',
        text: '识别榜和自评成绩都会被删掉，删了就找不回来了。',
        okText: '确定清空'
      }, function () {
        safeRemove(STORE.leaderboardKey);
        state.resultEntryId = null;
        // 已写过榜的这条成绩随之消失，结果页再回退查看时不能还显示旧名次（D7）。
        if (state.resultSave && !state.resultSave.wiped) {
          state.resultSave = {
            saved: true,
            wiped: true,
            rank: 0,
            manualIndex: 0,
            rankedTotal: 0,
            manualTotal: 0,
            total: 0
          };
        }
        renderBoard();
        refreshHomeStat();
        toast('榜单已清空');
      });
    });
    on($('btnConfirmCancel'), 'click', function () { closeModal('confirmDialog'); });
    on($('btnConfirmOk'), 'click', function () {
      var cb = confirmCallback;
      confirmCallback = null;
      closeModal('confirmDialog');
      if (typeof cb === 'function') cb();
    });
    on($('btnEmptyChallenge'), 'click', function () { navigate('nickname'); });

    on($('btnShoot'), 'click', shootPhoto);
    on($('btnFlipCamera'), 'click', flipCamera);
    on($('btnCameraClose'), 'click', closeCameraModal);
    on($('btnCameraUpload'), 'click', function () {
      closeCameraModal();
      openGallery();
    });
    // 实时预览起不来时的两个出口：系统相机 / 相册
    on($('btnCameraFallbackShoot'), 'click', function () {
      closeCameraModal();
      openSystemCamera();
    });
    on($('btnCameraFallbackAlbum'), 'click', function () {
      closeCameraModal();
      openGallery();
    });

    // 模型重试（首页卡 + 挑战页提示条）
    on($('btnEngineRetry'), 'click', retryEngine);
    on($('btnNoticeRetry'), 'click', retryEngine);
    // 等待态里的「自己打分」逃生口
    on($('btnWaitManual'), 'click', function () {
      cancelAnalysis();
      openManualDialog('模型还在下载，先自评个外形分，一样能存。');
    });

    // 分享
    SHARE_TARGETS.forEach(function (t) {
      on($(t.btn), 'click', function () { copyShare(t); });
    });

    on($('btnManualCancel'), 'click', function () { closeModal('manualDialog'); });
    on($('btnManualSubmit'), 'click', submitManual);
    var manualRange = $('manualAppearanceRange');
    on(manualRange, 'input', updateManualTotal);
    on(manualRange, 'change', updateManualTotal);

    // 点遮罩关闭
    var backdrops = document.querySelectorAll('.modal__backdrop');
    for (var i = 0; i < backdrops.length; i++) {
      (function (bd) {
        on(bd, 'click', function () {
          var modal = bd.parentElement;
          if (modal) closeModal(modal.id);
        });
      })(backdrops[i]);
    }

    // Esc：先关弹层，再取消分析
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        var modal = topOpenModal();
        if (modal) { closeModal(modal.id); return; }
        if (state.analyzing) cancelAnalysis();
        return;
      }
      if (e.key === 'Tab') {
        var open = topOpenModal();
        if (!open) return;
        var nodes = open.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea, [tabindex]:not([tabindex="-1"])');
        if (!nodes.length) return;
        var first = nodes[0];
        var last = nodes[nodes.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    });

    window.addEventListener('popstate', function (e) {
      var target = e.state && e.state.s ? e.state.s : 'home';
      applyScreen(target, { fromHistory: true, keepScroll: false });
    });
  }

  /* ---------------- 启动 ---------------- */

  function boot() {
    detectEnv();
    bindEvents();
    initNickname();
    syncShare();
    syncCameraMode();
    detectEngine();

    if (location.protocol === 'file:') {
      var banner = $('fileBanner');
      if (banner) banner.hidden = false;
    }

    var hero = $('heroImg');
    if (hero && preferStillHero()) {
      hero.src = 'assets/hero-still.png';
    }

    var startScreen = location.hash === '#leaderboard' ? 'leaderboard' : 'home';
    try {
      history.replaceState({ s: startScreen }, '', '#' + startScreen);
    } catch (e) { /* noop */ }

    applyScreen(startScreen);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
