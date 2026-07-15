// ==UserScript==
// @name         雨课堂课件/试卷批量下载
// @name:zh-CN   雨课堂课件/试卷批量下载
// @namespace    https://www.yuketang.cn/
// @version      0.5.2
// @description  在雨课堂 studentLog / student-lesson-report / studentCards / 试卷结果页增加批量下载窗口；批量导出课件 PDF 和试卷 Markdown/HTML/JSON，支持试卷答案/得分字段设置，并在导出内容中过滤“不懂”。
// @author       维他入我心
// @match        https://www.yuketang.cn/*
// @match        https://*.yuketang.cn/*
// @match        https://examination.xuetangx.com/result/*
// @match        https://examination.xuetangx.com/*/result/*
// @match        https://*.xuetangx.com/result/*
// @connect      www.yuketang.cn
// @connect      *.yuketang.cn
// @connect      qn-sfe.yuketang.cn
// @connect      ykt-fe.yuketang.cn
// @connect      *.rainclassroom.com
// @connect      examination.xuetangx.com
// @connect      *.xuetangx.com
// @connect      *
// @require      https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_openInTab
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

  const PAGE_WINDOW = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const IS_TOP = (() => {
    try { return window.top === window.self; } catch (_) { return true; }
  })();

  const PANEL_ID = 'ykt-courseware-batch-panel';
  const STYLE_ID = 'ykt-courseware-batch-style';
  const SETTINGS_KEY = 'ykt-courseware-batch-settings-v2';
  const PAPER_QUEUE_KEY = 'ykt-paper-export-queue-v1';
  const COURSEWARE_QUEUE_KEY = 'ykt-courseware-export-queue-v1';
  const MAX_CAPTURED_RESPONSES = 160;
  const MAX_CAPTURED_TEXT = 6 * 1024 * 1024;
  const MAX_WALK_NODES = 6000;
  const STUDENT_LOG_PAGE_SIZE = 20; // 雨课堂前端也是 20；保持一致更稳。

  const API = {
    studentLog: '/v2/api/web/logs/learn',
    lessonInfo: '/api/v3/classroom-report/student/lesson-info',
    lessonBasic: '/api/v3/classroom-report/lesson/basic-info',
    overview: '/api/v3/classroom-report/student/detail',
    review: '/api/v3/classroom-report/student/review',
    stuPpt: '/api/v3/classroom-report/student/ppt',
    teacherPpt: '/api/v3/classroom-report/ppt',
    v3Presentation: '/api/v3/lesson-summary/student/presentation'
  };

  const DEFAULT_SETTINGS = {
    visibleOnly: true,
    saveIndex: true,
    paperFormat: 'md',
    includeCorrectAnswer: true,
    includeUserAnswer: true,
    includeScore: true,
    pdfQuality: 0.9,
    delayMs: 350,
    autoScan: true,
    minimized: false
  };

  const capturedResponses = [];
  const state = {
    lessons: new Map(),
    papers: new Map(),
    manifest: [],
    paperManifest: [],
    errors: [],
    busy: false,
    lastScanAt: 0
  };

  const settings = loadSettings();
  let activeCourseCacheKey = getCourseCacheKey();

  patchNetworkCapture();
  installCourseSwitchWatcher();
  // 不改动雨课堂原页面按钮；仅在导出试卷内容时过滤“不懂”等交互文本。

  if (IS_TOP) {
    onReady(() => {
      installPanel();
      setTimeout(() => processPaperQueueIfNeeded().catch(console.warn), 1200);
      setTimeout(() => processCoursewareQueueIfNeeded().catch(console.warn), 1400);
      setTimeout(() => checkCourseSwitch('ready'), 300);
      if (settings.autoScan) {
        setTimeout(() => scanLessons({ fetchLog: isStudentLogPage() }).catch(console.warn), 1200);
        setTimeout(() => scanLessons({ fetchLog: isStudentLogPage() }).catch(console.warn), 4500);
      }
    });
  }

  function loadSettings() {
    let stored = null;
    try {
      if (typeof GM_getValue === 'function') stored = GM_getValue(SETTINGS_KEY, null);
    } catch (_) {
      stored = null;
    }
    if (!stored) {
      try { stored = localStorage.getItem(SETTINGS_KEY); } catch (_) { stored = null; }
    }
    if (typeof stored === 'string') {
      try { stored = JSON.parse(stored); } catch (_) { stored = null; }
    }
    return Object.assign({}, DEFAULT_SETTINGS, stored || {});
  }

  function saveSettings() {
    const payload = JSON.stringify(settings);
    try {
      if (typeof GM_setValue === 'function') GM_setValue(SETTINGS_KEY, payload);
    } catch (_) {
      // ignore
    }
    try { localStorage.setItem(SETTINGS_KEY, payload); } catch (_) { /* ignore */ }
  }

  function getStoredJson(key, fallback = null) {
    let raw = null;
    try {
      if (typeof GM_getValue === 'function') raw = GM_getValue(key, null);
    } catch (_) {
      raw = null;
    }
    if (!raw) {
      try { raw = localStorage.getItem(key); } catch (_) { raw = null; }
    }
    if (!raw) return fallback;
    if (typeof raw !== 'string') return raw;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
  }

  function setStoredJson(key, value) {
    const payload = JSON.stringify(value);
    try {
      if (typeof GM_setValue === 'function') GM_setValue(key, payload);
    } catch (_) {
      // ignore
    }
    try { localStorage.setItem(key, payload); } catch (_) { /* ignore */ }
  }

  function removeStoredJson(key) {
    try {
      if (typeof GM_deleteValue === 'function') GM_deleteValue(key);
      else if (typeof GM_setValue === 'function') GM_setValue(key, null);
    } catch (_) {
      // ignore
    }
    try { localStorage.removeItem(key); } catch (_) { /* ignore */ }
  }

  function onReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  function patchNetworkCapture() {
    patchFetchCapture();
    patchXhrCapture();
  }

  function patchFetchCapture() {
    const nativeFetch = PAGE_WINDOW.fetch;
    if (typeof nativeFetch !== 'function' || nativeFetch.__yktCoursewarePatched) return;

    const patched = function patchedFetch(input, init) {
      const url = getRequestUrl(input);
      return nativeFetch.apply(this, arguments).then((response) => {
        tryCaptureResponse(url, response);
        return response;
      });
    };
    patched.__yktCoursewarePatched = true;
    try { PAGE_WINDOW.fetch = patched; } catch (_) { /* ignore */ }
  }

  function tryCaptureResponse(url, response) {
    if (!url || !shouldCaptureUrl(url) || !response || typeof response.clone !== 'function') return;
    const clone = response.clone();
    const contentType = String(clone.headers && clone.headers.get && clone.headers.get('content-type') || '');
    if (contentType && !/json|text|javascript/i.test(contentType) && !shouldCaptureUrl(url)) return;
    clone.text().then((text) => {
      if (text && text.length <= MAX_CAPTURED_TEXT) captureTextResponse(url, text);
    }).catch(() => {});
  }

  function patchXhrCapture() {
    const XHR = PAGE_WINDOW.XMLHttpRequest;
    if (!XHR || !XHR.prototype || XHR.prototype.__yktCoursewarePatched) return;

    const nativeOpen = XHR.prototype.open;
    const nativeSend = XHR.prototype.send;
    XHR.prototype.open = function open(method, url) {
      this.__yktCoursewareUrl = absoluteUrl(url, location.href);
      this.__yktCoursewareMethod = method;
      return nativeOpen.apply(this, arguments);
    };
    XHR.prototype.send = function send() {
      try {
        this.addEventListener('loadend', function onLoadEnd() {
          const url = this.__yktCoursewareUrl;
          if (!url || !shouldCaptureUrl(url)) return;
          const text = typeof this.responseText === 'string' ? this.responseText : '';
          if (text && text.length <= MAX_CAPTURED_TEXT) captureTextResponse(url, text);
        });
      } catch (_) {
        // ignore
      }
      return nativeSend.apply(this, arguments);
    };
    XHR.prototype.__yktCoursewarePatched = true;
  }

  function getRequestUrl(input) {
    try {
      if (typeof input === 'string') return absoluteUrl(input, location.href);
      if (input && input.url) return absoluteUrl(input.url, location.href);
    } catch (_) {
      // ignore
    }
    return '';
  }

  function shouldCaptureUrl(url) {
    return /(?:classroom-report|logs\/learn|studentLog|student-lesson-report|studentCards|lesson\/student|presentation|ppt|courseware|quiz|exam|paper|result|homework|exercise)/i.test(String(url || ''));
  }

  function installCourseSwitchWatcher() {
    const schedule = (reason) => setTimeout(() => checkCourseSwitch(reason), 80);
    ['pushState', 'replaceState'].forEach((name) => {
      const native = history && history[name];
      if (typeof native !== 'function' || native.__yktCoursewarePatched) return;
      const patched = function patchedHistoryState() {
        const ret = native.apply(this, arguments);
        schedule(name);
        return ret;
      };
      patched.__yktCoursewarePatched = true;
      try { history[name] = patched; } catch (_) { /* ignore */ }
    });
    window.addEventListener('popstate', () => schedule('popstate'));
    window.addEventListener('hashchange', () => schedule('hashchange'));
    setInterval(() => checkCourseSwitch('timer'), 2500);
  }

  function getCourseCacheKey() {
    const currentLesson = parseLessonFromCurrentUrl();
    const currentPaper = parsePaperFromCurrentUrl();
    const pathMatch = location.pathname.match(/\/studentLog\/(\d+)/);
    const common = getCommonParams();
    const classroomId = stringId(
      (currentLesson && currentLesson.classroomId)
      || (currentPaper && currentPaper.classroomId)
      || (pathMatch && pathMatch[1])
      || common.classroom_id
      || common.classroomId
      || ''
    );
    if (classroomId) return `classroom:${classroomId}`;
    const cid = stringId(common.cid || common.course_id || common.courseId || '');
    if (cid) return `course:${cid}`;
    return '';
  }

  function checkCourseSwitch(reason = '') {
    maybeClearCacheForCourseKey(getCourseCacheKey(), reason);
  }

  function maybeClearCacheForCourseKey(nextKey, reason = '') {
    if (!nextKey) return;
    if (!activeCourseCacheKey) {
      activeCourseCacheKey = nextKey;
      return;
    }
    if (nextKey === activeCourseCacheKey) return;
    const previousKey = activeCourseCacheKey;
    activeCourseCacheKey = nextKey;
    clearRuntimeCacheForCourseSwitch(previousKey, nextKey, reason);
  }

  function clearRuntimeCacheForCourseSwitch(previousKey, nextKey, reason = '') {
    capturedResponses.length = 0;
    state.lessons.clear();
    state.papers.clear();
    state.manifest = [];
    state.paperManifest = [];
    state.errors = [];
    state.lastScanAt = 0;
    removeStoredJson(PAPER_QUEUE_KEY);
    removeStoredJson(COURSEWARE_QUEUE_KEY);
    scanDomLessons();
    scanDomPapers();
    mergeLesson(parseLessonFromCurrentUrl(), 'current-url');
    mergePaper(parsePaperFromCurrentUrl() || extractCurrentPaperStub(), 'current-url');
    updateStats();
    setStatus(`已切换课程，已清除旧缓存。\n${previousKey} → ${nextKey}${reason ? ` (${reason})` : ''}`, 'ok');
  }

  function captureTextResponse(url, text) {
    const trimmed = text.trim();
    if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return;
    let data;
    try { data = JSON.parse(trimmed); } catch (_) { return; }

    capturedResponses.push({ url, data, time: Date.now() });
    while (capturedResponses.length > MAX_CAPTURED_RESPONSES) capturedResponses.shift();
    harvestLessonsFromAny(data, url);
    harvestPapersFromAny(data, url);
    updateStats();
  }

  function installPanel() {
    if (document.getElementById(PANEL_ID)) return;
    installStyles();

    const panel = document.createElement('section');
    panel.id = PANEL_ID;
    panel.className = settings.minimized ? 'ykt-minimized' : '';
    panel.innerHTML = `
      <header class="ykt-panel-header">
        <strong>雨课堂批量导出</strong>
        <button type="button" class="ykt-icon-btn" data-action="toggle">${settings.minimized ? '+' : '−'}</button>
      </header>
      <div class="ykt-panel-body">
        <div class="ykt-stats" data-role="stats">准备扫描…</div>
        <div class="ykt-actions ykt-actions-single">
          <button type="button" data-action="scan">
            <span class="ykt-btn-title">刷新可保存列表</span>
            <small>重新扫描当前页、接口缓存和 studentLog</small>
          </button>
        </div>
        <div class="ykt-section-title">课件 PDF</div>
        <div class="ykt-actions">
          <button type="button" data-action="download-current">
            <span class="ykt-btn-title">保存当前课件页</span>
            <small>适用于已进入 studentCards / 课堂报告页</small>
          </button>
          <button type="button" data-action="download-dialog">
            <span class="ykt-btn-title">保存已打开的课件预览</span>
            <small>先在页面点开课件弹窗，看到幻灯片后再点</small>
          </button>
          <button type="button" data-action="download-all" class="primary">
            <span class="ykt-btn-title">选择并批量保存课件</span>
            <small>从当前课程列表中勾选要导出的课件</small>
          </button>
        </div>
        <div class="ykt-section-title">试卷导出</div>
        <div class="ykt-actions">
          <button type="button" data-action="download-current-paper">
            <span class="ykt-btn-title">保存当前试卷结果页</span>
            <small>只适用于已显示题目的 result 页面</small>
          </button>
          <button type="button" data-action="download-all-papers" class="primary">
            <span class="ykt-btn-title">选择并批量保存试卷</span>
            <small>会先走雨课堂 exam 链路，再自动打开结果页</small>
          </button>
        </div>
        <div class="ykt-section-title">导出设置</div>
        <div class="ykt-settings">
          <label><input type="checkbox" data-setting="visibleOnly"> 仅下载学生可见页</label>
          <label><input type="checkbox" data-setting="saveIndex"> 生成下载索引</label>
          <label class="wide">试卷格式
            <select data-setting="paperFormat">
              <option value="md">Markdown</option>
              <option value="html">HTML</option>
              <option value="json">JSON</option>
            </select>
          </label>
          <label><input type="checkbox" data-setting="includeCorrectAnswer"> 正确答案</label>
          <label><input type="checkbox" data-setting="includeUserAnswer"> 我的答案</label>
          <label><input type="checkbox" data-setting="includeScore"> 本题得分</label>
          <label>PDF 质量 <input type="number" min="0.5" max="0.98" step="0.01" data-setting="pdfQuality"></label>
          <label>下载间隔(ms) <input type="number" min="0" max="5000" step="50" data-setting="delayMs"></label>
        </div>
        <pre class="ykt-status" data-role="status">使用提示：
1. 批量保存：在 studentLog 页点“刷新可保存列表”，再选择课件或试卷。
2. 保存当前试卷：请先进入已显示题目的 result 页面；exam 封面页请点“选择并批量保存试卷”。
3. 保存已打开的课件预览：请先点开雨课堂原生课件预览弹窗，确认能看到幻灯片后再保存。
4. 浏览器提示多个文件下载时请选择允许。</pre>
      </div>
    `;
    document.body.append(panel);

    bindPanelEvents(panel);
    syncSettingsToPanel(panel);
    scanDomLessons();
    scanDomPapers();
    mergeLesson(parseLessonFromCurrentUrl(), 'current-url');
    mergePaper(parsePaperFromCurrentUrl() || extractCurrentPaperStub(), 'current-url');
    updateStats();
  }

  function installStyles() {
    const oldStyle = document.getElementById(STYLE_ID);
    if (oldStyle) oldStyle.remove();
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${PANEL_ID}{position:fixed;right:18px;bottom:18px;z-index:2147483647;width:390px;max-width:calc(100vw - 36px);font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,"PingFang SC","Microsoft Yahei",sans-serif;color:#1f2937;background:#fff;border:1px solid rgba(37,99,235,.25);box-shadow:0 18px 48px rgba(15,23,42,.22);border-radius:14px;overflow:hidden}
      #${PANEL_ID} .ykt-panel-header{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;color:#fff;background:linear-gradient(135deg,#2563eb,#06b6d4)}
      #${PANEL_ID} .ykt-panel-header strong{font-size:14px;letter-spacing:.2px}
      #${PANEL_ID} .ykt-icon-btn{width:26px;height:24px;border:0;border-radius:8px;background:rgba(255,255,255,.2);color:#fff;cursor:pointer;font-weight:700}
      #${PANEL_ID}.ykt-minimized .ykt-panel-body{display:none}
      #${PANEL_ID} .ykt-panel-body{padding:12px;background:#f8fafc}
      #${PANEL_ID} .ykt-stats{padding:8px 10px;margin-bottom:10px;border-radius:10px;background:#eff6ff;color:#1d4ed8}
      #${PANEL_ID} .ykt-section-title{display:flex;align-items:center;gap:6px;margin:10px 0 6px;color:#475569;font-weight:700;font-size:12px}
      #${PANEL_ID} .ykt-section-title::after{content:"";height:1px;background:#e2e8f0;flex:1}
      #${PANEL_ID} .ykt-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}
      #${PANEL_ID} .ykt-actions-single{grid-template-columns:1fr}
      #${PANEL_ID} button{font:inherit;border:1px solid #cbd5e1;border-radius:10px;background:#fff;color:#0f172a;padding:8px 9px;cursor:pointer;text-align:left;min-height:48px}
      #${PANEL_ID} button:hover{border-color:#2563eb;color:#1d4ed8;background:#f8fbff}
      #${PANEL_ID} button.primary{grid-column:1 / 3;background:#2563eb;border-color:#2563eb;color:#fff;font-weight:600}
      #${PANEL_ID} button.primary small{color:#dbeafe}
      #${PANEL_ID} button:disabled{opacity:.55;cursor:not-allowed}
      #${PANEL_ID} .ykt-btn-title{display:block;font-weight:700;line-height:1.25}
      #${PANEL_ID} button small{display:block;margin-top:3px;color:#64748b;font-size:11px;line-height:1.25;font-weight:400}
      #${PANEL_ID} .ykt-settings{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;color:#334155}
      #${PANEL_ID} .ykt-settings label{display:flex;align-items:center;gap:5px;min-width:0}
      #${PANEL_ID} .ykt-settings label.wide{grid-column:1 / 3;justify-content:space-between}
      #${PANEL_ID} *{box-sizing:border-box}
      #${PANEL_ID} .ykt-settings input[type="checkbox"]{display:inline-block!important;visibility:visible!important;opacity:1!important;position:static!important;-webkit-appearance:checkbox!important;appearance:checkbox!important;width:14px!important;height:14px!important;min-width:14px!important;margin:0!important}
      #${PANEL_ID} .ykt-settings input[type="number"]{display:inline-block!important;visibility:visible!important;opacity:1!important;position:static!important;width:82px!important;border:1px solid #cbd5e1;border-radius:7px;padding:4px 5px;background:#fff;color:#0f172a}
      #${PANEL_ID} .ykt-settings select{display:inline-block!important;visibility:visible!important;opacity:1!important;position:static!important;-webkit-appearance:menulist!important;appearance:auto!important;width:104px!important;height:28px!important;border:1px solid #cbd5e1;border-radius:7px;padding:3px 24px 3px 6px;background:#fff!important;color:#0f172a!important}
      #${PANEL_ID} .ykt-status{white-space:pre-wrap;max-height:170px;overflow:auto;margin:0;padding:9px;border-radius:10px;background:#0f172a;color:#dbeafe;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
      #${PANEL_ID} .ykt-status.error{background:#450a0a;color:#fee2e2}
      #${PANEL_ID} .ykt-status.ok{background:#052e16;color:#dcfce7}
      .ykt-select-overlay{position:fixed;inset:0;z-index:2147483647;background:rgba(15,23,42,.42);display:flex;align-items:center;justify-content:center;padding:20px;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,"PingFang SC","Microsoft Yahei",sans-serif;color:#0f172a}
      .ykt-select-dialog{width:min(720px,calc(100vw - 40px));max-height:min(720px,calc(100vh - 40px));display:flex;flex-direction:column;background:#fff;border-radius:14px;box-shadow:0 24px 80px rgba(15,23,42,.35);overflow:hidden}
      .ykt-select-head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;color:#fff;background:linear-gradient(135deg,#2563eb,#06b6d4)}
      .ykt-select-head button{border:0;background:rgba(255,255,255,.18);color:#fff;border-radius:8px;width:28px;height:26px;font-size:18px;cursor:pointer}
      .ykt-select-tools,.ykt-select-foot{display:flex;align-items:center;gap:8px;padding:10px 12px;background:#f8fafc;border-bottom:1px solid #e2e8f0}
      .ykt-select-foot{justify-content:flex-end;border-top:1px solid #e2e8f0;border-bottom:0}
      .ykt-select-tools span{margin-left:auto;color:#64748b}
      .ykt-select-dialog button{font:inherit;border:1px solid #cbd5e1;border-radius:9px;background:#fff;color:#0f172a;padding:6px 10px;cursor:pointer}
      .ykt-select-dialog button.primary{background:#2563eb;border-color:#2563eb;color:#fff;font-weight:600}
      .ykt-select-list{overflow:auto;padding:8px 12px;max-height:520px}
      .ykt-select-row{display:grid;grid-template-columns:20px 1fr;gap:8px;align-items:start;padding:9px 6px;border-bottom:1px solid #eef2f7;cursor:pointer}
      .ykt-select-row:hover{background:#f8fafc}
      .ykt-select-row input[type="checkbox"]{display:inline-block!important;visibility:visible!important;opacity:1!important;position:static!important;-webkit-appearance:checkbox!important;appearance:checkbox!important;margin:3px 0 0!important;width:15px!important;height:15px!important;min-width:15px!important;pointer-events:auto!important}
      .ykt-select-row strong{display:block;font-size:13px;color:#0f172a;word-break:break-word}
      .ykt-select-row small{display:block;margin-top:2px;color:#64748b;word-break:break-word}
    `;
    document.head.append(style);
  }

  function bindPanelEvents(panel) {
    panel.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const action = button.dataset.action;
      if (action === 'toggle') {
        settings.minimized = !settings.minimized;
        panel.classList.toggle('ykt-minimized', settings.minimized);
        button.textContent = settings.minimized ? '+' : '−';
        saveSettings();
        return;
      }
      if (action === 'scan') runPanelTask(scanAll, '扫描完成');
      if (action === 'download-current') runPanelTask(downloadCurrentLesson, '当前课件页已保存完成');
      if (action === 'download-all') runPanelTask(downloadAllLessons, '批量课件任务已处理完成');
      if (action === 'download-current-paper') runPanelTask(downloadCurrentPaper, '当前试卷结果页已保存完成');
      if (action === 'download-all-papers') runPanelTask(downloadAllPapers, '批量试卷任务已处理完成');
      if (action === 'download-dialog') runPanelTask(downloadOpenedDialog, '已打开的课件预览已保存完成');
    });

    panel.querySelectorAll('[data-setting]').forEach((input) => {
      input.addEventListener('change', () => {
        const key = input.dataset.setting;
        if (input.type === 'checkbox') settings[key] = input.checked;
        else if (key === 'paperFormat') settings[key] = input.value || DEFAULT_SETTINGS.paperFormat;
        else if (key === 'pdfQuality') settings[key] = clamp(Number(input.value) || DEFAULT_SETTINGS.pdfQuality, 0.5, 0.98);
        else if (key === 'delayMs') settings[key] = clamp(Math.round(Number(input.value) || 0), 0, 5000);
        saveSettings();
        syncSettingsToPanel(panel);
      });
    });
  }

  function syncSettingsToPanel(panel) {
    const visibleOnly = panel.querySelector('[data-setting="visibleOnly"]');
    const saveIndex = panel.querySelector('[data-setting="saveIndex"]');
    const paperFormat = panel.querySelector('[data-setting="paperFormat"]');
    const includeCorrectAnswer = panel.querySelector('[data-setting="includeCorrectAnswer"]');
    const includeUserAnswer = panel.querySelector('[data-setting="includeUserAnswer"]');
    const includeScore = panel.querySelector('[data-setting="includeScore"]');
    const pdfQuality = panel.querySelector('[data-setting="pdfQuality"]');
    const delayMs = panel.querySelector('[data-setting="delayMs"]');
    if (visibleOnly) visibleOnly.checked = !!settings.visibleOnly;
    if (saveIndex) saveIndex.checked = !!settings.saveIndex;
    if (paperFormat) paperFormat.value = settings.paperFormat || DEFAULT_SETTINGS.paperFormat;
    if (includeCorrectAnswer) includeCorrectAnswer.checked = !!settings.includeCorrectAnswer;
    if (includeUserAnswer) includeUserAnswer.checked = !!settings.includeUserAnswer;
    if (includeScore) includeScore.checked = !!settings.includeScore;
    if (pdfQuality) pdfQuality.value = String(settings.pdfQuality);
    if (delayMs) delayMs.value = String(settings.delayMs);
  }

  async function chooseItemsForExport(kind, items) {
    const list = Array.isArray(items) ? items.filter(Boolean) : [];
    if (!list.length) return [];
    const title = kind === 'paper' ? '选择要保存的试卷' : '选择要保存的课件';
    const selected = await showSelectionDialog(title, list, { kind });
    return selected || [];
  }

  function showSelectionDialog(title, items, options = {}) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'ykt-select-overlay';
      const rows = items.map((item, index) => {
        const meta = options.kind === 'paper' ? formatPaperMeta(item) : formatLessonMeta(item);
        const name = options.kind === 'paper'
          ? (item.title || item.paperId || item.url || `试卷${index + 1}`)
          : (item.title || item.lessonId || item.url || `课件${index + 1}`);
        return `
          <label class="ykt-select-row">
            <input type="checkbox" data-index="${index}" checked>
            <span>
              <strong>${escapeHtml(oneLine(name) || `${index + 1}`)}</strong>
              <small>${escapeHtml(meta)}</small>
            </span>
          </label>
        `;
      }).join('');
      overlay.innerHTML = `
        <div class="ykt-select-dialog" role="dialog" aria-modal="true">
          <div class="ykt-select-head">
            <strong>${escapeHtml(title)}</strong>
            <button type="button" data-select-action="cancel">×</button>
          </div>
          <div class="ykt-select-tools">
            <button type="button" data-select-action="all">全选</button>
            <button type="button" data-select-action="none">全不选</button>
            <button type="button" data-select-action="invert">反选</button>
            <button type="button" data-select-action="fallback">原生选择</button>
            <span>共 ${items.length} 项</span>
          </div>
          <div class="ykt-select-list">${rows}</div>
          <div class="ykt-select-foot">
            <button type="button" data-select-action="cancel">取消</button>
            <button type="button" class="primary" data-select-action="confirm">保存选中</button>
          </div>
        </div>
      `;
      document.body.append(overlay);
      requestAnimationFrame(() => {
        const rect = overlay.getBoundingClientRect();
        const visible = rect.width > 0 && rect.height > 0 && getComputedStyle(overlay).display !== 'none' && getComputedStyle(overlay).visibility !== 'hidden';
        setStatus(`${title}：已创建选择窗口，共 ${items.length} 项。${visible ? '' : '\n检测到弹窗可能被页面样式隐藏，可用下方原生选择兜底。'}`, visible ? 'ok' : 'error');
      });
      let settled = false;
      const close = (value) => {
        if (settled) return;
        settled = true;
        overlay.remove();
        resolve(value);
      };
      const fallbackTimer = setTimeout(() => {
        if (settled || !document.body.contains(overlay)) return;
        const rect = overlay.getBoundingClientRect();
        const visible = rect.width > 0 && rect.height > 0 && getComputedStyle(overlay).display !== 'none' && getComputedStyle(overlay).visibility !== 'hidden';
        if (!visible) close(promptSelectItems(title, items, options));
      }, 700);
      overlay.addEventListener('click', (event) => {
        if (event.target === overlay) {
          close([]);
          return;
        }
        const action = event.target && event.target.getAttribute && event.target.getAttribute('data-select-action');
        if (!action) return;
        const boxes = Array.from(overlay.querySelectorAll('input[type="checkbox"][data-index]'));
        if (action === 'cancel') close([]);
        else if (action === 'all') boxes.forEach((box) => { box.checked = true; });
        else if (action === 'none') boxes.forEach((box) => { box.checked = false; });
        else if (action === 'invert') boxes.forEach((box) => { box.checked = !box.checked; });
        else if (action === 'fallback') close(promptSelectItems(title, items, options));
        else if (action === 'confirm') {
          const selected = boxes
            .filter((box) => box.checked)
            .map((box) => items[Number(box.dataset.index)])
            .filter(Boolean);
          close(selected);
        }
      });
    });
  }

  function promptSelectItems(title, items, options = {}) {
    const lines = items.map((item, index) => {
      const name = options.kind === 'paper'
        ? (item.title || item.paperId || item.url || `试卷${index + 1}`)
        : (item.title || item.lessonId || item.url || `课件${index + 1}`);
      return `${index + 1}. ${oneLine(name)}`;
    });
    const input = window.prompt(`${title}\n输入序号，逗号分隔；留空/取消表示取消；输入 all 表示全选。\n\n${lines.join('\n')}`, 'all');
    if (input == null || !input.trim()) return [];
    if (/^all$/i.test(input.trim())) return items.slice();
    const selected = new Set();
    input.split(/[,，\s]+/).forEach((part) => {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n >= 1 && n <= items.length) selected.add(n - 1);
    });
    return Array.from(selected).sort((a, b) => a - b).map((idx) => items[idx]);
  }

  function formatLessonMeta(lesson) {
    const parts = [];
    if (lesson.kind || isStudentCardsLesson(lesson)) parts.push('studentCards');
    if (lesson.lessonId) parts.push(`lesson=${lesson.lessonId}`);
    if (lesson.activityId) parts.push(`activity=${lesson.activityId}`);
    if (lesson.time) parts.push(oneLine(lesson.time));
    return parts.join(' ｜ ');
  }

  function formatPaperMeta(paper) {
    const parts = [];
    if (paper.paperId) parts.push(`paper=${paper.paperId}`);
    if (paper.activityId) parts.push(`activity=${paper.activityId}`);
    if (paper.type) parts.push(`type=${paper.type}`);
    if (paper.time) parts.push(oneLine(paper.time));
    return parts.join(' ｜ ');
  }

  async function runPanelTask(task, successText) {
    if (state.busy) return;
    setBusy(true);
    try {
      await task();
      setStatus(successText, 'ok');
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      console.error('[YKT courseware]', error);
      state.errors.push(message);
      setStatus(message, 'error');
    } finally {
      setBusy(false);
      updateStats();
    }
  }

  function setBusy(busy) {
    state.busy = busy;
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    panel.querySelectorAll('button[data-action]:not([data-action="toggle"])').forEach((button) => {
      button.disabled = busy;
    });
  }

  function setStatus(message, type = '') {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const status = panel.querySelector('[data-role="status"]');
    if (!status) return;
    status.classList.remove('ok', 'error');
    if (type) status.classList.add(type);
    status.textContent = String(message || '');
  }

  function updateStats() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const stats = panel.querySelector('[data-role="stats"]');
    if (!stats) return;
    const current = parseLessonFromCurrentUrl();
    const currentPaper = parsePaperFromCurrentUrl() || hasResultItems(document);
    const where = isStudentLogPage() ? 'studentLog' : isStudentCardsPage() ? 'studentCards' : current ? '课堂页' : currentPaper ? '试卷页' : '当前页';
    stats.textContent = `${where}｜课堂 ${state.lessons.size} 个｜试卷 ${state.papers.size} 个｜接口缓存 ${capturedResponses.length} 条`;
  }

  async function scanAll() {
    const [lessons, papers] = await Promise.all([
      scanLessons({ fetchLog: isStudentLogPage() }),
      scanPapers({ fetchLog: isStudentLogPage() })
    ]);
    setStatus(`扫描完成：课堂 ${lessons.length} 个，试卷 ${papers.length} 个。`, lessons.length || papers.length ? 'ok' : 'error');
    return { lessons, papers };
  }

  async function scanLessons(options = {}) {
    const { fetchLog = true } = options;
    scanDomLessons();
    mergeLesson(parseLessonFromCurrentUrl(), 'current-url');
    for (const item of capturedResponses) harvestLessonsFromAny(item.data, item.url);

    const classroomId = getClassroomId();
    if (fetchLog && classroomId) {
      setStatus(`正在拉取课堂列表：classroom_id=${classroomId} …`);
      const lessons = await fetchStudentLogLessons(classroomId, (msg) => setStatus(msg));
      lessons.forEach((lesson) => mergeLesson(lesson, 'student-log-api'));
    } else if (fetchLog && !classroomId) {
      setStatus('没有找到 classroom_id；将只使用当前页面/已缓存接口里的课堂。');
    }

    state.lastScanAt = Date.now();
    const list = getLessonList();
    setStatus(list.length ? `扫描完成：${list.length} 个课堂。` : '未发现课堂；请先进入 studentLog、student-lesson-report 或 studentCards 页面。', list.length ? 'ok' : 'error');
    updateStats();
    return list;
  }

  function scanDomLessons(rootDocument = document) {
    const docs = getAccessibleDocuments(rootDocument);
    docs.forEach((doc) => {
      doc.querySelectorAll('a[href]').forEach((a) => {
        const lesson = parseLessonFromUrl(a.href);
        if (lesson) {
          lesson.title = lesson.title || inferTitleFromElement(a);
          mergeLesson(lesson, 'dom-link');
        }
        const presentation = parsePresentationFromUrl(a.href);
        if (presentation) mergePresentationHint(presentation.lessonId, presentation.presentationId, inferTitleFromElement(a));
      });

      const html = doc.documentElement && doc.documentElement.innerHTML;
      if (html && html.length < 12 * 1024 * 1024) scanTextForLessonUrls(html, doc.location && doc.location.href);
    });
  }

  function getAccessibleDocuments(rootDocument) {
    const docs = [rootDocument];
    try {
      rootDocument.querySelectorAll('iframe').forEach((iframe) => {
        try {
          if (iframe.contentDocument) docs.push(iframe.contentDocument);
        } catch (_) {
          // cross-origin iframe
        }
      });
    } catch (_) {
      // ignore
    }
    return docs;
  }

  function inferTitleFromElement(el) {
    const candidates = [el, el.closest('[class*="card"], [class*="item"], [class*="activity"], li, tr')].filter(Boolean);
    for (const node of candidates) {
      const text = oneLine(node.innerText || node.textContent || '');
      if (text && text.length <= 120) return text;
      if (text) return text.slice(0, 120);
    }
    return '';
  }

  function scanTextForLessonUrls(text, baseUrl = location.href) {
    const decoded = String(text || '').replace(/\\\//g, '/');
    const reportRe = /(?:https?:\\?\/\\?\/[^"'<>\s]+)?\/?(?:v2\/web\/)?student-lesson-report\/(\d+)\/(\d+)\/(\d+)/g;
    let match;
    while ((match = reportRe.exec(decoded))) {
      mergeLesson({ classroomId: match[1], lessonId: match[2], activityId: match[3], url: absoluteUrl(`/v2/web/student-lesson-report/${match[1]}/${match[2]}/${match[3]}`, baseUrl), type: 14 }, 'html-regex');
    }

    const oldRe = /(?:https?:\\?\/\\?\/[^"'<>\s]+)?\/?(?:v2\/web\/)?student(?:-v3)?\/(\d+)\/(\d+)\/(\d+)/g;
    while ((match = oldRe.exec(decoded))) {
      mergeLesson({ classroomId: match[1], lessonId: match[2], activityId: match[3], url: absoluteUrl(`/v2/web/student-v3/${match[1]}/${match[2]}/${match[3]}`, baseUrl), type: 3 }, 'html-regex');
    }

    const cardsRe = /(?:https?:\\?\/\\?\/[^"'<>\s]+)?\/?(?:v2\/web\/)?studentCards\/(\d+)\/(\d+)\/(\d+)(?:\/ppt)?/g;
    while ((match = cardsRe.exec(decoded))) {
      mergeLesson({
        classroomId: match[1],
        lessonId: match[2],
        activityId: match[3],
        url: buildStudentCardsUrl(match[1], match[2], match[3], null, baseUrl),
        type: 2,
        kind: 'studentCards'
      }, 'html-regex');
    }

    const mobileRe = /\/m\/v2\/lesson\/student\/(\d+)(?:\/presentation\/(\d+))?/g;
    while ((match = mobileRe.exec(decoded))) {
      mergeLesson({ lessonId: match[1], url: absoluteUrl(`/m/v2/lesson/student/${match[1]}`, baseUrl), type: 14 }, 'html-regex');
      if (match[2]) mergePresentationHint(match[1], match[2], '');
    }
  }

  async function fetchStudentLogLessons(classroomId, onProgress) {
    const activities = await fetchStudentLogActivities(classroomId, ['14', '3', '2', '-1'], onProgress, '课堂列表');
    const all = [];
    const seen = new Set();
    for (const activity of activities) {
      const lesson = activityToLesson(activity, classroomId);
      if (!lesson) continue;
      const key = lesson.lessonId;
      if (!seen.has(key)) {
        seen.add(key);
        all.push(lesson);
      }
    }

    onProgress && onProgress(`课堂列表拉取完成：${all.length} 个。`);
    return all;
  }

  async function fetchStudentLogActivities(classroomId, actypes, onProgress, label = '列表') {
    const out = [];
    const seen = new Set();
    const warnings = [];
    for (const actype of actypes) {
      let gotAnyForActype = false;
      for (let page = 0; page < 500; page += 1) {
        onProgress && onProgress(`正在拉取${label} actype=${actype} page=${page + 1} …`);
        const url = `${API.studentLog}/${encodeURIComponent(classroomId)}`;
        let data;
        try {
          data = await apiJson(url, { actype, page: String(page), offset: STUDENT_LOG_PAGE_SIZE, sort: '-1' }, { tolerateApiError: true });
        } catch (error) {
          const msg = `${label} actype=${actype} page=${page + 1} 跳过：${error.message || error}`;
          warnings.push(msg);
          console.warn('[YKT studentLog]', msg, error);
          break;
        }
        const activities = Array.isArray(data && data.activities) ? data.activities : [];
        if (!activities.length) break;
        gotAnyForActype = true;
        for (const activity of activities) {
          const key = `${activity.type || ''}:${activity.courseware_id || activity.id || ''}:${activity.id || ''}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push(activity);
          }
        }
        if (!data.has_more) break;
      }
      void gotAnyForActype;
    }
    void warnings;
    return out;
  }

  function activityToLesson(activity, classroomId) {
    if (!activity || typeof activity !== 'object') return null;
    const type = Number(activity.type);
    // 14 是新版课堂报告；3 是旧版课堂；2 是 studentCards 课件页（HTML 课件，需要打开页面渲染）。
    if (![2, 3, 14].includes(type)) return null;

    const lessonId = stringId(activity.courseware_id || activity.lesson_id || activity.lessonId || activity.cards_id || activity.cardsId || activity.card_id || activity.cardId);
    if (!lessonId) return null;
    const activityId = stringId(activity.id || activity.activity_id || activity.activityId);
    const realClassroomId = stringId(activity.classroom_id || activity.classroomId || classroomId);
    const title = oneLine(activity.title || activity.name || activity.lesson_name || activity.lessonName || activity.content && activity.content.title || `课堂${lessonId}`);
    const url = realClassroomId && activityId
      ? (type === 2
        ? buildStudentCardsUrl(realClassroomId, lessonId, activityId, activity)
        : absoluteUrl(type === 14 ? `/v2/web/student-lesson-report/${realClassroomId}/${lessonId}/${activityId}` : `/v2/web/student-v3/${realClassroomId}/${lessonId}/${activityId}`))
      : '';
    return {
      classroomId: realClassroomId,
      lessonId,
      activityId,
      title,
      type,
      kind: type === 2 ? 'studentCards' : '',
      url,
      finished: activity.is_finished,
      time: activity.time || activity.start_time || activity.create_time || ''
    };
  }

  async function scanPapers(options = {}) {
    const { fetchLog = true } = options;
    scanDomPapers();
    mergePaper(parsePaperFromCurrentUrl() || extractCurrentPaperStub(), 'current-page');
    for (const item of capturedResponses) harvestPapersFromAny(item.data, item.url);

    const classroomId = getClassroomId();
    if (fetchLog && classroomId) {
      setStatus(`正在拉取试卷列表：classroom_id=${classroomId} …`);
      const papers = await fetchStudentLogPapers(classroomId, (msg) => setStatus(msg));
      papers.forEach((paper) => mergePaper(paper, 'student-log-api'));
    } else if (fetchLog && !classroomId) {
      setStatus('没有找到 classroom_id；将只使用当前页面/已缓存接口里的试卷。');
    }

    const list = getPaperList();
    setStatus(list.length ? `扫描完成：${list.length} 个试卷。` : '未发现试卷；请进入 studentLog 或试卷结果页。', list.length ? 'ok' : 'error');
    updateStats();
    return list;
  }

  function scanDomPapers(rootDocument = document) {
    const docs = getAccessibleDocuments(rootDocument);
    docs.forEach((doc) => {
      if (hasResultItems(doc)) mergePaper(extractCurrentPaperStub(doc), 'dom-result');
      doc.querySelectorAll('a[href]').forEach((a) => {
        const paper = parsePaperFromUrl(a.href);
        if (paper) {
          paper.title = paper.title || inferTitleFromElement(a);
          mergePaper(paper, 'dom-link');
        }
      });
      const html = doc.documentElement && doc.documentElement.innerHTML;
      if (html && html.length < 12 * 1024 * 1024) scanTextForPaperUrls(html, doc.location && doc.location.href);
    });
  }

  async function fetchStudentLogPapers(classroomId, onProgress) {
    const activities = await fetchStudentLogActivities(classroomId, ['5', '20', '4', '-1'], onProgress, '试卷列表');
    const all = [];
    const seen = new Set();
    for (const activity of activities) {
      const paper = activityToPaper(activity, classroomId);
      if (!paper) continue;
      const key = paper.paperId || paper.url;
      if (!seen.has(key)) {
        seen.add(key);
        all.push(paper);
      }
    }
    onProgress && onProgress(`试卷列表拉取完成：${all.length} 个。`);
    return all;
  }

  function activityToPaper(activity, classroomId) {
    if (!activity || typeof activity !== 'object') return null;
    const type = Number(activity.type);
    // studentLog 里 4/5/20 归为试卷/测验/考试；其它活动不混入试卷导出。
    if (![4, 5, 20].includes(type)) return null;
    const paperId = stringId(activity.courseware_id || activity.quiz_id || activity.quizId || activity.exam_id || activity.examId || activity.id);
    if (!paperId) return null;
    const realClassroomId = stringId(activity.classroom_id || activity.classroomId || classroomId);
    const activityId = stringId(activity.id || activity.activity_id || activity.activityId);
    const title = oneLine(activity.title || activity.name || activity.quiz_name || activity.exam_name || activity.content && activity.content.title || `试卷${paperId}`);
    const urls = unique([
      realClassroomId && type === 20 ? absoluteUrl(`/v2/web/exam/${realClassroomId}/${paperId}`) : '',
      realClassroomId ? absoluteUrl(`/v2/web/quizResult/${realClassroomId}/${paperId}`) : '',
      realClassroomId ? absoluteUrl(`/v2/web/quizSummary/${realClassroomId}/${paperId}`) : '',
      absoluteUrl(`/v2/web/studentQuiz/${paperId}/1`),
      activity.url,
      activity.result_url,
      activity.resultUrl
    ].filter(Boolean));
    return {
      classroomId: realClassroomId,
      paperId,
      activityId,
      title,
      type,
      status: activity.status,
      urls,
      url: urls[0] || '',
      time: activity.time || activity.start_time || activity.create_time || ''
    };
  }

  async function downloadCurrentPaper() {
    if (!hasResultItems(document)) {
      throw new Error('“保存当前试卷结果页”只适用于已经显示题目的考试结果页（examination.xuetangx.com/result/...）。如果当前还在雨课堂 exam 封面页，请先点“查看试卷”，或直接使用“选择并批量保存试卷”。');
    }
    setStatus('正在保存当前试卷结果页…\n请确认当前页面已经显示题目、答案/得分区域已加载。');
    const paper = extractPaperFromDocument(document, location.href, document.title);
    if (!paper || !paper.totalQuestions) throw new Error('当前结果页没有检测到可导出的题目，请等待页面加载完成后重试。');
    const saved = savePaper(paper, 1, 1);
    state.paperManifest = [saved];
    if (settings.saveIndex) downloadPaperManifest(state.paperManifest);
  }

  async function downloadAllPapers() {
    state.errors = [];
    const papers = await scanPapers({ fetchLog: true });
    if (!papers.length) throw new Error('没有可下载的试卷。请确认已登录，并在 studentLog 页面先加载出试卷记录。');
    const selectedPapers = await chooseItemsForExport('paper', papers);
    if (!selectedPapers.length) throw new Error('没有选择任何试卷，已取消导出。');

    // 试卷结果页多为 SPA，直接 GM 请求只能拿到空壳 HTML；批量导出改为“打开结果页 -> 页面脚本自动导出”的队列方式。
    await startPaperQueueExport(selectedPapers);
    return;

    /*
    state.paperManifest = [];
    state.errors = [];
    for (let i = 0; i < papers.length; i += 1) {
      const paperRef = papers[i];
      try {
        const paper = await loadPaperForExport(paperRef, i + 1, papers.length);
        const saved = savePaper(paper, i + 1, papers.length, paperRef);
        state.paperManifest.push(saved);
      } catch (error) {
        const message = `试卷 ${i + 1}/${papers.length} ${paperRef.title || paperRef.paperId || paperRef.url} 失败：${error.message || error}`;
        console.error('[YKT paper]', message, error);
        state.errors.push(message);
        setStatus(`${message}\n继续处理后续试卷…`, 'error');
      }
      if (settings.delayMs > 0 && i < papers.length - 1) await sleep(settings.delayMs);
    }

    if (settings.saveIndex) downloadPaperManifest(state.paperManifest, state.errors);
    const failed = state.errors.length ? `；失败 ${state.errors.length} 个，详见索引/控制台` : '';
    setStatus(`批量试卷完成：试卷 ${papers.length} 个，成功 ${state.paperManifest.length} 个${failed}`, state.errors.length ? 'error' : 'ok');
    */
  }

  async function loadPaperForExport(paperRef, index, total) {
    if (paperRef && paperRef.isCurrent && hasResultItems(document)) {
      return extractPaperFromDocument(document, location.href, paperRef.title);
    }
    const urls = getPaperCandidateUrls(paperRef);
    let lastError = null;
    for (const url of urls) {
      setStatus(`[${index}/${total}] 正在读取试卷：${paperRef.title || paperRef.paperId || url}\n${url}`);
      try {
        const paper = await fetchPaperByUrl(url, paperRef.title);
        if (paper && paper.totalQuestions) return paper;
        lastError = new Error('未找到题目 DOM');
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`无法读取试卷题目${lastError ? `：${lastError.message || lastError}` : ''}`);
  }

  async function fetchPaperByUrl(url, titleHint) {
    const absolute = absoluteUrl(url);
    if (sameOrigin(absolute)) {
      try {
        const fromFrame = await loadPaperInHiddenFrame(absolute, titleHint);
        if (fromFrame && fromFrame.totalQuestions) return fromFrame;
      } catch (error) {
        console.warn('[YKT paper] hidden iframe failed', absolute, error);
      }
    }

    const html = await fetchText(absolute);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return extractPaperFromDocument(doc, absolute, titleHint);
  }

  function loadPaperInHiddenFrame(url, titleHint) {
    return new Promise((resolve, reject) => {
      const iframe = document.createElement('iframe');
      iframe.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1200px;height:900px;opacity:0;pointer-events:none;';
      iframe.src = url;
      let done = false;
      const startedAt = Date.now();
      const cleanup = () => {
        done = true;
        clearInterval(timer);
        iframe.remove();
      };
      const check = () => {
        if (done) return;
        try {
          const doc = iframe.contentDocument;
          if (doc && hasResultItems(doc)) {
            const paper = extractPaperFromDocument(doc, url, titleHint);
            cleanup();
            resolve(paper);
            return;
          }
        } catch (error) {
          cleanup();
          reject(error);
          return;
        }
        if (Date.now() - startedAt > 30000) {
          cleanup();
          reject(new Error('隐藏页面加载超时'));
        }
      };
      const timer = setInterval(check, 800);
      iframe.addEventListener('load', () => setTimeout(check, 1200));
      document.body.append(iframe);
    });
  }

  function savePaper(paper, index, total, ref = {}) {
    const base = safeFilename(`${total > 1 ? `${padNumber(index, total)}_` : ''}${paper.title || ref.title || '雨课堂试卷'}`, '雨课堂试卷');
    const format = settings.paperFormat || 'md';
    let content;
    let mime;
    let ext;
    if (format === 'json') {
      content = JSON.stringify(filterPaperForOutput(paper), null, 2);
      mime = 'application/json';
      ext = 'json';
    } else if (format === 'html') {
      content = paperToHtml(paper);
      mime = 'text/html';
      ext = 'html';
    } else {
      content = paperToMarkdown(paper);
      mime = 'text/markdown';
      ext = 'md';
    }
    const filename = `${base}.${ext}`;
    triggerDownload(new Blob([content], { type: `${mime};charset=utf-8` }), filename);
    return {
      index,
      total,
      paperId: ref.paperId || '',
      classroomId: ref.classroomId || '',
      activityId: ref.activityId || '',
      title: paper.title,
      questionCount: paper.totalQuestions,
      format,
      filename,
      url: paper.url || ref.url || ''
    };
  }

  async function startPaperQueueExport(papers) {
    const items = papers
      .map((paper, idx) => {
        const urls = getPaperCandidateUrls(paper);
        return Object.assign({}, paper, {
          queueId: `${Date.now()}-${idx}-${paper.paperId || idx}`,
          index: idx + 1,
          total: papers.length,
          urls,
          url: urls[0] || paper.url || '',
          status: 'pending'
        });
      })
      .filter((paper) => paper.url);

    if (!items.length) throw new Error('没有可打开的试卷结果页 URL；请先在页面中打开过试卷结果，让脚本捕获真实链接。');

    const queue = {
      id: `paper-${timestamp()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
      autoClose: true,
      settings: pickPaperSettings(),
      items
    };
    setStoredJson(PAPER_QUEUE_KEY, queue);

    setStatus(`已建立试卷导出队列：${items.length} 个。\n将逐个打开试卷页，页面加载出题目后会自动下载并过滤“不懂”。`);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      openExportTab(item.url);
      item.status = 'opened';
      item.openedAt = new Date().toISOString();
      setStoredJson(PAPER_QUEUE_KEY, queue);
      setStatus(`正在打开试卷 ${i + 1}/${items.length}：${item.title || item.paperId || item.url}\n如果浏览器拦截弹窗/多文件下载，请点允许。`);
      await sleep(Math.max(450, settings.delayMs || 0));
    }
    setStatus(`试卷队列已打开 ${items.length} 个页面。\n每个试卷页会自动导出；若页面停留未导出，说明该链接不是结果页或题目未加载。`, 'ok');
  }

  function pickPaperSettings() {
    return {
      paperFormat: settings.paperFormat,
      includeCorrectAnswer: settings.includeCorrectAnswer,
      includeUserAnswer: settings.includeUserAnswer,
      includeScore: settings.includeScore,
      saveIndex: settings.saveIndex
    };
  }

  function openExportTab(url) {
    if (typeof GM_openInTab === 'function') {
      try {
        GM_openInTab(url, { active: false, insert: true, setParent: true });
        return;
      } catch (error) {
        console.warn('[YKT paper] GM_openInTab failed, fallback window.open', error);
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function processPaperQueueIfNeeded() {
    const queue = getStoredJson(PAPER_QUEUE_KEY, null);
    if (!queue || !Array.isArray(queue.items) || !queue.items.length) return;
    if (!parsePaperFromCurrentUrl() && !/quiz|exam|result|studentQuiz/i.test(location.href)) return;
    const item = matchPaperQueueItem(queue, location.href);
    if (!item || item.status === 'done') return;

    if (isYuketangExamCoverPage() && !hasResultItems(document)) {
      await continuePaperQueueFromExamCover(queue, item);
      return;
    }

    setStatus(`检测到试卷导出队列：${item.title || item.paperId || item.url}\n等待题目加载…`);
    const loaded = await waitForPaperResultItems(45000);
    if (!loaded) {
      item.status = 'failed';
      item.error = '等待题目加载超时，未找到试卷题目 DOM';
      item.failedAt = new Date().toISOString();
      setStoredJson(PAPER_QUEUE_KEY, queue);
      setStatus(`试卷自动导出失败：${item.error}`, 'error');
      return;
    }

    const oldSettings = pickPaperSettings();
    Object.assign(settings, queue.settings || {});
    try {
      const paper = extractPaperFromDocument(document, location.href, item.title);
      const saved = savePaper(paper, item.index || 1, item.total || queue.items.length, item);
      Object.assign(item, saved, { status: 'done', exportedAt: new Date().toISOString() });
      setStoredJson(PAPER_QUEUE_KEY, queue);
      maybeDownloadQueueManifest(queue);
      setStatus(`试卷已自动导出：${saved.filename}`, 'ok');
      if (queue.autoClose) setTimeout(() => window.close(), 1600);
    } catch (error) {
      item.status = 'failed';
      item.error = error.message || String(error);
      item.failedAt = new Date().toISOString();
      setStoredJson(PAPER_QUEUE_KEY, queue);
      setStatus(`试卷自动导出失败：${item.error}`, 'error');
    } finally {
      Object.assign(settings, oldSettings);
      syncSettingsToPanel(document.getElementById(PANEL_ID));
    }
  }

  async function continuePaperQueueFromExamCover(queue, item) {
    item.status = 'opening-result';
    item.examCoverUrl = location.href;
    item.openingResultAt = new Date().toISOString();
    setStoredJson(PAPER_QUEUE_KEY, queue);
    setStatus(`检测到试卷封面页：${item.title || item.paperId || item.url}
正在准备结果页…`);

    const ready = await waitForExamCoverReady(item.paperId, 15000);
    const resultUrl = getExaminationResultUrl(item.paperId || inferPaperIdFromUrl(location.href));
    if (ready && resultUrl) {
      item.resultUrl = resultUrl;
      item.urls = unique([].concat(item.urls || [], resultUrl));
      setStoredJson(PAPER_QUEUE_KEY, queue);
      openExportTab(resultUrl);
      setStatus('已打开试卷结果页，等待新页面自动导出…', 'ok');
      if (queue.autoClose) setTimeout(() => window.close(), 3500);
      return;
    }

    const clicked = await clickExamViewButton(5000);
    if (!clicked) {
      item.status = 'failed';
      item.error = '试卷封面页未找到“查看试卷”按钮，且无法直接打开结果页';
      item.failedAt = new Date().toISOString();
      setStoredJson(PAPER_QUEUE_KEY, queue);
      setStatus(`试卷自动导出失败：${item.error}`, 'error');
      return;
    }

    setStatus('已点击“查看试卷”，等待新页面自动导出…', 'ok');
    if (queue.autoClose) setTimeout(() => window.close(), 3500);
  }

  function getExaminationResultUrl(paperId) {
    return paperId ? `https://examination.xuetangx.com/result/${encodeURIComponent(paperId)}?isFrom=2` : '';
  }

  function waitForExamCoverReady(paperId, timeoutMs = 15000) {
    const ready = () => {
      if (!paperId) return !!document.querySelector('.btn-quiz, [class*="btn-quiz"]');
      try {
        if (localStorage.getItem(`yktexam${paperId}`)) return true;
      } catch (_) {
        // ignore
      }
      return !!document.querySelector('.btn-quiz, [class*="btn-quiz"]');
    };
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (ready()) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          resolve(false);
        }
      }, 300);
    });
  }

  function isYuketangExamCoverPage() {
    return /\/v2\/web\/exam\/\d+\/\d+/i.test(location.pathname) && /yuketang\.cn$/i.test(location.hostname);
  }

  function clickExamViewButton(timeoutMs = 15000) {
    const findButton = () => Array.from(document.querySelectorAll('.btn-quiz, [class*="btn-quiz"], button, a, div, span'))
      .find((el) => oneLine(el.textContent) === '查看试卷');
    const click = (el) => {
      try {
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
        el.click();
        return true;
      } catch (_) {
        return false;
      }
    };
    const now = findButton();
    if (now) return Promise.resolve(click(now));
    return new Promise((resolve) => {
      const started = Date.now();
      const observer = new MutationObserver(() => {
        const el = findButton();
        if (el) {
          observer.disconnect();
          resolve(click(el));
        } else if (Date.now() - started > timeoutMs) {
          observer.disconnect();
          resolve(false);
        }
      });
      observer.observe(document.documentElement || document, { childList: true, subtree: true });
      setTimeout(() => {
        observer.disconnect();
        const el = findButton();
        resolve(!!el && click(el));
      }, timeoutMs);
    });
  }

  function matchPaperQueueItem(queue, url) {
    const normalized = normalizeUrlForCompare(url);
    const paperId = inferPaperIdFromUrl(url);
    return queue.items.find((item) => {
      if (item.status === 'done' || item.status === 'failed') return false;
      if (paperId && item.paperId && String(item.paperId) === String(paperId)) return true;
      return (item.urls || []).some((candidate) => normalizeUrlForCompare(candidate) === normalized);
    });
  }

  function normalizeUrlForCompare(url) {
    try {
      const parsed = new URL(url, location.href);
      parsed.hash = '';
      return parsed.href.replace(/\/$/, '');
    } catch (_) {
      return String(url || '').replace(/#.*$/, '').replace(/\/$/, '');
    }
  }

  function waitForPaperResultItems(timeoutMs) {
    if (hasResultItems(document)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const observer = new MutationObserver(() => {
        if (hasResultItems(document)) {
          observer.disconnect();
          resolve(true);
        } else if (Date.now() - startedAt > timeoutMs) {
          observer.disconnect();
          resolve(false);
        }
      });
      observer.observe(document.documentElement || document, { childList: true, subtree: true });
      setTimeout(() => {
        observer.disconnect();
        resolve(hasResultItems(document));
      }, timeoutMs);
    });
  }

  function maybeDownloadQueueManifest(queue) {
    if (!queue.settings || !queue.settings.saveIndex) return;
    const finished = queue.items.every((item) => item.status === 'done' || item.status === 'failed');
    if (!finished || queue.manifestDownloaded) return;
    queue.manifestDownloaded = true;
    setStoredJson(PAPER_QUEUE_KEY, queue);
    const rows = queue.items.filter((item) => item.status === 'done');
    const errors = queue.items.filter((item) => item.status === 'failed').map((item) => `${item.title || item.paperId || item.url}: ${item.error || 'failed'}`);
    downloadPaperManifest(rows, errors);
  }

  function hasResultItems(doc = document) {
    return !!(doc && doc.querySelector && getPaperResultItems(doc).length);
  }

  function getPaperResultItems(doc = document) {
    if (!doc || !doc.querySelectorAll) return [];
    const selectors = [
      '.result_item',
      '.result-item',
      '.paper-result-item',
      '.question-result-item',
      '.question-item',
      '[class*="result_item"]',
      '[class*="question-item"]'
    ];
    const items = uniqueElements(selectors.flatMap((selector) => Array.from(doc.querySelectorAll(selector))));
    return items.filter((item) => {
      const text = oneLine(item.textContent || '');
      return text && !/^(正确答案|我的答案|本题得分)[:：]?/.test(text);
    });
  }

  function extractCurrentPaperStub(doc = document) {
    if (!hasResultItems(doc)) return null;
    const url = doc.location ? doc.location.href : location.href;
    return {
      isCurrent: doc === document,
      paperId: inferPaperIdFromUrl(url),
      title: oneLine(doc.querySelector('.header-title')?.textContent || doc.title || document.title || '雨课堂试卷'),
      url,
      urls: [url]
    };
  }

  function parsePaperFromCurrentUrl() {
    return parsePaperFromUrl(location.href);
  }

  function parsePaperFromUrl(url) {
    if (!url) return null;
    const href = absoluteUrl(url, location.href);
    let parsed;
    try { parsed = new URL(href, location.href); } catch (_) { return null; }
    const path = parsed.pathname;
    let match = path.match(/\/quizSummary\/(\d+)\/(\d+)/) || path.match(/\/quizResult\/(\d+)\/(\d+)/);
    if (match) return normalizePaper({ classroomId: match[1], paperId: match[2], type: 5, url: href, urls: [href] });
    match = path.match(/\/exam\/(\d+)\/(\d+)/) || path.match(/\/trans\/(\d+)\/(\d+)/);
    if (match) return normalizePaper({ classroomId: match[1], paperId: match[2], type: 20, url: href, urls: [href] });
    match = path.match(/\/studentQuiz_web\/(\d+)\/(\d+)/);
    if (match) return normalizePaper({ classroomId: match[1], paperId: match[2], type: 5, url: href, urls: [href] });
    match = path.match(/\/studentQuiz\/(\d+)(?:\/(\d+))?/);
    if (match) return normalizePaper({ classroomId: getClassroomId(), paperId: match[1], type: 5, url: href, urls: [href] });
    if (/\/result\//i.test(path) || /examination\.xuetangx\.com/i.test(parsed.host)) {
      return normalizePaper({ classroomId: getClassroomId(), paperId: inferPaperIdFromUrl(href), type: 20, url: href, urls: [href] });
    }
    return null;
  }

  function inferPaperIdFromUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      const parts = parsed.pathname.split('/').filter(Boolean);
      return stringId(parts.reverse().find((part) => /\d{4,}/.test(part)) || parsed.searchParams.get('quiz_id') || parsed.searchParams.get('exam_id') || parsed.searchParams.get('id') || '');
    } catch (_) {
      const match = String(url || '').match(/\d{4,}/g);
      return match ? match[match.length - 1] : '';
    }
  }

  function normalizePaper(paper) {
    if (!paper) return null;
    const paperId = stringId(paper.paperId || paper.paper_id || paper.quiz_id || paper.quizId || paper.exam_id || paper.examId || paper.courseware_id || paper.id || inferPaperIdFromUrl(paper.url));
    const urls = unique([].concat(paper.urls || [], paper.url || [], paper.result_url || [], paper.resultUrl || []).map((url) => absoluteUrl(url)).filter(Boolean));
    if (!paperId && !urls.length && !paper.isCurrent) return null;
    const common = getCommonParams();
    const classroomId = stringId(paper.classroomId || paper.classroom_id || common.classroom_id || common.classroomId || '');
    return {
      isCurrent: !!paper.isCurrent,
      classroomId,
      paperId,
      activityId: stringId(paper.activityId || paper.activity_id || ''),
      title: oneLine(paper.title || paper.name || paper.quiz_name || paper.exam_name || ''),
      type: Number(paper.type || paper.leaf_type || 0),
      status: paper.status,
      url: urls[0] || paper.url || '',
      urls,
      time: paper.time || paper.start_time || paper.create_time || ''
    };
  }

  function mergePaper(paper, source) {
    const normalized = normalizePaper(paper);
    if (!normalized) return null;
    const key = normalized.paperId || normalized.url;
    const prev = state.papers.get(key) || {};
    const merged = Object.assign({}, prev, normalized);
    merged.title = normalized.title || prev.title || `试卷${normalized.paperId || state.papers.size + 1}`;
    merged.classroomId = normalized.classroomId || prev.classroomId || '';
    merged.activityId = normalized.activityId || prev.activityId || '';
    merged.type = normalized.type || prev.type || 0;
    merged.urls = unique([].concat(normalized.urls || [], normalized.url || [], prev.urls || [], prev.url || []).filter(Boolean));
    merged.url = getPaperCandidateUrls(merged)[0] || merged.urls[0] || normalized.url || prev.url || '';
    merged.sources = unique([].concat(prev.sources || [], source || []).filter(Boolean));
    state.papers.set(key, merged);
    return merged;
  }

  function getPaperList() {
    return Array.from(state.papers.values())
      .filter((paper) => paper && (paper.paperId || paper.url || paper.isCurrent))
      .sort((a, b) => {
        const at = Number(a.time || 0);
        const bt = Number(b.time || 0);
        if (at && bt && at !== bt) return bt - at;
        return String(a.paperId || a.url).localeCompare(String(b.paperId || b.url));
      });
  }

  function getPaperCandidateUrls(paperRef = {}) {
    const classroomId = paperRef.classroomId || getClassroomId();
    const paperId = paperRef.paperId;
    const knownUrls = unique([].concat(paperRef.urls || [], paperRef.url || [])
      .filter(Boolean)
      .map((url) => absoluteUrl(url))
      .filter((url) => !/\/api\//i.test(url)));
    const hasExamResultUrl = knownUrls.some((url) => /examination\.xuetangx\.com\/result\/|\/result\//i.test(url));
    const hasV2ExamUrl = knownUrls.some((url) => /\/v2\/web\/exam\//i.test(url));
    const isExamLike = Number(paperRef.type || 0) === 20 || hasExamResultUrl || hasV2ExamUrl || hasLocalExamCache(paperId);
    const v2ExamUrl = classroomId && paperId ? absoluteUrl(`/v2/web/exam/${classroomId}/${paperId}`) : '';
    const quizResultUrl = classroomId && paperId ? absoluteUrl(`/v2/web/quizResult/${classroomId}/${paperId}`) : '';
    const quizSummaryUrl = classroomId && paperId ? absoluteUrl(`/v2/web/quizSummary/${classroomId}/${paperId}`) : '';
    const studentQuizUrl = paperId ? absoluteUrl(`/v2/web/studentQuiz/${paperId}/1`) : '';

    // 有 yktexam 缓存或 examination result 的作业，必须先经过雨课堂 v2 exam 封面页，再点“查看试卷”打开 result 页。
    return isExamLike
      ? unique([v2ExamUrl, ...knownUrls, quizResultUrl, quizSummaryUrl, studentQuizUrl].filter(Boolean))
      : unique([quizResultUrl, quizSummaryUrl, ...knownUrls, v2ExamUrl, studentQuizUrl].filter(Boolean));
  }

  function hasLocalExamCache(paperId) {
    if (!paperId) return false;
    try { return !!localStorage.getItem(`yktexam${paperId}`); } catch (_) { return false; }
  }

  function scanTextForPaperUrls(text, baseUrl = location.href) {
    const decoded = String(text || '').replace(/\\\//g, '/');
    const patterns = [
      /(?:https?:\\?\/\\?\/[^"'<>\s]+)?\/?(?:v2\/web\/)?quizSummary\/(\d+)\/(\d+)/g,
      /(?:https?:\\?\/\\?\/[^"'<>\s]+)?\/?(?:v2\/web\/)?quizResult\/(\d+)\/(\d+)/g,
      /(?:https?:\\?\/\\?\/[^"'<>\s]+)?\/?(?:v2\/web\/)?exam\/(\d+)\/(\d+)/g
    ];
    for (const re of patterns) {
      let match;
      while ((match = re.exec(decoded))) {
        const isExam = re.source.includes('exam');
        const path = isExam ? `/v2/web/exam/${match[1]}/${match[2]}` : `/v2/web/quizSummary/${match[1]}/${match[2]}`;
        mergePaper({ classroomId: match[1], paperId: match[2], type: isExam ? 20 : 5, url: absoluteUrl(path, baseUrl), urls: [absoluteUrl(path, baseUrl)] }, 'html-regex');
      }
    }

    let match;
    const studentQuizRe = /(?:https?:\\?\/\\?\/[^"'<>\s]+)?\/?(?:v2\/web\/)?studentQuiz\/(\d+)(?:\/(\d+))?/g;
    while ((match = studentQuizRe.exec(decoded))) {
      mergePaper({ classroomId: getClassroomId(), paperId: match[1], type: 5, url: absoluteUrl(`/v2/web/studentQuiz/${match[1]}/${match[2] || 1}`, baseUrl) }, 'html-regex');
    }

    const resultRe = /https?:\\?\/\\?\/[^"'<>\s]*examination\.xuetangx\.com[^"'<>\s]*\/result\/[^"'<>\s]+/g;
    while ((match = resultRe.exec(decoded))) {
      const url = match[0].replace(/\\/g, '');
      mergePaper({ paperId: inferPaperIdFromUrl(url), url, urls: [url], type: 20 }, 'html-regex');
    }
  }

  function harvestPapersFromAny(value, sourceUrl = '') {
    if (!value) return;
    let walked = 0;
    const seen = new WeakSet();
    const contextPaper = parsePaperFromUrl(sourceUrl) || {};
    const walk = (node, depth) => {
      if (!node || walked > MAX_WALK_NODES || depth > 8) return;
      walked += 1;
      if (typeof node === 'string') {
        if (/quizSummary|quizResult|studentQuiz|\/exam\/|\/result\/|examination\.xuetangx\.com/i.test(node)) scanTextForPaperUrls(node, sourceUrl || location.href);
        return;
      }
      if (Array.isArray(node)) {
        node.forEach((item) => walk(item, depth + 1));
        return;
      }
      if (typeof node !== 'object') return;
      if (seen.has(node)) return;
      seen.add(node);
      const paper = objectToPaper(node, contextPaper, sourceUrl);
      if (paper) mergePaper(paper, sourceUrl || 'captured-json');
      Object.values(node).forEach((child) => walk(child, depth + 1));
    };
    walk(value, 0);
  }

  function objectToPaper(obj, contextPaper, sourceUrl) {
    if (!obj || typeof obj !== 'object') return null;
    const type = Number(obj.type ?? obj.activity_type ?? obj.activityType ?? obj.leaf_type ?? 0);
    const hasPaperSignal = [4, 5, 20].includes(type)
      || 'quiz_id' in obj || 'quizId' in obj || 'exam_id' in obj || 'examId' in obj
      || /quiz|exam|paper|result/i.test(String(obj.url || obj.result_url || obj.resultUrl || sourceUrl || ''));
    if (!hasPaperSignal) return null;
    const paperId = stringId(firstValue(obj, ['paperId', 'paper_id', 'quiz_id', 'quizId', 'exam_id', 'examId']) || ([4, 5, 20].includes(type) ? obj.courseware_id : '') || contextPaper.paperId);
    const urls = unique([
      obj.url, obj.href, obj.result_url, obj.resultUrl, obj.report_url, obj.reportUrl,
      contextPaper.url, sourceUrl
    ].filter(Boolean).map((url) => absoluteUrl(url)));
    if (!paperId && !urls.length) return null;
    return {
      classroomId: stringId(firstValue(obj, ['classroomId', 'classroom_id']) || contextPaper.classroomId || getClassroomId()),
      paperId,
      activityId: stringId(firstValue(obj, ['activityId', 'activity_id']) || ([4, 5, 20].includes(type) ? obj.id : '') || contextPaper.activityId),
      title: oneLine(firstValue(obj, ['title', 'name', 'quiz_name', 'exam_name', 'paper_name']) || ''),
      type: type || contextPaper.type || 5,
      status: obj.status,
      url: urls[0] || '',
      urls,
      time: obj.time || obj.start_time || obj.create_time || ''
    };
  }

  async function fetchText(url) {
    const absolute = absoluteUrl(url);
    if (typeof GM_xmlhttpRequest === 'function') {
      try {
        return await new Promise((resolve, reject) => {
          GM_xmlhttpRequest({
            method: 'GET',
            url: absolute,
            timeout: 60000,
            anonymous: false,
            withCredentials: true,
            headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
            onload: (response) => {
              if (response.status >= 200 && response.status < 400) resolve(String(response.responseText || ''));
              else reject(new Error(`页面下载失败 HTTP ${response.status}: ${absolute}`));
            },
            onerror: () => reject(new Error(`页面下载失败：${absolute}`)),
            ontimeout: () => reject(new Error(`页面下载超时：${absolute}`))
          });
        });
      } catch (error) {
        console.warn('[YKT paper] GM_xmlhttpRequest page fetch failed, fallback fetch', error);
      }
    }
    const response = await fetch(absolute, { credentials: 'include' });
    if (!response.ok) throw new Error(`页面下载失败 HTTP ${response.status}: ${absolute}`);
    return response.text();
  }

  function sameOrigin(url) {
    try { return new URL(url, location.href).origin === location.origin; } catch (_) { return false; }
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function cloneClean(el, base = location.href) {
    if (!el) return null;
    const clone = el.cloneNode(true);
    clone.querySelectorAll('script,style,svg,.MathJax_Preview,.dot,.el-icon-check,.el-icon-close').forEach((node) => node.remove());
    clone.querySelectorAll('[style]').forEach((node) => node.removeAttribute('style'));
    // 只清理导出副本里的“不懂”，不动真实页面按钮。
    clone.querySelectorAll('button,a,span,label,div,li,p').forEach((node) => {
      if (oneLine(node.textContent) === '不懂' && node.children.length <= 2) node.remove();
    });
    clone.querySelectorAll('img').forEach((img) => {
      const src = img.getAttribute('src') || img.getAttribute('data-src') || '';
      if (src) img.setAttribute('src', absoluteUrl(src, base));
    });
    return clone;
  }

  function nodeToMarkdown(node, base = location.href) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    const el = node;
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'svg', 'noscript'].includes(tag)) return '';
    if (el.classList.contains('MathJax_Preview') || el.classList.contains('dot')) return '';
    if (oneLine(el.textContent) === '不懂' && el.children.length <= 2) return '';
    if (tag === 'br') return '\n';
    if (tag === 'img') {
      const src = absoluteUrl(el.getAttribute('src') || el.getAttribute('data-src') || '', base);
      const alt = oneLine(el.getAttribute('alt') || 'image');
      return src ? `![${alt}](${src})` : '';
    }
    const children = Array.from(el.childNodes).map((child) => nodeToMarkdown(child, base)).join('');
    const text = normalizeText(children);
    if (el.classList.contains('blank-item-dynamic')) return text ? `【${text}】` : '【】';
    if (['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(tag)) return text ? `${text}\n` : '';
    if (tag === 'li') return text;
    if (tag === 'td' || tag === 'th') return `${text} | `;
    if (tag === 'tr') return `${text}\n`;
    if (tag === 'table') return `\n${text}\n`;
    return children;
  }

  function elementToMarkdown(el, base = location.href) {
    const clone = cloneClean(el, base);
    return normalizeText(nodeToMarkdown(clone, base));
  }

  function elementToHtml(el, base = location.href) {
    const clone = cloneClean(el, base);
    return clone ? clone.innerHTML.trim() : '';
  }

  function parseType(raw) {
    const text = oneLine(raw);
    const match = text.match(/^(\d+)\s*[.．]\s*([^（(\s]+)\s*(?:[（(]([^）)]*)[）)])?/);
    return { raw: text, number: match ? Number(match[1]) : null, type: match ? match[2] : '', points: match ? (match[3] || '') : '' };
  }

  function parseScore(raw) {
    const text = oneLine(raw);
    const match = text.match(/本题得分\s*[:：]\s*(.+)$/);
    return match ? match[1].trim() : text;
  }

  function getOptionLabel(li, fallbackIndex) {
    const input = li.querySelector('input[value]');
    const explicit = input && oneLine(input.value);
    if (explicit) return explicit;
    const labelNode = li.querySelector('.radioInput,.checkboxInput,.optionInput');
    const labelText = oneLine(labelNode && labelNode.textContent).match(/[A-Z]/i);
    if (labelText) return labelText[0].toUpperCase();
    const textMatch = oneLine(li.textContent).match(/^([A-Z])\b/i);
    if (textMatch) return textMatch[1].toUpperCase();
    return String.fromCharCode(65 + fallbackIndex);
  }

  function extractOptions(item, base = location.href) {
    const body = item.querySelector('.item-body') || item;
    const optionLists = Array.from(body.querySelectorAll('ul'))
      .filter((ul) => !ul.closest('.item-footer'))
      .filter((ul) => /radio|checkbox|option|list-unstyled/.test(ul.className || '') || ul.querySelector('input, .radioInput, .checkboxInput'));
    const lis = optionLists.flatMap((ul) => Array.from(ul.children).filter((node) => node.matches && node.matches('li')));
    return lis.map((li, idx) => {
      const label = getOptionLabel(li, idx);
      const textNode = li.querySelector('.radioText,.checkboxText,.optionText') || li;
      const text = elementToMarkdown(textNode, base).replace(new RegExp(`^${label}\\s*`), '').trim();
      const labelEl = li.querySelector('[role="radio"],[role="checkbox"],label') || li;
      const selected = !!(
        li.querySelector('input:checked')
        || li.querySelector('.is-checked')
        || labelEl.classList.contains('is-checked')
        || labelEl.getAttribute('aria-checked') === 'true'
      );
      const correctMark = !!li.querySelector('.dot-success,.el-icon-check');
      const wrongMark = !!li.querySelector('.dot-danger,.dot-error,.el-icon-close');
      return { label, text, selected, correctMark, wrongMark, markdown: `${label}. ${text}`, html: elementToHtml(textNode, base) };
    });
  }

  function extractCorrectAnswer(item) {
    const footer = item.querySelector('.item-footer--header');
    if (!footer) return { text: '', parts: [] };
    const fillParts = Array.from(footer.querySelectorAll('.problem-options li')).map((li) => oneLine(li.textContent)).filter(Boolean);
    if (fillParts.length) return { text: fillParts.join('；'), parts: fillParts };
    const spans = Array.from(footer.querySelectorAll('span')).map((span) => oneLine(span.textContent)).filter(Boolean);
    const idx = spans.findIndex((text) => /^正确答案[:：]?$/.test(text));
    if (idx >= 0 && spans.slice(idx + 1).length) {
      const parts = spans.slice(idx + 1).filter((text) => !/^正确答案[:：]?$/.test(text));
      return { text: parts.join('；'), parts };
    }
    const text = oneLine(footer.textContent).replace(/^正确答案\s*[:：]\s*/, '');
    return { text, parts: text ? [text] : [] };
  }

  function extractUserAnswer(item, options, base = location.href) {
    const body = item.querySelector('.item-body') || item;
    const subjectAnswer = body.querySelector('.subject-answer');
    if (subjectAnswer) {
      const text = elementToMarkdown(subjectAnswer, base);
      return { text, parts: text ? [text] : [], kind: 'subjective' };
    }
    const blanks = Array.from(body.querySelectorAll('.blank-item-dynamic')).map((el) => oneLine(el.textContent)).filter(Boolean);
    if (blanks.length) return { text: blanks.map((v, i) => `填空${i + 1}: ${v}`).join('；'), parts: blanks, kind: 'blank' };
    const selected = options.filter((option) => option.selected);
    if (selected.length) return { text: selected.map((option) => option.label).join(','), parts: selected.map((option) => option.markdown), kind: 'choice' };
    return { text: '', parts: [], kind: '' };
  }

  function extractQuestion(item, index, base = location.href) {
    const typeInfo = parseType(item.querySelector('.item-type')?.textContent || '');
    const body = item.querySelector('.item-body') || item;
    const questionEl = body.querySelector(':scope > h4') || body.querySelector('h4') || body;
    const options = extractOptions(item, base);
    const correct = extractCorrectAnswer(item);
    const userAnswer = extractUserAnswer(item, options, base);
    const gradeText = parseScore(item.querySelector('.grade')?.textContent || '');
    return {
      index: typeInfo.number || index + 1,
      type: typeInfo.type,
      points: typeInfo.points,
      header: typeInfo.raw,
      question: elementToMarkdown(questionEl, base),
      questionHtml: elementToHtml(questionEl, base),
      options,
      userAnswer,
      correctAnswer: correct,
      score: gradeText
    };
  }

  function extractPaperFromDocument(doc = document, url = location.href, titleHint = '') {
    const items = getPaperResultItems(doc);
    if (!items.length) throw new Error('未找到试卷题目 DOM（.result_item / .question-item）。请先进入雨课堂/学堂在线考试结果页，并等待题目加载完成。');
    const title = oneLine(doc.querySelector('.header-title')?.textContent) || oneLine(titleHint) || doc.title || '雨课堂试卷';
    const duration = oneLine(doc.querySelector('.head-time')?.textContent || '');
    const questionCountText = oneLine(doc.querySelector('.aside-num')?.textContent || '');
    return {
      title,
      url,
      exportedAt: new Date().toISOString(),
      duration,
      questionCountText,
      totalQuestions: items.length,
      questions: items.map((item, index) => extractQuestion(item, index, url))
    };
  }

  function filterPaperForOutput(paper) {
    return Object.assign({}, paper, {
      settings: {
        includeCorrectAnswer: settings.includeCorrectAnswer,
        includeUserAnswer: settings.includeUserAnswer,
        includeScore: settings.includeScore
      },
      questions: (paper.questions || []).map((q) => {
        const out = Object.assign({}, q);
        if (!settings.includeUserAnswer) delete out.userAnswer;
        if (!settings.includeCorrectAnswer) delete out.correctAnswer;
        if (!settings.includeScore) delete out.score;
        return out;
      })
    });
  }

  function paperQuestionToMarkdown(q) {
    const lines = [];
    const points = q.points ? `（${q.points}）` : '';
    lines.push(`## ${q.index}. ${q.type || '题目'}${points}`);
    lines.push('');
    lines.push(q.question || '');
    lines.push('');
    if (q.options && q.options.length) {
      for (const opt of q.options) {
        const marker = opt.selected ? '[x]' : '[ ]';
        lines.push(`- ${marker} ${opt.label}. ${opt.text}`);
      }
      lines.push('');
    }
    if (settings.includeUserAnswer && q.userAnswer && q.userAnswer.text) lines.push(`**我的答案：** ${q.userAnswer.parts && q.userAnswer.parts.length > 1 ? q.userAnswer.parts.join('；') : q.userAnswer.text}`);
    if (settings.includeCorrectAnswer && q.correctAnswer && q.correctAnswer.text) lines.push(`**正确答案：** ${q.correctAnswer.text}`);
    if (settings.includeScore && q.score) lines.push(`**本题得分：** ${q.score}`);
    lines.push('');
    return lines.join('\n');
  }

  function paperToMarkdown(paper) {
    const lines = [];
    lines.push(`# ${paper.title}`);
    lines.push('');
    lines.push(`- 来源：${paper.url}`);
    lines.push(`- 导出时间：${new Date(paper.exportedAt).toLocaleString()}`);
    if (paper.duration) lines.push(`- ${paper.duration}`);
    if (paper.questionCountText) lines.push(`- 题目数：${paper.questionCountText}`);
    lines.push(`- 导出设置：${[
      settings.includeUserAnswer ? '我的答案' : '',
      settings.includeCorrectAnswer ? '正确答案' : '',
      settings.includeScore ? '本题得分' : ''
    ].filter(Boolean).join(' / ') || '仅题目'}`);
    lines.push('');
    lines.push(...paper.questions.map(paperQuestionToMarkdown));
    return lines.join('\n').replace(/\n{4,}/g, '\n\n\n');
  }

  function paperToHtml(paper) {
    const questionHtml = paper.questions.map((q) => {
      const options = q.options.length ? `<ol class="options" type="A">${q.options.map((o) => `<li class="${o.selected ? 'selected' : ''}">${o.selected ? '<strong>[我的答案]</strong> ' : ''}${o.html || escapeHtml(o.text)}</li>`).join('')}</ol>` : '';
      const user = settings.includeUserAnswer && q.userAnswer && q.userAnswer.text ? `<p><strong>我的答案：</strong>${escapeHtml(q.userAnswer.parts && q.userAnswer.parts.length > 1 ? q.userAnswer.parts.join('；') : q.userAnswer.text)}</p>` : '';
      const correct = settings.includeCorrectAnswer && q.correctAnswer && q.correctAnswer.text ? `<p><strong>正确答案：</strong>${escapeHtml(q.correctAnswer.text)}</p>` : '';
      const score = settings.includeScore && q.score ? `<p><strong>本题得分：</strong>${escapeHtml(q.score)}</p>` : '';
      return `<section class="question"><h2>${q.index}. ${escapeHtml(q.type || '题目')}${q.points ? `（${escapeHtml(q.points)}）` : ''}</h2><div class="stem">${q.questionHtml || escapeHtml(q.question)}</div>${options}<div class="meta">${user}${correct}${score}</div></section>`;
    }).join('\n');
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(paper.title)}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,"PingFang SC","Microsoft YaHei",sans-serif;line-height:1.7;color:#1f2937;max-width:920px;margin:32px auto;padding:0 20px;background:#fff}
h1{font-size:28px;margin-bottom:8px}.paper-meta{color:#6b7280;border-bottom:1px solid #e5e7eb;padding-bottom:16px}.question{border-bottom:1px solid #e5e7eb;padding:20px 0}.question h2{font-size:20px}.stem p{margin:.3em 0}.options{padding-left:28px}.options li{margin:8px 0}.options li.selected{background:#ecfdf5;border-left:4px solid #10b981;padding:4px 8px}.meta{background:#f9fafb;border-radius:8px;padding:10px 14px;margin-top:12px}.meta:empty{display:none}.meta p{margin:4px 0}img{max-width:100%;height:auto}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:4px 8px}
@media print{body{max-width:none;margin:0}.question{break-inside:avoid}}
</style>
</head>
<body>
<h1>${escapeHtml(paper.title)}</h1>
<div class="paper-meta">
<p>来源：${escapeHtml(paper.url)}</p>
<p>导出时间：${escapeHtml(new Date(paper.exportedAt).toLocaleString())}</p>
${paper.duration ? `<p>${escapeHtml(paper.duration)}</p>` : ''}
${paper.questionCountText ? `<p>题目数：${escapeHtml(paper.questionCountText)}</p>` : ''}
</div>
${questionHtml}
</body>
</html>`;
  }

  function downloadPaperManifest(rows, errors = []) {
    const classroomId = getClassroomId();
    const payload = {
      exportedAt: new Date().toISOString(),
      classroomId,
      paperFormat: settings.paperFormat,
      includeCorrectAnswer: settings.includeCorrectAnswer,
      includeUserAnswer: settings.includeUserAnswer,
      includeScore: settings.includeScore,
      totalPaper: rows.length,
      errors,
      files: rows
    };
    triggerDownload(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }), `雨课堂试卷下载索引-${classroomId || 'classroom'}-${timestamp()}.json`);
  }

  async function downloadCurrentLesson() {
    const current = parseLessonFromCurrentUrl();
    if (!current || !current.lessonId) {
      throw new Error('当前页不是 student-lesson-report / studentCards / lesson/student 课堂页；请在 studentLog 页点“批量下载全部课堂”。');
    }
    mergeLesson(current, 'current-url');
    state.manifest = [];
    await downloadLesson(getLesson(current.lessonId), 1, 1);
    if (settings.saveIndex && state.manifest.length) downloadManifest(state.manifest);
  }

  async function downloadAllLessons() {
    state.errors = [];
    const lessons = await scanLessons({ fetchLog: true });
    if (!lessons.length) throw new Error('没有可下载的课堂。请确认已登录，并在 studentLog 页面先加载出课堂记录。');
    const selectedLessons = await chooseItemsForExport('lesson', lessons);
    if (!selectedLessons.length) throw new Error('没有选择任何课件，已取消导出。');

    state.manifest = [];
    state.errors = [];
    const normalLessons = selectedLessons.filter((lesson) => !isStudentCardsLesson(lesson));
    const cardLessons = selectedLessons.filter(isStudentCardsLesson);

    for (let i = 0; i < normalLessons.length; i += 1) {
      const lesson = normalLessons[i];
      try {
        await downloadLesson(lesson, i + 1, normalLessons.length);
      } catch (error) {
        const message = `课堂 ${i + 1}/${normalLessons.length} ${lesson.title || lesson.lessonId} 失败：${error.message || error}`;
        console.error('[YKT courseware]', message, error);
        state.errors.push(message);
        setStatus(`${message}\n继续处理后续课堂…`, 'error');
      }
      if (settings.delayMs > 0 && i < normalLessons.length - 1) await sleep(settings.delayMs);
    }

    if (settings.saveIndex && (state.manifest.length || state.errors.length)) downloadManifest(state.manifest, state.errors);
    if (cardLessons.length) {
      await startCoursewareQueueExport(cardLessons);
      setStatus(`常规课件完成：课堂 ${normalLessons.length} 个，PDF ${state.manifest.length} 份。\nstudentCards 课件 ${cardLessons.length} 个已打开队列，会在新页面自动渲染保存。`, 'ok');
      return;
    }
    const failed = state.errors.length ? `；失败 ${state.errors.length} 个，详见索引/控制台` : '';
    setStatus(`批量完成：课堂 ${normalLessons.length} 个，PDF ${state.manifest.length} 份${failed}`, state.errors.length ? 'error' : 'ok');
  }

  async function downloadLesson(lesson, lessonIndex, totalLessons) {
    if (!lesson || !lesson.lessonId) throw new Error('缺少 lesson_id');
    const prefix = `[${lessonIndex}/${totalLessons}] ${lesson.title || lesson.lessonId}`;
    setStatus(`${prefix}\n正在读取课件列表…`);

    if (isStudentCardsLesson(lesson)) {
      return downloadStudentCardsCourseware(lesson, lessonIndex, totalLessons);
    }

    const context = await fetchLessonContext(lesson);
    const mergedLesson = Object.assign({}, lesson, context.lessonPatch || {});
    mergeLesson(mergedLesson, 'lesson-info');

    const presentations = collectPresentations(mergedLesson, context);
    if (!presentations.length) {
      throw new Error(`${prefix} 没有发现 presentationId；可能该课堂没有课件，或未取得报告权限。`);
    }

    for (let i = 0; i < presentations.length; i += 1) {
      const presentation = presentations[i];
      setStatus(`${prefix}\n正在读取课件 ${i + 1}/${presentations.length}：${presentation.title || presentation.presentationId}`);
      const detail = await fetchPptDetail(mergedLesson.lessonId, presentation.presentationId, mergedLesson);
      const slides = extractSlides(detail, settings.visibleOnly);
      if (!slides.length) {
        state.errors.push(`${mergedLesson.title || mergedLesson.lessonId} / ${presentation.title || presentation.presentationId}: 无可导出页面`);
        continue;
      }

      const detailTitle = extractTitle(detail);
      const lessonTitle = safeFilename(mergedLesson.title || context.courseName || `课堂${mergedLesson.lessonId}`);
      const pptTitle = safeFilename(detailTitle || presentation.title || `课件${i + 1}`);
      const filePrefix = totalLessons > 1 ? `${padNumber(lessonIndex, totalLessons)}_` : '';
      const filename = `${filePrefix}${lessonTitle}_${padNumber(i + 1, presentations.length)}_${pptTitle}.pdf`;

      await createPdfFromImages(slides.map((slide) => slide.url), {
        filename,
        quality: settings.pdfQuality,
        onProgress: (msg) => setStatus(`${prefix}\n课件 ${i + 1}/${presentations.length}：${pptTitle}\n${msg}`)
      });

      state.manifest.push({
        lessonIndex,
        totalLessons,
        lessonId: mergedLesson.lessonId,
        classroomId: mergedLesson.classroomId || '',
        activityId: mergedLesson.activityId || '',
        lessonTitle: mergedLesson.title || '',
        presentationIndex: i + 1,
        presentationId: presentation.presentationId,
        presentationTitle: detailTitle || presentation.title || '',
        slideCount: slides.length,
        filename,
        url: mergedLesson.url || ''
      });

      if (settings.delayMs > 0 && i < presentations.length - 1) await sleep(settings.delayMs);
    }
  }

  async function downloadStudentCardsCourseware(lesson, lessonIndex, totalLessons, options = {}) {
    const prefix = `[${lessonIndex}/${totalLessons}] ${lesson.title || lesson.lessonId}`;
    if (!isCurrentStudentCardsPage(lesson)) {
      throw new Error(`${prefix} 是 studentCards HTML 课件，需要打开对应课件页渲染；请用“批量下载课件”队列打开，或进入该课件页后点“当前课堂课件”。`);
    }

    setStatus(`${prefix}\n等待 studentCards 课件弹窗/页面加载…`);
    tryAutoOpenStudentCardsPpt();
    const payload = await waitForCoursewareSlides(45000);
    const title = safeFilename(getOpenedDialogTitle() || lesson.title || `课件${lesson.lessonId}`, `课件${lesson.lessonId}`);
    const filePrefix = totalLessons > 1 ? `${padNumber(lessonIndex, totalLessons)}_` : '';
    const filename = `${filePrefix}${title}.pdf`;

    if (payload.domSlides.length) {
      await createPdfFromDomSlides(payload.domSlides, {
        filename,
        quality: settings.pdfQuality,
        onProgress: (msg) => setStatus(`正在导出已打开的 HTML 课件预览\n${msg}`)
      });
    } else if (payload.imageUrls.length) {
      await createPdfFromImages(payload.imageUrls, {
        filename,
        quality: settings.pdfQuality,
        onProgress: (msg) => setStatus(`${prefix}\n图片课件导出：${title}\n${msg}`)
      });
    } else {
      throw new Error('没有找到可导出的 studentCards 课件页；请等待页面加载完成，或先打开课件预览。');
    }

    const saved = {
      lessonIndex,
      totalLessons,
      lessonId: lesson.lessonId,
      classroomId: lesson.classroomId || '',
      activityId: lesson.activityId || '',
      lessonTitle: title,
      presentationIndex: 1,
      presentationId: lesson.lessonId,
      presentationTitle: title,
      slideCount: payload.domSlides.length || payload.imageUrls.length,
      filename,
      url: location.href,
      kind: 'studentCards'
    };
    if (!options.skipStateManifest) state.manifest.push(saved);
    return saved;
  }

  async function startCoursewareQueueExport(lessons) {
    const items = lessons
      .map((lesson, idx) => {
        const normalized = normalizeLesson(lesson);
        const url = normalized && (normalized.url || buildStudentCardsUrl(normalized.classroomId, normalized.lessonId, normalized.activityId, lesson));
        return normalized && url ? Object.assign({}, normalized, {
          queueId: `${Date.now()}-${idx}-${normalized.lessonId || idx}`,
          index: idx + 1,
          total: lessons.length,
          url,
          urls: [url],
          status: 'pending'
        }) : null;
      })
      .filter(Boolean);

    if (!items.length) throw new Error('没有可打开的 studentCards 课件 URL；请先在页面中打开过这类课件，让脚本捕获真实链接。');

    const queue = {
      id: `courseware-${timestamp()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
      autoClose: true,
      settings: pickCoursewareSettings(),
      items
    };
    setStoredJson(COURSEWARE_QUEUE_KEY, queue);

    setStatus(`已建立 studentCards 课件导出队列：${items.length} 个。\n将逐个打开课件页，页面加载出 PPT 后会自动渲染并保存 PDF。`);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      openExportTab(item.url);
      item.status = 'opened';
      item.openedAt = new Date().toISOString();
      setStoredJson(COURSEWARE_QUEUE_KEY, queue);
      setStatus(`正在打开 studentCards 课件 ${i + 1}/${items.length}：${item.title || item.lessonId || item.url}\n如果浏览器拦截弹窗/多文件下载，请点允许。`);
      await sleep(Math.max(650, settings.delayMs || 0));
    }
    setStatus(`studentCards 课件队列已打开 ${items.length} 个页面。\n每个课件页会自动导出；若页面停留未导出，请确认课件弹窗已加载。`, 'ok');
  }

  function pickCoursewareSettings() {
    return {
      visibleOnly: settings.visibleOnly,
      saveIndex: settings.saveIndex,
      pdfQuality: settings.pdfQuality,
      delayMs: settings.delayMs
    };
  }

  async function processCoursewareQueueIfNeeded() {
    const queue = getStoredJson(COURSEWARE_QUEUE_KEY, null);
    if (!queue || !Array.isArray(queue.items) || !queue.items.length) return;
    if (!/\/studentCards\//i.test(location.href)) return;
    const item = matchCoursewareQueueItem(queue, location.href);
    if (!item || item.status === 'done') return;

    setStatus(`检测到 studentCards 课件导出队列：${item.title || item.lessonId || item.url}\n等待课件加载…`);
    const oldSettings = pickCoursewareSettings();
    Object.assign(settings, queue.settings || {});
    try {
      const lesson = normalizeLesson(Object.assign({}, parseLessonFromCurrentUrl() || {}, item));
      const saved = await downloadStudentCardsCourseware(lesson, item.index || 1, item.total || queue.items.length, { skipStateManifest: true });
      Object.assign(item, saved, { status: 'done', exportedAt: new Date().toISOString() });
      setStoredJson(COURSEWARE_QUEUE_KEY, queue);
      maybeDownloadCoursewareQueueManifest(queue);
      setStatus(`studentCards 课件已自动导出：${saved.filename}`, 'ok');
      if (queue.autoClose) setTimeout(() => window.close(), 1600);
    } catch (error) {
      item.status = 'failed';
      item.error = error.message || String(error);
      item.failedAt = new Date().toISOString();
      setStoredJson(COURSEWARE_QUEUE_KEY, queue);
      maybeDownloadCoursewareQueueManifest(queue);
      setStatus(`studentCards 课件自动导出失败：${item.error}`, 'error');
    } finally {
      Object.assign(settings, oldSettings);
      syncSettingsToPanel(document.getElementById(PANEL_ID));
    }
  }

  function matchCoursewareQueueItem(queue, url) {
    const normalized = normalizeUrlForCompare(url);
    const current = parseLessonFromUrl(url);
    return queue.items.find((item) => {
      if (item.status === 'done' || item.status === 'failed') return false;
      if (current && current.lessonId && item.lessonId && String(current.lessonId) === String(item.lessonId)) {
        if (!item.activityId || !current.activityId || String(item.activityId) === String(current.activityId)) return true;
      }
      return (item.urls || [item.url]).some((candidate) => normalizeUrlForCompare(candidate) === normalized);
    });
  }

  function maybeDownloadCoursewareQueueManifest(queue) {
    if (!queue.settings || !queue.settings.saveIndex) return;
    const finished = queue.items.every((item) => item.status === 'done' || item.status === 'failed');
    if (!finished || queue.manifestDownloaded) return;
    queue.manifestDownloaded = true;
    setStoredJson(COURSEWARE_QUEUE_KEY, queue);
    const rows = queue.items.filter((item) => item.status === 'done');
    const errors = queue.items.filter((item) => item.status === 'failed').map((item) => `${item.title || item.lessonId || item.url}: ${item.error || 'failed'}`);
    downloadManifest(rows, errors);
  }

  async function fetchLessonContext(lesson) {
    const params = apiParams({ lesson_id: lesson.lessonId }, lesson);
    const context = { info: null, overview: null, review: null, basic: null, lessonPatch: {}, courseName: '' };

    context.info = await safeApiJson(API.lessonInfo, params);
    if (!context.info) context.basic = await safeApiJson(API.lessonBasic, params);
    context.overview = await safeApiJson(API.overview, params);

    const source = context.info || context.basic || context.overview || {};
    const courseName = source.courseName || source.course_name || source.name || source.title || '';
    const lessonTitle = source.lessonName || source.lesson_name || source.title || source.name || '';
    context.courseName = oneLine(courseName);
    context.lessonPatch = {
      title: lesson.title || oneLine(lessonTitle || courseName),
      classroomId: lesson.classroomId || stringId(source.classroomId || source.classroom_id),
      activityId: lesson.activityId || stringId(source.activityId || source.activity_id)
    };

    // overview 通常已足够。只有没拿到课件 ID 时再查 review，减少请求。
    if (!hasPresentationHint(context.info) && !hasPresentationHint(context.overview) && (!lesson.presentationIds || !lesson.presentationIds.length)) {
      context.review = await safeApiJson(API.review, params);
    }
    return context;
  }

  async function safeApiJson(path, params) {
    try { return await apiJson(path, params); } catch (error) {
      console.warn('[YKT courseware] API failed', path, error);
      return null;
    }
  }

  async function fetchPptDetail(lessonId, presentationId, lesson) {
    const variants = [
      [API.stuPpt, { lesson_id: lessonId, presentationId }],
      [API.stuPpt, { lesson_id: lessonId, presentation_id: presentationId }],
      [API.teacherPpt, { lesson_id: lessonId, presentationId }],
      [API.v3Presentation, { lesson_id: lessonId, presentation_id: presentationId }],
      [API.v3Presentation, { lessonId, presentationId }]
    ];

    let lastError = null;
    for (const [path, params] of variants) {
      try {
        const data = await apiJson(path, apiParams(params, lesson));
        if (extractSlides(data, false).length) return data;
        lastError = new Error(`${path} 没有返回 slideList`);
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`课件详情读取失败：lesson_id=${lessonId}, presentationId=${presentationId}${lastError ? `；${lastError.message || lastError}` : ''}`);
  }

  async function apiJson(path, params = {}, options = {}) {
    const method = options.method || 'GET';
    const url = new URL(path, location.origin);
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest'
    };
    const csrf = getCookie('csrftoken') || getCookie('csrf_token') || getCookie('ykt_csrf_token');
    if (csrf) headers['X-CSRFToken'] = csrf;

    let body;
    if (method.toUpperCase() === 'GET') {
      Object.entries(params || {}).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
      });
    } else {
      headers['Content-Type'] = 'application/json;charset=UTF-8';
      body = JSON.stringify(params || {});
    }

    const response = await fetch(url.href, { method, headers, body, credentials: 'include' });
    const text = await response.text();
    if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${text.slice(0, 160)}`);
    let json;
    try { json = JSON.parse(text); } catch (_) { throw new Error(`${path} 返回不是 JSON`); }
    captureTextResponse(url.href, text);
    if (options.tolerateApiError) {
      try {
        assertApiOk(json, path);
      } catch (error) {
        const unwrapped = unwrapApiResponse(json);
        if (hasUsableApiPayload(unwrapped)) {
          console.warn('[YKT api] tolerate API error with usable payload', path, error);
          return unwrapped;
        }
        throw error;
      }
      return unwrapApiResponse(json);
    }
    assertApiOk(json, path);
    return unwrapApiResponse(json);
  }

  function hasUsableApiPayload(value) {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.length > 0;
    if (Array.isArray(value.activities) || Array.isArray(value.data) || Array.isArray(value.results) || Array.isArray(value.list)) return true;
    return Object.keys(value).length > 0 && !('errcode' in value && !('data' in value));
  }

  function assertApiOk(json, path) {
    if (!json || typeof json !== 'object') return;
    const code = json.code;
    const errcode = json.errcode;
    if (json.success === false) throw new Error(`${path}: ${json.msg || json.message || 'success=false'}`);
    if (code !== undefined && ![0, 200, '0', '200'].includes(code)) throw new Error(`${path}: ${json.msg || json.message || `code=${code}`}`);
    if (errcode !== undefined && ![0, '0'].includes(errcode)) throw new Error(`${path}: ${json.msg || json.message || `errcode=${errcode}`}`);
  }

  function unwrapApiResponse(json) {
    let current = json;
    for (let i = 0; i < 6; i += 1) {
      if (!current || typeof current !== 'object') break;
      if ('errcode' in current && 'data' in current) { current = current.data; continue; }
      if ('code' in current && 'data' in current) { current = current.data; continue; }
      if ('success' in current && 'data' in current) { current = current.data; continue; }
      if ('value' in current && Object.keys(current).length <= 4) { current = current.value; continue; }
      if ('result' in current && Object.keys(current).length <= 4) { current = current.result; continue; }
      break;
    }
    return current;
  }

  function apiParams(params, lesson = {}) {
    const out = Object.assign({}, params || {});
    const common = getCommonParams();
    ['university_id', 'platform_id'].forEach((key) => {
      if (common[key] && out[key] === undefined) out[key] = common[key];
    });
    const classroomId = lesson.classroomId || common.classroom_id || common.classroomId;
    if (classroomId && out.classroom_id === undefined) out.classroom_id = classroomId;
    return out;
  }

  function getCommonParams() {
    const query = new URLSearchParams(location.search || '');
    const get = (key) => {
      try {
        return query.get(key) || localStorage.getItem(key) || PAGE_WINDOW[key] || '';
      } catch (_) {
        return query.get(key) || '';
      }
    };
    return {
      university_id: get('university_id') || get('uv_id'),
      platform_id: get('platform_id'),
      classroom_id: get('classroom_id') || get('classroomId'),
      classroomId: get('classroomId') || get('classroom_id'),
      cid: get('cid') || get('course_id') || get('courseId')
    };
  }

  function getCookie(name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : '';
  }

  function collectPresentations(lesson, context) {
    const map = new Map();
    const add = (id, meta = {}) => {
      const presentationId = stringId(id);
      if (!presentationId) return;
      const prev = map.get(presentationId) || {};
      map.set(presentationId, Object.assign({}, prev, meta, { presentationId }));
    };

    (lesson.presentationIds || []).forEach((id, index) => add(id, { title: `课件${index + 1}` }));
    collectPresentationHintsFromAny(context.info, add);
    collectPresentationHintsFromAny(context.basic, add);
    collectPresentationHintsFromAny(context.overview, add);
    collectPresentationHintsFromAny(context.review, add);

    for (const item of capturedResponses) {
      if (String(item.url || '').includes(String(lesson.lessonId))) collectPresentationHintsFromAny(item.data, add);
    }

    return Array.from(map.values())
      .filter((item) => item.presentationId)
      .filter((item) => item.totalCount === undefined || Number(item.totalCount) !== 0)
      .sort((a, b) => (Number(a.index || a.order || 0) || 0) - (Number(b.index || b.order || 0) || 0))
      .map((item, index) => Object.assign({ title: `课件${index + 1}` }, item));
  }

  function hasPresentationHint(value) {
    let found = false;
    collectPresentationHintsFromAny(value, () => { found = true; });
    return found;
  }

  function collectPresentationHintsFromAny(value, add) {
    if (!value) return;
    let walked = 0;
    const seen = new WeakSet();
    const walk = (node, depth, keyName) => {
      if (!node || walked > MAX_WALK_NODES || depth > 8) return;
      walked += 1;
      if (Array.isArray(node)) {
        if (/presentationIds|presentation_ids/i.test(keyName || '')) {
          node.forEach((id, index) => {
            if (typeof id === 'string' || typeof id === 'number') add(id, { title: `课件${index + 1}`, index: index + 1 });
            else if (id && typeof id === 'object') add(firstValue(id, ['presentationId', 'presentation_id', 'id']), presentationMeta(id, index));
          });
        }
        node.forEach((item) => walk(item, depth + 1, keyName));
        return;
      }
      if (typeof node !== 'object') return;
      if (seen.has(node)) return;
      seen.add(node);

      const ids = node.presentationIds || node.presentation_ids || node.pptIds || node.ppt_ids;
      if (Array.isArray(ids)) ids.forEach((id, index) => add(id, { title: `课件${index + 1}`, index: index + 1 }));

      const directId = firstValue(node, ['presentationId', 'presentation_id', 'presentationid']);
      if (directId) add(directId, presentationMeta(node));

      Object.entries(node).forEach(([key, child]) => walk(child, depth + 1, key));
    };
    walk(value, 0, '');
  }

  function presentationMeta(obj, index = 0) {
    return {
      title: oneLine(firstValue(obj, ['title', 'name', 'presentationName', 'presentation_name', 'pptName', 'ppt_name']) || (index ? `课件${index + 1}` : '')),
      cover: firstValue(obj, ['cover', 'img', 'image', 'thumbnail', 'url']),
      totalCount: obj && (obj.totalCount ?? obj.total_count ?? obj.count),
      showPresentation: obj && (obj.showPresentation ?? obj.show_presentation),
      index: obj && (obj.index ?? obj.order ?? index + 1)
    };
  }

  function extractSlides(detail, visibleOnly) {
    const lists = [];
    const seen = new WeakSet();
    let walked = 0;

    const walk = (node, depth, keyName) => {
      if (!node || walked > MAX_WALK_NODES || depth > 8) return;
      walked += 1;
      if (Array.isArray(node)) {
        if (isLikelySlideList(node, keyName)) lists.push(node);
        node.forEach((item) => walk(item, depth + 1, keyName));
        return;
      }
      if (typeof node !== 'object') return;
      if (seen.has(node)) return;
      seen.add(node);
      Object.entries(node).forEach(([key, child]) => walk(child, depth + 1, key));
    };

    walk(detail, 0, '');
    const rawList = lists.sort((a, b) => b.length - a.length)[0] || [];
    return rawList
      .slice()
      .sort((a, b) => {
        const ai = Number(firstValue(a, ['index', 'page', 'pageNo', 'sort']) || 0);
        const bi = Number(firstValue(b, ['index', 'page', 'pageNo', 'sort']) || 0);
        return ai && bi ? ai - bi : 0;
      })
      .filter((slide) => !visibleOnly || slide.visible !== false && slide.is_visible !== false && slide.show !== false)
      .map((slide, index) => ({ index: Number(firstValue(slide, ['index', 'page', 'pageNo']) || index + 1), url: extractSlideImageUrl(slide) }))
      .filter((slide) => slide.url);
  }

  function isLikelySlideList(list, keyName) {
    if (!Array.isArray(list) || !list.length) return false;
    if (/slideList|slides|slide_list|pageList|pptList/i.test(keyName || '')) return true;
    const sample = list.slice(0, 5);
    return sample.some((item) => item && typeof item === 'object' && extractSlideImageUrl(item));
  }

  function extractSlideImageUrl(slide) {
    if (!slide || typeof slide !== 'object') return '';
    const preferred = firstValue(slide, [
      'cover', 'originUrl', 'originalUrl', 'origin_url', 'original_url',
      'url', 'imageUrl', 'image_url', 'imgUrl', 'img_url', 'image', 'img',
      'pic', 'picture', 'snapshot', 'thumb', 'thumbnail'
    ]);
    if (preferred) return absoluteUrl(preferred);

    const strings = [];
    const seen = new WeakSet();
    const walk = (node, depth) => {
      if (!node || depth > 4) return;
      if (typeof node === 'string') {
        strings.push(node);
        return;
      }
      if (typeof node !== 'object') return;
      if (seen.has(node)) return;
      seen.add(node);
      Object.values(node).forEach((child) => walk(child, depth + 1));
    };
    walk(slide, 0);
    const found = strings.find((s) => /^https?:\/\//i.test(s) && /\.(?:png|jpe?g|webp|gif)(?:[?#]|$)|yuketang|rainclassroom|aliyuncs|myqcloud/i.test(s));
    return found ? absoluteUrl(found) : '';
  }

  function extractTitle(detail) {
    if (!detail || typeof detail !== 'object') return '';
    const direct = firstValue(detail, ['title', 'name', 'presentationName', 'presentation_name', 'pptName', 'ppt_name']);
    if (direct) return oneLine(direct);
    const candidates = [];
    collectStringsByKey(detail, /title|name/i, candidates, 0, new WeakSet());
    return oneLine(candidates.find((s) => s && s.length <= 80) || '');
  }

  function collectStringsByKey(node, keyRe, out, depth, seen) {
    if (!node || depth > 5 || out.length > 30) return;
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    Object.entries(node).forEach(([key, value]) => {
      if (keyRe.test(key) && (typeof value === 'string' || typeof value === 'number')) out.push(String(value));
      else collectStringsByKey(value, keyRe, out, depth + 1, seen);
    });
  }

  async function downloadOpenedDialog() {
    setStatus('正在读取已打开的课件预览…\n请确认雨课堂原生课件弹窗/预览层仍然打开，且能看到幻灯片。');
    const payload = getCoursewareSlidePayload();
    if (!payload.imageUrls.length && !payload.domSlides.length) throw new Error('没有检测到已打开的课件预览。请先在雨课堂页面点击某个课件进入预览/弹窗，看到幻灯片后再点“保存已打开的课件预览”；如果还没打开预览，请使用“选择并批量保存课件”。');
    const title = safeFilename(getOpenedDialogTitle() || '雨课堂课件');
    if (payload.domSlides.length && (isStudentCardsPage() || !payload.imageUrls.length)) {
      await createPdfFromDomSlides(payload.domSlides, {
        filename: `${title}.pdf`,
        quality: settings.pdfQuality,
        onProgress: (msg) => setStatus(`正在导出已打开的 HTML 课件预览\n${msg}`)
      });
    } else {
      await createPdfFromImages(payload.imageUrls, {
        filename: `${title}.pdf`,
        quality: settings.pdfQuality,
        onProgress: (msg) => setStatus(`正在导出已打开的图片课件预览\n${msg}`)
      });
    }
  }

  function getOpenedDialogSlides() {
    const urls = [];
    getAccessibleDocuments(document).forEach((doc) => {
      const selector = [
        '.basePPTDialog .pptSwiper .swiper-slide > img',
        '.basePPTDialog .pptSwiper .swiper-slide img',
        '.basePPTDialog .pptSwiper .swiper-slide .ppt-img img',
        '.pptSwiper .swiper-slide > img',
        '.pptSwiper .swiper-slide img',
        '.pptSwiper .swiper-slide .ppt-img img',
        '[class*="pptSwiper"] .swiper-slide img',
        '[class*="pptSwiper"] .swiper-slide > img'
      ].join(',');
      doc.querySelectorAll(selector).forEach((img) => {
        if (!isLikelyFullSlideImage(img)) return;
        const url = bestImageUrl(img);
        if (url) urls.push(absoluteUrl(url, doc.location && doc.location.href));
      });
    });
    return unique(urls);
  }

  function getOpenedDialogDomSlides() {
    const nodes = [];
    getAccessibleDocuments(document).forEach((doc) => {
      const selector = [
        '.basePPTDialog .pptSwiper .swiper-slide .courseware.heightPriority',
        '.basePPTDialog .pptSwiper .swiper-slide .courseware',
        '.pptSwiper .swiper-slide .courseware.heightPriority',
        '.pptSwiper .swiper-slide .courseware',
        '.pptSwiper .swiper-slide [class*="courseware"]',
        '.swiper-slide [class*="courseware"][class*="heightPriority"]'
      ].join(',');
      doc.querySelectorAll(selector).forEach((el) => {
        if (isLikelyDomCoursewareSlide(el)) nodes.push(el);
      });
    });
    const uniqueNodes = uniqueElements(nodes);
    return uniqueNodes.filter((el) => !uniqueNodes.some((other) => other !== el && other.contains && other.contains(el)));
  }

  function getCoursewareSlidePayload() {
    const domSlides = getOpenedDialogDomSlides();
    const imageUrls = getOpenedDialogSlides();
    return { domSlides, imageUrls };
  }

  function waitForCoursewareSlides(timeoutMs = 45000) {
    const current = getCoursewareSlidePayload();
    if (current.domSlides.length || current.imageUrls.length) return Promise.resolve(current);
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const observer = new MutationObserver(() => {
        const payload = getCoursewareSlidePayload();
        if (payload.domSlides.length || payload.imageUrls.length || Date.now() - startedAt > timeoutMs) {
          observer.disconnect();
          resolve(payload);
        }
      });
      observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true });
      setTimeout(() => {
        observer.disconnect();
        resolve(getCoursewareSlidePayload());
      }, timeoutMs);
    });
  }

  function bestImageUrl(img) {
    if (!img) return '';
    const srcset = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-url') || '';
    if (srcset) return srcset;
    const rawSrcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
    if (!rawSrcset) return '';
    const candidates = rawSrcset.split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean);
    return candidates[candidates.length - 1] || '';
  }

  function isLikelyFullSlideImage(img) {
    if (!img) return false;
    if (img.closest && img.closest('.courseware, [class*="courseware"]')) return false;
    const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
    const width = img.naturalWidth || rect.width || parseFloat(img.getAttribute('width')) || 0;
    const height = img.naturalHeight || rect.height || parseFloat(img.getAttribute('height')) || 0;
    if (width < 240 || height < 140) return false;
    const ratio = width / Math.max(1, height);
    return ratio > 0.5 && ratio < 3.2;
  }

  function isLikelyDomCoursewareSlide(el) {
    if (!el || !el.ownerDocument) return false;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    const style = el.ownerDocument.defaultView ? el.ownerDocument.defaultView.getComputedStyle(el) : null;
    const width = rect.width || el.scrollWidth || parseFloat(style && style.width) || parseFloat(el.style && el.style.width) || 0;
    const height = rect.height || el.scrollHeight || parseFloat(style && style.height) || parseFloat(el.style && el.style.height) || 0;
    if (width >= 240 && height >= 140) return true;
    return !!el.querySelector('img,canvas,svg,video,.text,span,p,div');
  }

  function getOpenedDialogTitle() {
    for (const doc of getAccessibleDocuments(document)) {
      const el = doc.querySelector('.basePPTDialog .ppt_name, .ppt_name, [class*="ppt_name"], [class*="ppt-title"]');
      const text = oneLine(el && (el.innerText || el.textContent));
      if (text) return text;
    }
    return '';
  }

  function parseLessonFromCurrentUrl() {
    return parseLessonFromUrl(location.href);
  }

  function parseLessonFromUrl(url) {
    if (!url) return null;
    const href = absoluteUrl(url, location.href);
    let parsed;
    try { parsed = new URL(href, location.href); } catch (_) { return null; }
    const path = parsed.pathname;
    const queryClassroomId = parsed.searchParams.get('classroom_id') || parsed.searchParams.get('classroomId') || '';

    let match = path.match(/\/studentCards\/(\d+)\/(\d+)\/(\d+)(?:\/ppt)?/);
    if (match) return normalizeLesson({ classroomId: match[1], lessonId: match[2], activityId: match[3], type: 2, kind: 'studentCards', url: href });

    match = path.match(/\/student-lesson-report\/(\d+)\/(\d+)\/(\d+)/);
    if (match) return normalizeLesson({ classroomId: match[1], lessonId: match[2], activityId: match[3], type: 14, url: href });

    match = path.match(/\/student-v3\/(\d+)\/(\d+)\/(\d+)/) || path.match(/\/student\/(\d+)\/(\d+)\/(\d+)/);
    if (match) return normalizeLesson({ classroomId: match[1], lessonId: match[2], activityId: match[3], type: 3, url: href });

    match = path.match(/\/m\/v2\/lesson\/student\/(\d+)/);
    if (match) return normalizeLesson({ classroomId: queryClassroomId || getCommonParams().classroom_id || getCommonParams().classroomId || '', lessonId: match[1], type: 14, url: href });

    return null;
  }

  function parsePresentationFromUrl(url) {
    if (!url) return null;
    const href = absoluteUrl(url, location.href);
    let parsed;
    try { parsed = new URL(href, location.href); } catch (_) { return null; }
    const match = parsed.pathname.match(/\/m\/v2\/lesson\/student\/(\d+)\/presentation\/(\d+)/);
    if (!match) return null;
    return { lessonId: match[1], presentationId: match[2] };
  }

  function normalizeLesson(lesson) {
    if (!lesson) return null;
    const lessonId = stringId(lesson.lessonId || lesson.lesson_id || lesson.courseware_id || lesson.cards_id || lesson.cardsId || lesson.card_id || lesson.cardId);
    if (!lessonId) return null;
    const common = getCommonParams();
    const classroomId = stringId(lesson.classroomId || lesson.classroom_id || common.classroom_id || common.classroomId || '');
    const activityId = stringId(lesson.activityId || lesson.activity_id || lesson.id);
    const type = Number(lesson.type || 14);
    const defaultUrl = classroomId && activityId
      ? (type === 2
        ? buildStudentCardsUrl(classroomId, lessonId, activityId, lesson)
        : absoluteUrl(`/v2/web/student-lesson-report/${classroomId}/${lessonId}/${activityId}`))
      : '';
    return {
      classroomId,
      lessonId,
      activityId,
      title: oneLine(lesson.title || lesson.lessonName || lesson.lesson_name || lesson.name || ''),
      type,
      kind: lesson.kind || (type === 2 ? 'studentCards' : ''),
      url: lesson.url || defaultUrl,
      time: lesson.time || lesson.start_time || lesson.create_time || '',
      presentationIds: unique((lesson.presentationIds || lesson.presentation_ids || []).map(stringId).filter(Boolean))
    };
  }

  function isStudentCardsLesson(lesson) {
    if (!lesson) return false;
    return Number(lesson.type) === 2 || lesson.kind === 'studentCards' || /\/studentCards\//i.test(String(lesson.url || ''));
  }

  function isStudentCardsPage() {
    return /\/studentCards\//i.test(location.pathname);
  }

  function isCurrentStudentCardsPage(lesson) {
    if (!isStudentCardsPage()) return false;
    const current = parseLessonFromCurrentUrl();
    if (!current) return true;
    if (!lesson || !lesson.lessonId) return true;
    if (current.lessonId && String(current.lessonId) !== String(lesson.lessonId)) return false;
    if (lesson.activityId && current.activityId && String(current.activityId) !== String(lesson.activityId)) return false;
    return true;
  }

  function tryAutoOpenStudentCardsPpt() {
    if (!isStudentCardsPage() || getCoursewareSlidePayload().domSlides.length || getCoursewareSlidePayload().imageUrls.length) return;
    const candidates = Array.from(document.querySelectorAll('button,a,[role="button"],.button,.btn'))
      .filter((el) => {
        const text = oneLine(el.innerText || el.textContent || el.getAttribute('title') || '');
        return /课件|PPT|ppt|查看|预览|打开/.test(text) && isElementClickable(el);
      });
    const target = candidates[0];
    if (target) {
      try { target.click(); } catch (_) { /* ignore */ }
    }
  }

  function isElementClickable(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    return rect.width > 0 && rect.height > 0 && (!style || (style.visibility !== 'hidden' && style.display !== 'none' && style.pointerEvents !== 'none'));
  }

  function buildStudentCardsUrl(classroomId, cardId, activityId, source = null, baseUrl = location.href) {
    if (!classroomId || !cardId || !activityId) return '';
    const path = `/v2/web/studentCards/${encodeURIComponent(classroomId || '')}/${encodeURIComponent(cardId || '')}/${encodeURIComponent(activityId || '')}/ppt`;
    const common = getCommonParams();
    const params = new URLSearchParams();
    const cid = firstValue(source || {}, ['cid', 'course_id', 'courseId', 'class_id', 'classId']) || common.cid || getQueryValue('cid', baseUrl);
    const universityId = firstValue(source || {}, ['university_id', 'universityId']) || common.university_id || getQueryValue('university_id', baseUrl);
    const platformId = firstValue(source || {}, ['platform_id', 'platformId']) || common.platform_id || getQueryValue('platform_id', baseUrl);
    if (cid) params.set('cid', cid);
    if (universityId) params.set('university_id', universityId);
    if (platformId) params.set('platform_id', platformId);
    if (classroomId) params.set('classroom_id', classroomId);
    const suffix = params.toString();
    return absoluteUrl(`${path}${suffix ? `?${suffix}` : ''}`, baseUrl);
  }

  function getQueryValue(key, url = location.href) {
    try { return new URL(url, location.href).searchParams.get(key) || ''; } catch (_) { return ''; }
  }

  function mergeLesson(lesson, source) {
    const normalized = normalizeLesson(lesson);
    if (!normalized) return null;
    const prev = state.lessons.get(normalized.lessonId) || {};
    const merged = Object.assign({}, prev, normalized);
    merged.title = normalized.title || prev.title || `课堂${normalized.lessonId}`;
    merged.classroomId = normalized.classroomId || prev.classroomId || '';
    merged.activityId = normalized.activityId || prev.activityId || '';
    merged.url = normalized.url || prev.url || '';
    merged.sources = unique([].concat(prev.sources || [], source || []).filter(Boolean));
    merged.presentationIds = unique([].concat(prev.presentationIds || [], normalized.presentationIds || []).filter(Boolean));
    state.lessons.set(merged.lessonId, merged);
    return merged;
  }

  function mergePresentationHint(lessonId, presentationId, title) {
    const id = stringId(lessonId);
    const pid = stringId(presentationId);
    if (!id || !pid) return;
    const lesson = mergeLesson({ lessonId: id, type: 14 }, 'presentation-url');
    lesson.presentationIds = unique([].concat(lesson.presentationIds || [], pid));
    if (title && !lesson.title) lesson.title = title;
    state.lessons.set(id, lesson);
  }

  function getLesson(lessonId) {
    return state.lessons.get(stringId(lessonId));
  }

  function getLessonList() {
    return Array.from(state.lessons.values())
      .filter((lesson) => lesson && lesson.lessonId)
      .sort((a, b) => {
        const at = Number(a.time || 0);
        const bt = Number(b.time || 0);
        if (at && bt && at !== bt) return bt - at;
        return String(a.lessonId).localeCompare(String(b.lessonId));
      });
  }

  function harvestLessonsFromAny(value, sourceUrl = '') {
    if (!value) return;
    let walked = 0;
    const seen = new WeakSet();
    const contextLesson = parseLessonFromUrl(sourceUrl) || {};

    const walk = (node, depth) => {
      if (!node || walked > MAX_WALK_NODES || depth > 8) return;
      walked += 1;
      if (typeof node === 'string') {
        if (/student-lesson-report|\/m\/v2\/lesson\/student|\/student-v3?\/|studentCards\//.test(node)) scanTextForLessonUrls(node, sourceUrl || location.href);
        return;
      }
      if (Array.isArray(node)) {
        node.forEach((item) => walk(item, depth + 1));
        return;
      }
      if (typeof node !== 'object') return;
      if (seen.has(node)) return;
      seen.add(node);

      const lesson = objectToLesson(node, contextLesson, sourceUrl);
      if (lesson) mergeLesson(lesson, sourceUrl || 'captured-json');

      Object.values(node).forEach((child) => walk(child, depth + 1));
    };
    walk(value, 0);
  }

  function objectToLesson(obj, contextLesson, sourceUrl) {
    if (!obj || typeof obj !== 'object') return null;
    const type = Number(obj.type ?? obj.activity_type ?? obj.activityType ?? 0);
    let lessonId = stringId(firstValue(obj, ['lessonId', 'lesson_id']));
    if (!lessonId && [2, 3, 14].includes(type)) lessonId = stringId(obj.courseware_id || obj.cards_id || obj.cardsId || obj.card_id || obj.cardId);
    if (!lessonId) return null;

    const hasLessonSignal = [2, 3, 14].includes(type)
      || Array.isArray(obj.presentationIds || obj.presentation_ids)
      || 'lessonId' in obj
      || 'lesson_id' in obj;
    if (!hasLessonSignal) return null;

    return {
      classroomId: stringId(firstValue(obj, ['classroomId', 'classroom_id']) || contextLesson.classroomId || getClassroomId()),
      lessonId,
      activityId: stringId(firstValue(obj, ['activityId', 'activity_id']) || ([2, 3, 14].includes(type) ? obj.id : '') || contextLesson.activityId),
      title: oneLine(firstValue(obj, ['lessonName', 'lesson_name', 'title', 'name', 'courseName', 'course_name']) || ''),
      type: type || contextLesson.type || 14,
      kind: type === 2 ? 'studentCards' : contextLesson.kind || '',
      url: type === 2
        ? (contextLesson.url || buildStudentCardsUrl(firstValue(obj, ['classroomId', 'classroom_id']) || contextLesson.classroomId || getClassroomId(), lessonId, firstValue(obj, ['activityId', 'activity_id']) || obj.id || contextLesson.activityId, obj, sourceUrl || location.href))
        : (contextLesson.url || sourceUrl || ''),
      presentationIds: unique([].concat(obj.presentationIds || obj.presentation_ids || []).map(stringId).filter(Boolean))
    };
  }

  function getClassroomId() {
    const current = parseLessonFromCurrentUrl();
    if (current && current.classroomId) return current.classroomId;
    const pathMatch = location.pathname.match(/\/studentLog\/(\d+)/);
    if (pathMatch) return pathMatch[1];
    const query = new URLSearchParams(location.search || '');
    const fromQuery = query.get('classroom_id') || query.get('classroomId');
    if (fromQuery) return fromQuery;
    const common = getCommonParams();
    return stringId(common.classroom_id || common.classroomId || '');
  }

  function isStudentLogPage() {
    return /\/studentLog\/\d+/.test(location.pathname);
  }

  async function createPdfFromImages(imageUrls, options = {}) {
    const {
      filename = `雨课堂课件-${timestamp()}.pdf`,
      quality = 0.9,
      onProgress = null
    } = options;
    if (!imageUrls || !imageUrls.length) throw new Error('没有可导出的课件页面');

    const images = [];
    for (let index = 0; index < imageUrls.length; index += 1) {
      onProgress && onProgress(`正在缓存第 ${index + 1}/${imageUrls.length} 页…`);
      const image = await imageToJpegBytes(imageUrls[index], quality);
      images.push(image);
    }

    onProgress && onProgress('正在写入 PDF…');
    const pageWidth = images[0].width;
    const pageHeight = images[0].height;
    const pdf = buildPdf(images, { pageWidth, pageHeight });
    const blob = new Blob([pdf], { type: 'application/pdf' });
    triggerDownload(blob, filename);
    onProgress && onProgress(`PDF 已生成：${filename}`);
    return blob;
  }

  async function createPdfFromDomSlides(slideElements, options = {}) {
    const {
      filename = `雨课堂课件-${timestamp()}.pdf`,
      quality = 0.9,
      onProgress = null
    } = options;
    const slides = uniqueElements(Array.from(slideElements || []).filter(Boolean));
    if (!slides.length) throw new Error('没有可渲染的 HTML 课件页面');

    const images = [];
    for (let index = 0; index < slides.length; index += 1) {
      onProgress && onProgress(`正在渲染第 ${index + 1}/${slides.length} 页…`);
      const image = await domSlideToJpegBytes(slides[index], quality, index);
      images.push(image);
      await sleep(20);
    }

    onProgress && onProgress('正在写入 PDF…');
    const pageWidth = images[0].width;
    const pageHeight = images[0].height;
    const pdf = buildPdf(images, { pageWidth, pageHeight });
    const blob = new Blob([pdf], { type: 'application/pdf' });
    triggerDownload(blob, filename);
    onProgress && onProgress(`PDF 已生成：${filename}`);
    return blob;
  }

  async function domSlideToJpegBytes(element, quality, index = 0) {
    const h2c = getHtml2Canvas();
    if (!h2c) {
      throw new Error('studentCards 课件是 HTML 课件，需要 html2canvas。请重新保存/安装本脚本，确保 @require 的 html2canvas 加载成功。');
    }
    const token = `ykt-export-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`;
    const slide = element.closest && element.closest('.swiper-slide');
    element.setAttribute('data-ykt-export-target', token);
    if (slide) slide.setAttribute('data-ykt-export-slide', token);
    try {
      const ownerDoc = element.ownerDocument || document;
      const ownerWin = ownerDoc.defaultView || window;
      const rect = element.getBoundingClientRect ? element.getBoundingClientRect() : { width: 0, height: 0 };
      const style = ownerWin.getComputedStyle ? ownerWin.getComputedStyle(element) : null;
      const width = Math.max(1, Math.round(rect.width || element.scrollWidth || parseFloat(style && style.width) || 1280));
      const height = Math.max(1, Math.round(rect.height || element.scrollHeight || parseFloat(style && style.height) || 720));
      const scale = clamp(ownerWin.devicePixelRatio || window.devicePixelRatio || 2, 1.5, 3);
      const canvas = await h2c(element, {
        backgroundColor: '#ffffff',
        useCORS: true,
        allowTaint: false,
        logging: false,
        scale,
        width,
        height,
        windowWidth: Math.max(ownerDoc.documentElement.clientWidth || 0, width + 80),
        windowHeight: Math.max(ownerDoc.documentElement.clientHeight || 0, height + 80),
        onclone: (clonedDocument) => prepareClonedCoursewareSlide(clonedDocument, token)
      });
      const blob = await canvasToJpegBlob(canvas, quality);
      return { width: canvas.width, height: canvas.height, bytes: new Uint8Array(await blob.arrayBuffer()) };
    } finally {
      element.removeAttribute('data-ykt-export-target');
      if (slide) slide.removeAttribute('data-ykt-export-slide');
    }
  }

  function prepareClonedCoursewareSlide(clonedDocument, token) {
    const target = clonedDocument.querySelector(`[data-ykt-export-target="${token}"]`);
    const slide = clonedDocument.querySelector(`[data-ykt-export-slide="${token}"]`);
    if (slide) {
      slide.style.opacity = '1';
      slide.style.visibility = 'visible';
      slide.style.display = 'block';
      slide.style.transform = 'translate3d(0px, 0px, 0px)';
    }
    if (!target) return;
    target.style.opacity = '1';
    target.style.visibility = 'visible';
    if (!target.style.display || target.style.display === 'none') target.style.display = 'block';
    let parent = target.parentElement;
    while (parent && parent !== clonedDocument.body) {
      parent.style.opacity = '1';
      parent.style.visibility = 'visible';
      if (parent.className && /swiper-slide|swiper-wrapper|pptSwiper|basePPTDialog/i.test(String(parent.className))) {
        if (parent.style.display === 'none') parent.style.display = 'block';
      }
      parent = parent.parentElement;
    }
  }

  function getHtml2Canvas() {
    try {
      if (typeof html2canvas === 'function') return html2canvas;
    } catch (_) {
      // ignore
    }
    if (typeof window.html2canvas === 'function') return window.html2canvas;
    if (PAGE_WINDOW && typeof PAGE_WINDOW.html2canvas === 'function') return PAGE_WINDOW.html2canvas;
    return null;
  }

  function canvasToJpegBlob(canvas, quality) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('浏览器无法把 HTML 课件转成 JPEG；可能有跨域图片污染 Canvas。'));
        }, 'image/jpeg', quality);
      } catch (error) {
        reject(new Error(`HTML 课件转图片失败：${error.message || error}`));
      }
    });
  }

  async function imageToJpegBytes(url, quality) {
    const fetched = await fetchBinary(url);
    const blob = new Blob([fetched.buffer], { type: fetched.type || guessImageMime(url) || 'image/jpeg' });
    const bitmap = await loadBitmap(blob);
    const width = bitmap.width || bitmap.naturalWidth;
    const height = bitmap.height || bitmap.naturalHeight;
    if (!width || !height) throw new Error(`图片尺寸无效：${url}`);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    if (typeof bitmap.close === 'function') bitmap.close();

    const jpegBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!jpegBlob) throw new Error('浏览器无法生成 JPEG 页面');
    return { width, height, bytes: new Uint8Array(await jpegBlob.arrayBuffer()) };
  }

  async function fetchBinary(url) {
    const absolute = absoluteUrl(url);
    if (/^data:/i.test(absolute)) {
      const response = await fetch(absolute);
      return { buffer: await response.arrayBuffer(), type: response.headers.get('content-type') || '' };
    }

    if (typeof GM_xmlhttpRequest === 'function') {
      try {
        return await new Promise((resolve, reject) => {
          GM_xmlhttpRequest({
            method: 'GET',
            url: absolute,
            responseType: 'arraybuffer',
            timeout: 60000,
            anonymous: false,
            withCredentials: true,
            onload: (response) => {
              if (response.status >= 200 && response.status < 400) {
                const headers = parseHeaders(response.responseHeaders || '');
                resolve({ buffer: response.response, type: headers['content-type'] || '' });
              } else {
                reject(new Error(`图片下载失败 HTTP ${response.status}: ${absolute}`));
              }
            },
            onerror: () => reject(new Error(`图片下载失败：${absolute}`)),
            ontimeout: () => reject(new Error(`图片下载超时：${absolute}`))
          });
        });
      } catch (error) {
        console.warn('[YKT courseware] GM_xmlhttpRequest failed, fallback fetch', error);
      }
    }

    const response = await fetch(absolute, { credentials: 'include' });
    if (!response.ok) throw new Error(`图片下载失败 HTTP ${response.status}: ${absolute}`);
    return { buffer: await response.arrayBuffer(), type: response.headers.get('content-type') || '' };
  }

  function parseHeaders(raw) {
    const out = {};
    String(raw || '').split(/\r?\n/).forEach((line) => {
      const index = line.indexOf(':');
      if (index > 0) out[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
    });
    return out;
  }

  async function loadBitmap(blob) {
    if ('createImageBitmap' in window) {
      try { return await createImageBitmap(blob); } catch (_) { /* fallback */ }
    }
    const url = URL.createObjectURL(blob);
    try {
      return await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('图片解码失败'));
        img.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function buildPdf(images, { pageWidth, pageHeight }) {
    const encoder = new TextEncoder();
    const chunks = [];
    const offsets = [0];
    let length = 0;

    const add = (part) => {
      const chunk = typeof part === 'string' ? encoder.encode(part) : part;
      chunks.push(chunk);
      length += chunk.length;
    };

    const writeObject = (id, bodyParts) => {
      offsets[id] = length;
      add(`${id} 0 obj\n`);
      bodyParts.forEach(add);
      add('\nendobj\n');
    };

    const objectCount = 2 + images.length * 3;
    const pageObjectIds = [];

    add('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    writeObject(1, ['<< /Type /Catalog /Pages 2 0 R >>']);

    images.forEach((image, index) => {
      const imageId = 3 + index * 3;
      const contentId = imageId + 1;
      const pageId = imageId + 2;
      pageObjectIds.push(pageId);

      writeObject(imageId, [
        `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.bytes.length} >>\nstream\n`,
        image.bytes,
        '\nendstream'
      ]);

      const fit = contain(image.width, image.height, pageWidth, pageHeight);
      const content = `q\n${fit.width.toFixed(2)} 0 0 ${fit.height.toFixed(2)} ${fit.x.toFixed(2)} ${fit.y.toFixed(2)} cm\n/Im${index + 1} Do\nQ\n`;
      writeObject(contentId, [`<< /Length ${encoder.encode(content).length} >>\nstream\n${content}endstream`]);
      writeObject(pageId, [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /Im${index + 1} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`]);
    });

    writeObject(2, [`<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>`]);

    const xrefStart = length;
    add(`xref\n0 ${objectCount + 1}\n`);
    add('0000000000 65535 f \n');
    for (let id = 1; id <= objectCount; id += 1) add(`${String(offsets[id] || 0).padStart(10, '0')} 00000 n \n`);
    add(`trailer\n<< /Size ${objectCount + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`);

    const output = new Uint8Array(length);
    let cursor = 0;
    chunks.forEach((chunk) => {
      output.set(chunk, cursor);
      cursor += chunk.length;
    });
    return output;
  }

  function contain(srcWidth, srcHeight, boxWidth, boxHeight) {
    const scale = Math.min(boxWidth / srcWidth, boxHeight / srcHeight);
    const width = srcWidth * scale;
    const height = srcHeight * scale;
    return { width, height, x: (boxWidth - width) / 2, y: (boxHeight - height) / 2 };
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function downloadManifest(rows, errors = []) {
    const classroomId = getClassroomId();
    const payload = {
      exportedAt: new Date().toISOString(),
      classroomId,
      visibleOnly: settings.visibleOnly,
      pdfQuality: settings.pdfQuality,
      totalPdf: rows.length,
      errors,
      files: rows
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    triggerDownload(blob, `雨课堂课件下载索引-${classroomId || 'classroom'}-${timestamp()}.json`);
  }

  function firstValue(obj, keys) {
    if (!obj || typeof obj !== 'object') return '';
    for (const key of keys) {
      if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
    }
    return '';
  }

  function stringId(value) {
    if (value === undefined || value === null || value === '') return '';
    return String(value).trim();
  }

  function normalizeText(value) {
    return String(value == null ? '' : value)
      .replace(/\u00a0/g, ' ')
      .replace(/[\uE000-\uF8FF]/g, '')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function oneLine(value) {
    return normalizeText(value).replace(/\s+/g, ' ').trim();
  }

  function safeFilename(value, fallback = '课件') {
    return oneLine(value || fallback)
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^\.+|\.+$/g, '')
      .slice(0, 90) || fallback;
  }

  function absoluteUrl(url, base = location.href) {
    if (!url) return '';
    let raw = String(url).trim();
    if (!raw || /^(javascript|about):/i.test(raw)) return '';
    try {
      if (/^%2f/i.test(raw) || /%3a%2f%2f/i.test(raw)) raw = decodeURIComponent(raw);
    } catch (_) {
      // keep raw
    }
    if (/^data:/i.test(raw)) return raw;
    try {
      if (raw.startsWith('//')) return `${location.protocol}${raw}`;
      return new URL(raw, base || location.href).href;
    } catch (_) {
      return raw;
    }
  }

  function unique(values) {
    return Array.from(new Set((values || []).filter((value) => value !== undefined && value !== null && value !== '')));
  }

  function uniqueElements(values) {
    const out = [];
    const seen = new Set();
    (values || []).forEach((value) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      out.push(value);
    });
    return out;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function padNumber(value, total) {
    return String(value).padStart(String(total).length, '0');
  }

  function timestamp() {
    const date = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
  }

  function guessImageMime(url) {
    const clean = String(url || '').split(/[?#]/)[0].toLowerCase();
    if (clean.endsWith('.png')) return 'image/png';
    if (clean.endsWith('.webp')) return 'image/webp';
    if (clean.endsWith('.gif')) return 'image/gif';
    if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
    return '';
  }
})();
