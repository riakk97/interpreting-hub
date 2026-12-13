(function () {
  'use strict';

  const STATE_KEY = 'interp_hub_state_v1';
  const DRIVE_CFG_KEY = 'interp_hub_drive_cfg_v1';
  const OAUTH_SESS_KEY = 'interp_hub_oauth_sess_v1';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const DEFAULT_CLIENT_ID = '193879941677-es5kl2ou16qm326jt075ot3euqui4ef0.apps.googleusercontent.com';
  const DEFAULT_ROOT_FOLDER_ID = '1bonrtcAhgBdeCfYKw7l5k3gD-zt4dxb5';
  const LEGACY_ROOT_FOLDER_IDS = new Set(['1LrbFS4XpWB-UznutWRc2oYvqirEjB9Hd']);
  const AUDIO_LOCAL_THROTTLE_MS = 5000;

  let indexData = null;
  const weekCache = new Map();
  let activeWeekId = null;
  let activeTab = 'overview';

  // Drive discovery cache (in-memory only, cleared on sign-out)
  let driveIndex = {
    dataFolderId: '',
    audioFolderId: '',
    dataFiles: {},       // filename -> fileId
    audioWeekFolders: {},// weekId -> folderId
    audioFiles: {}       // weekId -> { filename -> fileId }
  };

  // Single active Blob URL tracker to prevent mobile memory leaks
  const activeBlobState = {
    url: null,
    audioEl: null,
    segKey: null
  };

  // UI view state (per-session)
  let globalQuery = '';
  let globalScope = 'all';
  let vocabMode = 'both';
  let vocabCat = 'all';
  let vocabQuery = '';
  let vocabUnmasteredOnly = false;
  let mapPillar = 'all';
  let mapQuery = '';
  const openedExhibits = new Set();
  let speechMode = 'both';
  const openedSpeech = new Set();
  const activeTracks = {}; // segId -> 'en' | 'zh'
  const lastLocalAudioSave = {}; // audioKey -> timestamp ms
  let toastTimer = null;

  // Persistent local configs & learning progress
  let driveCfg = loadDriveCfg();
  let oauthSession = loadOAuthSession();
  let appState = loadAppState();

  function loadDriveCfg() {
    const fallback = {
      clientId: DEFAULT_CLIENT_ID,
      rootFolderId: DEFAULT_ROOT_FOLDER_ID
    };
    try {
      const raw = localStorage.getItem(DRIVE_CFG_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      const rawRoot = (parsed && parsed.rootFolderId ? String(parsed.rootFolderId) : '').trim();
      const migrated = Boolean(rawRoot && LEGACY_ROOT_FOLDER_IDS.has(rawRoot));
      const cfg = {
        clientId: ((parsed && parsed.clientId ? String(parsed.clientId) : '') || DEFAULT_CLIENT_ID).trim(),
        rootFolderId: (!rawRoot || migrated ? DEFAULT_ROOT_FOLDER_ID : rawRoot)
      };
      if (migrated) {
        try {
          localStorage.setItem(DRIVE_CFG_KEY, JSON.stringify(cfg));
        } catch (e) {
          // ignore storage quota errors
        }
      }
      return cfg;
    } catch (e) {
      return fallback;
    }
  }

  function saveDriveCfg() {
    try {
      localStorage.setItem(DRIVE_CFG_KEY, JSON.stringify(driveCfg));
    } catch (e) {
      // ignore storage quota errors
    }
  }

  function loadOAuthSession() {
    try {
      const raw = sessionStorage.getItem(OAUTH_SESS_KEY);
      if (!raw) return { accessToken: '', expiresAt: 0 };
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.accessToken || Date.now() >= Number(parsed.expiresAt || 0)) {
        sessionStorage.removeItem(OAUTH_SESS_KEY);
        return { accessToken: '', expiresAt: 0 };
      }
      return {
        accessToken: String(parsed.accessToken),
        expiresAt: Number(parsed.expiresAt)
      };
    } catch (e) {
      return { accessToken: '', expiresAt: 0 };
    }
  }

  function saveOAuthSession(token, expiresInSec) {
    const ttlMs = Math.max(60, (Number(expiresInSec) || 3500) - 90) * 1000;
    oauthSession = {
      accessToken: token,
      expiresAt: Date.now() + ttlMs
    };
    try {
      sessionStorage.setItem(OAUTH_SESS_KEY, JSON.stringify(oauthSession));
    } catch (e) {
      // ignore
    }
  }

  function clearOAuthSession() {
    oauthSession = { accessToken: '', expiresAt: 0 };
    try {
      sessionStorage.removeItem(OAUTH_SESS_KEY);
    } catch (e) {
      // ignore
    }
  }

  function hasValidToken() {
    return Boolean(oauthSession.accessToken && Date.now() < oauthSession.expiresAt);
  }

  function loadAppState() {
    const fallback = {
      lastWeekId: '',
      flashcards: {},
      audio: {},
      notes: {}
    };
    try {
      const raw = localStorage.getItem(STATE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return fallback;
      return {
        lastWeekId: parsed.lastWeekId || '',
        flashcards: parsed.flashcards || {},
        audio: parsed.audio || {},
        notes: parsed.notes || {}
      };
    } catch (e) {
      return fallback;
    }
  }

  function saveAppState() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(appState));
    } catch (e) {
      showToast('本機儲存空間已滿，建議匯出備份');
    }
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function highlightText(text, query) {
    const safe = escapeHtml(text);
    const q = (query || '').trim();
    if (!q) return safe;
    const escapedRe = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      return safe.replace(new RegExp(`(${escapedRe})`, 'gi'), '<mark>$1</mark>');
    } catch (e) {
      return safe;
    }
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 2800);
  }

  function formatTime(ts) {
    if (!ts) return '尚未紀錄';
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}:${ss}`;
  }

  // Blob URL Lifecycle Hygiene
  function revokeActiveAudioBlob() {
    if (activeBlobState.audioEl) {
      try {
        activeBlobState.audioEl.pause();
        activeBlobState.audioEl.removeAttribute('src');
        activeBlobState.audioEl.load();
      } catch (e) {
        // ignore media element cleanup error
      }
    }
    if (activeBlobState.url) {
      try {
        URL.revokeObjectURL(activeBlobState.url);
      } catch (e) {
        // ignore
      }
    }
    activeBlobState.url = null;
    activeBlobState.audioEl = null;
    activeBlobState.segKey = null;
  }

  // Auth Gate & Shell Visibility
  function updateAuthUI(mode) {
    const pill = document.getElementById('drive-account-btn');
    const label = document.getElementById('drive-status-label');
    const authGate = document.getElementById('auth-gate');
    const layoutBody = document.getElementById('layout-body');
    const searchWrap = document.getElementById('global-search-wrap');
    const menuBtn = document.getElementById('drawer-open-btn');
    const signoutBtn = document.getElementById('signout-btn');

    const signedIn = hasValidToken();

    if (pill && label) {
      pill.classList.remove('connected', 'loading', 'error');
      if (mode === 'loading') {
        pill.classList.add('loading');
        label.textContent = '載入 Drive 中...';
      } else if (mode === 'error') {
        pill.classList.add('error');
        label.textContent = 'Drive 讀取失敗';
      } else if (signedIn) {
        pill.classList.add('connected');
        label.textContent = 'Drive 已連線';
      } else {
        label.textContent = '未登入 Drive';
      }
    }

    if (authGate) authGate.classList.toggle('hidden', signedIn);
    if (layoutBody) layoutBody.classList.toggle('hidden', !signedIn);
    if (searchWrap) searchWrap.classList.toggle('hidden', !signedIn);
    if (menuBtn) menuBtn.classList.toggle('hidden', !signedIn);
    if (signoutBtn) signoutBtn.classList.toggle('hidden', !signedIn);
  }

  function resetToLoggedOut(reasonMsg) {
    revokeActiveAudioBlob();
    clearOAuthSession();
    indexData = null;
    weekCache.clear();
    activeWeekId = null;
    driveIndex = {
      dataFolderId: '',
      audioFolderId: '',
      dataFiles: {},
      audioWeekFolders: {},
      audioFiles: {}
    };
    const tree = document.getElementById('course-tree');
    if (tree) tree.innerHTML = '';
    const banner = document.getElementById('week-banner');
    if (banner) banner.innerHTML = '';
    ['overview', 'vocab', 'map', 'speech', 'notes'].forEach((t) => {
      const p = document.getElementById(`panel-${t}`);
      if (p) p.innerHTML = '';
    });
    updateAuthUI();
    closeDrawer();
    if (reasonMsg) showToast(reasonMsg);
  }

  // Google Drive API v3 Client
  async function driveFetch(url, options) {
    if (!hasValidToken()) {
      throw new Error('AUTH_EXPIRED');
    }
    const headers = Object.assign({}, (options && options.headers) || {}, {
      Authorization: `Bearer ${oauthSession.accessToken}`
    });
    const resp = await fetch(url, Object.assign({}, options || {}, { headers, cache: 'no-cache' }));
    if (resp.status === 401) {
      resetToLoggedOut('Google 授權已過期，請重新登入');
      throw new Error('AUTH_EXPIRED');
    }
    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const errJson = await resp.json();
        if (errJson && errJson.error && errJson.error.message) {
          detail = errJson.error.message;
        }
      } catch (e) {
        // ignore parse error
      }
      throw new Error(detail);
    }
    return resp;
  }

  async function driveListQuery(q) {
    const params = new URLSearchParams({
      q,
      fields: 'files(id,name,mimeType)',
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true'
    });
    const resp = await driveFetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
    const data = await resp.json();
    return (data && data.files) || [];
  }

  async function driveReadJsonFile(fileId) {
    const resp = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);
    return resp.json();
  }

  async function discoverDriveTree() {
    const rootId = driveCfg.rootFolderId || DEFAULT_ROOT_FOLDER_ID;
    const folders = await driveListQuery(
      `'${rootId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );

    const dataDir = folders.find((f) => f.name === 'data');
    const audioDir = folders.find((f) => f.name === 'audio');
    if (!dataDir) {
      throw new Error(`在根資料夾 (${rootId}) 中找不到 data 子資料夾`);
    }

    driveIndex = {
      dataFolderId: dataDir.id,
      audioFolderId: audioDir ? audioDir.id : '',
      dataFiles: {},
      audioWeekFolders: {},
      audioFiles: {}
    };

    const dataFiles = await driveListQuery(`'${dataDir.id}' in parents and trashed = false`);
    dataFiles.forEach((f) => {
      driveIndex.dataFiles[f.name] = f.id;
    });

    if (audioDir) {
      const weekFolders = await driveListQuery(
        `'${audioDir.id}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
      );
      weekFolders.forEach((f) => {
        driveIndex.audioWeekFolders[f.name] = f.id;
      });
    }
  }

  async function ensureAudioFileMap(weekId) {
    if (driveIndex.audioFiles[weekId]) return driveIndex.audioFiles[weekId];
    const folderId = driveIndex.audioWeekFolders[weekId];
    if (!folderId) {
      driveIndex.audioFiles[weekId] = {};
      return {};
    }
    const files = await driveListQuery(`'${folderId}' in parents and trashed = false`);
    const map = {};
    files.forEach((f) => {
      map[f.name] = f.id;
    });
    driveIndex.audioFiles[weekId] = map;
    return map;
  }

  async function fetchAudioBlobUrl(weekId, fileNameOrPath) {
    const fileName = String(fileNameOrPath || '').split('/').pop();
    if (!fileName) throw new Error('音檔檔名為空');
    const map = await ensureAudioFileMap(weekId);
    const fileId = map[fileName];
    if (!fileId) {
      throw new Error(`Google Drive audio/${weekId}/ 內找不到 ${fileName}`);
    }
    const resp = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);
    const buf = await resp.arrayBuffer();
    const blob = new Blob([buf], { type: 'audio/mpeg' });
    return URL.createObjectURL(blob);
  }

  // GIS Sign-In Trigger
  function syncInputsFromCfg() {
    ['auth-client-id', 'cfg-client-id'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = driveCfg.clientId || '';
    });
    ['auth-folder-id', 'cfg-folder-id'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = driveCfg.rootFolderId || DEFAULT_ROOT_FOLDER_ID;
    });
  }

  function startGoogleSignIn() {
    const authClientEl = document.getElementById('auth-client-id');
    const authFolderEl = document.getElementById('auth-folder-id');
    if (authClientEl && authClientEl.value.trim()) {
      driveCfg.clientId = authClientEl.value.trim();
    }
    if (authFolderEl && authFolderEl.value.trim()) {
      driveCfg.rootFolderId = authFolderEl.value.trim();
    }
    saveDriveCfg();
    syncInputsFromCfg();

    if (!driveCfg.clientId) {
      const details = document.getElementById('auth-setup-details');
      if (details) details.open = true;
      if (authClientEl) authClientEl.focus();
      showToast('請先展開「首次設定」並填入 OAuth Client ID');
      return;
    }

    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      showToast('Google 登入元件載入中，請稍候 2 秒再點擊');
      return;
    }

    updateAuthUI('loading');
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: driveCfg.clientId,
      scope: DRIVE_SCOPE,
      callback: (tokenResp) => {
        if (!tokenResp || tokenResp.error || !tokenResp.access_token) {
          updateAuthUI('error');
          showToast(`Google 登入失敗：${(tokenResp && (tokenResp.error_description || tokenResp.error)) || '使用者取消'}`);
          return;
        }
        saveOAuthSession(tokenResp.access_token, tokenResp.expires_in);
        bootDriveLibrary();
      }
    });

    client.requestAccessToken({ prompt: '' });
  }

  // Data Loading
  async function loadIndex() {
    const indexId = driveIndex.dataFiles['index.json'];
    if (!indexId) {
      throw new Error('data 資料夾內找不到 index.json');
    }
    indexData = await driveReadJsonFile(indexId);
    return indexData;
  }

  async function loadWeekData(weekId, dataFile) {
    if (weekCache.has(weekId)) return weekCache.get(weekId);
    const fileName = String(dataFile || `${weekId}.json`).split('/').pop();
    const fileId = driveIndex.dataFiles[fileName];
    if (!fileId) {
      throw new Error(`data 資料夾內找不到 ${fileName}`);
    }
    const data = await driveReadJsonFile(fileId);
    weekCache.set(weekId, data);
    return data;
  }

  function getAllWeekEntries() {
    if (!indexData || !Array.isArray(indexData.courses)) return [];
    const list = [];
    indexData.courses.forEach((c) => {
      (c.weeks || []).forEach((w) => {
        list.push({ course: c, week: w });
      });
    });
    return list;
  }

  async function preloadAllWeeks() {
    const entries = getAllWeekEntries();
    await Promise.all(
      entries.map(({ week }) => loadWeekData(week.week_id, week.data_file).catch(() => null))
    );
  }

  async function bootDriveLibrary() {
    updateAuthUI('loading');
    try {
      await discoverDriveTree();
      await loadIndex();
      updateAuthUI();

      const entries = getAllWeekEntries();
      if (!entries.length) {
        document.getElementById('week-banner').innerHTML =
          '<div class="empty-state">Drive 的 <code>index.json</code> 目前沒有任何週次，請先執行 <code>import_week.py</code> 並上傳至 <code>interpreting-hub-local-data</code>。</div>';
        return;
      }

      const initialId =
        appState.lastWeekId && entries.some((e) => e.week.week_id === appState.lastWeekId)
          ? appState.lastWeekId
          : entries[0].week.week_id;

      await selectWeek(initialId, 'overview');
    } catch (err) {
      if (err.message === 'AUTH_EXPIRED') return;
      updateAuthUI('error');
      const banner = document.getElementById('week-banner');
      if (banner) {
        banner.innerHTML = `<div class="empty-state">讀取 Google Drive 失敗：${escapeHtml(err.message)}</div>`;
      }
      showToast(`讀取失敗：${err.message}`);
    }
  }

  // YouTube Embed Helper
  function toYouTubeEmbedUrl(url) {
    if (!url) return '';
    try {
      const u = new URL(url);
      let vid = '';
      if (u.hostname.includes('youtu.be')) {
        vid = u.pathname.replace(/^\//, '').split('/')[0];
      } else if (u.hostname.includes('youtube.com')) {
        if (u.pathname.startsWith('/embed/')) {
          vid = u.pathname.split('/')[2] || '';
        } else {
          vid = u.searchParams.get('v') || '';
        }
      }
      if (!vid || !/^[a-zA-Z0-9_-]{6,20}$/.test(vid)) return '';
      return `https://www.youtube-nocookie.com/embed/${vid}`;
    } catch (e) {
      return '';
    }
  }

  // Sidebar & Week Switching
  function renderSidebar() {
    const tree = document.getElementById('course-tree');
    const statsEl = document.getElementById('sidebar-stats');
    if (!tree || !indexData) return;

    const courses = indexData.courses || [];
    let totalWeeks = 0;

    tree.innerHTML = courses
      .map((course) => {
        const weeks = course.weeks || [];
        totalWeeks += weeks.length;
        const weeksHtml = weeks
          .map((w) => {
            const isActive = w.week_id === activeWeekId;
            return `
            <button type="button" class="week-item-btn ${isActive ? 'active' : ''}" data-select-week="${escapeHtml(w.week_id)}">
              <div class="week-item-meta">
                <span>Week ${escapeHtml(w.week_num)}・${escapeHtml(w.date || '')}</span>
                <span>${escapeHtml((w.stats && w.stats.vocab_count) || 0)} 詞</span>
              </div>
              <div class="week-item-title">${escapeHtml(w.title)}</div>
              <div class="week-item-speaker">${escapeHtml(w.speaker || '')}</div>
            </button>`;
          })
          .join('');
        return `
        <div class="course-block">
          <div class="course-group-label">
            <span>${escapeHtml(course.name)}</span>
            <span class="semester-pill">${escapeHtml(course.semester || '')}</span>
          </div>
          <div class="week-list">${weeksHtml}</div>
        </div>`;
      })
      .join('');

    if (statsEl) {
      statsEl.textContent = `已載入 ${courses.length} 門課・${totalWeeks} 週備課包`;
    }
  }

  function closeDrawer() {
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('drawer-backdrop');
    const btn = document.getElementById('drawer-open-btn');
    if (sidebar) sidebar.classList.remove('drawer-open');
    if (backdrop) backdrop.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function openDrawer() {
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('drawer-backdrop');
    const btn = document.getElementById('drawer-open-btn');
    if (sidebar) sidebar.classList.add('drawer-open');
    if (backdrop) backdrop.classList.remove('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }

  async function selectWeek(weekId, targetTab) {
    const entry = getAllWeekEntries().find((e) => e.week.week_id === weekId);
    if (!entry) return;

    revokeActiveAudioBlob();
    activeWeekId = weekId;
    appState.lastWeekId = weekId;
    saveAppState();

    vocabQuery = '';
    vocabCat = 'all';
    vocabUnmasteredOnly = false;
    mapPillar = 'all';
    mapQuery = '';
    openedExhibits.clear();
    openedSpeech.clear();

    const data = await loadWeekData(weekId, entry.week.data_file);
    if (data.exhibits && data.exhibits.length) {
      openedExhibits.add(data.exhibits[0].id);
    }
    if (data.speech && data.speech.segments && data.speech.segments.length) {
      openedSpeech.add(data.speech.segments[0].id);
    }

    renderSidebar();
    renderWeekBanner(data);
    renderAllTabs(data);
    switchTab(targetTab || activeTab || 'overview');
    closeDrawer();
  }

  function switchTab(tabName) {
    activeTab = tabName;
    document.querySelectorAll('#week-tab-nav .tab-btn').forEach((btn) => {
      const match = btn.dataset.tab === tabName;
      btn.classList.toggle('active', match);
      btn.setAttribute('aria-selected', match ? 'true' : 'false');
    });
    document.querySelectorAll('#week-workspace .tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === 'panel-' + tabName);
    });
  }

  function renderWeekBanner(data) {
    const banner = document.getElementById('week-banner');
    if (!banner) return;
    const meta = data.meta || {};
    const speaker = meta.speaker || {};
    const dirLabel = meta.direction === 'zh-en' ? '中進英' : (meta.direction === 'en-zh' ? '英進中' : (meta.direction || ''));
    banner.innerHTML = `
      <div class="week-kicker-row">
        <span class="kicker-pill">${escapeHtml(meta.semester || '')} ${escapeHtml(meta.course_name || '')}</span>
        <span class="kicker-pill muted">Week ${escapeHtml(meta.week_num || '')}・${escapeHtml(meta.class_date || '')}</span>
        ${dirLabel ? `<span class="kicker-pill muted">${escapeHtml(dirLabel)}</span>` : ''}
        ${speaker.name ? `<span class="kicker-pill muted">講者：${escapeHtml(speaker.name)}</span>` : ''}
      </div>
      <h2 class="week-title">${escapeHtml(meta.title || '')}</h2>
      <p class="week-subtitle">${escapeHtml(meta.subtitle || '')}</p>
    `;

    document.getElementById('tab-count-vocab').textContent = (data.vocab || []).length;
    document.getElementById('tab-count-map').textContent = (data.exhibits || []).length;
    document.getElementById('tab-count-speech').textContent = (data.speech && data.speech.segments ? data.speech.segments.length : 0);
  }

  function renderAllTabs(data) {
    renderOverviewTab(data);
    renderVocabTab(data);
    renderMapTab(data);
    renderSpeechTab(data);
    renderNotesTab(data);
  }

  // Tab 1: Overview
  function renderOverviewTab(data) {
    const panel = document.getElementById('panel-overview');
    if (!panel) return;
    const meta = data.meta || {};
    const speaker = meta.speaker || {};
    const pillars = data.pillars || [];

    const embedUrl = toYouTubeEmbedUrl(meta.video_url);
    let mediaHtml = '';
    if (embedUrl) {
      mediaHtml = `
        <div class="video-frame-wrap">
          <iframe src="${escapeHtml(embedUrl)}" title="演講影片播放器" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>
        </div>`;
    } else if (meta.podcast_audio) {
      const podRate = getAudioPrefRate();
      const podPos = getSavedAudioPos(data.week_id, 'podcast:main');
      mediaHtml = `
        <div class="podcast-player-box">
          <div class="player-controls">
            <span class="ctrl-label">${escapeHtml(meta.podcast_title || '男女雙人導讀 Podcast')}</span>
            <div class="ctrl-group">
              <button type="button" class="player-btn is-primary" data-load-podcast="${escapeHtml(meta.podcast_audio)}">載入並播放 Podcast</button>
              ${[0.8, 1, 1.15, 1.25]
                .map((r) => `<button type="button" class="player-btn ${podRate === r ? 'active' : ''}" data-podcast-rate="${r}">${r === 1 ? '1.0x' : r + 'x'}</button>`)
                .join('')}
            </div>
          </div>
          <audio class="audio-el" controls preload="none" data-audio-key="podcast:main" data-week-id="${escapeHtml(data.week_id)}"></audio>
          <div class="audio-meta-line">
            <span data-podcast-status>點擊上方按鈕從 Google Drive 載入（${escapeHtml(meta.podcast_audio)}）</span>
            ${podPos > 1 ? `<span>上次播放至 ${Math.floor(podPos)} 秒</span>` : ''}
          </div>
        </div>`;
    } else {
      mediaHtml = `
        <div class="media-pending-box">
          <strong>影音導讀待補：</strong>此週未設定 <code>meta.video_url</code>，且尚未放入男女雙人 Podcast 音檔。之後將 <code>podcast*.wav</code> 放入來源資料夾並執行 <code>import_week.py</code> 上傳至 Google Drive 即可自動啟用。
        </div>`;
    }

    const pdfBtn = meta.pdf_url
      ? `<a class="btn btn-primary" href="${escapeHtml(meta.pdf_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(meta.pdf_label || '開啟雲端 A4 筆記本 PDF')} ↗</a>`
      : '';

    panel.innerHTML = `
      <div class="overview-grid">
        <article class="card">
          <h3 class="speaker-card-title">講者與活動背景</h3>
          <p class="speaker-bio">
            <strong>${escapeHtml(speaker.name || '')}</strong>
            ${speaker.title ? `｜${escapeHtml(speaker.title)}` : ''}<br />
            ${speaker.event ? `<span>${escapeHtml(speaker.event)}</span><br />` : ''}
            ${escapeHtml(speaker.bio || '')}
          </p>
          <div class="overview-actions">
            ${pdfBtn}
            <button type="button" class="btn" data-jump-tab="vocab">進入詞彙快篩</button>
            <button type="button" class="btn" data-jump-tab="speech">進入模擬演講</button>
          </div>
        </article>

        <article class="card">
          <h3 class="speaker-card-title">講者影音／雙人導讀 Podcast</h3>
          ${mediaHtml}
        </article>
      </div>

      <section class="card">
        <h3 class="speaker-card-title">演講四大主題主軸（點擊直接篩選演講地圖）</h3>
        <div class="pillars-grid">
          ${pillars
            .map(
              (p) => `
            <button type="button" class="pillar-card" data-pillar-jump="${escapeHtml(p.id)}">
              <span class="pillar-range">${escapeHtml(p.range)}</span>
              <div class="pillar-title">${escapeHtml(p.title)}</div>
              <div class="pillar-desc">${escapeHtml(p.desc)}</div>
            </button>`
            )
            .join('')}
        </div>
      </section>
    `;
  }

  // Flashcard LocalStorage Helpers
  function isCardMastered(weekId, cardId) {
    const wk = appState.flashcards[weekId];
    return Boolean(wk && wk[cardId] && wk[cardId].mastered);
  }

  function setCardMastered(weekId, cardId, mastered) {
    if (!appState.flashcards[weekId]) appState.flashcards[weekId] = {};
    appState.flashcards[weekId][cardId] = {
      mastered: Boolean(mastered),
      updated_at: Date.now()
    };
    saveAppState();
  }

  // Tab 2: Vocab Flashcards
  function renderVocabTab(data) {
    const panel = document.getElementById('panel-vocab');
    if (!panel) return;

    const categories = data.vocab_categories || [];
    const vocab = data.vocab || [];
    const weekId = data.week_id;

    let masteredCount = 0;
    vocab.forEach((v) => {
      if (isCardMastered(weekId, v.id)) masteredCount += 1;
    });
    const pct = vocab.length ? Math.round((masteredCount / vocab.length) * 100) : 0;

    const catMap = {};
    categories.forEach((c) => {
      catMap[c.id] = c.label;
    });

    const q = vocabQuery.trim().toLowerCase();
    const filtered = vocab.filter((item) => {
      if (vocabCat !== 'all' && item.cat !== vocabCat) return false;
      if (vocabUnmasteredOnly && isCardMastered(weekId, item.id)) return false;
      if (!q) return true;
      const hay = `${item.en} ${item.zh} ${item.note} ${item.exhibit} ${catMap[item.cat] || ''}`.toLowerCase();
      return hay.includes(q);
    });

    const maskEn = vocabMode === 'hide-en';
    const maskZh = vocabMode === 'hide-zh';

    const cardsHtml = filtered.length
      ? filtered
          .map((item) => {
            const mastered = isCardMastered(weekId, item.id);
            return `
            <article class="vocab-card ${mastered ? 'mastered' : ''}" id="vocab-card-${escapeHtml(item.id)}">
              <div class="vocab-card-top">
                <div class="chip-group">
                  <span class="badge badge-blue">${escapeHtml(item.exhibit)}</span>
                  <span class="badge">${escapeHtml(catMap[item.cat] || item.cat)}</span>
                </div>
                <button type="button" class="master-btn ${mastered ? 'is-mastered' : ''}" data-master-toggle="${escapeHtml(item.id)}">
                  ${mastered ? '✓ 已熟記' : '標記已熟記'}
                </button>
              </div>
              <div class="term-box is-en ${maskEn ? 'masked' : ''}" ${maskEn ? 'tabindex="0" role="button"' : ''}>
                <div class="term-label">英文對應</div>
                <div class="term-en term-text">${highlightText(item.en, vocabQuery)}</div>
                ${maskEn ? '<span class="mask-hint">點擊顯示英文（中→英快篩）</span>' : ''}
              </div>
              <div class="term-box is-zh ${maskZh ? 'masked' : ''}" ${maskZh ? 'tabindex="0" role="button"' : ''}>
                <div class="term-label">台灣繁體中文對應</div>
                <div class="term-zh term-text">${highlightText(item.zh, vocabQuery)}</div>
                ${maskZh ? '<span class="mask-hint">點擊顯示中文（英→中快篩）</span>' : ''}
              </div>
              <div class="vocab-note"><strong>口譯提醒：</strong>${highlightText(item.note, vocabQuery)}</div>
            </article>`;
          })
          .join('')
      : `<div class="empty-state" style="grid-column: 1 / -1;">沒有符合目前條件的詞彙卡，請調整搜尋字詞或分類篩選。</div>`;

    panel.innerHTML = `
      <div class="panel-header-card">
        <div>
          <h3 class="section-title">詞彙閃卡與課堂即時查詞</h3>
          <p class="section-desc">本機熟練度：${masteredCount} / ${vocab.length}（${pct}%）</p>
        </div>
        <div class="mastery-bar-wrap">
          <div class="progress-track" aria-label="詞彙熟練度進度條">
            <div class="progress-fill ${masteredCount === vocab.length && vocab.length > 0 ? 'complete' : ''}" style="width: ${pct}%"></div>
          </div>
          <span class="badge ${masteredCount === vocab.length && vocab.length > 0 ? 'badge-ok' : 'badge-blue'}">${pct}%</span>
        </div>
      </div>

      <div class="toolbar-card">
        <div class="toolbar-search-row">
          <input type="search" class="sub-search-input" id="vocab-search-input" value="${escapeHtml(vocabQuery)}" placeholder="頁內查詞：輸入中英文、縮寫或頁碼..." aria-label="搜尋本週詞彙" />
          <button type="button" class="btn btn-sm" id="vocab-search-clear">清除</button>
        </div>
        <div class="filter-row">
          <span class="filter-label">模式</span>
          <div class="chip-group" id="vocab-mode-group">
            <button type="button" class="chip ${vocabMode === 'both' ? 'active' : ''}" data-vocab-mode="both">雙語並排</button>
            <button type="button" class="chip ${vocabMode === 'hide-zh' ? 'active' : ''}" data-vocab-mode="hide-zh">遮中文（英→中）</button>
            <button type="button" class="chip ${vocabMode === 'hide-en' ? 'active' : ''}" data-vocab-mode="hide-en">遮英文（中→英）</button>
          </div>
        </div>
        <div class="filter-row">
          <span class="filter-label">分類</span>
          <div class="chip-group" id="vocab-cat-group">
            <button type="button" class="chip ${vocabCat === 'all' ? 'active' : ''}" data-vocab-cat="all">全部（${vocab.length}）</button>
            ${categories
              .map((c) => `<button type="button" class="chip ${vocabCat === c.id ? 'active' : ''}" data-vocab-cat="${escapeHtml(c.id)}">${escapeHtml(c.label)}</button>`)
              .join('')}
          </div>
        </div>
        <div class="toolbar-footer">
          <span>顯示 ${filtered.length} / ${vocab.length} 張詞彙卡</span>
          <div class="chip-group">
            <button type="button" class="btn btn-sm ${vocabUnmasteredOnly ? 'btn-primary' : ''}" id="vocab-unmastered-btn">
              ${vocabUnmasteredOnly ? '顯示全部' : '只看未熟記'}
            </button>
            <button type="button" class="btn btn-sm" id="vocab-reset-btn">重設本週熟練度</button>
          </div>
        </div>
      </div>

      <div class="vocab-grid">${cardsHtml}</div>
    `;
  }

  // Tab 3: Speech Map & Traps
  function renderVisualBlock(visual) {
    if (!visual) return '';
    if (visual.type === 'table') {
      const headers = (visual.headers || []).map((h) => `<th>${escapeHtml(h)}</th>`).join('');
      const rows = (visual.rows || [])
        .map((r) => {
          const cls = r.highlight === 'alert' ? 'row-alert' : r.highlight === 'blue' ? 'row-blue' : '';
          const cells = (r.cells || []).map((c) => `<td>${escapeHtml(c)}</td>`).join('');
          return `<tr class="${cls}">${cells}</tr>`;
        })
        .join('');
      return `
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr>${headers}</tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`;
    }
    if (visual.type === 'two_col') {
      const cols = (visual.columns || [])
        .map((col) => {
          const tone = col.tone === 'alert' ? 'tone-alert' : col.tone === 'blue' ? 'tone-blue' : 'tone-neutral';
          const items = (col.items || [])
            .map((it) => `<li>${it.label ? `<strong>${escapeHtml(it.label)}：</strong>` : ''}${escapeHtml(it.text)}</li>`)
            .join('');
          return `
          <div class="col-box ${tone}">
            <h4>${escapeHtml(col.title)}</h4>
            <ul>${items}</ul>
          </div>`;
        })
        .join('');
      return `<div class="two-col-grid">${cols}</div>`;
    }
    return '';
  }

  function renderMapTab(data) {
    const panel = document.getElementById('panel-map');
    if (!panel) return;
    const pillars = data.pillars || [];
    const exhibits = data.exhibits || [];
    const traps = data.traps || {};
    const q = mapQuery.trim().toLowerCase();

    const filtered = exhibits.filter((ex) => {
      if (mapPillar !== 'all' && !(ex.pillars || []).includes(mapPillar)) return false;
      if (!q) return true;
      const hay = `${ex.num} ${ex.en_title} ${ex.zh_core} ${(ex.bullets || []).join(' ')} ${ex.cue || ''}`.toLowerCase();
      return hay.includes(q);
    });

    const exhibitsHtml = filtered.length
      ? filtered
          .map((ex) => {
            const isOpen = openedExhibits.has(ex.id);
            return `
            <article class="exhibit-card ${isOpen ? 'open' : ''}" id="exhibit-${escapeHtml(ex.id)}">
              <button type="button" class="accordion-trigger" data-ex-toggle="${escapeHtml(ex.id)}" aria-expanded="${isOpen ? 'true' : 'false'}">
                <span class="accordion-head-left">
                  <span class="chip-group">
                    <span class="ex-num-pill">${escapeHtml(ex.num)}</span>
                    <span class="badge">${escapeHtml(ex.pillar_label || '')}</span>
                  </span>
                  <span class="ex-en-title">${highlightText(ex.en_title, mapQuery)}</span>
                  <span class="ex-zh-core">${highlightText(ex.zh_core, mapQuery)}</span>
                </span>
                <span class="chevron" aria-hidden="true">▼</span>
              </button>
              <div class="exhibit-body">
                <ul class="ex-bullets">
                  ${(ex.bullets || []).map((b) => `<li>${highlightText(b, mapQuery)}</li>`).join('')}
                </ul>
                ${renderVisualBlock(ex.visual)}
                ${ex.cue ? `<div class="cue-box"><strong>現場口譯承接提示：</strong>${highlightText(ex.cue, mapQuery)}</div>` : ''}
              </div>
            </article>`;
          })
          .join('')
      : `<div class="empty-state">找不到符合條件的演講地圖頁面，請調整主軸或搜尋字詞。</div>`;

    const numbersHtml = (traps.numbers || [])
      .map((n) => `<tr><td><strong>${escapeHtml(n.raw)}</strong></td><td>${escapeHtml(n.tw)}</td><td>${escapeHtml(n.ctx)}</td></tr>`)
      .join('');
    const namesHtml = (traps.names || [])
      .map((n) => `<tr><td><strong>${escapeHtml(n.en)}</strong></td><td>${escapeHtml(n.zh)}</td><td>${escapeHtml(n.ctx)}</td></tr>`)
      .join('');
    const logicHtml = (traps.logic_traps || [])
      .map(
        (t) => `
        <article class="trap-card">
          <h4>${escapeHtml(t.title)}</h4>
          <div class="trap-bad"><strong>常見誤判：</strong>${escapeHtml(t.bad)}</div>
          <div class="trap-good"><strong>口譯正解：</strong>${escapeHtml(t.good)}</div>
        </article>`
      )
      .join('');

    panel.innerHTML = `
      <div class="toolbar-card">
        <div class="toolbar-search-row">
          <input type="search" class="sub-search-input" id="map-search-input" value="${escapeHtml(mapQuery)}" placeholder="搜尋頁碼、圖表標題或關鍵字..." aria-label="搜尋演講地圖" />
          <button type="button" class="btn btn-sm" id="map-search-clear">清除</button>
        </div>
        <div class="filter-row">
          <span class="filter-label">主軸</span>
          <div class="chip-group" id="map-pillar-group">
            <button type="button" class="chip ${mapPillar === 'all' ? 'active' : ''}" data-pillar="all">全部 ${exhibits.length} 頁</button>
            ${pillars
              .map((p) => `<button type="button" class="chip ${mapPillar === p.id ? 'active' : ''}" data-pillar="${escapeHtml(p.id)}">${escapeHtml(p.title)}（${escapeHtml(p.range)}）</button>`)
              .join('')}
          </div>
        </div>
        <div class="toolbar-footer">
          <span>顯示 ${filtered.length} / ${exhibits.length} 頁演講地圖</span>
          <div class="chip-group">
            <button type="button" class="btn btn-sm" id="map-expand-all">全部展開</button>
            <button type="button" class="btn btn-sm" id="map-collapse-all">全部收合</button>
          </div>
        </div>
      </div>

      <div class="accordion-stack">${exhibitsHtml}</div>

      <section class="card">
        <h3 class="sub-section-heading">A. 數字換算速查表（聽到直接切目標語）</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>原文數字表記</th><th>目標語口譯換算</th><th>出處與脈絡</th></tr></thead>
            <tbody>${numbersHtml}</tbody>
          </table>
        </div>

        <h3 class="sub-section-heading">B. 專名、人名與機構縮寫速查表</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>英文原文／縮寫</th><th>中文對應</th><th>出現頁碼與背景</th></tr></thead>
            <tbody>${namesHtml}</tbody>
          </table>
        </div>

        <h3 class="sub-section-heading">C. 高風險邏輯與用語地雷</h3>
        <div class="traps-grid">${logicHtml}</div>
      </section>
    `;
  }

  // Audio LocalStorage Helpers
  function getAudioPrefRate() {
    const globalBucket = appState.audio._global || {};
    const pref = globalBucket.pref_rate && Number(globalBucket.pref_rate.playback_rate);
    return pref && isFinite(pref) ? pref : 1;
  }

  function getSavedAudioPos(weekId, audioKey) {
    const wk = appState.audio[weekId];
    const rec = wk && wk[audioKey];
    return rec && isFinite(rec.position_sec) ? rec.position_sec : 0;
  }

  function writeLocalAudioProgress(weekId, audioKey, posSec, rate) {
    if (!appState.audio[weekId]) appState.audio[weekId] = {};
    const now = Date.now();
    appState.audio[weekId][audioKey] = {
      position_sec: Math.round((posSec || 0) * 10) / 10,
      playback_rate: rate || 1,
      updated_at: now
    };
    if (rate) {
      if (!appState.audio._global) appState.audio._global = {};
      appState.audio._global.pref_rate = {
        position_sec: 0,
        playback_rate: rate,
        updated_at: now
      };
    }
    saveAppState();
  }

  async function loadAndBindBlobAudio(audioEl, weekId, audioKey, fileNameOrPath, statusEl, btnEl, autoPlay) {
    if (!audioEl || !fileNameOrPath) return;
    const targetSegKey = `${weekId}::${audioKey}`;

    // If same blob is already loaded on this element, simply toggle play
    if (activeBlobState.segKey === targetSegKey && activeBlobState.audioEl === audioEl && activeBlobState.url) {
      if (autoPlay) audioEl.play().catch(() => {});
      return;
    }

    if (btnEl) btnEl.disabled = true;
    if (statusEl) statusEl.textContent = `正在從 Google Drive 載入音檔（${fileNameOrPath.split('/').pop()}）...`;

    try {
      const blobUrl = await fetchAudioBlobUrl(weekId, fileNameOrPath);
      revokeActiveAudioBlob();

      activeBlobState.url = blobUrl;
      activeBlobState.audioEl = audioEl;
      activeBlobState.segKey = targetSegKey;

      audioEl.dataset.audioKey = audioKey;
      audioEl.src = blobUrl;
      audioEl.load();

      const savedPos = getSavedAudioPos(weekId, audioKey);
      const rate = getAudioPrefRate();
      audioEl.addEventListener(
        'loadedmetadata',
        () => {
          audioEl.playbackRate = getAudioPrefRate();
          if (savedPos > 1 && isFinite(audioEl.duration) && savedPos < audioEl.duration - 1) {
            try {
              audioEl.currentTime = savedPos;
            } catch (e) {
              // ignore
            }
          }
          if (autoPlay) audioEl.play().catch(() => {});
        },
        { once: true }
      );
      audioEl.playbackRate = rate;

      if (statusEl) {
        const trackLabel = audioKey.startsWith('podcast:')
          ? '雙人導讀 Podcast'
          : audioKey.endsWith(':zh')
          ? '中文示範／原音'
          : '英文原音／示範';
        statusEl.textContent = `已從 Drive 載入：${trackLabel}（${fileNameOrPath.split('/').pop()}）`;
      }
    } catch (err) {
      if (err.message === 'AUTH_EXPIRED') return;
      if (statusEl) statusEl.textContent = `音檔載入失敗：${err.message}`;
      showToast(`音檔載入失敗：${err.message}`);
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  }

  function resolveSegmentTrack(seg, isZhEn) {
    const hasEn = Boolean(seg && seg.audio_en);
    const hasZh = Boolean(seg && seg.audio_zh);
    if (hasEn && hasZh) {
      const saved = activeTracks[seg.id];
      if (saved === 'en' || saved === 'zh') return saved;
      return isZhEn ? 'zh' : 'en';
    }
    if (hasEn) return 'en';
    if (hasZh) return 'zh';
    return null;
  }

  // Tab 4: Speech Audio & Transcript
  function renderSpeechTab(data) {
    const panel = document.getElementById('panel-speech');
    if (!panel) return;
    const meta = data.meta || {};
    const isZhEn = meta.direction === 'zh-en';
    const speech = data.speech || {};
    const segments = speech.segments || [];
    const prefRate = getAudioPrefRate();
    const totalPairs = segments.reduce((sum, s) => sum + (s.pairs ? s.pairs.length : 0), 0);
    const readyCount = segments.filter((s) => s.has_audio).length;

    const jumpPills = segments
      .map((seg) => {
        const isOpen = openedSpeech.has(seg.id);
        return `<button type="button" class="player-btn ${isOpen ? 'active' : ''}" data-seg-jump="${escapeHtml(seg.id)}">${seg.has_audio ? '🎧' : '📄'} ${escapeHtml(seg.id.toUpperCase())}</button>`;
      })
      .join('');

    const cardsHtml = segments
      .map((seg) => {
        const isOpen = openedSpeech.has(seg.id);
        const hasEn = Boolean(seg.audio_en);
        const hasZh = Boolean(seg.audio_zh);
        const isDualTrack = hasEn && hasZh;
        const track = resolveSegmentTrack(seg, isZhEn);
        const fileName = track === 'zh' ? seg.audio_zh : (track === 'en' ? seg.audio_en : '');
        const audioKey = track ? `${seg.id}:${track}` : `${seg.id}:none`;
        const savedPos = track ? getSavedAudioPos(data.week_id, audioKey) : 0;

        const enTrackLabel = isZhEn ? '英文示範譯文' : '英文原音';
        const zhTrackLabel = isZhEn ? '中文原音' : '中文示範譯文';
        const loadBtnText = isDualTrack
          ? '▶ 載入並播放音檔'
          : (track === 'zh' ? '▶ 載入並播放中文實況原音' : '▶ 載入並播放英文實況原音');
        const trackControlsHtml = isDualTrack
          ? `
                <span class="ctrl-label">音軌</span>
                <button type="button" class="player-btn ${track === 'en' ? 'active' : ''}" data-track-seg="${escapeHtml(seg.id)}" data-track="en">${enTrackLabel}</button>
                <button type="button" class="player-btn ${track === 'zh' ? 'active' : ''}" data-track-seg="${escapeHtml(seg.id)}" data-track="zh">${zhTrackLabel}</button>`
          : '';
        const statusPrefix = isDualTrack ? '待載入音軌' : '實況單軌原音';
        const readyBadgeText = isDualTrack ? '🎧 雙語音檔就緒' : '🎧 實況原音就緒';

        const playerBlock = seg.has_audio && fileName
          ? `
          <div class="player-card" data-player-seg="${escapeHtml(seg.id)}">
            <div class="player-controls">
              <div class="ctrl-group">
                <button type="button" class="player-btn is-primary" data-load-seg="${escapeHtml(seg.id)}">${loadBtnText}</button>
                ${trackControlsHtml}
              </div>
              <div class="ctrl-group">
                <span class="ctrl-label">倍速</span>
                ${[0.8, 1, 1.15, 1.25]
                  .map((r) => `<button type="button" class="player-btn ${prefRate === r ? 'active' : ''}" data-rate-seg="${escapeHtml(seg.id)}" data-rate="${r}">${r === 1 ? '1.0x' : r + 'x'}</button>`)
                  .join('')}
              </div>
              <div class="ctrl-group">
                <button type="button" class="player-btn" data-seek-seg="${escapeHtml(seg.id)}" data-seek="-10">-10秒</button>
                <button type="button" class="player-btn" data-seek-seg="${escapeHtml(seg.id)}" data-seek="10">+10秒</button>
              </div>
            </div>
            <audio class="audio-el" controls preload="none" data-audio-seg="${escapeHtml(seg.id)}" data-audio-key="${escapeHtml(audioKey)}" data-week-id="${escapeHtml(data.week_id)}"></audio>
            <div class="audio-meta-line">
              <span data-track-label="${escapeHtml(seg.id)}">${statusPrefix}：${track === 'zh' ? zhTrackLabel : enTrackLabel}（${escapeHtml(fileName)}）</span>
              <span>${savedPos > 1 ? `已記憶進度 ${Math.floor(savedPos)} 秒・` : ''}共 ${(seg.pairs || []).length} 組句子</span>
            </div>
          </div>`
          : `
          <div class="media-pending-box" style="margin-bottom: 12px;">
            <strong>音檔待補：</strong>此子段尚未放入音檔，以下仍完整提供 ${(seg.pairs || []).length} 組對照逐字稿供視譯練習。
          </div>`;

        const pairsHtml = (seg.pairs || [])
          .map((p, idx) => {
            const enCell = `
              <div class="speech-cell is-en">
                <span class="cell-lang">${isZhEn ? 'EN 英文示範譯文' : 'EN 英文原講'}</span>
                <span class="cell-text">${escapeHtml(p.en)}</span>
                <span class="cell-mask-hint">已遮蔽英文（點擊暫時揭曉）</span>
              </div>`;
            const zhCell = `
              <div class="speech-cell is-zh">
                <span class="cell-lang">${isZhEn ? 'ZH 中文原講' : 'ZH 中文示範譯文'}</span>
                <span class="cell-text">${escapeHtml(p.zh)}</span>
                <span class="cell-mask-hint">已遮蔽中文（點擊暫時揭曉）</span>
              </div>`;
            return `
            <div class="pair-row">
              <div class="pair-num">#${idx + 1}</div>
              ${isZhEn ? zhCell + enCell : enCell + zhCell}
            </div>`;
          })
          .join('');

        return `
        <article class="speech-card ${isOpen ? 'open' : ''}" id="speech-card-${escapeHtml(seg.id)}" data-speech-card="${escapeHtml(seg.id)}">
          <button type="button" class="accordion-trigger" data-speech-toggle="${escapeHtml(seg.id)}" aria-expanded="${isOpen ? 'true' : 'false'}">
            <span class="accordion-head-left">
              <span class="chip-group">
                <span class="ex-num-pill">${escapeHtml(seg.id.toUpperCase())}</span>
                <span class="badge">${escapeHtml(seg.group || '')}</span>
                <span class="badge ${seg.has_audio ? 'badge-ok' : 'badge-warn'}">${seg.has_audio ? readyBadgeText : '📄 音檔待補'}</span>
              </span>
              <span class="ex-zh-core">${escapeHtml(seg.title)}</span>
            </span>
            <span class="chevron" aria-hidden="true">▼</span>
          </button>
          <div class="speech-body">
            ${playerBlock}
            <div class="transcript-list">${pairsHtml}</div>
          </div>
        </article>`;
      })
      .join('');

    panel.innerHTML = `
      <div class="panel-header-card">
        <div>
          <h3 class="section-title">${escapeHtml(speech.title || '模擬演講音檔＋逐字稿')}</h3>
          <p class="section-desc">共 ${segments.length} 子段・${totalPairs} 組對照（${readyCount} 段音檔就緒，點擊播放即從 Google Drive 按需串流）</p>
        </div>
        <div class="chip-group">
          <button type="button" class="btn btn-sm" id="speech-expand-all">全部展開</button>
          <button type="button" class="btn btn-sm" id="speech-collapse-all">全部收合</button>
        </div>
      </div>

      <div class="toolbar-card">
        <div class="filter-row">
          <span class="filter-label">視譯模式</span>
          <div class="chip-group" id="speech-mode-group">
            <button type="button" class="chip ${speechMode === 'both' ? 'active' : ''}" data-speech-mode="both">雙語對照</button>
            <button type="button" class="chip ${speechMode === 'hide-zh' ? 'active' : ''}" data-speech-mode="hide-zh">遮中文</button>
            <button type="button" class="chip ${speechMode === 'hide-en' ? 'active' : ''}" data-speech-mode="hide-en">遮英文</button>
          </div>
        </div>
        <div class="filter-row">
          <span class="filter-label">段落定位</span>
          <div class="chip-group" id="speech-jump-group">${jumpPills}</div>
        </div>
      </div>

      <div class="accordion-stack speech-list-wrap mode-${escapeHtml(speechMode)}" id="speech-list-wrap">${cardsHtml}</div>
    `;
  }

  // Tab 5: Review Notes
  function renderNotesTab(data) {
    const panel = document.getElementById('panel-notes');
    if (!panel) return;
    const noteRec = appState.notes[data.week_id] || { content: '', updated_at: 0 };
    const content = noteRec.content || '';
    const updatedLabel = noteRec.updated_at ? `上次儲存：${formatTime(noteRec.updated_at)}` : '尚未寫入筆記';

    panel.innerHTML = `
      <div class="panel-header-card">
        <div>
          <h3 class="section-title">課後復盤筆記</h3>
          <p class="section-desc">記錄上課實戰痛點、卡頓句型、老師建議譯法與下週修正策略（自動儲存於本機）。</p>
        </div>
        <button type="button" class="btn btn-sm" id="insert-note-template">插入復盤模板</button>
      </div>

      <section class="card">
        <textarea
          class="notes-textarea"
          id="week-notes-textarea"
          placeholder="在此自由記錄本週上課復盤、老師建議譯法或聽力卡關處..."
        >${escapeHtml(content)}</textarea>
        <div class="notes-meta-bar">
          <span id="notes-save-status">${escapeHtml(updatedLabel)}</span>
          <span id="notes-char-count">${content.length} 字</span>
        </div>
      </section>
    `;
  }

  // Global Cross-Week Search
  async function runGlobalSearch() {
    const q = globalQuery.trim();
    const searchPanel = document.getElementById('global-search-panel');
    const weekWorkspace = document.getElementById('week-workspace');
    const clearBtn = document.getElementById('global-search-clear');

    if (clearBtn) clearBtn.classList.toggle('hidden', !q);
    if (!q) {
      searchPanel.classList.add('hidden');
      weekWorkspace.classList.remove('hidden');
      return;
    }

    searchPanel.classList.remove('hidden');
    weekWorkspace.classList.add('hidden');

    await preloadAllWeeks();
    const ql = q.toLowerCase();
    const hits = [];

    getAllWeekEntries().forEach(({ course, week }) => {
      const data = weekCache.get(week.week_id);
      if (!data) return;
      const prefix = `${course.name}・W${week.week_num}`;

      if (globalScope === 'all' || globalScope === 'vocab') {
        (data.vocab || []).forEach((v) => {
          const hay = `${v.en} ${v.zh} ${v.note} ${v.exhibit}`.toLowerCase();
          if (hay.includes(ql)) {
            hits.push({
              weekId: week.week_id,
              tab: 'vocab',
              anchorId: `vocab-card-${v.id}`,
              scopeLabel: '詞彙閃卡',
              courseLabel: prefix,
              title: `${v.en} — ${v.zh}`,
              snippet: `${v.exhibit}｜${v.note}`
            });
          }
        });
      }

      if (globalScope === 'all' || globalScope === 'map') {
        (data.exhibits || []).forEach((ex) => {
          const hay = `${ex.num} ${ex.en_title} ${ex.zh_core} ${(ex.bullets || []).join(' ')} ${ex.cue || ''}`.toLowerCase();
          if (hay.includes(ql)) {
            hits.push({
              weekId: week.week_id,
              tab: 'map',
              anchorId: `exhibit-${ex.id}`,
              exhibitId: ex.id,
              scopeLabel: '演講地圖',
              courseLabel: prefix,
              title: `${ex.num}｜${ex.zh_core}`,
              snippet: `${ex.en_title}｜${ex.cue || ''}`
            });
          }
        });

        const traps = data.traps || {};
        (traps.numbers || []).forEach((n) => {
          if (`${n.raw} ${n.tw} ${n.ctx}`.toLowerCase().includes(ql)) {
            hits.push({
              weekId: week.week_id,
              tab: 'map',
              scopeLabel: '數字地雷',
              courseLabel: prefix,
              title: `${n.raw} → ${n.tw}`,
              snippet: n.ctx
            });
          }
        });
        (traps.names || []).forEach((n) => {
          if (`${n.en} ${n.zh} ${n.ctx}`.toLowerCase().includes(ql)) {
            hits.push({
              weekId: week.week_id,
              tab: 'map',
              scopeLabel: '專名縮寫',
              courseLabel: prefix,
              title: `${n.en} → ${n.zh}`,
              snippet: n.ctx
            });
          }
        });
        (traps.logic_traps || []).forEach((t) => {
          if (`${t.title} ${t.bad} ${t.good}`.toLowerCase().includes(ql)) {
            hits.push({
              weekId: week.week_id,
              tab: 'map',
              scopeLabel: '邏輯地雷',
              courseLabel: prefix,
              title: t.title,
              snippet: t.good
            });
          }
        });
      }

      if (globalScope === 'all' || globalScope === 'speech') {
        const segs = (data.speech && data.speech.segments) || [];
        segs.forEach((seg) => {
          (seg.pairs || []).forEach((p, idx) => {
            if (`${p.en} ${p.zh}`.toLowerCase().includes(ql)) {
              hits.push({
                weekId: week.week_id,
                tab: 'speech',
                anchorId: `speech-card-${seg.id}`,
                speechId: seg.id,
                scopeLabel: `逐字稿 ${seg.id.toUpperCase()} #${idx + 1}`,
                courseLabel: prefix,
                title: p.zh,
                snippet: p.en
              });
            }
          });
        });
      }
    });

    document.getElementById('global-search-heading').textContent = `全庫搜尋「${q}」共 ${hits.length} 筆結果`;
    const listEl = document.getElementById('global-results-list');
    if (!hits.length) {
      listEl.innerHTML = `<div class="empty-state">跨課程與週次中找不到「${escapeHtml(q)}」，請試試其他關鍵字。</div>`;
      return;
    }

    listEl.innerHTML = hits
      .slice(0, 80)
      .map(
        (h, i) => `
      <article class="search-hit-card">
        <div class="search-hit-body">
          <div class="chip-group">
            <span class="badge badge-blue">${escapeHtml(h.scopeLabel)}</span>
            <span class="badge">${escapeHtml(h.courseLabel)}</span>
          </div>
          <div class="search-hit-title">${highlightText(h.title, q)}</div>
          <div class="search-hit-snippet">${highlightText(h.snippet, q)}</div>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-hit-jump="${i}">前往查看</button>
      </article>`
      )
      .join('');

    listEl._hits = hits;
  }

  // Settings Modal
  function renderDriveSummaryBox() {
    const box = document.getElementById('drive-summary-box');
    if (!box) return;
    const statusText = hasValidToken()
      ? `已授權 Google Drive 唯讀連線（已載入 ${Object.keys(driveIndex.dataFiles).length} 份資料檔）`
      : '尚未登入 Google 帳號';
    box.innerHTML = `
      <div><strong>連線狀態：</strong>${escapeHtml(statusText)}</div>
      <div><strong>資料夾 ID：</strong><code>${escapeHtml(driveCfg.rootFolderId)}</code></div>
    `;
  }

  function openSettingsModal() {
    syncInputsFromCfg();
    renderDriveSummaryBox();
    document.getElementById('settings-modal-backdrop').classList.remove('hidden');
  }

  function closeSettingsModal() {
    document.getElementById('settings-modal-backdrop').classList.add('hidden');
  }

  // Event Binding
  function bindEvents() {
    // Auth Gate
    document.getElementById('google-signin-btn').addEventListener('click', startGoogleSignIn);
    document.getElementById('auth-save-cfg-btn').addEventListener('click', () => {
      const cid = document.getElementById('auth-client-id').value.trim();
      const fid = document.getElementById('auth-folder-id').value.trim() || DEFAULT_ROOT_FOLDER_ID;
      driveCfg.clientId = cid;
      driveCfg.rootFolderId = fid;
      saveDriveCfg();
      syncInputsFromCfg();
      showToast('已將 OAuth Client ID 與資料夾 ID 存於本機');
    });

    // Drawer
    document.getElementById('drawer-open-btn').addEventListener('click', openDrawer);
    document.getElementById('drawer-close-btn').addEventListener('click', closeDrawer);
    document.getElementById('drawer-backdrop').addEventListener('click', closeDrawer);

    // Sidebar week selection
    document.getElementById('course-tree').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-select-week]');
      if (!btn) return;
      globalQuery = '';
      document.getElementById('global-search-input').value = '';
      document.getElementById('global-search-panel').classList.add('hidden');
      document.getElementById('week-workspace').classList.remove('hidden');
      selectWeek(btn.dataset.selectWeek, activeTab);
    });

    // Global Search
    const globalInput = document.getElementById('global-search-input');
    globalInput.addEventListener('input', (e) => {
      globalQuery = e.target.value;
      runGlobalSearch();
    });
    document.getElementById('global-search-clear').addEventListener('click', () => {
      globalQuery = '';
      globalInput.value = '';
      runGlobalSearch();
    });
    document.getElementById('global-search-close').addEventListener('click', () => {
      globalQuery = '';
      globalInput.value = '';
      runGlobalSearch();
    });
    document.getElementById('global-search-scope-group').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-scope]');
      if (!chip) return;
      globalScope = chip.dataset.scope;
      document.querySelectorAll('#global-search-scope-group .chip').forEach((c) => {
        c.classList.toggle('active', c === chip);
      });
      runGlobalSearch();
    });
    document.getElementById('global-results-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-hit-jump]');
      if (!btn) return;
      const listEl = document.getElementById('global-results-list');
      const hit = listEl._hits && listEl._hits[Number(btn.dataset.hitJump)];
      if (!hit) return;

      globalQuery = '';
      globalInput.value = '';
      document.getElementById('global-search-clear').classList.add('hidden');
      document.getElementById('global-search-panel').classList.add('hidden');
      document.getElementById('week-workspace').classList.remove('hidden');

      await selectWeek(hit.weekId, hit.tab);
      const data = weekCache.get(hit.weekId);
      if (hit.exhibitId && data) {
        openedExhibits.add(hit.exhibitId);
        renderMapTab(data);
      }
      if (hit.speechId && data) {
        openedSpeech.add(hit.speechId);
        renderSpeechTab(data);
      }
      if (hit.anchorId) {
        const target = document.getElementById(hit.anchorId);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });

    // Main 5 Tabs
    document.getElementById('week-tab-nav').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tab]');
      if (!btn) return;
      switchTab(btn.dataset.tab);
    });

    // Tab 1: Overview events
    const overviewPanel = document.getElementById('panel-overview');
    overviewPanel.addEventListener('click', (e) => {
      const tabJump = e.target.closest('[data-jump-tab]');
      if (tabJump) {
        switchTab(tabJump.dataset.jumpTab);
        return;
      }
      const pillarBtn = e.target.closest('[data-pillar-jump]');
      if (pillarBtn && activeWeekId && weekCache.has(activeWeekId)) {
        const data = weekCache.get(activeWeekId);
        mapPillar = pillarBtn.dataset.pillarJump;
        (data.exhibits || []).forEach((ex) => {
          if ((ex.pillars || []).includes(mapPillar)) openedExhibits.add(ex.id);
        });
        renderMapTab(data);
        switchTab('map');
        return;
      }
      const loadPodBtn = e.target.closest('[data-load-podcast]');
      if (loadPodBtn && activeWeekId) {
        const audioEl = overviewPanel.querySelector('audio[data-audio-key="podcast:main"]');
        const statusEl = overviewPanel.querySelector('[data-podcast-status]');
        loadAndBindBlobAudio(audioEl, activeWeekId, 'podcast:main', loadPodBtn.dataset.loadPodcast, statusEl, loadPodBtn, true);
        return;
      }
      const podRateBtn = e.target.closest('[data-podcast-rate]');
      if (podRateBtn) {
        const rate = parseFloat(podRateBtn.dataset.podcastRate);
        const audio = overviewPanel.querySelector('audio[data-audio-key="podcast:main"]');
        if (!audio || !isFinite(rate)) return;
        audio.playbackRate = rate;
        overviewPanel.querySelectorAll('[data-podcast-rate]').forEach((b) => {
          b.classList.toggle('active', parseFloat(b.dataset.podcastRate) === rate);
        });
        writeLocalAudioProgress(activeWeekId, 'podcast:main', audio.currentTime || 0, rate);
      }
    });

    // Tab 2: Vocab events
    const vocabPanel = document.getElementById('panel-vocab');
    vocabPanel.addEventListener('input', (e) => {
      if (e.target.id === 'vocab-search-input') {
        vocabQuery = e.target.value;
        const pos = e.target.selectionStart;
        renderVocabTab(weekCache.get(activeWeekId));
        const nextInput = document.getElementById('vocab-search-input');
        if (nextInput) {
          nextInput.focus();
          if (pos !== null) nextInput.setSelectionRange(pos, pos);
        }
      }
    });
    vocabPanel.addEventListener('click', (e) => {
      const data = weekCache.get(activeWeekId);
      if (!data) return;

      if (e.target.id === 'vocab-search-clear') {
        vocabQuery = '';
        renderVocabTab(data);
        return;
      }
      const modeBtn = e.target.closest('[data-vocab-mode]');
      if (modeBtn) {
        vocabMode = modeBtn.dataset.vocabMode;
        renderVocabTab(data);
        return;
      }
      const catBtn = e.target.closest('[data-vocab-cat]');
      if (catBtn) {
        vocabCat = catBtn.dataset.vocabCat;
        renderVocabTab(data);
        return;
      }
      if (e.target.id === 'vocab-unmastered-btn') {
        vocabUnmasteredOnly = !vocabUnmasteredOnly;
        renderVocabTab(data);
        return;
      }
      if (e.target.id === 'vocab-reset-btn') {
        (data.vocab || []).forEach((v) => setCardMastered(activeWeekId, v.id, false));
        renderVocabTab(data);
        showToast('已重設本週詞彙熟練度');
        return;
      }
      const masterBtn = e.target.closest('[data-master-toggle]');
      if (masterBtn) {
        const cardId = masterBtn.dataset.masterToggle;
        setCardMastered(activeWeekId, cardId, !isCardMastered(activeWeekId, cardId));
        renderVocabTab(data);
        return;
      }
      const maskedBox = e.target.closest('.term-box.masked');
      if (maskedBox) {
        maskedBox.classList.toggle('revealed');
      }
    });
    vocabPanel.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const maskedBox = e.target.closest('.term-box.masked');
      if (maskedBox) {
        e.preventDefault();
        maskedBox.classList.toggle('revealed');
      }
    });

    // Tab 3: Map events
    const mapPanel = document.getElementById('panel-map');
    mapPanel.addEventListener('input', (e) => {
      if (e.target.id === 'map-search-input') {
        mapQuery = e.target.value;
        const pos = e.target.selectionStart;
        renderMapTab(weekCache.get(activeWeekId));
        const nextInput = document.getElementById('map-search-input');
        if (nextInput) {
          nextInput.focus();
          if (pos !== null) nextInput.setSelectionRange(pos, pos);
        }
      }
    });
    mapPanel.addEventListener('click', (e) => {
      const data = weekCache.get(activeWeekId);
      if (!data) return;

      if (e.target.id === 'map-search-clear') {
        mapQuery = '';
        renderMapTab(data);
        return;
      }
      const pillarBtn = e.target.closest('[data-pillar]');
      if (pillarBtn) {
        mapPillar = pillarBtn.dataset.pillar;
        renderMapTab(data);
        return;
      }
      if (e.target.id === 'map-expand-all') {
        (data.exhibits || []).forEach((ex) => openedExhibits.add(ex.id));
        renderMapTab(data);
        return;
      }
      if (e.target.id === 'map-collapse-all') {
        openedExhibits.clear();
        renderMapTab(data);
        return;
      }
      const exToggle = e.target.closest('[data-ex-toggle]');
      if (exToggle) {
        const exId = exToggle.dataset.exToggle;
        if (openedExhibits.has(exId)) openedExhibits.delete(exId);
        else openedExhibits.add(exId);
        const card = document.getElementById(`exhibit-${exId}`);
        if (card) {
          card.classList.toggle('open', openedExhibits.has(exId));
          exToggle.setAttribute('aria-expanded', openedExhibits.has(exId) ? 'true' : 'false');
        }
      }
    });

    // Tab 4: Speech events (Blob lazy load + track switch + seek + masking)
    const speechPanel = document.getElementById('panel-speech');
    speechPanel.addEventListener('click', (e) => {
      const data = weekCache.get(activeWeekId);
      if (!data) return;
      const meta = data.meta || {};
      const isZhEn = meta.direction === 'zh-en';
      const speech = data.speech || {};
      const segments = speech.segments || [];

      if (e.target.id === 'speech-expand-all') {
        segments.forEach((s) => {
          openedSpeech.add(s.id);
          const card = document.getElementById(`speech-card-${s.id}`);
          if (card) card.classList.add('open');
        });
        speechPanel.querySelectorAll('[data-seg-jump]').forEach((b) => b.classList.add('active'));
        return;
      }
      if (e.target.id === 'speech-collapse-all') {
        openedSpeech.clear();
        segments.forEach((s) => {
          const card = document.getElementById(`speech-card-${s.id}`);
          if (card) card.classList.remove('open');
        });
        speechPanel.querySelectorAll('[data-seg-jump]').forEach((b) => b.classList.remove('active'));
        return;
      }
      const modeBtn = e.target.closest('[data-speech-mode]');
      if (modeBtn) {
        speechMode = modeBtn.dataset.speechMode;
        speechPanel.querySelectorAll('[data-speech-mode]').forEach((b) => b.classList.toggle('active', b === modeBtn));
        const wrap = document.getElementById('speech-list-wrap');
        if (wrap) {
          wrap.className = `accordion-stack speech-list-wrap mode-${speechMode}`;
          wrap.querySelectorAll('.speech-cell.revealed').forEach((c) => c.classList.remove('revealed'));
        }
        return;
      }
      const jumpBtn = e.target.closest('[data-seg-jump]');
      if (jumpBtn) {
        const segId = jumpBtn.dataset.segJump;
        openedSpeech.add(segId);
        const card = document.getElementById(`speech-card-${segId}`);
        if (card) {
          card.classList.add('open');
          jumpBtn.classList.add('active');
          card.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        return;
      }
      const segToggle = e.target.closest('[data-speech-toggle]');
      if (segToggle) {
        const segId = segToggle.dataset.speechToggle;
        const willOpen = !openedSpeech.has(segId);
        if (willOpen) openedSpeech.add(segId);
        else openedSpeech.delete(segId);
        const card = document.getElementById(`speech-card-${segId}`);
        if (card) card.classList.toggle('open', willOpen);
        segToggle.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        const pill = speechPanel.querySelector(`[data-seg-jump="${segId}"]`);
        if (pill) pill.classList.toggle('active', willOpen);
        return;
      }

      const loadSegBtn = e.target.closest('[data-load-seg]');
      if (loadSegBtn) {
        const segId = loadSegBtn.dataset.loadSeg;
        const seg = segments.find((s) => s.id === segId);
        const audioEl = speechPanel.querySelector(`audio[data-audio-seg="${segId}"]`);
        const labelEl = speechPanel.querySelector(`[data-track-label="${segId}"]`);
        if (!seg || !audioEl) return;
        const track = resolveSegmentTrack(seg, isZhEn);
        const fileName = track === 'zh' ? seg.audio_zh : (track === 'en' ? seg.audio_en : '');
        if (!track || !fileName) return;
        loadAndBindBlobAudio(audioEl, activeWeekId, `${segId}:${track}`, fileName, labelEl, loadSegBtn, true);
        return;
      }

      const trackBtn = e.target.closest('[data-track-seg]');
      if (trackBtn) {
        const segId = trackBtn.dataset.trackSeg;
        const newTrack = trackBtn.dataset.track;
        const seg = segments.find((s) => s.id === segId);
        const audio = speechPanel.querySelector(`audio[data-audio-seg="${segId}"]`);
        const labelEl = speechPanel.querySelector(`[data-track-label="${segId}"]`);
        if (!seg || !audio) return;
        const fileName = newTrack === 'zh' ? seg.audio_zh : seg.audio_en;
        if (!fileName) return;

        const oldKey = audio.dataset.audioKey;
        if (oldKey && activeBlobState.audioEl === audio) {
          writeLocalAudioProgress(activeWeekId, oldKey, audio.currentTime || 0, audio.playbackRate || 1);
        }

        activeTracks[segId] = newTrack;
        speechPanel.querySelectorAll(`[data-track-seg="${segId}"]`).forEach((b) => {
          b.classList.toggle('active', b.dataset.track === newTrack);
        });
        const newKey = `${segId}:${newTrack}`;
        audio.dataset.audioKey = newKey;
        loadAndBindBlobAudio(audio, activeWeekId, newKey, fileName, labelEl, trackBtn, true);
        return;
      }

      const rateBtn = e.target.closest('[data-rate-seg]');
      if (rateBtn) {
        const segId = rateBtn.dataset.rateSeg;
        const rate = parseFloat(rateBtn.dataset.rate);
        if (!isFinite(rate)) return;
        speechPanel.querySelectorAll('[data-rate-seg]').forEach((b) => {
          b.classList.toggle('active', parseFloat(b.dataset.rate) === rate);
        });
        speechPanel.querySelectorAll('audio[data-audio-seg]').forEach((a) => {
          a.playbackRate = rate;
        });
        const seg = segments.find((s) => s.id === segId);
        const targetAudio = speechPanel.querySelector(`audio[data-audio-seg="${segId}"]`);
        const fallbackTrack = resolveSegmentTrack(seg, isZhEn) || (isZhEn ? 'zh' : 'en');
        const key = (targetAudio && targetAudio.dataset.audioKey) || `${segId}:${fallbackTrack}`;
        writeLocalAudioProgress(activeWeekId, key, (targetAudio && targetAudio.currentTime) || 0, rate);
        return;
      }

      const seekBtn = e.target.closest('[data-seek-seg]');
      if (seekBtn) {
        const segId = seekBtn.dataset.seekSeg;
        const delta = parseFloat(seekBtn.dataset.seek);
        const audio = speechPanel.querySelector(`audio[data-audio-seg="${segId}"]`);
        if (!audio || !isFinite(delta)) return;
        if (!audio.src) {
          showToast('請先點擊「載入並播放音檔」');
          return;
        }
        const maxT = isFinite(audio.duration) ? audio.duration : (audio.currentTime || 0) + Math.max(0, delta);
        audio.currentTime = Math.min(maxT, Math.max(0, (audio.currentTime || 0) + delta));
        return;
      }

      const cell = e.target.closest('.speech-cell');
      if (cell) {
        const canReveal =
          (speechMode === 'hide-zh' && cell.classList.contains('is-zh')) ||
          (speechMode === 'hide-en' && cell.classList.contains('is-en'));
        if (canReveal) cell.classList.toggle('revealed');
      }
    });

    // Global audio event capture (save position to localStorage)
    const workspaceEl = document.getElementById('workspace');
    workspaceEl.addEventListener(
      'play',
      (e) => {
        const target = e.target;
        if (!target || target.tagName !== 'AUDIO') return;
        target.playbackRate = getAudioPrefRate();
        document.querySelectorAll('audio').forEach((other) => {
          if (other !== target && !other.paused) other.pause();
        });
      },
      true
    );

    workspaceEl.addEventListener(
      'timeupdate',
      (e) => {
        const target = e.target;
        if (!target || target.tagName !== 'AUDIO') return;
        const wk = target.dataset.weekId;
        const key = target.dataset.audioKey;
        if (!wk || !key) return;
        const now = Date.now();
        const prev = lastLocalAudioSave[`${wk}::${key}`] || 0;
        if (now - prev >= AUDIO_LOCAL_THROTTLE_MS) {
          lastLocalAudioSave[`${wk}::${key}`] = now;
          writeLocalAudioProgress(wk, key, target.currentTime || 0, target.playbackRate || 1);
        }
      },
      true
    );

    workspaceEl.addEventListener(
      'pause',
      (e) => {
        const target = e.target;
        if (!target || target.tagName !== 'AUDIO') return;
        const wk = target.dataset.weekId;
        const key = target.dataset.audioKey;
        if (!wk || !key || !target.src) return;
        writeLocalAudioProgress(wk, key, target.currentTime || 0, target.playbackRate || 1);
      },
      true
    );

    workspaceEl.addEventListener(
      'ended',
      (e) => {
        const target = e.target;
        if (!target || target.tagName !== 'AUDIO') return;
        const wk = target.dataset.weekId;
        const key = target.dataset.audioKey;
        if (!wk || !key) return;
        writeLocalAudioProgress(wk, key, 0, target.playbackRate || 1);
      },
      true
    );

    // Tab 5: Review Notes
    const notesPanel = document.getElementById('panel-notes');
    notesPanel.addEventListener('input', (e) => {
      if (e.target.id !== 'week-notes-textarea' || !activeWeekId) return;
      const content = e.target.value;
      const now = Date.now();
      appState.notes[activeWeekId] = { content, updated_at: now };
      saveAppState();
      document.getElementById('notes-save-status').textContent = `已存本機：${formatTime(now)}`;
      document.getElementById('notes-char-count').textContent = `${content.length} 字`;
    });
    notesPanel.addEventListener('click', (e) => {
      if (e.target.id !== 'insert-note-template' || !activeWeekId) return;
      const ta = document.getElementById('week-notes-textarea');
      if (!ta) return;
      const tmpl = [
        '【本週上課痛點／卡頓處】',
        '- ',
        '',
        '【老師建議譯法與補充詞彙】',
        '- ',
        '',
        '【下次練習修正策略】',
        '- '
      ].join('\n');
      ta.value = ta.value.trim() ? `${ta.value.trim()}\n\n${tmpl}` : tmpl;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Settings Modal
    document.getElementById('drive-account-btn').addEventListener('click', openSettingsModal);
    document.getElementById('settings-modal-close').addEventListener('click', closeSettingsModal);
    document.getElementById('settings-modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'settings-modal-backdrop') closeSettingsModal();
    });

    document.getElementById('save-drive-cfg-btn').addEventListener('click', () => {
      driveCfg.clientId = document.getElementById('cfg-client-id').value.trim();
      driveCfg.rootFolderId = document.getElementById('cfg-folder-id').value.trim() || DEFAULT_ROOT_FOLDER_ID;
      saveDriveCfg();
      syncInputsFromCfg();
      renderDriveSummaryBox();
      showToast('Drive 設定已儲存於本機');
    });

    document.getElementById('reload-drive-btn').addEventListener('click', () => {
      driveCfg.clientId = document.getElementById('cfg-client-id').value.trim();
      driveCfg.rootFolderId = document.getElementById('cfg-folder-id').value.trim() || DEFAULT_ROOT_FOLDER_ID;
      saveDriveCfg();
      syncInputsFromCfg();
      closeSettingsModal();
      if (hasValidToken()) {
        weekCache.clear();
        bootDriveLibrary();
      } else {
        startGoogleSignIn();
      }
    });

    document.getElementById('signout-btn').addEventListener('click', () => {
      const token = oauthSession.accessToken;
      if (token && window.google && window.google.accounts && window.google.accounts.oauth2) {
        try {
          window.google.accounts.oauth2.revoke(token, () => {});
        } catch (e) {
          // ignore
        }
      }
      closeSettingsModal();
      resetToLoggedOut('已登出 Google 帳號並清除本次暫存資料');
    });

    // JSON Backup Export / Import (localStorage progress)
    document.getElementById('export-backup-btn').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ exported_at: Date.now(), state: appState }, null, 2)], {
        type: 'application/json'
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `interpreting-hub-local-progress-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('已匯出本機學習紀錄 JSON');
    });

    document.getElementById('import-backup-file').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const imported = parsed.state || parsed;
        if (imported.flashcards) Object.assign(appState.flashcards, imported.flashcards);
        if (imported.audio) Object.assign(appState.audio, imported.audio);
        if (imported.notes) Object.assign(appState.notes, imported.notes);
        saveAppState();
        if (activeWeekId && weekCache.has(activeWeekId)) {
          renderAllTabs(weekCache.get(activeWeekId));
        }
        showToast('已匯入本機學習紀錄');
      } catch (err) {
        showToast('備份檔格式錯誤');
      } finally {
        e.target.value = '';
      }
    });

    window.addEventListener('pagehide', revokeActiveAudioBlob);
  }

  function registerSW() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  async function init() {
    syncInputsFromCfg();
    bindEvents();
    registerSW();
    updateAuthUI();

    if (hasValidToken()) {
      await bootDriveLibrary();
    }
  }

  init();
})();
