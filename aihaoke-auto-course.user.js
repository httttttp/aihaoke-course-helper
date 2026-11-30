// ==UserScript==
// @name         知途好课 · 网课自动播放助手
// @namespace    aihaoke-course-helper
// @version      1.4.0
// @description  自动播放 / 倍速 / 静音 / 播完等平台打勾再切下一个 / 自动关弹窗 / 后台不暂停，右下角带控制面板
// @author       you
// @match        *://*.aihaoke.net/*
// @match        *://aihaoke.net/*
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/httttttp/aihaoke-course-helper/main/aihaoke-auto-course.user.js
// @downloadURL  https://raw.githubusercontent.com/httttttp/aihaoke-course-helper/main/aihaoke-auto-course.user.js
// @license      MIT
// ==/UserScript==

/*
 * ───────────────────────── 使用说明 ─────────────────────────
 * 1. 装好 Tampermonkey（油猴）→ 新建脚本 → 全选删除 → 粘贴本文件 → Ctrl+S 保存。
 * 2. 打开课程视频页，右下角会出现「网课助手」面板。
 * 3. 面板里可以调倍速、开关静音、开关「自动下一个」。配置存在浏览器本地，下次自动生效。
 * 4. 卡住了先看面板里的日志：它会告诉你「找到几个 video / 点了哪个按钮 / 为什么没切」。
 *
 * 注意：
 *  · 平台可能按「真实观看时长」算进度，倍速过高时进度条可能不动 —— 建议 2 倍以内。
 *  · 不要用拖动进度条的方式刷（后端有条数/时长校验，容易被判无效）。
 *  · 若视频在第三方域名的 iframe 里（跨域），把那个域名加到文件头 @match 里即可。
 * ──────────────────────────────────────────────────────────
 */

(function () {
  'use strict';

  /* ============================================================
   *  0. 配置
   * ============================================================ */
  var KEY = 'ah_auto_cfg_v1';
  var IS_TOP = (function () { try { return window.top === window.self; } catch (e) { return true; } })();

  var DEF = {
    enabled: true,        // 总开关
    rate: 2,              // 倍速
    mute: true,           // 静音
    autoNext: true,       // 播完自动切下一个任务
    autoNextDelay: 5,     // 播完后等几秒再切（留给平台上报进度）
    autoCloseQuiz: true,  // 自动关闭弹窗（随堂提问 / 公告等）
    autoQuizAnswer: false,// 自动作答（有风险，默认关）
    keepVisible: true,    // 切到后台也不让视频暂停
    blockBlur: false,     // 更激进：连 blur 事件也拦掉
    listFallback: true,   // 找不到「下一个任务」按钮时，点学习清单里的下一项
    waitRecord: true      // 播完后等平台在左侧打勾，勾没出来就不急着走
  };

  var C = (function () {
    var c;
    try { c = Object.assign({}, DEF, JSON.parse(localStorage.getItem(KEY) || '{}')); }
    catch (e) { c = Object.assign({}, DEF); }
    // 旧配置里的 1.5 秒太短，平台来不及把最后一次进度上报完
    if (!(Number(c.autoNextDelay) >= 4)) c.autoNextDelay = 5;
    return c;
  })();

  function saveCfg() {
    try { localStorage.setItem(KEY, JSON.stringify(C)); } catch (e) {}
  }

  /* ============================================================
   *  1. 日志 / 状态
   * ============================================================ */
  var logs = [];
  var statusText = '初始化…';

  function nowStr() {
    try {
      return new Date().toLocaleTimeString('zh-CN', { hour12: false });
    } catch (e) { return ''; }
  }

  function log(msg) {
    logs.push(nowStr() + ' ' + msg);
    if (logs.length > 100) logs.shift();
    try { console.log('%c[自动刷课]', 'color:#2563eb', msg); } catch (e) {}
    renderLogs();
  }

  function setStatus(s) {
    if (s === statusText) return;
    statusText = s;
    renderStatus();
    if (!IS_TOP) postTop({ __ah: 'status', text: s });
  }

  function postTop(msg) {
    if (IS_TOP) return;
    try { window.top.postMessage(msg, '*'); } catch (e) {}
  }

  /* ============================================================
   *  2. DOM 工具
   * ============================================================ */
  function txt(el) {
    if (!el) return '';
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function vis(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    try {
      var cs = el.ownerDocument.defaultView.getComputedStyle(el);
      if (!cs) return true;
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      if (parseFloat(cs.opacity || '1') === 0) return false;
    } catch (e) {}
    return true;
  }

  function clsOf(el) {
    var c = el.className;
    if (c && typeof c === 'object' && 'baseVal' in c) return c.baseVal || '';
    return typeof c === 'string' ? c : '';
  }

  function clickEl(el) {
    if (!el) return false;
    try { el.click(); return true; } catch (e) {}
    try {
      var r = el.getBoundingClientRect();
      var opt = {
        bubbles: true, cancelable: true, view: el.ownerDocument.defaultView,
        clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
      };
      el.dispatchEvent(new MouseEvent('mousedown', opt));
      el.dispatchEvent(new MouseEvent('mouseup', opt));
      el.dispatchEvent(new MouseEvent('click', opt));
      return true;
    } catch (e) { return false; }
  }

  // 收集可访问到的所有 document（含同源 iframe）
  function allDocs() {
    var out = [], seen = [];
    (function walk(win, depth) {
      if (!win || depth > 5) return;
      var doc;
      try { doc = win.document; } catch (e) { return; }
      if (!doc || seen.indexOf(doc) >= 0) return;
      seen.push(doc); out.push(doc);
      var frames;
      try { frames = doc.querySelectorAll('iframe,frame'); } catch (e) { return; }
      for (var i = 0; i < frames.length; i++) {
        try {
          if (frames[i].contentWindow && frames[i].contentDocument) {
            walk(frames[i].contentWindow, depth + 1);
          }
        } catch (e) {} // 跨域，忽略
      }
    })(window, 0);
    if (!out.length) out.push(document);
    return out;
  }

  /* ============================================================
   *  3. 视频查找
   * ============================================================ */
  function findVideos() {
    var list = [];
    var docs = allDocs();
    for (var i = 0; i < docs.length; i++) {
      var vs;
      try { vs = docs[i].querySelectorAll('video'); } catch (e) { continue; }
      for (var j = 0; j < vs.length; j++) {
        if (list.indexOf(vs[j]) < 0) list.push(vs[j]);
      }
    }
    // 兜底：shadow DOM 里的 video
    if (!list.length) {
      for (var k = 0; k < docs.length; k++) {
        try {
          var all = docs[k].querySelectorAll('*');
          for (var m = 0; m < all.length; m++) {
            var sr = all[m].shadowRoot;
            if (sr) {
              var inner = sr.querySelectorAll('video');
              for (var n = 0; n < inner.length; n++) if (list.indexOf(inner[n]) < 0) list.push(inner[n]);
            }
          }
        } catch (e) {}
      }
    }
    return list;
  }

  function pickVideo(vs) {
    if (!vs || !vs.length) return null;
    var best = null, bestScore = -Infinity;
    for (var i = 0; i < vs.length; i++) {
      var v = vs[i];
      var r;
      try { r = v.getBoundingClientRect(); } catch (e) { r = { width: 0, height: 0 }; }
      var score = r.width * r.height;
      if (!v.paused) score += 1e7;
      if (v.ended) score -= 5e6;
      if (isFinite(v.duration) && v.duration > 0) score += Math.min(v.duration, 3600) * 100;
      if (score > bestScore) { bestScore = score; best = v; }
    }
    return best || vs[0];
  }

  /* ============================================================
   *  4. 「下一个任务」按钮
   * ============================================================ */
  var NEXT_TEXTS = ['下一个任务', '下一任务', '下一节', '下一课时', '下一课', '下一章', '下一讲', '下一集', '继续学习', '下一题'];
  var NEXT_SELS = [
    '.next-task', '.nextTask', '.btn-next', '.next-btn', '.next',
    '[class*="nextTask"]', '[class*="next-task"]', '[class*="nextBtn"]'
  ];

  function clickableFrom(el) {
    var n = el;
    for (var i = 0; i < 5 && n; i++) {
      var tag = n.tagName;
      if (tag === 'BUTTON' || tag === 'A' || n.getAttribute('role') === 'button') return n;
      n = n.parentElement;
    }
    return el;
  }

  function findNextButton() {
    var docs = allDocs(), i, j;

    // ① 实测：这平台的「下一个任务」是 Element Plus 主按钮
    //    <button class="el-button el-button--primary"><span>下一个任务</span></button>
    for (i = 0; i < docs.length; i++) {
      var prims;
      try { prims = docs[i].querySelectorAll('button.el-button--primary'); } catch (e) { continue; }
      for (j = 0; j < prims.length; j++) {
        var b = prims[j];
        var bt = txt(b);
        if (bt && bt.length <= 8 && /^下一/.test(bt) && vis(b)) return b;
      }
    }

    // ② 任意按钮/链接里文字是「下一个任务」
    for (i = 0; i < docs.length; i++) {
      var btns;
      try { btns = docs[i].querySelectorAll('button,a,[role="button"]'); } catch (e) { continue; }
      for (j = 0; j < btns.length; j++) {
        var e2 = btns[j];
        var t2 = txt(e2);
        if (t2 && t2.length <= 8 && NEXT_TEXTS.indexOf(t2) >= 0 && vis(e2)) return e2;
      }
    }

    // ③ 已知类名
    for (i = 0; i < docs.length; i++) {
      for (j = 0; j < NEXT_SELS.length; j++) {
        var list;
        try { list = docs[i].querySelectorAll(NEXT_SELS[j]); } catch (e) { continue; }
        for (var k = 0; k < list.length; k++) {
          if (vis(list[k])) return list[k];
        }
      }
    }

    // ④ 按文字找（取最深的那个节点）
    for (i = 0; i < docs.length; i++) {
      var nodes;
      try { nodes = docs[i].querySelectorAll('span,div,li'); } catch (e) { continue; }
      for (j = 0; j < nodes.length; j++) {
        var el = nodes[j];
        if (el.childElementCount > 1) continue;
        var t = txt(el);
        if (!t || t.length > 8) continue;
        if (NEXT_TEXTS.indexOf(t) < 0) continue;
        if (!vis(el)) continue;
        if (el.getAttribute('disabled') !== null || /disabled/i.test(clsOf(el))) continue;
        return clickableFrom(el);
      }
    }
    return null;
  }

  // 兜底：学习清单里「当前项」的下一个兄弟节点
  function nextListItem() {
    var ACTIVE = /^(active|current|selected|playing|is-active|cur|on)$/i;
    var docs = allDocs();
    for (var i = 0; i < docs.length; i++) {
      var nodes;
      try {
        nodes = docs[i].querySelectorAll('li,[class*="item"],[class*="node"],[class*="chapter"],[class*="lesson"],[class*="task"]');
      } catch (e) { continue; }
      for (var j = 0; j < nodes.length; j++) {
        var el = nodes[j];
        var tokens = clsOf(el).split(/\s+/);
        var active = false;
        for (var t = 0; t < tokens.length; t++) if (ACTIVE.test(tokens[t])) { active = true; break; }
        if (!active) continue;
        if (!vis(el)) continue;
        if (txt(el).length < 2) continue;
        var sib = el.nextElementSibling;
        while (sib && !vis(sib)) sib = sib.nextElementSibling;
        if (sib && txt(sib).length > 1) return sib;
      }
    }
    return null;
  }

  /* ============================================================
   *  5. 切换下一个
   * ============================================================ */
  var advancing = false;
  var advanceRetry = 0;      // 硬闸拒绝后重试次数
  var advanceTimer = null;
  var recordRetry = 0;       // 「等平台打勾」重试次数
  var recordFailStreak = 0;  // 连续几次没等到勾（连败两次就不再多等了）
  var RECORD_POLL_MS = 3000;
  var RECORD_MAX_TRY = 6;    // 最多等 18 秒

  function curTaskId() {
    try { return (new URL(location.href)).searchParams.get('taskId') || ''; } catch (e) { return ''; }
  }

  /* 读左侧「我的学习清单」里当前这一节的状态
   *   已完成：li#task<ID> 里有 <use href="#hk-icon-success">（那个绿勾）
   *   未完成：有 <div role="progressbar" aria-valuenow="N">
   * 返回 null 表示当前页不是任务页 / 清单里没有这一行。
   */
  function taskRowState() {
    var id = curTaskId();
    if (!id) return null;
    var li = document.getElementById('task' + id);
    if (!li) return null;

    var done = false;
    var uses = li.querySelectorAll('use');
    for (var i = 0; i < uses.length; i++) {
      var h = uses[i].getAttribute('href') || uses[i].getAttribute('xlink:href') || '';
      if (h.indexOf('success') >= 0) { done = true; break; }
    }

    var pct = null;
    if (done) pct = 100;
    else {
      var pb = li.querySelector('[role="progressbar"]');
      if (pb && pb.getAttribute('aria-valuenow') !== null) pct = Number(pb.getAttribute('aria-valuenow'));
    }
    return { id: id, done: done, pct: pct, el: li };
  }

  /* ------------------------------------------------------------
   * 4.5 结束判定（防「分段播放」误跳）
   *  这套课件的视频是分段拼的（视频上方那排章节就是段）。
   *  第一段播完时播放器要换源接着播，但 ended 已经触发了。
   *  如果立刻切「下一个任务」，后面几段就被吃掉 —— 表现为「只播一点点就跳」。
   *  所以：ended 后等 4 秒再确认，期间出现下面任一情况就取消跳转：
   *    · 视频换源了 / 进度回到开头 / 又播起来了  → 正常分段，继续播
   *    · 视频元素被移除，但场上出现了新的可播视频 → 播放器自己换的段
   *    · 旁边有别的 video 正在播
   * ------------------------------------------------------------ */
  var pendingEnd = null;
  var lastAdvanceAt = 0;
  var restarted = false;   // 本任务是否已因「只看了一点点就结束」重播过
  var END_GUARD_MS = 4000;

  function checkEnded(v, reason) {
    if (Date.now() - lastAdvanceAt < 8000) return; // 刚切过，防连环跳
    if (pendingEnd) return;
    var t = v.currentTime || 0, d = v.duration;
    pendingEnd = {
      el: v, src: v.currentSrc || '', t: t, d: d,
      watched: watched, at: Date.now()
    };
    log('结束判定（' + reason + '）：' + fmt(t) + '/' + fmt(d) +
        '，本节已看 ' + fmt(watched) + '，' + (END_GUARD_MS / 1000) + ' 秒后确认');
    setStatus('⏳ 疑似播完，确认中…（分段播放会自动取消）');
    setTimeout(confirmEnd, END_GUARD_MS);
  }

  function confirmEnd() {
    var p = pendingEnd;
    pendingEnd = null;
    if (!p) return;
    var v = p.el;

    if (!v || !v.isConnected) {
      // 元素没了：可能是播放器自己拆掉换段，也可能真的结束了。再看 2.5 秒有没有新视频
      setTimeout(function () {
        var live = findVideos().filter(function (x) {
          return x !== v && !x.ended && x.readyState >= 2;
        });
        if (live.length) { log('取消跳转：原视频被移除，但出现了新视频（分段播放）'); return; }
        lastAdvanceAt = Date.now();
        log('确认结束：原视频已移除且无新视频，切换下一个');
        if (IS_TOP) advance('视频结束'); else postTop({ __ah: 'advance', reason: '视频结束' });
      }, 2500);
      return;
    }

    var sameSrc = true;
    try { sameSrc = (v.currentSrc || '') === p.src; } catch (e) {}
    if (!sameSrc) { log('取消跳转：视频换源了（分段播放，继续播）'); return; }
    if (!v.ended) { log('取消跳转：视频又播起来了（分段播放，继续播）'); return; }
    if (v.currentTime < p.t - 2) { log('取消跳转：进度回退（分段播放，继续播）'); return; }

    // 场上还有别的视频在播 → 不是本任务结束
    var others = findVideos().filter(function (x) {
      return x !== v && !x.ended && x.readyState >= 2 && !x.paused;
    });
    if (others.length) { log('取消跳转：还有别的视频在播'); return; }

    // 只看了很少就「播完」了：多半是平台把进度恢复到片尾（续播），
    // 这时候直接切走，平台会认为本节课没看完。先从头重播一次。
    if (isFinite(p.d) && p.d > 60 && p.watched < p.d * 0.5) {
      if (!restarted) {
        restarted = true;
        try { v.currentTime = 0; var pp = v.play(); if (pp && pp.catch) pp.catch(function () {}); } catch (e) {}
        log('⚠️ 只看了 ' + fmt(p.watched) + ' / ' + fmt(p.d) +
            ' 就结束了（疑似平台续播到片尾），已从头重播本任务');
        setStatus('🔁 只看了 ' + fmt(p.watched) + '，已从头重播');
        return;
      }
      log('⚠️ 重播后仍不足一半，直接切下一个');
    }

    lastAdvanceAt = Date.now();
    log('确认结束：本节共看 ' + fmt(p.watched) + ' / ' + fmt(p.d) + '，切换下一个');
    if (IS_TOP) advance('视频播放结束'); else postTop({ __ah: 'advance', reason: '视频播放结束' });
  }

  function advance(reason, force) {
    if (!C.enabled || !C.autoNext || advancing) return;

    /* ── 硬闸门 ──────────────────────────────────────────────
     * 不管上面哪个条件判错了，只要当前视频还没播完，就不许切走。
     * 切早了平台的进度上报会丢掉最后一截，表现为「这节没记上」。
     * 只有手动点「立即切换」才放行（force）。
     * ──────────────────────────────────────────────────────── */
    var v = (cur && cur.isConnected) ? cur : pickVideo(findVideos());
    if (v && !force) {
      var vd = v.duration, vt = v.currentTime || 0;
      var left = isFinite(vd) ? (vd - vt) : 0;
      if (!v.ended && left > 1.5) {
        if (advanceRetry < 20) {
          advanceRetry++;
          log('⛔ 拒绝切走：还剩 ' + fmt(left) + '（触发原因：' + reason + '），继续播');
          setStatus('⛔ 还剩 ' + fmt(left) + '，等播完再切');
          try {
            if (v.paused) { var pp = v.play(); if (pp && pp.catch) pp.catch(function () {}); }
          } catch (e) {}
          if (!advanceTimer) {
            advanceTimer = setTimeout(function () { advanceTimer = null; advance('等待播完'); }, 3000);
          }
          return;
        }
        log('⚠️ 等了 60 秒还没播完，强制切换（剩 ' + fmt(left) + '）');
      }
      log('跳转前核对：' + fmt(vt) + '/' + fmt(vd) + '，剩 ' + fmt(Math.max(0, left)) +
          '，本节已看 ' + fmt(watched));
    }
    advanceRetry = 0;

    /* ── 记录确认 ────────────────────────────────────────────
     * 平台给没给勾，是唯一可信的「这节记上了」证据。
     * 左侧每行 li#task<ID>：完成 → <use href="#hk-icon-success">，
     * 未完成 → <div role="progressbar" aria-valuenow="N">。
     * 没打勾就多等几轮，别稀里糊涂切走。
     * ──────────────────────────────────────────────────────── */
    if (!force && C.waitRecord) {
      var st = taskRowState();
      if (st && !st.done && st.pct !== null) {
        var maxTry = recordFailStreak >= 2 ? 1 : RECORD_MAX_TRY; // 连续没勾 → 这个页面不打勾，别再等
        if (recordRetry < maxTry) {
          recordRetry++;
          log('⏳ 平台还没打勾（' + (st.pct === null ? '无进度' : st.pct + '%') +
              '，第 ' + recordRetry + '/' + maxTry + ' 次），等 ' + (RECORD_POLL_MS / 1000) + ' 秒再看');
          setStatus('⏳ 等平台确认（当前 ' + (st.pct === null ? '—' : st.pct + '%') + '）');
          if (!advanceTimer) {
            advanceTimer = setTimeout(function () { advanceTimer = null; advance('等待平台打勾'); }, RECORD_POLL_MS);
          }
          return;
        }
        recordFailStreak++;
        log('⚠️ 等了 ' + (maxTry * RECORD_POLL_MS / 1000) + ' 秒平台仍没打勾（' +
            (st.pct === null ? '无进度' : st.pct + '%') + '），这节可能没记上');
        setStatus('⚠️ 平台未打勾，本节可能没记上');
      } else if (st && st.done) {
        recordFailStreak = 0;
        log('✅ 平台已打勾，本节记录成功');
      }
      recordRetry = 0;
    }

    lastAdvanceAt = Date.now();

    advancing = true;
    log('本节结束（' + reason + '），等 ' + C.autoNextDelay + ' 秒让平台记进度再切换');
    setStatus('✅ 本节已完成，' + C.autoNextDelay + ' 秒后切换…');

    setTimeout(function () {
      var btn = findNextButton();
      if (btn) {
        log('点击「' + (txt(btn).slice(0, 10) || clsOf(btn) || 'button') + '」');
        clickEl(btn);
        setTimeout(function () { advancing = false; }, 6000);
        return;
      }
      if (C.listFallback) {
        var item = nextListItem();
        if (item) {
          log('未找到按钮，尝试点学习清单下一项：' + txt(item).slice(0, 24));
          clickEl(item);
          setTimeout(function () { advancing = false; }, 6000);
          return;
        }
      }
      log('⚠️ 没找到「下一个任务」按钮 / 清单下一项');
      setStatus('⚠️ 找不到下一个任务，请手动切换，或点面板「立即切换」');
      advancing = false;
    }, Math.max(0, (C.autoNextDelay || 0) * 1000));
  }

  /* ============================================================
   *  6. 弹窗处理
   * ============================================================ */
  var QUIZ_RE = /(随堂|课堂提问|弹题|答题|单选题|多选题|判断题|请选择|小测|测试题|继续学习才能|请完成)/;
  var seenDialog = [];
  function isSeen(el) { return seenDialog.indexOf(el) >= 0; }
  function markSeen(el) { seenDialog.push(el); if (seenDialog.length > 200) seenDialog.shift(); }

  function tryAnswer(box) {
    try {
      var opts = box.querySelectorAll('input[type="radio"],input[type="checkbox"],[class*="option"],[class*="choice"],li');
      var picked = 0;
      for (var i = 0; i < opts.length && picked < 1; i++) {
        if (!vis(opts[i])) continue;
        if (txt(opts[i]).length > 60) continue;
        clickEl(opts[i]); picked++;
        log('自动选了第一个选项');
      }
      var btns = box.querySelectorAll('button,[class*="btn"]');
      for (var j = 0; j < btns.length; j++) {
        if (/^(确定|提交|确认|继续|继续学习|下一题)$/.test(txt(btns[j]))) {
          clickEl(btns[j]); log('点击「' + txt(btns[j]) + '」'); break;
        }
      }
    } catch (e) {}
  }

  function handleOverlays() {
    if (!C.autoCloseQuiz) return;
    var docs = allDocs();
    for (var i = 0; i < docs.length; i++) {
      var list;
      try {
        list = docs[i].querySelectorAll('[class*="dialog"],[class*="modal"],[class*="popup"],[class*="layer"],[class*="mask"]');
      } catch (e) { continue; }
      for (var j = 0; j < list.length; j++) {
        var el = list[j];
        if (isSeen(el)) continue;
        if (!vis(el)) continue;
        var r;
        try { r = el.getBoundingClientRect(); } catch (e) { continue; }
        if (r.width < 200 || r.height < 90) continue;          // 太小的气泡提示忽略
        if (r.width * r.height > 0.9 * window.innerWidth * window.innerHeight) continue; // 全屏遮罩无文字，跳过
        var t = (el.textContent || '').replace(/\s+/g, ' ');
        if (!QUIZ_RE.test(t)) continue;
        if (/这里不懂|问学伴|视频大纲/.test(t) && t.length < 40) continue;

        markSeen(el);
        log('检测到弹窗：' + t.slice(0, 40));
        if (C.autoQuizAnswer) tryAnswer(el);

        var closer = el.querySelector('[class*="close"],[aria-label*="关闭"],.el-icon-close,.van-icon-cross');
        if (closer && vis(closer)) { clickEl(closer); log('已点弹窗关闭'); continue; }

        var btns = el.querySelectorAll('button,[class*="btn"]');
        for (var k = 0; k < btns.length; k++) {
          if (/^(关闭|取消|跳过|稍后|我知道了|知道了|继续观看|继续播放)$/.test(txt(btns[k]))) {
            clickEl(btns[k]); log('点击「' + txt(btns[k]) + '」');
            break;
          }
        }
      }
    }
  }

  /* ============================================================
   *  7. 后台保持播放
   * ============================================================ */
  var patched = [];

  function applyKeepVisible() {
    if (!C.keepVisible) return;
    var docs = allDocs();
    for (var i = 0; i < docs.length; i++) {
      var d = docs[i];
      if (patched.indexOf(d) >= 0) continue;
      patched.push(d);
      try {
        Object.defineProperty(d, 'hidden', { configurable: true, get: function () { return false; } });
        Object.defineProperty(d, 'visibilityState', { configurable: true, get: function () { return 'visible'; } });
        Object.defineProperty(d, 'webkitHidden', { configurable: true, get: function () { return false; } });
        var w = d.defaultView;
        if (!w) continue;
        var stop = function (e) { try { e.stopImmediatePropagation(); } catch (err) {} };
        ['visibilitychange', 'webkitvisibilitychange'].forEach(function (t) {
          try { w.addEventListener(t, stop, true); } catch (e) {}
          try { d.addEventListener(t, stop, true); } catch (e) {}
        });
        if (C.blockBlur) {
          try { w.addEventListener('blur', stop, true); } catch (e) {}
        }
      } catch (e) {}
    }
  }

  /* ============================================================
   *  8. 主循环
   * ============================================================ */
  var cur = null;
  var handledKey = '';
  var lastSrc = '';
  var prevT = 0;      // 上一秒的播放进度，用来累计「本节实际看了多久」
  var watched = 0;

  function srcKey(v) {
    return (v.currentSrc || v.src || '') + '|' + (isFinite(v.duration) ? Math.round(v.duration) : 0);
  }

  function fmt(n) {
    if (!isFinite(n) || n < 0) return '--:--';
    n = Math.floor(n);
    var m = Math.floor(n / 60), s = n % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function attach(v) {
    if (v.__ahAttached) return;
    v.__ahAttached = true;
    v.addEventListener('ended', function () {
      if (!C.enabled) return;

      // ended 提前触发：播放器报结束，但离真正片尾还差好几秒。
      // 直接跳会导致最后那截没算进学时 —— 回退 1 秒接着播。
      var d = v.duration, t = v.currentTime || 0;
      if (isFinite(d) && (d - t) > 3 && !v.__ahPatchedEnd) {
        v.__ahPatchedEnd = true;
        try {
          v.currentTime = Math.max(0, t - 1);
          var pp = v.play();
          if (pp && pp.catch) pp.catch(function () {});
        } catch (e) {}
        log('⚠️ 播放器在 ' + fmt(t) + '/' + fmt(d) + ' 就报结束，已回退 1 秒接着播');
        return;
      }

      if (handledKey === srcKey(v)) return;
      handledKey = srcKey(v);
      checkEnded(v, 'ended 事件');
    }, true);
    log('已挂载视频，时长 ' + fmt(v.duration));
  }

  function tick() {
    applyKeepVisible();
    handleOverlays();

    if (!C.enabled) { setStatus('⏸ 已暂停（总开关关闭）'); return; }

    var vs = findVideos();
    if (!vs.length) { setStatus('本页未找到 <video>'); return; }

    var v = pickVideo(vs);
    if (v !== cur) {
      cur = v;
      handledKey = '';
      watched = 0;
      prevT = 0;
      pendingEnd = null;
      restarted = false;
      advanceRetry = 0;
      recordRetry = 0;
      if (advanceTimer) { clearTimeout(advanceTimer); advanceTimer = null; }
      attach(v);
      // 平台会记住上次看到哪，一进来就在半中间
      if ((v.currentTime || 0) > 30) log('从 ' + fmt(v.currentTime) + ' 续播（平台记住的进度）');
    }

    var key = srcKey(v);
    if (key !== lastSrc) {
      lastSrc = key;
      handledKey = '';
      log('切换到新视频：' + fmt(v.duration));
    }

    // 静音 / 倍速
    try {
      if (C.mute && !v.muted) v.muted = true;
      if (Number(v.playbackRate) !== Number(C.rate)) {
        v.playbackRate = C.rate;
        v.defaultPlaybackRate = C.rate;
      }
    } catch (e) {}

    // 播放状态
    var t = v.currentTime || 0;
    var d = v.duration;

    // 累计本节实际播放了多少（换段/回退不算；步长上限跟着倍速走，2x 也要算得进）
    if (!v.paused) {
      var dt = t - prevT;
      var maxStep = Math.max(3, (Number(C.rate) || 1) * 2.5);
      if (dt > 0 && dt < maxStep) watched += dt;
    }
    prevT = t;

    if (v.paused && !v.ended) {
      if (v.readyState >= 2) {
        var p = v.play();
        if (p && p.catch) p.catch(function () {});
      }
    }

    var rs = taskRowState();
    setStatus(
      (v.paused ? '⏸ 暂停中' : '▶ 播放中') +
      '  ' + fmt(t) + ' / ' + fmt(d) +
      '  ·  ' + C.rate + 'x' +
      ' · 已看 ' + fmt(watched) +
      (v.muted ? ' · 静音' : '') +
      (rs ? '  ·  ' + (rs.done ? '本页已记录 ✅' : '记录 ' + (rs.pct === null ? '—' : rs.pct + '%')) : '') +
      (advancing ? ' · 切换中' : '')
    );

    // 没触发 ended 的兜底：真的贴到片尾了才算（0.6 秒内，之前 1.2 秒太松）
    if (!advancing && isFinite(d) && d > 5 && t > 3 && (d - t) < 0.6) {
      if (handledKey !== key) {
        handledKey = key;
        checkEnded(v, '贴到片尾');
      }
    }
  }

  /* ============================================================
   *  9. 面板
   * ============================================================ */
  var panelEl = null;

  var CSS = [
    '#ah-panel{position:fixed;right:16px;bottom:16px;z-index:2147483000;width:268px;',
    'font:12px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328;',
    'background:#fff;border:1px solid #d0d7de;border-radius:10px;',
    'box-shadow:0 8px 28px rgba(0,0,0,.18);overflow:hidden}',
    '#ah-panel *{box-sizing:border-box}',
    '#ah-panel .ah-hd{display:flex;align-items:center;gap:6px;padding:8px 10px;',
    'background:#f6f8fa;border-bottom:1px solid #e5e7eb;cursor:move;font-weight:600}',
    '#ah-panel .ah-hd .ah-dot{width:8px;height:8px;border-radius:50%;background:#22c55e;flex:none}',
    '#ah-panel .ah-hd .ah-dot.off{background:#9ca3af}',
    '#ah-panel .ah-min{margin-left:auto;cursor:pointer;padding:0 4px;color:#6b7280;font-weight:400}',
    '#ah-panel.collapsed .ah-bd{display:none}',
    '#ah-panel .ah-bd{padding:8px 10px}',
    '#ah-panel .ah-row{display:flex;align-items:center;justify-content:space-between;margin:5px 0;gap:8px}',
    '#ah-panel .ah-hint{font-size:11px;color:#9ca3af;text-align:right;margin:-2px 0 4px}',
    '#ah-panel select{font-size:12px;padding:1px 4px;border:1px solid #d0d7de;border-radius:4px;background:#fff;color:#1f2328}',
    '#ah-panel input[type=checkbox]{margin:0;accent-color:#2563eb}',
    '#ah-panel .ah-st{margin:6px 0 4px;padding:6px;background:#f6f8fa;border-radius:6px;',
    'color:#374151;word-break:break-all;min-height:34px;font-variant-numeric:tabular-nums}',
    '#ah-panel .ah-logs{max-height:92px;overflow:auto;font-family:ui-monospace,Consolas,monospace;',
    'font-size:11px;line-height:1.5;color:#6b7280;border-top:1px dashed #e5e7eb;margin-top:6px;padding-top:4px}',
    '#ah-panel .ah-btns{display:flex;gap:6px;margin-top:8px}',
    '#ah-panel button{flex:1;font-size:12px;padding:4px 6px;border:1px solid #d0d7de;',
    'border-radius:6px;background:#f6f8fa;color:#1f2328;cursor:pointer}',
    '#ah-panel button:hover{background:#eef1f4}'
  ].join('');

  function buildPanel() {
    if (!IS_TOP) return;
    if (document.getElementById('ah-panel')) { panelEl = document.getElementById('ah-panel'); return; }
    if (!document.body) return;

    var s = document.createElement('style');
    s.textContent = CSS;
    document.head ? document.head.appendChild(s) : document.documentElement.appendChild(s);

    var el = document.createElement('div');
    el.id = 'ah-panel';
    el.innerHTML = [
      '<div class="ah-hd"><span class="ah-dot"></span><span>网课助手</span><span class="ah-min">—</span></div>',
      '<div class="ah-bd">',
      '  <div class="ah-row"><span>自动播放</span><label><input type="checkbox" data-k="enabled"></label></div>',
      '  <div class="ah-row"><span>倍速</span>',
      '    <select data-k="rate">',
      '      <option value="1">1x</option><option value="1.25">1.25x</option>',
      '      <option value="1.5">1.5x</option><option value="2">2x</option>',
      '      <option value="2.5">2.5x</option><option value="3">3x</option>',
      '      <option value="4">4x</option><option value="8">8x</option>',
      '    </select>',
      '  </div>',
      '  <div class="ah-hint" id="ah-ratehint">超过 2x 平台通常不计进度</div>',
      '  <div class="ah-row"><span>静音</span><label><input type="checkbox" data-k="mute"></label></div>',
      '  <div class="ah-row"><span>播完自动下一个</span><label><input type="checkbox" data-k="autoNext"></label></div>',
      '  <div class="ah-row"><span>自动关弹窗</span><label><input type="checkbox" data-k="autoCloseQuiz"></label></div>',
      '  <div class="ah-row"><span>后台不暂停</span><label><input type="checkbox" data-k="keepVisible"></label></div>',
      '  <div class="ah-st" id="ah-st">初始化…</div>',
      '  <div class="ah-logs" id="ah-logs"></div>',
      '  <div class="ah-btns">',
      '    <button id="ah-next">立即切换</button>',
      '    <button id="ah-dbg">调试</button>',
      '  </div>',
      '</div>'
    ].join('');

    document.body.appendChild(el);
    panelEl = el;

    // 绑定开关
    var inputs = el.querySelectorAll('[data-k]');
    for (var i = 0; i < inputs.length; i++) {
      var inp = inputs[i];
      var k = inp.getAttribute('data-k');
      if (inp.type === 'checkbox') inp.checked = !!C[k];
      else inp.value = String(C[k]);
      inp.addEventListener('change', function () {
        var key = this.getAttribute('data-k');
        if (this.type === 'checkbox') C[key] = this.checked;
        else C[key] = parseFloat(this.value) || 1;
        saveCfg();
        log('设置 ' + key + ' = ' + C[key]);
        renderStatus();
        if (key === 'keepVisible' && !C.keepVisible) patched = [];
      });
    }

    // 折叠
    el.querySelector('.ah-min').addEventListener('click', function () {
      el.classList.toggle('collapsed');
    });

    // 拖动
    (function drag() {
      var hd = el.querySelector('.ah-hd');
      var dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
      hd.addEventListener('mousedown', function (e) {
        if (e.target.classList.contains('ah-min')) return;
        dragging = true;
        var r = el.getBoundingClientRect();
        sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
        el.style.left = ox + 'px';
        el.style.top = oy + 'px';
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        e.preventDefault();
      });
      document.addEventListener('mousemove', function (e) {
        if (!dragging) return;
        el.style.left = Math.max(0, ox + e.clientX - sx) + 'px';
        el.style.top = Math.max(0, oy + e.clientY - sy) + 'px';
      });
      document.addEventListener('mouseup', function () { dragging = false; });
    })();

    // 手动切换
    el.querySelector('#ah-next').addEventListener('click', function () {
      advancing = false;
      if (cur) handledKey = srcKey(cur);
      advance('手动点击', true);
    });

    // 调试
    el.querySelector('#ah-dbg').addEventListener('click', function () {
      var vs = findVideos();
      log('—— 调试 ——');
      log('video 数量：' + vs.length + '，可访问 document：' + allDocs().length);
      vs.forEach(function (v, i) {
        log('#' + i + ' ' + fmt(v.currentTime) + '/' + fmt(v.duration) +
            ' paused=' + v.paused + ' rate=' + v.playbackRate + ' muted=' + v.muted);
      });
      var b = findNextButton();
      log('下一个按钮：' + (b ? '「' + txt(b).slice(0, 12) + '」（' + (clsOf(b) || b.tagName) + '）' : '未找到'));
      var li = nextListItem();
      log('清单下一项：' + (li ? txt(li).slice(0, 20) : '未找到'));
    });

    renderStatus();
    renderLogs();
    syncDot();
  }

  function syncDot() {
    if (!panelEl) return;
    var dot = panelEl.querySelector('.ah-dot');
    if (dot) dot.classList.toggle('off', !C.enabled);
  }

  function renderStatus() {
    if (!panelEl) return;
    var el = panelEl.querySelector('#ah-st');
    if (el) el.textContent = statusText;
    var hint = panelEl.querySelector('#ah-ratehint');
    if (hint) hint.style.display = (Number(C.rate) > 2) ? 'block' : 'none';
    syncDot();
  }

  function renderLogs() {
    if (!panelEl) return;
    var el = panelEl.querySelector('#ah-logs');
    if (!el) return;
    el.innerHTML = '';
    for (var i = Math.max(0, logs.length - 30); i < logs.length; i++) {
      var d = document.createElement('div');
      d.textContent = logs[i];
      el.appendChild(d);
    }
    el.scrollTop = el.scrollHeight;
  }

  /* ============================================================
   * 10. 跨帧消息
   * ============================================================ */
  if (IS_TOP) {
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (!d || typeof d !== 'object' || !d.__ah) return;
      if (d.__ah === 'advance') advance(d.reason || '子页面通知');
      else if (d.__ah === 'status') { statusText = d.text; renderStatus(); }
      else if (d.__ah === 'log') log(d.msg);
      else if (d.__ah === 'cfg?') {
        try { e.source.postMessage({ __ah: 'cfg', cfg: C }, '*'); } catch (err) {}
      }
    });
  } else {
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (d && typeof d === 'object' && d.__ah === 'cfg') {
        C = Object.assign(C, d.cfg || {});
      }
    });
    setTimeout(function () { postTop({ __ah: 'cfg?' }); }, 300);
  }

  /* ============================================================
   * 11. 启动
   * ============================================================ */
  function boot() {
    if (IS_TOP) buildPanel();
    log('脚本已注入' + (IS_TOP ? '（主页面）' : '（子框架）'));

    // 监听 SPA 路由变化
    try {
      var rawPush = history.pushState, rawRep = history.replaceState;

      // 页面自己跳了任务（不是脚本点的）→ 记一笔，方便定位「谁在跳」
      function onRouteMaybeChanged(before, after) {
        setTimeout(function () {
          handledKey = ''; lastSrc = '';
          if (before !== after && Date.now() - lastAdvanceAt > 6000) {
            log('⚠️ 页面自己换了任务（不是脚本点的）');
          }
        }, 300);
      }

      history.pushState = function () {
        var before = location.href;
        var r = rawPush.apply(this, arguments);
        onRouteMaybeChanged(before, location.href);
        return r;
      };
      history.replaceState = function () {
        var before = location.href;
        var r = rawRep.apply(this, arguments);
        onRouteMaybeChanged(before, location.href);
        return r;
      };
      window.addEventListener('popstate', function () {
        handledKey = ''; lastSrc = '';
        if (Date.now() - lastAdvanceAt > 6000) log('⚠️ 页面自己换了任务（浏览器前进/后退）');
      });
    } catch (e) {}

    setInterval(tick, 1000);

    // 面板被 Vue 重渲染干掉时补回来
    if (IS_TOP) {
      setInterval(function () {
        if (!document.getElementById('ah-panel')) { panelEl = null; buildPanel(); }
      }, 3000);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
