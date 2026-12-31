/* =========================================================
   开福食探 · 5km 美食评测地图（多平台全量门店）
   Vanilla JS + Leaflet + WorkBuddy Cloud Service
   ========================================================= */
(function () {
  'use strict';

  const DATA = window.FOOD_DATA;
  const PLACES = DATA.places;
  const CATS = DATA.categories;
  const CENTER = DATA.center;
  const RADIUS_KM = Number((CENTER.radius / 1000).toFixed(2));
  const LIST_PAGE_SIZE = 60;
  const PICKER_LIMIT = 80;
  const PLACE_BY_ID = new Map(PLACES.map((p) => [p.id, p]));
  const CAT_KEYS = Object.keys(CATS);

  // Public runtime config returned by WorkBuddy Cloud Service activation.
  const PUBLIC_CONFIG = Object.freeze({
    endpoint: 'https://kaifu-food-map.app.workbuddy.host',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_1fz0uEJzGZTI5VhQYWXqKd_P9w5VuB6nmEqV0IhYt4lWC0Jc0qOeF3e',
    // The cloud gateway only accepts requests whose Origin is the reserved app domain.
    // When the page is served from anywhere else (e.g. GitHub Pages), data calls are
    // relayed through bridge.html on the reserved domain via postMessage.
    sharecode: '6NWIBFX6EJ'
  });
  const CLOUD_HOST_ORIGIN = new URL(PUBLIC_CONFIG.endpoint).origin;
  const CLOUD_MODE = window.location.origin === CLOUD_HOST_ORIGIN ? 'direct' : 'bridge';
  const BRIDGE_URL = `${PUBLIC_CONFIG.endpoint}/bridge.html?sharecode=${encodeURIComponent(PUBLIC_CONFIG.sharecode)}`;
  const CLOUD_SDK_URL = 'https://cdn.jsdelivr.net/npm/@tencent-ai/workbuddy-cloud-sdk@dev/lib/index.global.js';
  const STORAGE_KEY = 'kf_food_passcode_v1';
  const MAX_TAGS = 6;

  const TAGS_COMMON = ['分量足', '性价比高', '会回购', '口味正宗', '有点咸', '不会再去'];
  const TAGS_BY_SERVICE = {
    dinein: ['上菜快', '环境舒服', '服务热情', '排队久', '适合聚餐', '位置好找'],
    delivery: ['包装用心', '送达很快', '还热乎', '洒汤了', '配送慢', '复购多次']
  };
  const RATING_LABELS = ['', '踩雷', '一般', '还行', '好吃', '封神'];

  const state = {
    reviews: [],
    cloud: 'connecting', // connecting | ready | error
    cloudError: '',
    unlocked: false,
    passcode: '',
    selectedId: null,
    view: 'map',
    filters: { category: 'all', service: 'all', status: 'all', q: '' },
    sort: 'distance',
    map: null,
    cluster: null,
    markerById: new Map(),
    circle: null,
    composer: null,
    confirmAction: null,
    pickerQuery: '',
    searchTimer: null,
    listLimit: LIST_PAGE_SIZE,
    markerCacheKey: ''
  };

  let cloudClient = null;
  let toastTimer = null;
  const statsCache = new Map();
  const reviewHayCache = new Map();

  function invalidateReviewCaches() {
    statsCache.clear();
    reviewHayCache.clear();
    const grouped = new Map();
    state.reviews.forEach((r) => {
      if (!grouped.has(r.shop_id)) grouped.set(r.shop_id, []);
      grouped.get(r.shop_id).push(r);
    });
    grouped.forEach((rs, shopId) => {
      reviewHayCache.set(shopId, rs.flatMap((r) => [r.dishes || '', r.content || '', ...safeTags(r.tags)]).join(' ').toLowerCase());
    });
  }

  // Precompute static search strings once so filtering thousands of places stays instant.
  PLACES.forEach((p) => {
    const cat = CATS[p.category];
    p._hay = [p.name, p.area, p.address, p.blurb, cat ? cat.name : '', (p.platforms || []).join(' '), (p.sources || []).join(' '), ...p.services.map(serviceLabel)]
      .filter(Boolean).join(' ').toLowerCase();
  });

  // ---------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function fmtDist(m) {
    if (m < 1000) return `${m} m`;
    return `${(m / 1000).toFixed(2).replace(/0$/, '')} km`;
  }

  function fmtDateTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtFullTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${fmtDateTime(iso)}:${pad(d.getSeconds())}`;
  }

  function relativeTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const diff = now.getTime() - d.getTime();
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const dStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const dayDiff = Math.round((dayStart - dStart) / 86400000);
    if (dayDiff === 0) return `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (dayDiff === 1) return `昨天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (dayDiff > 1 && dayDiff < 7) return `${dayDiff} 天前`;
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  }

  function starsHTML(value, label) {
    const pct = Math.max(0, Math.min(100, (Number(value) || 0) / 5 * 100));
    return `<span class="stars" style="--pct:${pct}%" role="img" aria-label="${esc(label || (Number(value).toFixed(1) + ' 星'))}"><span class="stars-base" aria-hidden="true">★★★★★</span><span class="stars-fill" aria-hidden="true">★★★★★</span></span>`;
  }

  function safeTags(raw) {
    if (Array.isArray(raw)) return raw.filter((t) => typeof t === 'string');
    if (typeof raw === 'string') {
      try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : []; } catch (_) { return []; }
    }
    return [];
  }

  function serviceLabel(service) { return service === 'delivery' ? '外卖' : '堂食'; }
  function serviceTagHTML(service) {
    return service === 'delivery'
      ? '<span class="tag tag-delivery">外卖</span>'
      : '<span class="tag tag-dinein">堂食</span>';
  }
  function placeServiceTagsHTML(place) {
    let html = '';
    if (place.services.includes('dinein')) html += '<span class="tag tag-dinein">堂食</span>';
    if (place.services.includes('delivery')) html += '<span class="tag tag-delivery">外卖</span>';
    return html;
  }

  function reviewsFor(placeId) {
    return state.reviews
      .filter((r) => r.shop_id === placeId)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  }

  function placeStats(placeId) {
    if (statsCache.has(placeId)) return statsCache.get(placeId);
    const rs = reviewsFor(placeId);
    const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let sum = 0;
    rs.forEach((r) => { const n = Number(r.rating) || 0; sum += n; if (dist[n] != null) dist[n] += 1; });
    const out = {
      count: rs.length,
      avg: rs.length ? sum / rs.length : 0,
      dist,
      latest: rs.length ? rs[0].created_at : null
    };
    statsCache.set(placeId, out);
    return out;
  }

  function latestActivity(placeId) {
    const st = placeStats(placeId);
    return st.latest ? new Date(st.latest).getTime() : 0;
  }

  function toast(message, ms = 2800) {
    const el = $('#toast');
    if (!el) return;
    el.innerHTML = `<svg class="icon"><use href="#i-check"/></svg><span>${esc(message)}</span>`;
    el.classList.add('is-show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => el.classList.remove('is-show'), ms);
  }

  function goAmapUrl(place) {
    const name = encodeURIComponent(place.name);
    return `https://uri.amap.com/marker?position=${place.lng},${place.lat}&name=${name}&coordinate=gaode&callnative=1`;
  }

  // ---------------------------------------------------------
  // Cloud service
  // ---------------------------------------------------------
  // ---- Bridge (GitHub Pages / any non-reserved origin) ----
  let bridgeFrame = null;
  let bridgeLoaded = false;
  let bridgeIsReady = false;
  let bridgePinger = null;
  let bridgeSeq = 0;
  const bridgePending = new Map();
  let bridgeWaiters = [];

  function settleBridgeWaiters(ok) {
    bridgeWaiters.splice(0).forEach((fn) => fn(ok));
  }

  window.addEventListener('message', (ev) => {
    if (ev.origin !== CLOUD_HOST_ORIGIN) return;
    const msg = ev.data;
    if (!msg || msg.source !== 'kf-bridge') return;
    if (msg.type === 'ready') {
      bridgeIsReady = true;
      settleBridgeWaiters(true);
      return;
    }
    if (msg.type === 'response' && msg.id != null) {
      const pending = bridgePending.get(msg.id);
      if (!pending) return;
      bridgePending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.data);
      } else {
        const err = new Error((msg.error && msg.error.message) || 'BRIDGE_ERROR');
        if (msg.error && msg.error.code) err.code = msg.error.code;
        pending.reject(err);
      }
    }
  });

  function resetBridge() {
    if (bridgePinger) { clearInterval(bridgePinger); bridgePinger = null; }
    bridgePending.forEach((p) => { clearTimeout(p.timer); p.reject(new Error('BRIDGE_RESET')); });
    bridgePending.clear();
    settleBridgeWaiters(false);
    if (bridgeFrame && bridgeFrame.parentNode) bridgeFrame.parentNode.removeChild(bridgeFrame);
    bridgeFrame = null;
    bridgeLoaded = false;
    bridgeIsReady = false;
  }

  function ensureBridge() {
    if (bridgeFrame && bridgeIsReady) return Promise.resolve(true);
    return new Promise((resolve) => {
      if (!bridgeFrame) {
        const f = document.createElement('iframe');
        f.src = BRIDGE_URL;
        f.title = '数据中转';
        f.setAttribute('aria-hidden', 'true');
        f.tabIndex = -1;
        f.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:1px;height:1px;border:0;opacity:0;pointer-events:none;';
        f.addEventListener('load', () => { bridgeLoaded = true; });
        bridgeFrame = f;
        document.body.appendChild(f);
      }
      bridgeWaiters.push(resolve);
      if (bridgePinger) return;
      let tries = 0;
      const tick = () => {
        if (bridgeIsReady) { clearInterval(bridgePinger); bridgePinger = null; return; }
        if (!bridgeLoaded) {
          // The iframe still shows about:blank (which inherits our origin); wait for the real page.
          if (tries++ > 100) {
            clearInterval(bridgePinger);
            bridgePinger = null;
            resetBridge();
          }
          return;
        }
        tries += 1;
        if (tries > 50) {
          clearInterval(bridgePinger);
          bridgePinger = null;
          resetBridge();
          return;
        }
        try {
          bridgeFrame.contentWindow.postMessage({ source: 'kf-app', type: 'ping' }, CLOUD_HOST_ORIGIN);
        } catch (_) { /* frame not ready yet */ }
      };
      bridgePinger = setInterval(tick, 300);
      tick();
    });
  }

  async function bridgeRequest(op, name, params) {
    const ok = await ensureBridge();
    if (!ok || !bridgeFrame) throw new Error('BRIDGE_UNAVAILABLE');
    return new Promise((resolve, reject) => {
      const id = ++bridgeSeq;
      const timer = setTimeout(() => {
        bridgePending.delete(id);
        reject(new Error('BRIDGE_TIMEOUT'));
      }, 20000);
      bridgePending.set(id, { resolve, reject, timer });
      try {
        bridgeFrame.contentWindow.postMessage(
          { source: 'kf-app', type: 'request', id, op, name, params: params || {} },
          CLOUD_HOST_ORIGIN
        );
      } catch (_) {
        clearTimeout(timer);
        bridgePending.delete(id);
        reject(new Error('BRIDGE_UNAVAILABLE'));
      }
    });
  }

  async function cloudList() {
    if (CLOUD_MODE === 'bridge') {
      try {
        const data = await bridgeRequest('select', 'food_reviews');
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err };
      }
    }
    ensureCloudClient();
    return cloudClient.database
      .from('food_reviews')
      .select('*')
      .order('created_at', { ascending: false });
  }

  async function cloudRpc(name, params) {
    if (CLOUD_MODE === 'bridge') {
      try {
        const data = await bridgeRequest('rpc', name, params);
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err };
      }
    }
    ensureCloudClient();
    return cloudClient.database.rpc(name, params);
  }

  function ensureCloudClient() {
    if (cloudClient) return cloudClient;
    if (!window.WorkBuddyCloud || typeof window.WorkBuddyCloud.createWorkBuddyCloud !== 'function') {
      throw new Error('SDK_NOT_LOADED');
    }
    cloudClient = window.WorkBuddyCloud.createWorkBuddyCloud({
      endpoint: PUBLIC_CONFIG.endpoint,
      oauthRelayBaseUrl: PUBLIC_CONFIG.oauthRelayBaseUrl,
      publishableKey: PUBLIC_CONFIG.publishableKey
    });
    return cloudClient;
  }

  function loadSdkAgain() {
    return new Promise((resolve, reject) => {
      if (window.WorkBuddyCloud) { resolve(); return; }
      const old = document.querySelector('script[data-sdk-retry="1"]');
      if (old) old.remove();
      const s = document.createElement('script');
      s.src = CLOUD_SDK_URL;
      s.dataset.sdkRetry = '1';
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('SDK_LOAD_FAILED'));
      document.body.appendChild(s);
    });
  }

  function setCloudState(next, detail) {
    state.cloud = next;
    state.cloudError = detail || '';
    const pill = $('#cloudStatus');
    const text = $('#cloudStatusText');
    const banner = $('#cloudBanner');
    const bannerText = $('#cloudBannerText');
    if (pill) {
      pill.classList.remove('is-connecting', 'is-ready', 'is-error');
      pill.classList.add(next === 'ready' ? 'is-ready' : next === 'error' ? 'is-error' : 'is-connecting');
    }
    if (text) {
      text.textContent = next === 'ready' ? '云端已同步' : next === 'error' ? '离线 · 点此重试' : '连接云端';
    }
    if (pill) {
      pill.title = next === 'ready'
        ? '食评保存在云端数据库，换设备打开也能看到'
        : next === 'error'
          ? '云端食评暂时没连上，点击重试'
          : '正在连接云端食评';
    }
    if (banner) {
      banner.classList.toggle('hidden', next !== 'error');
    }
    if (bannerText && next === 'error') {
      bannerText.textContent = state.cloudError || '云端食评暂时没连上，页面仍可浏览。';
    }
  }

  async function initCloud() {
    setCloudState('connecting');
    try {
      if (CLOUD_MODE === 'direct') {
        if (!window.WorkBuddyCloud) await loadSdkAgain();
        ensureCloudClient();
      }
      const { data, error } = await cloudList();
      if (error) throw error;
      state.reviews = Array.isArray(data) ? data : [];
      invalidateReviewCaches();
      setCloudState('ready');
      refreshAfterData();

      // Verify a remembered passcode without blocking the read path.
      let saved = '';
      try { saved = localStorage.getItem(STORAGE_KEY) || ''; } catch (_) { saved = ''; }
      if (saved) {
        verifyPasscodeWithCloud(saved).then((ok) => {
          if (ok) {
            state.passcode = saved;
            state.unlocked = true;
          } else {
            try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
            state.unlocked = false;
            state.passcode = '';
          }
          updateLockUI();
          if (state.selectedId) renderDrawer();
          if (state.view === 'journal') renderJournal();
        }).catch(() => {});
      }
    } catch (err) {
      console.warn('[cloud] initial load failed', err);
      const offline = String(err && err.message || '');
      if (offline === 'SDK_NOT_LOADED' || offline === 'SDK_LOAD_FAILED') {
        setCloudState('error', '云端组件没有加载出来，请检查网络后点重试。');
      } else if (offline.indexOf('BRIDGE_') === 0) {
        setCloudState('error', '云端食评服务暂时连不上，页面仍可浏览，点重试再连一次。');
      } else {
        setCloudState('error', '云端食评暂时没连上，页面仍可浏览。');
      }
      refreshAfterData();
    }
  }

  async function retryCloud() {
    setCloudState('connecting');
    try {
      if (CLOUD_MODE === 'bridge') resetBridge();
      else if (!window.WorkBuddyCloud) await loadSdkAgain();
      await initCloud();
      if (state.cloud === 'ready') toast('云端已重新连接');
    } catch (err) {
      console.warn('[cloud] retry failed', err);
      setCloudState('error', '还是没连上云端，请稍后再试。');
    }
  }

  async function verifyPasscodeWithCloud(code) {
    const { data, error } = await cloudRpc('verify_food_passcode', { p_passcode: code });
    if (error) throw error;
    return data === true;
  }

  function persistUnlocked(code) {
    state.passcode = code;
    state.unlocked = true;
    try { localStorage.setItem(STORAGE_KEY, code); } catch (_) {}
    updateLockUI();
  }

  function lockSite(silent) {
    state.passcode = '';
    state.unlocked = false;
    try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    updateLockUI();
    if (state.selectedId) renderDrawer();
    if (state.view === 'journal') renderJournal();
    if (!silent) toast('已切回只读模式');
  }

  function updateLockUI() {
    const btn = $('#lockBtn');
    const txt = $('#lockBtnText');
    const use = btn ? btn.querySelector('use') : null;
    if (!btn || !txt) return;
    btn.classList.toggle('is-unlocked', state.unlocked);
    txt.textContent = state.unlocked ? '编辑模式' : '只读浏览';
    btn.title = state.unlocked ? '点击锁定，切回只读浏览' : '输入站主口令，解锁发布、编辑和删除食评';
    if (use) use.setAttribute('href', state.unlocked ? '#i-unlock' : '#i-lock');
  }

  // ---------------------------------------------------------
  // Filtering & sorting
  // ---------------------------------------------------------
  function filteredPlaces() {
    const q = state.filters.q.trim().toLowerCase();
    const catFilter = state.filters.category;
    const svcFilter = state.filters.service;
    const stFilter = state.filters.status;
    const hasReviews = state.reviews.length > 0;
    let arr = PLACES.filter((p) => {
      if (catFilter !== 'all' && p.category !== catFilter) return false;
      if (svcFilter !== 'all' && !p.services.includes(svcFilter)) return false;
      if (stFilter !== 'all' && !hasReviews) return stFilter === 'todo';
      if (stFilter !== 'all' || q) {
        const stats = (stFilter !== 'all') ? placeStats(p.id) : null;
        if (stFilter === 'todo' && stats.count > 0) return false;
        if (stFilter === 'done' && stats.count === 0) return false;
      }
      if (q && !p._hay.includes(q) && !(reviewHayCache.get(p.id) || '').includes(q)) return false;
      return true;
    });

    const sort = state.sort;
    if (sort === 'rating') {
      arr.sort((a, b) => {
        const sa = placeStats(a.id); const sb = placeStats(b.id);
        return (sb.avg - sa.avg) || (sb.count - sa.count) || (a.distance - b.distance);
      });
    } else if (sort === 'recent') {
      arr.sort((a, b) => (latestActivity(b.id) - latestActivity(a.id)) || (a.distance - b.distance));
    } else if (sort === 'name') {
      arr.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    } else {
      arr.sort((a, b) => a.distance - b.distance);
    }
    return arr;
  }

  function categoryCounts() {
    const counts = { all: PLACES.length };
    CAT_KEYS.forEach((k) => { counts[k] = 0; });
    PLACES.forEach((p) => { counts[p.category] = (counts[p.category] || 0) + 1; });
    return counts;
  }

  // ---------------------------------------------------------
  // UI renders
  // ---------------------------------------------------------
  function renderHeaderStats() {
    const done = state.reviews.length;
    const el = $('#statDone'); if (el) el.textContent = String(done);
    const badge = $('#navReviewCount'); if (badge) badge.textContent = String(done);
    const total = $('#statTotal'); if (total) total.textContent = String(PLACES.length);
    const cats = $('#statCats'); if (cats) cats.textContent = String(CAT_KEYS.length);
  }

  function renderChips() {
    const wrap = $('#categoryChips');
    if (!wrap) return;
    const counts = categoryCounts();
    const chips = [`<button type="button" class="cat-chip ${state.filters.category === 'all' ? 'is-active' : ''}" role="tab" aria-selected="${state.filters.category === 'all'}" data-category="all"><span class="chip-count">全部</span><span class="chip-count">${counts.all}</span></button>`];
    CAT_KEYS.forEach((key) => {
      const c = CATS[key];
      const active = state.filters.category === key;
      chips.push(`<button type="button" class="cat-chip ${active ? 'is-active' : ''}" role="tab" aria-selected="${active}" data-category="${key}"><span class="chip-dot" style="--chip-color:${c.color}">${esc(c.glyph)}</span>${esc(c.name)}<span class="chip-count">${counts[key]}</span></button>`);
    });
    wrap.innerHTML = chips.join('');
  }

  function renderLegend() {
    const wrap = $('#mapLegend');
    if (!wrap) return;
    wrap.innerHTML = CAT_KEYS.map((key) => {
      const c = CATS[key];
      const dim = state.filters.category !== 'all' && state.filters.category !== key;
      return `<button type="button" class="legend-item ${dim ? 'is-dim' : ''}" data-category="${key}" title="筛选：${esc(c.name)}"><span class="legend-swatch" style="--cat:${c.color}">${esc(c.glyph)}</span>${esc(c.name)}</button>`;
    }).join('');
  }

  function renderList() {
    const wrap = $('#placeList');
    if (!wrap) return;
    const arr = filteredPlaces();
    const totalNow = PLACES.length;
    const summary = $('#listSummary');
    if (summary) {
      summary.textContent = arr.length === totalNow
        ? `${RADIUS_KM}km 内 ${totalNow.toLocaleString()} 家 · 按${sortLabel()}`
        : `筛出 ${arr.length.toLocaleString()} 家 / 共 ${totalNow.toLocaleString()} 家 · 按${sortLabel()}`;
    }
    const mapSummary = $('#mapSummary');
    if (mapSummary) mapSummary.textContent = `${RADIUS_KM} km 觅食圈 · ${arr.length.toLocaleString()} 家`;

    if (!arr.length) {
      wrap.innerHTML = `<div class="empty-list"><div class="empty-art">碗</div><strong>这个条件下没有找到店</strong><span>换个关键词，或者清空筛选再看看。</span><br><button type="button" class="btn btn-outline btn-sm" data-reset-inline>重置筛选</button></div>`;
      return;
    }

    const shown = arr.slice(0, state.listLimit);
    const cards = shown.map((p) => {
      const c = CATS[p.category];
      const s = placeStats(p.id);
      const active = state.selectedId === p.id;
      const done = s.count > 0;
      const services = p.services.includes('dinein') && p.services.includes('delivery')
        ? '堂食 · 外卖'
        : p.services.includes('delivery') ? '外卖' : '堂食';
      return `<article class="place-card ${active ? 'is-active' : ''} ${done ? 'is-done' : ''}" role="button" tabindex="0" data-id="${p.id}" aria-label="${esc(p.name)}，${esc(c.name)}，${fmtDist(p.distance)}，${done ? '已评 ' + s.count + ' 条' : '待打卡'}" style="--cat:${c.color}">
        <div class="place-glyph" aria-hidden="true">${esc(c.glyph)}</div>
        <div class="place-main">
          <h3 class="place-name">${esc(p.name)}</h3>
          <div class="place-meta"><span>${esc(c.name)}</span><span class="dot"></span><span>${esc(p.area)}</span><span class="dot"></span><span>${services}</span></div>
          <div class="place-tags">${placeServiceTagsHTML(p)}${p.price ? `<span class="tag tag-price">¥${esc(p.price)}/人</span>` : ''}${done ? `<span class="tag tag-done">已评 ${s.count} 条</span>` : ''}</div>
        </div>
        <div class="place-side">
          <span class="place-card-distance">${fmtDist(p.distance)}</span>
          ${done ? `<span class="score-inline"><svg class="icon fill"><use href="#i-star"/></svg>${s.avg.toFixed(1)}</span>` : '<span class="score-none">待打卡</span>'}
        </div>
      </article>`;
    });

    if (arr.length > shown.length) {
      cards.push(`<div class="list-more-wrap"><button type="button" class="btn btn-outline list-more-btn" data-load-more>加载更多（已显示 ${shown.length.toLocaleString()} / ${arr.length.toLocaleString()} 家）</button></div>`);
    } else if (arr.length > LIST_PAGE_SIZE) {
      cards.push(`<div class="list-end-note">已显示全部 ${arr.length.toLocaleString()} 家门店</div>`);
    }
    wrap.innerHTML = cards.join('');
  }

  function sortLabel() {
    return { distance: '距离', rating: '评分', recent: '最近打卡', name: '店名' }[state.sort] || '距离';
  }

  function clusterIcon(cluster) {
    const children = cluster.getAllChildMarkers();
    const count = cluster.getChildCount();
    const reviewed = children.filter((m) => m.options.foodReviewed).length;
    const size = count < 10 ? 40 : count < 30 ? 46 : 52;
    const allDone = count > 0 && reviewed === count;
    return L.divIcon({
      html: `<div class="cluster-inner ${allDone ? 'has-reviewed' : ''}">${count}</div>`,
      className: 'food-cluster',
      iconSize: L.point(size, size)
    });
  }

  function makeFoodIcon(place) {
    const c = CATS[place.category];
    const done = placeStats(place.id).count > 0;
    return L.divIcon({
      html: `<div class="food-pin" style="--cat:${c.color}">${esc(c.glyph)}</div>`,
      className: `food-marker ${done ? 'is-reviewed' : ''}`,
      iconSize: [38, 46],
      iconAnchor: [19, 44]
    });
  }

  function renderMarkers(force) {
    const map = state.map;
    if (!map || !window.L) return;
    const arr = filteredPlaces();
    const empty = $('#mapEmpty');
    if (empty) empty.classList.toggle('hidden', arr.length > 0);

    // Reuse the cluster layer unless filters or the set of reviewed places changed.
    const reviewedSig = state.reviews.length
      ? Array.from(new Set(state.reviews.map((r) => r.shop_id + ':' + (placeStats(r.shop_id).count)))).sort().join(',')
      : '';
    const key = JSON.stringify(state.filters) + '|' + reviewedSig;
    if (!force && state.cluster && state.markerCacheKey === key) {
      applyActiveMarker();
      return;
    }
    state.markerCacheKey = key;

    if (state.cluster) {
      map.removeLayer(state.cluster);
      state.cluster = null;
    }
    state.markerById = new Map();

    const group = L.markerClusterGroup({
      showCoverageOnHover: false,
      maxClusterRadius: 52,
      spiderfyOnMaxZoom: true,
      disableClusteringAtZoom: 18,
      zoomToBoundsOnClick: true,
      removeOutsideVisibleBounds: true,
      chunkedLoading: true,
      iconCreateFunction: clusterIcon
    });

    const markers = [];
    arr.forEach((p) => {
      const st = placeStats(p.id);
      const done = st.count > 0;
      const marker = L.marker([p.lat, p.lng], {
        icon: makeFoodIcon(p),
        title: p.name,
        keyboard: false,
        riseOnHover: true
      });
      marker.options.foodReviewed = done;
      marker.bindTooltip(
        `<strong>${esc(p.name)}</strong><span class="tip-sub">${esc(CATS[p.category].name)} · ${fmtDist(p.distance)}${done ? ' · ★ ' + st.avg.toFixed(1) : ' · 待打卡'}</span>`,
        { direction: 'top', offset: [0, -34], opacity: 1, className: 'food-tip' }
      );
      marker.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        selectPlace(p.id, { fromMap: true });
      });
      markers.push(marker);
      state.markerById.set(p.id, marker);
    });

    group.addLayers(markers);
    state.cluster = group;
    map.addLayer(group);
    applyActiveMarker();
  }

  function applyActiveMarker() {
    state.markerById.forEach((marker, id) => {
      const el = marker.getElement();
      if (!el) return;
      el.classList.toggle('is-active', id === state.selectedId);
    });
  }

  // ---------------------------------------------------------
  // Drawer
  // ---------------------------------------------------------
  function renderDrawer() {
    const drawer = $('#drawer');
    if (!drawer) return;
    const place = state.selectedId ? PLACE_BY_ID.get(state.selectedId) : null;
    if (!place) {
      drawer.classList.remove('is-open');
      drawer.setAttribute('aria-hidden', 'true');
      drawer.innerHTML = '';
      syncBodyLock();
      return;
    }
    const c = CATS[place.category];
    const stats = placeStats(place.id);
    const rs = reviewsFor(place.id);
    const serviceText = place.services.includes('dinein') && place.services.includes('delivery')
      ? '堂食 · 外卖'
      : place.services.includes('delivery') ? '外卖' : '堂食';

    const maxBar = Math.max(1, ...[1, 2, 3, 4, 5].map((n) => stats.dist[n]));
    const barsHTML = [5, 4, 3, 2, 1].map((n) => `<div class="score-bar-row"><span class="bar-label">${n}星</span><span class="score-bar"><i style="width:${stats.dist[n] / maxBar * 100}%"></i></span><span class="bar-count">${stats.dist[n]}</span></div>`).join('');
    const scoreCard = stats.count > 0
      ? `<div class="score-card">
          <div class="score-big">
            <strong>${stats.avg.toFixed(1)}<small>/5</small></strong>
            ${starsHTML(stats.avg, `平均 ${stats.avg.toFixed(1)} 星`)}
            <span>我的综合分 · ${stats.count} 条</span>
          </div>
          <div class="score-bars">${barsHTML}</div>
        </div>`
      : `<div class="score-card">
          <div class="score-big">
            <strong>—</strong>
            ${starsHTML(0, '暂无评分')}
            <span>暂无评分</span>
          </div>
          <div class="score-bars"><p class="score-empty-copy">吃完回来写第一条食评，这里会自动算出你的综合分，并记录发布的具体时间。</p></div>
        </div>`;

    let reviewsHTML = '';
    if (!rs.length) {
      reviewsHTML = `<div class="drawer-empty">
        <div class="bowl"><svg class="icon"><use href="#i-bowl"/></svg></div>
        <strong>还没吃过这家</strong>
        <span>去堂食或点份外卖，回来记下第一口。</span>
        <button type="button" class="btn btn-primary btn-sm" data-action="write"><svg class="icon"><use href="#i-edit"/></svg>写第一条食评</button>
      </div>`;
    } else {
      reviewsHTML = rs.map((r) => {
        const tags = safeTags(r.tags);
        const dishes = (r.dishes || '').trim();
        const amount = r.amount != null && r.amount !== '' ? `¥${Number(r.amount).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}` : '';
        return `<article class="review-card" data-review-id="${r.id}">
          <div class="review-head">
            <div class="avatar" aria-hidden="true">我</div>
            <div class="review-who">
              <strong>我的食评</strong>
              <div class="review-meta">${serviceTagHTML(r.service_type)}<span class="sep">·</span><time datetime="${esc(r.created_at)}" title="评价时间 ${esc(fmtFullTime(r.created_at))}">${esc(fmtDateTime(r.created_at))}</time><span>· ${esc(relativeTime(r.created_at))}</span></div>
            </div>
            <div class="review-rate">${starsHTML(r.rating, `${r.rating} 星`)}<span class="num">${Number(r.rating)}.0</span></div>
          </div>
          ${dishes || amount ? `<div class="review-dishes"><span>${dishes ? `点了：<strong>${esc(dishes)}</strong>` : '没有记录菜品'}</span>${amount ? `<span class="amount">人均 ${amount}</span>` : ''}</div>` : ''}
          ${r.content ? `<p class="review-text">${esc(r.content)}</p>` : ''}
          ${tags.length ? `<div class="review-tags">${tags.map((t) => `<span class="review-tag">${esc(t)}</span>`).join('')}</div>` : ''}
          <div class="review-foot">
            <span>评价时间</span><time datetime="${esc(r.created_at)}" title="${esc(fmtFullTime(r.created_at))}">${esc(fmtFullTime(r.created_at))}</time>
            ${r.updated_at && new Date(r.updated_at).getTime() - new Date(r.created_at).getTime() > 60000 ? `<span>· 更新于 ${esc(fmtDateTime(r.updated_at))}</span>` : ''}
            ${state.unlocked ? `<span class="actions"><button type="button" data-action="edit" data-review-id="${r.id}"><svg class="icon"><use href="#i-edit"/></svg>编辑</button><button type="button" class="danger" data-action="delete" data-review-id="${r.id}"><svg class="icon"><use href="#i-trash"/></svg>删除</button></span>` : ''}
          </div>
        </article>`;
      }).join('');
    }

    const noteText = place.services.includes('delivery') && !place.services.includes('dinein')
      ? '外卖专营 / 外带门店：配送范围、起送价与营业状态以美团、淘宝闪购（饿了么）或门店为准。'
      : '堂食 / 外卖标签按门店类型与公开名单整理；外卖是否可送与营业状态以平台或门店为准。';
    const sourcesText = Array.isArray(place.sources) && place.sources.length ? place.sources.join(' / ') : '腾讯地图';
    const platformText = Array.isArray(place.platforms) && place.platforms.length ? `<br>外卖/榜单线索：${esc(place.platforms.join('、'))}` : '';
    const priceText = place.price ? `<br>参考人均：¥${esc(place.price)}${place.rating ? ` · 平台参考分 ${esc(place.rating)}` : ''}` : '';

    drawer.innerHTML = `
      <div class="drawer-hero" style="--cat:${c.color}">
        <span class="drawer-hero-glyph" aria-hidden="true">${esc(c.glyph)}</span>
        <button type="button" class="drawer-close" data-action="close" aria-label="关闭门店详情"><svg class="icon"><use href="#i-close"/></svg></button>
        <div class="drawer-kicker"><span class="pill">${esc(c.name)}</span><span>${fmtDist(place.distance)} · 直线</span><span>${serviceText}</span></div>
        <h2 class="drawer-title">${esc(place.name)}</h2>
        <p class="drawer-address"><svg class="icon"><use href="#i-pin"/></svg><span>${esc(place.address)}</span></p>
      </div>
      <div class="drawer-body">
        <div class="drawer-actions">
          <button type="button" class="btn btn-primary" data-action="write"><svg class="icon"><use href="#i-edit"/></svg>写食评</button>
          <a class="btn btn-outline" href="${goAmapUrl(place)}" target="_blank" rel="noopener"><svg class="icon"><use href="#i-nav"/></svg>高德地图</a>
          <button type="button" class="icon-btn" data-action="copy" title="复制门店地址" aria-label="复制门店地址"><svg class="icon"><use href="#i-copy"/></svg></button>
        </div>
        <p class="drawer-note"><strong>${esc(place.area)}</strong> · ${esc(place.blurb)}<br>${esc(noteText)}<br>收录来源：${esc(sourcesText)}${platformText}${priceText}</p>
        ${scoreCard}
        <div class="section-head">
          <h3>我的食评</h3>
          <span>${rs.length ? `${rs.length} 条 · 最近 ${esc(relativeTime(stats.latest))}` : '还没有记录'}</span>
        </div>
        ${reviewsHTML}
      </div>`;

    drawer.classList.add('is-open');
    drawer.setAttribute('aria-hidden', 'false');
    const body = drawer.querySelector('.drawer-body');
    if (body) body.scrollTop = 0;
    syncBodyLock();
  }

  function selectPlace(id, opts) {
    opts = opts || {};
    const place = PLACE_BY_ID.get(id);
    if (!place) return;
    if (state.view !== 'map') setView('map', { keepHash: true });
    state.selectedId = id;
    if (opts.scrollList) {
      const arr = filteredPlaces();
      const idx = arr.findIndex((p) => p.id === id);
      if (idx >= state.listLimit) state.listLimit = idx + 1;
    }
    renderList();
    renderDrawer();
    if (opts.scrollList) scrollCardIntoView(id);
    if (state.map) {
      const marker = state.markerById.get(id);
      if (marker && state.cluster && state.cluster.hasLayer(marker)) {
        const currentZoom = state.map.getZoom();
        if (opts.focusMap !== false) {
          if (currentZoom < 15) state.map.setView([place.lat, place.lng], 15, { animate: true });
          state.cluster.zoomToShowLayer(marker, () => {
            applyActiveMarker();
            const el = marker.getElement();
            if (el) el.classList.add('is-active');
          });
        } else {
          applyActiveMarker();
        }
      }
    }
    if (!opts.skipHash && window.history && history.replaceState) {
      history.replaceState(null, '', '#place=' + encodeURIComponent(id));
    }
  }

  function closeDrawer(opts) {
    opts = opts || {};
    if (!state.selectedId) return;
    state.selectedId = null;
    const drawer = $('#drawer');
    if (drawer) {
      drawer.classList.remove('is-open');
      drawer.setAttribute('aria-hidden', 'true');
    }
    applyActiveMarker();
    renderList();
    syncBodyLock();
    if (!opts.skipHash && window.history && history.replaceState) {
      history.replaceState(null, '', location.pathname + location.search + (state.view === 'journal' ? '#journal' : ''));
    }
  }

  function scrollCardIntoView(id) {
    window.requestAnimationFrame(() => {
      const el = document.querySelector(`.place-card[data-id="${id}"]`);
      if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }

  function copyAddress(place) {
    const text = `${place.name}｜${place.address}`;
    const done = () => toast('门店地址已复制');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (_) { toast('复制失败，请长按地址手动复制'); }
    ta.remove();
  }

  // ---------------------------------------------------------
  // Composer
  // ---------------------------------------------------------
  function tagPoolFor(service) {
    return TAGS_COMMON.concat(TAGS_BY_SERVICE[service] || []);
  }

  function openComposer(placeId, reviewId) {
    const place = PLACE_BY_ID.get(placeId);
    if (!place) return;
    const review = reviewId ? state.reviews.find((r) => String(r.id) === String(reviewId)) : null;
    if (reviewId && !review) { toast('这条食评已经不在云端了'); return; }
    const defaultService = review ? review.service_type : (place.services.includes('dinein') ? 'dinein' : 'delivery');
    state.composer = {
      placeId: place.id,
      reviewId: review ? review.id : null,
      rating: review ? Number(review.rating) : 0,
      service: defaultService,
      tags: new Set(review ? safeTags(review.tags) : []),
      submitting: false
    };
    renderComposer(place, review);
    showModal('composerModal');
    const nowEl = $('#composerNow');
    if (nowEl) nowEl.textContent = fmtDateTime(new Date());
    if (window.innerWidth > 960) {
      const firstStar = $('#composerCard .star-btn');
      if (firstStar) firstStar.focus({ preventScroll: true });
    }
  }

  function renderComposer(place, review) {
    const c = CATS[place.category];
    const cm = state.composer;
    const card = $('#composerCard');
    card.style.setProperty('--cat', c.color);
    const isEdit = !!cm.reviewId;
    const serviceOpts = [];
    if (place.services.includes('dinein')) {
      serviceOpts.push(`<button type="button" class="service-option ${cm.service === 'dinein' ? 'is-active' : ''}" data-service="dinein"><svg class="icon"><use href="#i-dine"/></svg><span><strong>堂食 / 到店</strong><span>坐下来吃，或到店自取</span></span></button>`);
    }
    if (place.services.includes('delivery')) {
      serviceOpts.push(`<button type="button" class="service-option ${cm.service === 'delivery' ? 'is-active' : ''}" data-service="delivery"><svg class="icon"><use href="#i-bag"/></svg><span><strong>外卖</strong><span>点回公司或住处吃</span></span></button>`);
    }

    card.innerHTML = `
      <div class="composer-head">
        <div class="composer-glyph" aria-hidden="true">${esc(c.glyph)}</div>
        <div class="composer-head-main">
          <p class="eyebrow">${isEdit ? 'EDIT REVIEW' : 'NEW REVIEW'}</p>
          <h3 id="composerTitle">${isEdit ? '编辑食评' : '记一笔食评'}</h3>
          <p class="composer-sub">${esc(place.name)} · ${esc(c.name)} · ${fmtDist(place.distance)}</p>
        </div>
        <button type="button" class="icon-btn composer-close" data-close-composer aria-label="关闭食评表单"><svg class="icon"><use href="#i-close"/></svg></button>
      </div>
      <form id="composerForm" novalidate>
        <div class="composer-body">
          <div class="form-block">
            <div class="field-label">这次是怎么吃的？<span class="req">*</span></div>
            <div class="service-toggle" id="composerService">${serviceOpts.join('')}</div>
          </div>

          <div class="form-block">
            <div class="field-label">给这顿打几分？<span class="req">*</span></div>
            <div class="rating-picker">
              <div class="star-input" id="starInput" role="radiogroup" aria-label="评分（1 到 5 星）">
                ${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="star-btn ${cm.rating >= n ? 'is-on' : ''}" data-star="${n}" role="radio" aria-checked="${cm.rating === n}" aria-label="${n} 星，${RATING_LABELS[n]}" title="${RATING_LABELS[n]}"><svg class="icon fill"><use href="#i-star"/></svg></button>`).join('')}
              </div>
              <span class="rating-copy ${cm.rating ? '' : 'is-empty'}" id="ratingCopy">${cm.rating ? RATING_LABELS[cm.rating] : '点亮星星打分'}</span>
            </div>
          </div>

          <div class="form-block">
            <div class="field-label">吃了什么 <span class="optional">选填，方便下次回忆</span></div>
            <div class="two-col">
              <input type="text" class="text-input" id="dishesInput" maxlength="60" placeholder="比如：辣椒炒肉、丝瓜汤" value="${esc(review && review.dishes ? review.dishes : '')}" autocomplete="off">
              <input type="number" class="text-input" id="amountInput" min="0" max="9999" step="0.01" inputmode="decimal" placeholder="人均 ¥（选填）" value="${review && review.amount != null ? esc(review.amount) : ''}">
            </div>
          </div>

          <div class="form-block">
            <div class="field-label">贴几个标签 <span class="optional">选填，最多 ${MAX_TAGS} 个</span></div>
            <div class="tag-picker" id="tagPicker"></div>
          </div>

          <div class="form-block">
            <div class="field-label">具体感受 <span class="req">*</span></div>
            <div class="textarea-wrap">
              <textarea class="textarea-input" id="contentInput" maxlength="500" placeholder="口味、分量、价格、服务、配送包装……好的坏的都记下来。">${esc(review && review.content ? review.content : '')}</textarea>
              <span class="char-count" id="charCount">0 / 500</span>
            </div>
          </div>

          <div class="pass-block ${state.unlocked ? 'is-open-mode' : ''}" id="passBlock">
            ${state.unlocked
              ? `<div class="pass-line"><svg class="icon"><use href="#i-unlock"/></svg><span><strong>编辑模式已开启</strong>，发布后会自动同步到云端。</span></div>`
              : `<div class="pass-line"><svg class="icon"><use href="#i-lock"/></svg><span>发布需要<strong>站主口令</strong>。验证通过后本设备会记住，不想被写入时点右上角锁定即可。</span></div>
                 <div class="pass-input-row">
                   <input type="password" class="text-input" id="composerPass" placeholder="输入站主口令" autocomplete="current-password">
                 </div>`}
          </div>

          <p class="form-error hidden" id="composerError" role="alert"></p>
        </div>
        <div class="composer-foot">
          <div class="composer-time"><svg class="icon"><use href="#i-clock"/></svg><span>${isEdit ? '修改后会保留原评价时间，并更新修改时间' : '评价时间自动记录'}<time id="composerNow">${esc(fmtDateTime(new Date()))}</time></span></div>
          <button type="submit" class="btn btn-primary" id="composerSubmit"><svg class="icon"><use href="#i-check"/></svg>${isEdit ? '保存修改' : '发布食评'}</button>
        </div>
      </form>`;

    renderTagPicker();
    updateCharCount();
    updateStarUI(cm.rating);
    const form = $('#composerForm');
    if (form) form.addEventListener('submit', handleComposerSubmit);
  }

  function renderTagPicker() {
    const wrap = $('#tagPicker');
    const cm = state.composer;
    if (!wrap || !cm) return;
    const pool = tagPoolFor(cm.service);
    const extra = Array.from(cm.tags).filter((t) => !pool.includes(t));
    const all = pool.concat(extra);
    wrap.innerHTML = all.map((t) => `<button type="button" class="pick-tag ${cm.tags.has(t) ? 'is-on' : ''}" data-tag="${esc(t)}" aria-pressed="${cm.tags.has(t)}">${esc(t)}</button>`).join('');
  }

  function updateStarUI(value) {
    const cm = state.composer;
    const display = value || 0;
    $$('#starInput .star-btn').forEach((btn) => {
      const n = Number(btn.dataset.star);
      btn.classList.toggle('is-on', n <= display);
      btn.setAttribute('aria-checked', n === (cm ? cm.rating : 0) ? 'true' : 'false');
    });
    const copy = $('#ratingCopy');
    if (!copy) return;
    if (display > 0) {
      copy.textContent = RATING_LABELS[display];
      copy.classList.remove('is-empty');
    } else {
      copy.textContent = '点亮星星打分';
      copy.classList.add('is-empty');
    }
  }

  function updateCharCount() {
    const ta = $('#contentInput');
    const cc = $('#charCount');
    if (!ta || !cc) return;
    const len = ta.value.length;
    cc.textContent = `${len} / 500`;
    cc.classList.toggle('is-warn', len > 480);
  }

  function showComposerError(message, focusEl) {
    const el = $('#composerError');
    if (!el) return;
    if (!message) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.textContent = message;
    el.classList.remove('hidden');
    if (focusEl && typeof focusEl.focus === 'function') focusEl.focus({ preventScroll: false });
  }

  function setComposerSubmitting(busy) {
    if (!state.composer) return;
    state.composer.submitting = busy;
    const btn = $('#composerSubmit');
    if (!btn) return;
    btn.disabled = busy;
    const isEdit = !!state.composer.reviewId;
    btn.innerHTML = `<svg class="icon"><use href="#i-${busy ? 'refresh' : 'check'}"/></svg>${busy ? (isEdit ? '保存中…' : '发布中…') : (isEdit ? '保存修改' : '发布食评')}`;
  }

  function closeComposer(force) {
    if (state.composer && state.composer.submitting && !force) return;
    state.composer = null;
    hideModal('composerModal');
    const card = $('#composerCard');
    if (card) card.innerHTML = '';
  }

  async function handleComposerSubmit(e) {
    e.preventDefault();
    const cm = state.composer;
    if (!cm || cm.submitting) return;
    const place = PLACE_BY_ID.get(cm.placeId);
    if (!place) return;

    const rating = Number(cm.rating) || 0;
    const service = cm.service;
    const dishesEl = $('#dishesInput');
    const amountEl = $('#amountInput');
    const contentEl = $('#contentInput');
    const passEl = $('#composerPass');
    const dishes = dishesEl ? dishesEl.value.trim() : '';
    const amountRaw = amountEl ? amountEl.value.trim() : '';
    const content = contentEl ? contentEl.value.trim() : '';
    const pass = passEl ? passEl.value.trim() : '';

    if (!rating) { showComposerError('先点亮星星，给这顿打个分。', $('#starInput .star-btn')); return; }
    if (!service) { showComposerError('选择堂食还是外卖。'); return; }
    if (content.length < 2) { showComposerError('写两句具体感受吧，至少 2 个字。', contentEl); return; }
    let amount = null;
    if (amountRaw !== '') {
      const n = Number(amountRaw);
      if (!Number.isFinite(n) || n < 0 || n >= 1000000) { showComposerError('人均金额填 0 到 999999 之间的数字，比如 35。', amountEl); return; }
      amount = Math.round(n * 100) / 100;
    }
    if (!state.unlocked && !pass) { showComposerError('输入站主口令后才能发布。', passEl); return; }
    showComposerError('');

    setComposerSubmitting(true);
    try {
      if (!state.unlocked) {
        let ok = false;
        try {
          ok = await verifyPasscodeWithCloud(pass);
        } catch (err) {
          if (String(err && err.message || '').includes('fetch') || String(err && err.name || '') === 'TypeError') {
            throw err;
          }
          throw err;
        }
        if (!ok) {
          state.unlocked = false;
          showComposerError('站主口令不对，再核对一下。', passEl);
          setComposerSubmitting(false);
          return;
        }
        persistUnlocked(pass);
      }

      let result;
      if (cm.reviewId) {
        result = await cloudRpc('update_food_review', {
          p_passcode: state.passcode,
          p_id: cm.reviewId,
          p_rating: rating,
          p_service_type: service,
          p_dishes: dishes,
          p_content: content,
          p_tags: Array.from(cm.tags),
          p_amount: amount
        });
      } else {
        result = await cloudRpc('create_food_review', {
          p_passcode: state.passcode,
          p_shop_id: place.id,
          p_shop_name: place.name,
          p_rating: rating,
          p_service_type: service,
          p_dishes: dishes,
          p_content: content,
          p_tags: Array.from(cm.tags),
          p_amount: amount
        });
      }
      if (result.error) throw result.error;
      const row = Array.isArray(result.data) ? result.data[0] : result.data;
      if (!row || row.id == null) throw new Error('EMPTY_RESULT');

      if (cm.reviewId) {
        const idx = state.reviews.findIndex((r) => String(r.id) === String(row.id));
        if (idx >= 0) state.reviews[idx] = row; else state.reviews.unshift(row);
      } else {
        state.reviews.unshift(row);
      }
      state.reviews.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      invalidateReviewCaches();

      const savedPlaceId = cm.placeId;
      const wasEdit = !!cm.reviewId;
      setCloudState('ready');
      setComposerSubmitting(false);
      closeComposer(true);
      refreshAfterData();
      selectPlace(savedPlaceId, { skipHash: false, focusMap: false });
      toast(wasEdit ? '食评已更新，云端已同步' : `食评已发布 · ${fmtDateTime(row.created_at)}`);
    } catch (err) {
      console.warn('[review] save failed', err);
      const msg = String(err && err.message || '');
      if (msg.includes('BAD_PASSCODE')) {
        lockSite(true);
        if ($('#passBlock')) {
          // Re-render the pass block in place without losing typed text.
          const block = $('#passBlock');
          block.classList.remove('is-open-mode');
          block.innerHTML = `<div class="pass-line"><svg class="icon"><use href="#i-lock"/></svg><span>口令已失效，请重新输入<strong>站主口令</strong>。</span></div><div class="pass-input-row"><input type="password" class="text-input" id="composerPass" placeholder="重新输入站主口令" autocomplete="current-password"></div>`;
        }
        setComposerSubmitting(false);
        showComposerError('站主口令不对，请重新输入。', $('#composerPass'));
      } else {
        setCloudState('error', '刚才没连上云端，食评还没保存，内容还在，可以直接重试。');
        setComposerSubmitting(false);
        showComposerError('云端没连上，食评还没保存。你写的内容都还在，稍后再点一次发布。');
      }
    }
  }

  // ---------------------------------------------------------
  // Delete & confirm
  // ---------------------------------------------------------
  function askDelete(reviewId) {
    const review = state.reviews.find((r) => String(r.id) === String(reviewId));
    if (!review) return;
    const place = PLACE_BY_ID.get(review.shop_id);
    $('#confirmText').textContent = `将删除「${place ? place.name : review.shop_name}」在 ${fmtDateTime(review.created_at)} 发布的食评，删除后无法恢复。`;
    state.confirmAction = async () => {
      if (!state.passcode) { hideModal('confirmModal'); openPassModal(); return; }
      const btn = $('#confirmOk');
      btn.disabled = true; btn.textContent = '删除中…';
      try {
        const { data, error } = await cloudRpc('delete_food_review', { p_passcode: state.passcode, p_id: review.id });
        if (error) throw error;
        if (data !== true) throw new Error('NOT_DELETED');
        state.reviews = state.reviews.filter((r) => String(r.id) !== String(review.id));
        invalidateReviewCaches();
        hideModal('confirmModal');
        refreshAfterData();
        if (state.selectedId === review.shop_id) {
          renderDrawer();
          renderMarkers();
        }
        toast('食评已删除');
      } catch (err) {
        console.warn('[review] delete failed', err);
        const msg = String(err && err.message || '');
        hideModal('confirmModal');
        if (msg.includes('BAD_PASSCODE')) {
          lockSite(true);
          toast('口令已失效，请重新解锁后再删除');
          openPassModal();
        } else {
          toast('云端没连上，食评没删掉，请稍后再试', 3200);
        }
      } finally {
        btn.disabled = false; btn.textContent = '删除';
      }
    };
    showModal('confirmModal');
    $('#confirmCancel').focus({ preventScroll: true });
  }

  // ---------------------------------------------------------
  // Passcode modal
  // ---------------------------------------------------------
  function openPassModal() {
    const input = $('#passInput');
    const err = $('#passError');
    if (input) input.value = '';
    if (err) { err.textContent = ''; err.classList.add('hidden'); }
    showModal('passModal');
    window.setTimeout(() => { if (input) input.focus(); }, 60);
  }

  async function handlePassSubmit(e) {
    e.preventDefault();
    const input = $('#passInput');
    const err = $('#passError');
    const btn = $('#passSubmit');
    const code = input ? input.value.trim() : '';
    if (!code) { showPassError('先输入站主口令。'); if (input) input.focus(); return; }
    btn.disabled = true; btn.textContent = '校验中…';
    try {
      const ok = await verifyPasscodeWithCloud(code);
      if (!ok) {
        showPassError('口令不对，再核对一下。');
        if (input) { input.select(); input.focus(); }
        return;
      }
      persistUnlocked(code);
      hideModal('passModal');
      toast('编辑模式已开启，可以写食评了');
      if (state.selectedId) renderDrawer();
      if (state.view === 'journal') renderJournal();
    } catch (err) {
      console.warn('[pass] verify failed', err);
      showPassError('云端没连上，暂时无法校验口令，请稍后再试。');
    } finally {
      btn.disabled = false; btn.textContent = '解锁';
    }
  }

  function showPassError(msg) {
    const err = $('#passError');
    if (!err) return;
    err.textContent = msg;
    err.classList.remove('hidden');
  }

  // ---------------------------------------------------------
  // Quick picker
  // ---------------------------------------------------------
  function openPicker() {
    state.pickerQuery = '';
    const input = $('#pickerSearch');
    if (input) input.value = '';
    renderPickerList();
    showModal('pickerModal');
    window.setTimeout(() => { if (input && window.innerWidth > 680) input.focus(); }, 60);
  }

  function renderPickerList() {
    const wrap = $('#pickerList');
    if (!wrap) return;
    const q = state.pickerQuery.trim().toLowerCase();
    const arr = PLACES.filter((p) => {
      if (!q) return true;
      return [p.name, p.area, p.address, CATS[p.category].name, p.blurb].join(' ').toLowerCase().includes(q);
    }).sort((a, b) => a.distance - b.distance);
    if (!arr.length) {
      wrap.innerHTML = '<div class="picker-empty">没有匹配的店，换个关键词试试。</div>';
      return;
    }
    const shown = arr.slice(0, PICKER_LIMIT);
    const html = shown.map((p) => {
      const c = CATS[p.category];
      const s = placeStats(p.id);
      return `<button type="button" class="picker-item" data-pick-id="${p.id}" style="--cat:${c.color}">
        <span class="place-glyph" aria-hidden="true">${esc(c.glyph)}</span>
        <span><strong>${esc(p.name)}</strong><span>${esc(c.name)} · ${esc(p.area)}</span></span>
        <span class="pick-dist">${fmtDist(p.distance)}${s.count ? `<em>已评 ${s.avg.toFixed(1)} 分</em>` : '<em style="color:var(--muted-2)">待打卡</em>'}</span>
      </button>`;
    });
    if (arr.length > shown.length) {
      html.push(`<div class="picker-empty">共匹配 ${arr.length.toLocaleString()} 家，仅显示最近的前 ${PICKER_LIMIT} 家；输入店名或街区可精确找到。</div>`);
    }
    wrap.innerHTML = html.join('');
  }

  // ---------------------------------------------------------
  // Journal
  // ---------------------------------------------------------
  function renderJournal() {
    const body = $('#journalBody');
    if (!body) return;
    const rs = state.reviews.slice().sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    if (!rs.length) {
      body.innerHTML = `<div class="journal-empty">
        <div class="bowl"><svg class="icon"><use href="#i-bowl"/></svg></div>
        <h3>手账还是空白</h3>
        <p>去地图挑一家店，堂食或点份外卖，吃完回来写下第一条食评。评分、方式、时间和感受都会收进这本手账。</p>
        <button type="button" class="btn btn-primary" data-journal-add><svg class="icon"><use href="#i-edit"/></svg>记下第一笔</button>
      </div>`;
      return;
    }

    const visited = new Set(rs.map((r) => r.shop_id));
    const avg = rs.reduce((s, r) => s + Number(r.rating || 0), 0) / rs.length;
    const dineCount = rs.filter((r) => r.service_type === 'dinein').length;
    const deliveryCount = rs.length - dineCount;
    const spend = rs.reduce((s, r) => s + (r.amount != null ? Number(r.amount) : 0), 0);
    const spendCount = rs.filter((r) => r.amount != null).length;
    const fiveCount = rs.filter((r) => Number(r.rating) === 5).length;

    const ratingDist = [5, 4, 3, 2, 1].map((n) => ({
      n, count: rs.filter((r) => Number(r.rating) === n).length
    }));
    const maxRating = Math.max(1, ...ratingDist.map((d) => d.count));
    const ratingBars = ratingDist.map((d) => `<div class="cat-bar-row">
      <span class="cat-bar-name">${d.n} 星</span>
      <span class="cat-bar-track" style="--cat:#D99A25"><span style="width:${d.count / maxRating * 100}%"></span></span>
      <span class="cat-bar-val">${d.count} 条</span>
    </div>`).join('');

    const catCount = {};
    CAT_KEYS.forEach((k) => { catCount[k] = 0; });
    rs.forEach((r) => {
      const p = PLACE_BY_ID.get(r.shop_id);
      if (p && catCount[p.category] != null) catCount[p.category] += 1;
    });
    const maxCat = Math.max(1, ...Object.values(catCount));
    const catRows = CAT_KEYS.map((k) => {
      const c = CATS[k];
      return `<div class="cat-bar-row">
        <span class="cat-bar-name"><i style="--cat:${c.color}">${esc(c.glyph)}</i>${esc(c.name)}</span>
        <span class="cat-bar-track" style="--cat:${c.color}"><span style="width:${catCount[k] / maxCat * 100}%"></span></span>
        <span class="cat-bar-val">${catCount[k]} 次</span>
      </div>`;
    }).join('');

    const timeline = rs.map((r) => {
      const p = PLACE_BY_ID.get(r.shop_id);
      const c = p ? CATS[p.category] : { glyph: '食', color: '#7A7163', name: '美食' };
      const tags = safeTags(r.tags);
      const textBits = [];
      if (r.dishes) textBits.push(`点了 ${r.dishes}`);
      if (r.amount != null) textBits.push(`人均 ¥${Number(r.amount).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`);
      if (r.content) textBits.push(r.content);
      return `<div class="timeline-item" role="button" tabindex="0" data-place-id="${esc(r.shop_id)}" aria-label="查看 ${esc(p ? p.name : r.shop_name)}">
        <span class="place-glyph" style="--cat:${c.color}" aria-hidden="true">${esc(c.glyph)}</span>
        <div class="timeline-main">
          <div class="timeline-top"><strong>${esc(p ? p.name : r.shop_name)}</strong>${serviceTagHTML(r.service_type)}${tags.slice(0, 3).map((t) => `<span class="review-tag">${esc(t)}</span>`).join('')}</div>
          <p class="timeline-text">${esc(textBits.join(' · ') || '只打了分，没有写文字')}</p>
        </div>
        <div class="timeline-side">
          <span class="num">${Number(r.rating)}.0</span>
          <time datetime="${esc(r.created_at)}" title="${esc(fmtFullTime(r.created_at))}">${esc(fmtDateTime(r.created_at))}</time>
        </div>
      </div>`;
    }).join('');

    body.innerHTML = `
      <div class="journal-stats">
        <div class="jstat" style="--jstat-color:#D94F2B;--jstat-tint:rgba(217,79,43,.08)">
          <div class="jstat-label"><svg class="icon"><use href="#i-edit"/></svg>食评总数</div>
          <div class="jstat-value">${rs.length}<small>条</small></div>
          <div class="jstat-foot">已打卡 ${visited.size} / ${PLACES.length} 家店</div>
        </div>
        <div class="jstat" style="--jstat-color:#D99A25;--jstat-tint:rgba(217,154,37,.12)">
          <div class="jstat-label"><svg class="icon fill"><use href="#i-star"/></svg>平均评分</div>
          <div class="jstat-value">${avg.toFixed(1)}<small>/ 5</small></div>
          <div class="jstat-foot">五星 ${fiveCount} 条 · 一星 ${rs.filter((r) => Number(r.rating) === 1).length} 条</div>
        </div>
        <div class="jstat" style="--jstat-color:#2E7D63;--jstat-tint:rgba(46,125,99,.09)">
          <div class="jstat-label"><svg class="icon"><use href="#i-dine"/></svg>堂食与外卖</div>
          <div class="jstat-value">${dineCount}<small>堂食</small> · ${deliveryCount}<small>外卖</small></div>
          <div class="jstat-foot">堂食占 ${Math.round(dineCount / rs.length * 100)}%</div>
        </div>
        <div class="jstat" style="--jstat-color:#6857D9;--jstat-tint:rgba(104,87,217,.09)">
          <div class="jstat-label"><svg class="icon"><use href="#i-yen"/></svg>累计人均花费</div>
          <div class="jstat-value">¥${spend.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}</div>
          <div class="jstat-foot">${spendCount ? `${spendCount} 条食评填写了人均` : '还没有填写过人均金额'}</div>
        </div>
      </div>
      <div class="journal-grid">
        <div class="jpanel">
          <div class="jpanel-title"><h3>食评时间线</h3><span>${rs.length} 条 · 最新在前</span></div>
          ${timeline}
        </div>
        <div>
          <div class="jpanel">
            <div class="jpanel-title"><h3>口味分布</h3><span>按星级</span></div>
            <div class="cat-bars">${ratingBars}</div>
          </div>
          <div class="jpanel">
            <div class="jpanel-title"><h3>品类偏好</h3><span>按食评次数</span></div>
            <div class="cat-bars">${catRows}</div>
          </div>
        </div>
      </div>`;
  }

  function exportCSV() {
    if (!state.reviews.length) { toast('还没有食评可以导出'); return; }
    const rs = state.reviews.slice().sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    const rows = [['店名', '品类', '评分', '方式', '菜品', '人均', '标签', '食评', '评价时间', '修改时间']];
    rs.forEach((r) => {
      const p = PLACE_BY_ID.get(r.shop_id);
      rows.push([
        p ? p.name : r.shop_name,
        p ? CATS[p.category].name : '',
        String(Number(r.rating)),
        serviceLabel(r.service_type),
        r.dishes || '',
        r.amount != null ? String(r.amount) : '',
        safeTags(r.tags).join(' / '),
        r.content || '',
        fmtFullTime(r.created_at),
        r.updated_at ? fmtFullTime(r.updated_at) : ''
      ]);
    });
    const csv = rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const d = new Date();
    a.href = url;
    a.download = `开福食探-食评手账-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast(`已导出 ${rs.length} 条食评`);
  }

  // ---------------------------------------------------------
  // Modal helpers
  // ---------------------------------------------------------
  function showModal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('hidden');
    syncBodyLock();
  }

  function hideModal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.add('hidden');
    if (id === 'confirmModal') state.confirmAction = null;
    syncBodyLock();
  }

  function anyModalOpen() {
    return $$('.modal-backdrop').some((m) => !m.classList.contains('hidden'));
  }

  function syncBodyLock() {
    const drawerOpen = !!state.selectedId;
    const mobileDrawer = drawerOpen && window.innerWidth <= 960;
    document.body.classList.toggle('modal-open', anyModalOpen() || mobileDrawer);
  }

  // ---------------------------------------------------------
  // Views & filters
  // ---------------------------------------------------------
  function setView(view, opts) {
    opts = opts || {};
    state.view = view;
    const mapView = $('#mapView');
    const journalView = $('#journalView');
    if (mapView) mapView.classList.toggle('hidden', view !== 'map');
    if (journalView) journalView.classList.toggle('hidden', view !== 'journal');
    $$('.nav-tab').forEach((tab) => {
      const active = tab.dataset.view === view;
      tab.classList.toggle('is-active', active);
      if (active) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
    });
    if (view === 'journal') {
      renderJournal();
      if (!opts.keepHash && window.history && history.replaceState) history.replaceState(null, '', '#journal');
    } else {
      window.setTimeout(() => { if (state.map) state.map.invalidateSize(); }, 40);
      if (!opts.keepHash && window.history && history.replaceState) {
        history.replaceState(null, '', location.pathname + location.search + (state.selectedId ? '#place=' + encodeURIComponent(state.selectedId) : ''));
      }
    }
  }

  function applyFiltersAndRender() {
    state.listLimit = LIST_PAGE_SIZE;
    $$('#serviceFilter .seg-btn').forEach((b) => b.classList.toggle('is-active', b.dataset.service === state.filters.service));
    renderChips();
    renderLegend();
    renderList();
    renderMarkers();
    if (state.selectedId) {
      const id = state.selectedId;
      const visible = filteredPlaces().some((p) => p.id === id);
      if (!visible) closeDrawer({ skipHash: true });
    }
  }

  function resetFilters() {
    state.filters = { category: 'all', service: 'all', status: 'all', q: '' };
    state.sort = 'distance';
    const si = $('#searchInput'); if (si) si.value = '';
    const st = $('#statusFilter'); if (st) st.value = 'all';
    const so = $('#sortSelect'); if (so) so.value = 'distance';
    applyFiltersAndRender();
  }

  function refreshAfterData() {
    renderHeaderStats();
    renderChips();
    renderLegend();
    const arrVisible = state.selectedId ? filteredPlaces().some((p) => p.id === state.selectedId) : true;
    if (state.selectedId && !arrVisible) {
      // Keep selection when switching filters is handled separately; data refresh should keep drawer.
    }
    renderList();
    renderMarkers();
    if (state.selectedId) renderDrawer();
    renderJournal();
  }

  // ---------------------------------------------------------
  // Map init
  // ---------------------------------------------------------
  function initMap() {
    if (!window.L) {
      const el = $('#map');
      if (el) el.innerHTML = '<div style="padding:40px;text-align:center;color:#7A7163">地图组件没有加载出来，请刷新页面重试。</div>';
      return;
    }
    const map = L.map('map', {
      zoomControl: false,
      attributionControl: false,
      minZoom: 12,
      maxZoom: 18,
      zoomSnap: 0.5,
      wheelPxPerZoomLevel: 90
    });
    state.map = map;
    // Give the map a view first: circle.getBounds() needs a projected pixel origin.
    map.setView([CENTER.lat, CENTER.lng], 14, { animate: false });

    L.tileLayer('https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=7&x={x}&y={y}&z={z}', {
      subdomains: ['1', '2', '3', '4'],
      minZoom: 10,
      maxZoom: 18,
      crossOrigin: true
    }).addTo(map);

    L.control.attribution({ position: 'bottomright', prefix: '<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>' })
      .addTo(map)
      .addAttribution('底图 © 高德地图');

    state.circle = L.circle([CENTER.lat, CENTER.lng], {
      radius: CENTER.radius,
      color: '#D94F2B',
      weight: 1.6,
      opacity: .68,
      dashArray: '7 8',
      fillColor: '#D94F2B',
      fillOpacity: .035,
      interactive: false
    }).addTo(map);

    const baseIcon = L.divIcon({
      html: '<div class="base-pin"></div><div class="base-label">低空经济集团<small>起点</small></div>',
      className: 'base-marker',
      iconSize: [200, 80],
      iconAnchor: [100, 30]
    });
    L.marker([CENTER.lat, CENTER.lng], { icon: baseIcon, interactive: false, zIndexOffset: 500 }).addTo(map);

    map.fitBounds(state.circle.getBounds(), { padding: [26, 26], animate: false });
    map.on('click', () => {
      if (state.selectedId) closeDrawer();
    });

    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => { map.invalidateSize(); });
      ro.observe($('#map'));
    }
  }

  // ---------------------------------------------------------
  // Event bindings
  // ---------------------------------------------------------
  function bindEvents() {
    // Top navigation
    $$('.nav-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        if (tab.dataset.view === state.view) return;
        setView(tab.dataset.view);
      });
    });

    // Search
    const search = $('#searchInput');
    if (search) {
      search.addEventListener('input', () => {
        window.clearTimeout(state.searchTimer);
        state.searchTimer = window.setTimeout(() => {
          state.filters.q = search.value;
          applyFiltersAndRender();
        }, 110);
      });
    }

    // Category chips
    const chips = $('#categoryChips');
    if (chips) {
      chips.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-category]');
        if (!btn) return;
        state.filters.category = btn.dataset.category;
        applyFiltersAndRender();
      });
    }

    // Legend toggles category
    const legend = $('#mapLegend');
    if (legend) {
      legend.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-category]');
        if (!btn) return;
        state.filters.category = state.filters.category === btn.dataset.category ? 'all' : btn.dataset.category;
        applyFiltersAndRender();
      });
    }

    // Service filter
    const serviceFilter = $('#serviceFilter');
    if (serviceFilter) {
      serviceFilter.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-service]');
        if (!btn) return;
        state.filters.service = btn.dataset.service;
        applyFiltersAndRender();
      });
    }

    // Select filters
    const statusFilter = $('#statusFilter');
    if (statusFilter) {
      statusFilter.addEventListener('change', () => {
        state.filters.status = statusFilter.value;
        applyFiltersAndRender();
      });
    }
    const sortSelect = $('#sortSelect');
    if (sortSelect) {
      sortSelect.addEventListener('change', () => {
        state.sort = sortSelect.value;
        state.listLimit = LIST_PAGE_SIZE;
        renderList();
      });
    }

    // Reset
    $('#resetFilters')?.addEventListener('click', resetFilters);
    $('#mapEmptyReset')?.addEventListener('click', resetFilters);

    // List interactions
    const list = $('#placeList');
    if (list) {
      list.addEventListener('click', (e) => {
        if (e.target.closest('[data-reset-inline]')) { resetFilters(); return; }
        if (e.target.closest('[data-load-more]')) {
          state.listLimit += LIST_PAGE_SIZE * 3;
          renderList();
          return;
        }
        const card = e.target.closest('.place-card');
        if (card) selectPlace(card.dataset.id, { fromList: true });
      });
      list.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const card = e.target.closest('.place-card');
        if (!card) return;
        e.preventDefault();
        selectPlace(card.dataset.id, { fromList: true });
      });
    }

    // Map controls
    $('#zoomInBtn')?.addEventListener('click', () => { if (state.map) state.map.zoomIn(); });
    $('#zoomOutBtn')?.addEventListener('click', () => { if (state.map) state.map.zoomOut(); });
    $('#locateBtn')?.addEventListener('click', () => {
      if (!state.map || !state.circle) return;
      if (state.selectedId) closeDrawer({ skipHash: true });
      state.map.fitBounds(state.circle.getBounds(), { padding: [26, 26], animate: true });
    });

    // Drawer delegation
    const drawer = $('#drawer');
    if (drawer) {
      drawer.addEventListener('click', (e) => {
        const act = e.target.closest('[data-action]');
        if (!act) return;
        const action = act.dataset.action;
        const place = state.selectedId ? PLACE_BY_ID.get(state.selectedId) : null;
        if (action === 'close') { closeDrawer(); return; }
        if (!place) return;
        if (action === 'write') openComposer(place.id, null);
        else if (action === 'copy') copyAddress(place);
        else if (action === 'edit') openComposer(place.id, act.dataset.reviewId);
        else if (action === 'delete') askDelete(act.dataset.reviewId);
      });
    }

    // Composer modal
    const composerModal = $('#composerModal');
    const composerCard = $('#composerCard');
    if (composerModal) {
      composerModal.addEventListener('click', (e) => {
        if (e.target === composerModal) closeComposer();
      });
    }
    if (composerCard) {
      composerCard.addEventListener('click', (e) => {
        if (e.target.closest('[data-close-composer]')) { closeComposer(); return; }
        const cm = state.composer;
        if (!cm) return;
        const serviceBtn = e.target.closest('.service-option[data-service]');
        if (serviceBtn) {
          cm.service = serviceBtn.dataset.service;
          $$('.service-option', composerCard).forEach((b) => b.classList.toggle('is-active', b === serviceBtn));
          renderTagPicker();
          showComposerError('');
          return;
        }
        const starBtn = e.target.closest('.star-btn[data-star]');
        if (starBtn) {
          cm.rating = Number(starBtn.dataset.star);
          updateStarUI(cm.rating);
          showComposerError('');
          return;
        }
        const tagBtn = e.target.closest('.pick-tag[data-tag]');
        if (tagBtn) {
          const tag = tagBtn.dataset.tag;
          if (cm.tags.has(tag)) {
            cm.tags.delete(tag);
          } else {
            if (cm.tags.size >= MAX_TAGS) { showComposerError(`标签最多选 ${MAX_TAGS} 个。`); return; }
            cm.tags.add(tag);
          }
          tagBtn.classList.toggle('is-on', cm.tags.has(tag));
          tagBtn.setAttribute('aria-pressed', cm.tags.has(tag) ? 'true' : 'false');
          showComposerError('');
        }
      });
      composerCard.addEventListener('input', (e) => {
        if (e.target && e.target.id === 'contentInput') {
          updateCharCount();
          if (e.target.value.trim().length >= 2) showComposerError('');
        }
        if (e.target && (e.target.id === 'composerPass' || e.target.id === 'dishesInput' || e.target.id === 'amountInput')) {
          showComposerError('');
        }
      });
    }

    // Confirm modal
    $('#confirmCancel')?.addEventListener('click', () => hideModal('confirmModal'));
    $('#confirmOk')?.addEventListener('click', () => { if (typeof state.confirmAction === 'function') state.confirmAction(); });
    const confirmModal = $('#confirmModal');
    if (confirmModal) confirmModal.addEventListener('click', (e) => { if (e.target === confirmModal) hideModal('confirmModal'); });

    // Global [data-close]
    document.addEventListener('click', (e) => {
      const closer = e.target.closest('[data-close]');
      if (closer) hideModal(closer.dataset.close);
    });

    // Passcode modal
    const passModal = $('#passModal');
    if (passModal) passModal.addEventListener('click', (e) => { if (e.target === passModal) hideModal('passModal'); });
    $('#passForm')?.addEventListener('submit', handlePassSubmit);
    $('#passInput')?.addEventListener('input', () => {
      const err = $('#passError'); if (err) err.classList.add('hidden');
    });
    $('#lockBtn')?.addEventListener('click', () => {
      if (state.unlocked) lockSite(false); else openPassModal();
    });

    // Picker modal
    const pickerModal = $('#pickerModal');
    if (pickerModal) pickerModal.addEventListener('click', (e) => { if (e.target === pickerModal) hideModal('pickerModal'); });
    $('#pickerSearch')?.addEventListener('input', (e) => {
      state.pickerQuery = e.target.value;
      renderPickerList();
    });
    $('#pickerList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pick-id]');
      if (!btn) return;
      const id = btn.dataset.pickId;
      hideModal('pickerModal');
      openComposer(id, null);
    });

    // Quick add buttons
    function quickAdd() {
      if (state.selectedId && $('#drawer')?.classList.contains('is-open')) openComposer(state.selectedId, null);
      else openPicker();
    }
    $('#quickAddBtn')?.addEventListener('click', quickAdd);
    $('#journalAddBtn')?.addEventListener('click', openPicker);

    // Journal interactions
    $('#exportBtn')?.addEventListener('click', exportCSV);
    $('#journalBody')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-journal-add]')) { openPicker(); return; }
      const item = e.target.closest('[data-place-id]');
      if (item) selectPlace(item.dataset.placeId, { focusMap: true });
    });
    $('#journalBody')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target.closest('[data-place-id]');
      if (!item) return;
      e.preventDefault();
      selectPlace(item.dataset.placeId, { focusMap: true });
    });

    // Cloud retry
    $('#cloudStatus')?.addEventListener('click', () => { if (state.cloud === 'error') retryCloud(); });
    $('#retryCloudBtn')?.addEventListener('click', retryCloud);

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const open = $$('.modal-backdrop').filter((m) => !m.classList.contains('hidden'));
        if (open.length) {
          const top = open[open.length - 1];
          if (top.id === 'composerModal') closeComposer();
          else if (top.id === 'confirmModal' || top.id === 'passModal' || top.id === 'pickerModal') hideModal(top.id);
          return;
        }
        if (state.selectedId) { closeDrawer(); return; }
        if (document.activeElement === search && search) { search.blur(); }
        return;
      }
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName || '');
      if ((e.key === 'k' && (e.metaKey || e.ctrlKey)) || (e.key === '/' && !typing)) {
        if (state.view !== 'map') setView('map');
        e.preventDefault();
        if (search) { search.focus(); search.select(); }
      }
    });

    window.addEventListener('resize', () => {
      syncBodyLock();
      if (state.map) state.map.invalidateSize();
    });
  }

  // ---------------------------------------------------------
  // Boot
  // ---------------------------------------------------------
  function handleInitialHash() {
    const hash = location.hash || '';
    if (hash === '#journal') { setView('journal', { keepHash: true }); return; }
    if (hash.startsWith('#place=')) {
      const id = decodeURIComponent(hash.slice(7));
      if (PLACE_BY_ID.has(id)) {
        setView('map', { keepHash: true });
        selectPlace(id, { focusMap: false, skipHash: true });
      }
    }
  }

  function boot() {
    initMap();
    bindEvents();
    // First paint from cached static data (no reviews yet).
    updateLockUI();
    renderHeaderStats();
    renderChips();
    renderLegend();
    renderList();
    renderMarkers();
    renderJournal();
    handleInitialHash();
    // Then connect cloud & hydrate reviews.
    initCloud();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
