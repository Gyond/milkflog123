/* =========================================================
   摄像头模块：只负责取流 / 拍照 / 把浏览器错误翻译成人话。
   不做任何识别，也不碰 UI。
   1.1.0：手机 / 微信场景下补了两件事——
     1) preflight()/canLive()：先判断「这台机到底能不能实时预览」，
        UI 据此决定是试预览还是直接开系统相机，不摆假预览框；
     2) 整体超时：getUserMedia 在微信 X5 里可能一直 pending，
        超时一定 reject，UI 才能及时降级。
   ========================================================= */
(function () {
  'use strict';

  var stream = null;
  var videoEl = null;
  var facing = 'user';
  var starting = false;
  var onEndCallback = null;
  var ENDED_FLAG = false;
  var DEFAULT_TIMEOUT_MS = 9000;

  function makeError(code, message, extra) {
    var err = new Error(message || code);
    err.cameraCode = code;
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) err[k] = extra[k];
      }
    }
    return err;
  }

  function hasGum() {
    try {
      return !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
    } catch (e) {
      return false;
    }
  }

  function isFileProtocol() {
    return location.protocol === 'file:';
  }

  /* 安全上下文判定：https / localhost 才有摄像头，微信里尤其如此 */
  function isSecure() {
    try {
      if (window.isSecureContext === true) return true;
      if (location.protocol === 'https:') return true;
      var h = String(location.hostname || '');
      return h === '' || h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
    } catch (e) {
      return false;
    }
  }

  function isSupported() {
    return hasGum();
  }

  /* 能真正出实时画面才算 true —— UI 不允许在这里撒谎 */
  function canLive() {
    return !isFileProtocol() && isSecure() && hasGum();
  }

  /* 浏览器抛出的原始错误 -> 中文指引 */
  function describe(err) {
    var name = (err && (err.name || err.code)) || '';
    var forced = err && err.cameraCode;

    if (forced === 'FILE_PROTOCOL' || isFileProtocol()) {
      return {
        code: 'FILE_PROTOCOL',
        title: '现在这个打开方式用不了摄像头',
        message: '浏览器只在 http://localhost 或 https 下给摄像头权限。请双击 start.bat，或在本目录运行 python -m http.server，再从 http://localhost:8000 打开；也可以先用「从相册选」。'
      };
    }
    if (forced === 'INSECURE_CONTEXT') {
      return {
        code: 'INSECURE_CONTEXT',
        title: '这个链接拿不到实时预览',
        message: '微信里只有 https 的链接才给摄像头预览。用系统相机拍一张，一样能算分。'
      };
    }
    if (forced === 'CAMERA_TIMEOUT') {
      return {
        code: 'CAMERA_TIMEOUT',
        title: '摄像头没响应',
        message: '这台手机这次没把画面给出来（微信里偶尔会这样）。用系统相机拍一张，一样能算分。'
      };
    }
    switch (name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
      case 'SecurityError':
        return {
          code: 'CAMERA_PERMISSION_DENIED',
          title: '摄像头权限没给',
          message: '在微信里这个权限不太好改，直接用系统相机拍一张最快，一样能算分。'
        };
      case 'NotFoundError':
      case 'DevicesNotFoundError':
      case 'OverconstrainedError':
      case 'ConstraintNotSatisfiedError':
        return {
          code: 'CAMERA_NOT_FOUND',
          title: '这台设备没找到摄像头',
          message: '可能没有接摄像头，或者浏览器看不到它。用系统相机拍一张，一样能算分。'
        };
      case 'NotReadableError':
      case 'TrackStartError':
      case 'AbortError':
        return {
          code: 'CAMERA_BUSY',
          title: '摄像头被别的程序占用了',
          message: '视频通话、直播软件、另一个标签都可能占着它。关掉再来，或者直接用系统相机拍。'
        };
      default:
        break;
    }
    if (forced === 'CAMERA_UNSUPPORTED') {
      return {
        code: 'CAMERA_UNSUPPORTED',
        title: '这里打不开实时预览',
        message: '这个浏览器没开放摄像头接口。用系统相机拍一张，一样能算分。'
      };
    }
    return {
      code: 'CAMERA_UNKNOWN',
      title: '实时预览没打开',
      message: (err && err.message ? '浏览器说：' + err.message + '。' : '') + '用系统相机拍一张，一样能算分。'
    };
  }

  /* 打开前的判定：UI 拿它决定走预览还是走系统相机 */
  function preflight() {
    if (isFileProtocol()) {
      return { ok: false, reason: 'FILE_PROTOCOL', desc: describe(makeError('FILE_PROTOCOL', 'file:// 下无法使用摄像头')) };
    }
    if (!isSecure()) {
      return { ok: false, reason: 'INSECURE_CONTEXT', desc: describe(makeError('INSECURE_CONTEXT', '需要 https 安全上下文')) };
    }
    if (!hasGum()) {
      return { ok: false, reason: 'CAMERA_UNSUPPORTED', desc: describe(makeError('CAMERA_UNSUPPORTED', '这个浏览器没有开放摄像头接口')) };
    }
    return { ok: true, reason: '', desc: null };
  }

  function constraintsFor(mode) {
    return {
      audio: false,
      video: {
        facingMode: { ideal: mode === 'environment' ? 'environment' : 'user' },
        width: { ideal: 1280 },
        height: { ideal: 1280 }
      }
    };
  }

  function withTimeout(promise, ms, code, message) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(makeError(code, message));
      }, ms);
      Promise.resolve(promise).then(function (v) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      }, function (e) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  function waitForMetadata(video, timeout) {
    return new Promise(function (resolve, reject) {
      if (video.readyState >= 1 && video.videoWidth > 0) return resolve();
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        cleanup();
        reject(makeError('CAMERA_BUSY', '摄像头起得有点慢'));
      }, timeout || DEFAULT_TIMEOUT_MS);

      function cleanup() {
        clearTimeout(timer);
        if (video.removeEventListener) {
          video.removeEventListener('loadedmetadata', onMeta);
          video.removeEventListener('error', onErr);
        }
      }
      function onMeta() {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      }
      function onErr() {
        if (done) return;
        done = true;
        cleanup();
        reject(makeError('CAMERA_NOT_FOUND', '摄像头画面读不出来'));
      }
      if (video.addEventListener) {
        video.addEventListener('loadedmetadata', onMeta);
        video.addEventListener('error', onErr);
      }
    });
  }

  function attachEndListener(s) {
    var tracks = s && s.getVideoTracks ? s.getVideoTracks() : [];
    tracks.forEach(function (track) {
      if (!track || !track.addEventListener) return;
      track.addEventListener('ended', function () {
        ENDED_FLAG = true;
        if (typeof onEndCallback === 'function') {
          try { onEndCallback({ code: 'CAMERA_ENDED', title: '摄像头断开了', message: '摄像头被关掉了，重新打开一次吧。' }); } catch (e) { /* noop */ }
        }
      });
    });
  }

  /**
   * 打开摄像头。
   * @param {{video: HTMLVideoElement, facingMode?: 'user'|'environment', onEnd?: Function, timeoutMs?: number}} opts
   */
  function start(opts) {
    opts = opts || {};
    videoEl = opts.video || videoEl;
    var mode = opts.facingMode === 'environment' ? 'environment' : 'user';
    var timeoutMs = (typeof opts.timeoutMs === 'number' && opts.timeoutMs > 800) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    onEndCallback = opts.onEnd || null;

    if (isFileProtocol()) {
      return Promise.reject(makeError('FILE_PROTOCOL', 'file:// 下无法使用摄像头'));
    }
    if (!hasGum()) {
      return Promise.reject(makeError('CAMERA_UNSUPPORTED', '这个浏览器没有开放摄像头接口'));
    }
    if (!videoEl) {
      return Promise.reject(makeError('CAMERA_UNKNOWN', '缺少视频容器'));
    }
    if (starting) {
      return Promise.reject(makeError('CAMERA_BUSY', '正在打开摄像头，稍等一下'));
    }

    stop();
    starting = true;
    facing = mode;
    ENDED_FLAG = false;

    function attempt(cons) {
      return navigator.mediaDevices.getUserMedia(cons).catch(function (err) {
        // 只有「约束太苛刻」才降级重试，权限/占用问题直接抛出
        var n = err && err.name;
        if ((n === 'OverconstrainedError' || n === 'ConstraintNotSatisfiedError') && cons.video !== true) {
          return navigator.mediaDevices.getUserMedia({ audio: false, video: true });
        }
        throw err;
      });
    }

    var flow = attempt(constraintsFor(mode))
      .then(function (s) {
        stream = s;
        attachEndListener(s);
        try { videoEl.srcObject = s; } catch (e) { /* 老浏览器 */ }
        try { videoEl.classList.toggle('is-mirrored', facing === 'user'); } catch (e) { /* noop */ }
        videoEl.muted = true;
        videoEl.setAttribute('playsinline', '');
        var p = videoEl.play();
        if (p && typeof p.catch === 'function') p.catch(function () { /* 自动播放被拦也无所谓，画面还在 */ });
        return waitForMetadata(videoEl, timeoutMs);
      })
      .then(function () {
        starting = false;
        var track = stream && stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
        var settings = track && track.getSettings ? track.getSettings() : {};
        return {
          facingMode: facing,
          width: videoEl.videoWidth || 0,
          height: videoEl.videoHeight || 0,
          label: (track && track.label) || '',
          deviceId: settings.deviceId || ''
        };
      })
      .catch(function (err) {
        starting = false;
        stop();
        throw err;
      });

    /* 外层兜底：getUserMedia 在微信里可能永远不 resolve，超时也要给 UI 一个结果 */
    return withTimeout(flow, timeoutMs + 1200, 'CAMERA_TIMEOUT', '摄像头一直没响应').catch(function (err) {
      starting = false;
      stop();
      throw err;
    });
  }

  function stop() {
    if (stream) {
      try {
        stream.getTracks().forEach(function (t) { t.stop(); });
      } catch (e) { /* noop */ }
      stream = null;
    }
    if (videoEl) {
      try {
        videoEl.pause();
        videoEl.srcObject = null;
      } catch (e) { /* noop */ }
      try { videoEl.classList.remove('is-mirrored'); } catch (e) { /* noop */ }
    }
  }

  function isActive() {
    return !!stream && !ENDED_FLAG;
  }

  function currentFacing() {
    return facing;
  }

  /**
   * 拍一张：返回 { file, url, width, height }
   * 前置摄像头默认按预览的镜像方向存，跟用户看到的一致。
   */
  function capture(opts) {
    opts = opts || {};
    var v = videoEl;
    if (!v || !v.videoWidth) {
      return Promise.reject(makeError('CAMERA_BUSY', '摄像头还没准备好'));
    }
    var mirror = opts.mirror === undefined ? (facing === 'user') : !!opts.mirror;
    var maxEdge = opts.maxEdge || 1400;
    var w = v.videoWidth;
    var h = v.videoHeight;
    var scale = Math.min(1, maxEdge / Math.max(w, h));
    var cw = Math.max(2, Math.round(w * scale));
    var ch = Math.max(2, Math.round(h * scale));

    var canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    var ctx = canvas.getContext('2d');
    if (!ctx) return Promise.reject(makeError('CAMERA_UNKNOWN', '这台设备画不了图'));

    if (mirror) {
      ctx.translate(cw, 0);
      ctx.scale(-1, 1);
    }
    try {
      ctx.drawImage(v, 0, 0, cw, ch);
    } catch (e) {
      return Promise.reject(makeError('CAMERA_UNKNOWN', '抓取画面失败'));
    }

    var quality = opts.quality || 0.92;
    return new Promise(function (resolve, reject) {
      function finish(blob) {
        if (!blob) return reject(makeError('CAMERA_UNKNOWN', '拍照失败，再试一次'));
        var name = 'milkfrog-' + Date.now() + '.jpg';
        var file;
        try {
          file = new File([blob], name, { type: 'image/jpeg' });
        } catch (e) {
          blob.name = name;
          file = blob;
        }
        resolve({
          file: file,
          url: URL.createObjectURL(file),
          width: cw,
          height: ch
        });
      }

      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob(finish, 'image/jpeg', quality);
      } else {
        var dataUrl = canvas.toDataURL('image/jpeg', quality);
        fetch(dataUrl).then(function (r) { return r.blob(); }).then(finish).catch(function () {
          reject(makeError('CAMERA_UNKNOWN', '拍照失败，再试一次'));
        });
      }
    });
  }

  window.MilkFrogCamera = {
    version: '1.1.0',
    isSupported: isSupported,
    isSecure: isSecure,
    canLive: canLive,
    preflight: preflight,
    start: start,
    stop: stop,
    capture: capture,
    isActive: isActive,
    currentFacing: currentFacing,
    describe: describe
  };
})();
