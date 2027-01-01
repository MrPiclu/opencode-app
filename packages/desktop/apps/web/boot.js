// Single strict-CSP boot module for OpenCode Web (Rune):
// 1. Trailing-slash mount normalization & immediate URL credential stripping (before any storage/UI/locale work).
// 2. Guarded storage access (works in-memory when localStorage/sessionStorage are disabled).
// 3. Single validated server target shared with Rust (`app.start(server, token)`).
// 4. Explicit candidate vs verified credential state machine (zero cookies; preserves working saved tokens).
// 5. Frame-0 `oc-2` theme/skeleton sync, Tier-0 prefetches (`window.opencodeStarted`), streaming Wasm + warming,
//    quiet SW registration + one-shot `LinkError` self-heal, and `runepanic` recovery.

// OcApp: stores the server auto-stop time (minutes, 0 = never) that Settings > Servers reads and writes.
// A host app that already provides window.OcApp keeps its own.
window.OcApp = window.OcApp || (() => {
  const KEY = 'oc-app.server-timer';
  let memory = 10;
  return {
    get() {
      try {
        const saved = localStorage.getItem(KEY);
        if (saved !== null) return Number(saved);
      } catch {}
      return memory;
    },
    set(minutes) {
      memory = minutes;
      try { localStorage.setItem(KEY, String(minutes)); } catch {}
    },
  };
})();

// OcWallpaper v2: picks, persists, and renders a wallpaper layer BEHIND the Rune canvas —
// still images, animated GIFs, and looping videos (MP4 / WebM).
// · Blobs live in IndexedDB (`oc-app.wallpaper-blobs.v1`); order, the current pick and opacity
//   stay in localStorage (`oc-app.wallpapers.v2`), so big GIFs and videos never hit the ~5 MB
//   localStorage quota (small files fall back to a data URL when IndexedDB is unavailable).
// · While a wallpaper is shown, `OcWallpaper.isActive()` is true: the Rust shell drops its
//   opaque ground fills (`decor.poll` + palette sync) and the page layer sits behind the
//   transparent canvas (`z-index:-1`), so chat bubbles, text and attached photos stay 100%
//   opaque on top of the wallpaper instead of being washed out by an overlay.
window.OcWallpaper = window.OcWallpaper || (() => {
  const K_LIST = 'oc-app.wallpapers.v2';
  const K_LIST_V1 = 'oc-app.wallpapers.v1';
  const K_CUR = 'oc-app.wallpaper.cur';
  const K_ALPHA = 'oc-app.wallpaper.alpha';
  const DB_NAME = 'oc-app.wallpaper-blobs.v1';
  const STORE = 'blobs';
  const LAYER_ID = 'oc-wallpaper-layer';
  const MEDIA_ID = 'oc-wallpaper-media';
  const VEIL_ID = 'oc-wallpaper-veil';
  const PANEL_ID = 'oc-wallpaper-panel';
  const ALPHA_MIN = 5;
  const ALPHA_MAX = 100;
  const DEFAULT_ALPHA = 0.18;
  const MAX_VIDEO_BYTES = 80 * 1024 * 1024;
  const FALLBACK_DATAURL_BYTES = 1200 * 1024;

  let active = false;
  let shownKey = '';
  let applySeq = 0;
  let migratedV1 = false;
  let dbPromise = null;
  let veilWatch = false;
  const urlCache = new Map();
  const memBlobs = new Map();

  function loadList() {
    try {
      const a = JSON.parse(localStorage.getItem(K_LIST) || '[]');
      return Array.isArray(a) ? a.filter(x => x && typeof x.id === 'string') : [];
    } catch { return []; }
  }
  function saveList(list) {
    try { localStorage.setItem(K_LIST, JSON.stringify(list)); } catch {}
  }
  function getCur() {
    try { return localStorage.getItem(K_CUR) || ''; } catch { return ''; }
  }
  function setCur(id) {
    try { id ? localStorage.setItem(K_CUR, id) : localStorage.removeItem(K_CUR); } catch {}
  }
  function getAlpha() {
    try {
      const v = Number(localStorage.getItem(K_ALPHA));
      return Number.isFinite(v) && v >= ALPHA_MIN / 100 && v <= ALPHA_MAX / 100 ? v : DEFAULT_ALPHA;
    } catch { return DEFAULT_ALPHA; }
  }
  function setAlpha(v) {
    try { localStorage.setItem(K_ALPHA, String(v)); } catch {}
  }

  // ── Blob store (IndexedDB; in-memory + data URL fallback) ──────────────────────────────────
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        if (typeof indexedDB === 'undefined') { resolve(null); return; }
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => { try { req.result.createObjectStore(STORE); } catch {} };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
    return dbPromise;
  }
  async function putBlob(id, blob) {
    try {
      const db = await openDb();
      if (!db) return false;
      return await new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put(blob, id);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch { resolve(false); }
      });
    } catch { return false; }
  }
  async function getBlob(id) {
    if (memBlobs.has(id)) return memBlobs.get(id);
    try {
      const db = await openDb();
      if (!db) return null;
      return await new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE, 'readonly');
          const req = tx.objectStore(STORE).get(id);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        } catch { resolve(null); }
      });
    } catch { return null; }
  }
  async function delBlob(id) {
    memBlobs.delete(id);
    try {
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete(id);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch { resolve(); }
      });
    } catch {}
  }
  function urlFor(item) {
    if (!item) return Promise.resolve(null);
    if (item.url) return Promise.resolve(item.url);
    if (!urlCache.has(item.id)) {
      urlCache.set(item.id, getBlob(item.id).then(blob => (blob ? URL.createObjectURL(blob) : null)).catch(() => null));
    }
    return urlCache.get(item.id);
  }
  function dropUrl(id) {
    const p = urlCache.get(id);
    urlCache.delete(id);
    if (p) p.then(u => { try { if (u && u.indexOf('blob:') === 0) URL.revokeObjectURL(u); } catch {} }).catch(() => {});
  }

  // ── Layer (behind the canvas) ──────────────────────────────────────────────────────────────
  function ensureLayer() {
    let el = document.getElementById(LAYER_ID);
    if (!el && document.body) {
      el = document.createElement('div');
      el.id = LAYER_ID;
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText = 'position:fixed;inset:0;z-index:-1;overflow:hidden;pointer-events:none;background:var(--bg-deep,#080808);display:none;';
      document.body.appendChild(el);
    }
    return el;
  }

  // Subtle readability veil over the artwork (still behind the canvas, so never over text):
  // a soft dark wash in dark mode so the light ink stays crisp, a soft light wash in light mode
  // so the dark ink stays crisp on busy or dark artwork. Gentle, so the wallpaper still shows.
  function isDarkGround() {
    try {
      const scheme = document.documentElement && document.documentElement.dataset ? document.documentElement.dataset.scheme : '';
      if (scheme === 'dark') return true;
      if (scheme === 'light') return false;
      return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
    } catch { return true; }
  }
  function veilColor() {
    return isDarkGround() ? 'rgba(8,8,12,0.30)' : 'rgba(252,252,255,0.34)';
  }
  function applyVeil(layer) {
    if (!layer) return;
    let veil = layer.querySelector('#' + VEIL_ID);
    if (!veil) {
      veil = document.createElement('div');
      veil.id = VEIL_ID;
      veil.setAttribute('aria-hidden', 'true');
      veil.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
      layer.appendChild(veil);
    }
    veil.style.background = veilColor();
    if (!veilWatch) {
      veilWatch = true;
      try {
        if (typeof MutationObserver === 'function' && document.documentElement) {
          new MutationObserver(() => {
            const l = document.getElementById(LAYER_ID);
            if (l && active) applyVeil(l);
          }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-scheme'] });
        }
        if (typeof matchMedia === 'function') {
          const mq = matchMedia('(prefers-color-scheme: dark)');
          if (mq && mq.addEventListener) {
            mq.addEventListener('change', () => {
              const l = document.getElementById(LAYER_ID);
              if (l && active) applyVeil(l);
            });
          }
        }
      } catch {}
    }
  }

  function setActive(on) {
    on = !!on;
    if (active === on) return;
    active = on;
    try {
      const html = document.documentElement, body = document.body;
      if (on) {
        if (html) html.style.background = 'transparent';
        if (body) body.style.background = 'transparent';
      } else {
        if (html) html.style.background = '';
        if (body) body.style.background = '';
        const layer = document.getElementById(LAYER_ID);
        if (layer) layer.style.display = 'none';
      }
    } catch {}
    // Rebuild the Rust view so it drops (or restores) its opaque ground fills.
    try { if (typeof window.OcWake === 'function') window.OcWake(); } catch {}
  }

  function clearMedia() {
    shownKey = '';
    const layer = document.getElementById(LAYER_ID);
    if (!layer) return;
    const old = layer.querySelector('#' + MEDIA_ID);
    if (old) {
      try { if (old.tagName === 'VIDEO') old.pause(); } catch {}
      try { old.removeAttribute('src'); if (typeof old.load === 'function') old.load(); } catch {}
      old.remove();
    }
    const oldVeil = layer.querySelector('#' + VEIL_ID);
    if (oldVeil) oldVeil.remove();
  }

  function renderItem(item, url) {
    const kind = item.kind === 'gif' ? 'gif' : item.kind === 'video' ? 'video' : 'image';
    const layer = ensureLayer();
    if (!layer || !url) { clearMedia(); setActive(false); return; }
    const key = item.id + '|' + kind + '|' + url.slice(0, 64);
    if (shownKey !== key) {
      clearMedia();
      let media;
      if (kind === 'video') {
        media = document.createElement('video');
        media.muted = true;
        media.defaultMuted = true;
        media.loop = true;
        media.autoplay = true;
        media.playsInline = true;
        media.setAttribute('muted', '');
        media.setAttribute('playsinline', '');
        media.setAttribute('webkit-playsinline', '');
        media.setAttribute('loop', '');
        media.setAttribute('autoplay', '');
        media.preload = 'auto';
        media.disablePictureInPicture = true;
        media.addEventListener('canplay', () => {
          if (!document.hidden) { try { const p = media.play(); if (p && p.catch) p.catch(() => {}); } catch {} }
        });
      } else {
        media = document.createElement('img');
        media.alt = '';
        media.draggable = false;
        media.decoding = 'async';
      }
      media.id = MEDIA_ID;
      media.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center;display:block;pointer-events:none;user-select:none;-webkit-user-drag:none;opacity:' + String(getAlpha()) + ';';
      try { media.src = url; } catch {}
      layer.appendChild(media);
      if (kind === 'video') { try { const p = media.play(); if (p && p.catch) p.catch(() => {}); } catch {} }
      shownKey = key;
    } else {
      const media = document.getElementById(MEDIA_ID);
      if (media) media.style.opacity = String(getAlpha());
    }
    applyVeil(layer);
    layer.style.display = 'block';
    setActive(true);
  }

  function applyAlpha() {
    const media = document.getElementById(MEDIA_ID);
    if (media) media.style.opacity = String(getAlpha());
  }

  async function apply() {
    const seq = ++applySeq;
    const list = loadList();
    const curId = getCur();
    const item = list.find(x => x.id === curId);
    if (!item) { clearMedia(); setActive(false); return; }
    const url = await urlFor(item);
    if (seq !== applySeq) return;
    if (!url) { clearMedia(); setActive(false); return; }
    renderItem(item, url);
  }

  // ── v1 (localStorage data URLs) → v2 (IndexedDB blobs) migration ───────────────────────────
  async function migrateV1() {
    if (migratedV1) return;
    migratedV1 = true;
    let old = [];
    try { old = JSON.parse(localStorage.getItem(K_LIST_V1) || '[]'); } catch {}
    if (!Array.isArray(old) || !old.length) return;
    const list = loadList();
    const have = new Set(list.map(x => x.id));
    let moved = 0;
    for (const o of old) {
      if (!o || typeof o.id !== 'string' || typeof o.url !== 'string' || have.has(o.id)) continue;
      try {
        const blob = await (await fetch(o.url)).blob();
        const ok = await putBlob(o.id, blob);
        if (!ok) break;
        const kind = (/^data:image\/gif/i.test(o.url) || blob.type === 'image/gif') ? 'gif' : 'image';
        list.push({ id: o.id, kind, mime: blob.type || 'image/jpeg', name: '이전 배경화면', size: blob.size || 0 });
        have.add(o.id);
        moved += 1;
      } catch {}
    }
    if (moved > 0) {
      saveList(list);
      if (old.every(o => o && have.has(o.id))) { try { localStorage.removeItem(K_LIST_V1); } catch {} }
      await apply();
    }
  }

  // ── Adding files ───────────────────────────────────────────────────────────────────────────
  function resizeImage(file) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          try {
            const max = 1280;
            let w = img.naturalWidth || img.width || max;
            let h = img.naturalHeight || img.height || max;
            if (w > max || h > max) {
              const s = max / Math.max(w, h);
              w = Math.round(w * s);
              h = Math.round(h * s);
            }
            const c = document.createElement('canvas');
            c.width = Math.max(1, w);
            c.height = Math.max(1, h);
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0, c.width, c.height);
            c.toBlob((b) => resolve(b || file), 'image/jpeg', 0.86);
          } catch { resolve(file); }
        };
        img.onerror = () => resolve(file);
        img.src = String(reader.result || '');
      };
      reader.onerror = () => resolve(file);
      reader.readAsDataURL(file);
    });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve) => {
      try {
        const r = new FileReader();
        r.onload = () => resolve(typeof r.result === 'string' ? r.result : '');
        r.onerror = () => resolve('');
        r.readAsDataURL(blob);
      } catch { resolve(''); }
    });
  }

  function pickFiles(onDone) {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*,video/mp4,video/webm';
    inp.multiple = true;
    inp.style.display = 'none';
    inp.onchange = async () => {
      const files = Array.from(inp.files || []);
      try { inp.remove(); } catch {}
      if (!files.length) return;
      const list = loadList();
      let lastId = '';
      let notice = '';
      for (const f of files) {
        const type = (f.type || '').toLowerCase();
        const name = f.name || '';
        const isGif = type === 'image/gif' || /\.gif$/i.test(name);
        const isVideo = type.indexOf('video/') === 0 || /\.(mp4|webm|m4v|mov)$/i.test(name);
        const isImage = type.indexOf('image/') === 0 || /\.(png|jpe?g|webp|bmp|avif)$/i.test(name);
        let kind = '', blob = null;
        if (isGif) { kind = 'gif'; blob = f; }
        else if (isVideo) {
          if (f.size > MAX_VIDEO_BYTES) { notice = '동영상은 80MB 이하만 넣을 수 있어요.'; continue; }
          kind = 'video'; blob = f;
        } else if (isImage) { kind = 'image'; blob = await resizeImage(f); }
        if (!blob) { notice = '지원하지 않는 파일 형식이 있어요.'; continue; }
        const id = 'wp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        const stored = await putBlob(id, blob);
        const meta = { id, kind, mime: blob.type || type || '', name: name.slice(0, 80), size: blob.size || 0 };
        if (!stored) {
          memBlobs.set(id, blob);
          if (blob.size <= FALLBACK_DATAURL_BYTES) {
            const dataUrl = await blobToDataUrl(blob);
            if (dataUrl) meta.url = dataUrl;
          } else {
            notice = '저장소를 쓸 수 없어 이 파일은 이번에만 유지돼요.';
          }
        }
        list.push(meta);
        lastId = id;
      }
      saveList(list);
      if (lastId) setCur(lastId);
      await apply();
      if (onDone) onDone(notice);
    };
    document.body.appendChild(inp);
    inp.click();
  }

  // ── Panel ──────────────────────────────────────────────────────────────────────────────────
  function injectStyle() {
    if (document.getElementById('oc-wp-style')) return;
    const st = document.createElement('style');
    st.id = 'oc-wp-style';
    st.textContent = `
      #${PANEL_ID} {
        position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); box-sizing: border-box;
        z-index: 2147483645; width: min(560px, calc(100vw - 24px));
        background: rgba(24,24,27,0.9); color: #f4f4f5;
        backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
        border: 1px solid rgba(255,255,255,0.14); border-radius: 16px;
        padding: 12px 14px; box-shadow: 0 12px 36px rgba(0,0,0,0.35);
        font: 13px/1.35 system-ui, -apple-system, sans-serif;
      }
      #${PANEL_ID} .oc-wp-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:10px; gap:8px; }
      #${PANEL_ID} .oc-wp-title { font-weight:600; font-size:13px; }
      #${PANEL_ID} .oc-wp-btns { display:flex; gap:6px; }
      #${PANEL_ID} button {
        border:1px solid rgba(255,255,255,0.16); background:rgba(255,255,255,0.08);
        color:#f4f4f5; border-radius:8px; padding:5px 10px; font-size:12px; cursor:pointer;
      }
      #${PANEL_ID} .oc-wp-shelf {
        display:flex; gap:8px; overflow-x:auto; padding:4px 2px 6px; touch-action:pan-x;
      }
      #${PANEL_ID} .oc-wp-item {
        position:relative; flex:0 0 68px; height:48px; border-radius:10px; overflow:hidden;
        border:2px solid rgba(255,255,255,0.14); background:#27272a; user-select:none;
        transition: transform 0.14s ease, border-color 0.14s ease;
      }
      #${PANEL_ID} .oc-wp-item.active { border-color:#60a5fa; }
      #${PANEL_ID} .oc-wp-item.dragging { opacity:0.65; transform:scale(1.06); z-index:2; }
      #${PANEL_ID} .oc-wp-item img, #${PANEL_ID} .oc-wp-item video { width:100%; height:100%; object-fit:cover; pointer-events:none; display:block; background:#27272a; }
      #${PANEL_ID} .oc-wp-badge {
        position:absolute; left:3px; bottom:3px; padding:0 5px; border-radius:6px;
        background:rgba(0,0,0,0.68); color:#fff; font-size:9.5px; line-height:15px; pointer-events:none;
      }
      #${PANEL_ID} .oc-wp-del {
        position:absolute; top:2px; right:2px; width:18px; height:18px; padding:0;
        border-radius:999px; border:none; background:rgba(0,0,0,0.68); color:#fff;
        font-size:11px; line-height:18px; text-align:center;
      }
      #${PANEL_ID} .oc-wp-alpha {
        display:flex; align-items:center; gap:10px; margin-top:8px; padding-top:8px;
        border-top:1px solid rgba(255,255,255,0.1);
      }
      #${PANEL_ID} input[type=range] { flex:1; accent-color:#60a5fa; }
      #${PANEL_ID} .oc-wp-note { margin-top:6px; color:#fca5a5; font-size:11.5px; }
      #${PANEL_ID} .oc-wp-hint { margin-top:6px; color:#a1a1aa; font-size:11px; line-height:1.4; }
    `;
    document.head.appendChild(st);
  }

  function renderPanel(notice) {
    injectStyle();
    let panel = document.getElementById(PANEL_ID);
    if (!panel) {
      panel = document.createElement('div');
      panel.id = PANEL_ID;
      document.body.appendChild(panel);
    }
    const list = loadList();
    const curId = getCur();
    const activeItem = list.find(x => x.id === curId);
    const alphaPct = Math.round(getAlpha() * 100);

    panel.innerHTML = `
      <div class="oc-wp-head">
        <span class="oc-wp-title">배경화면 (${list.length}장 · 사진·GIF·동영상)</span>
        <div class="oc-wp-btns">
          <button type="button" data-act="add">+ 추가</button>
          <button type="button" data-act="close">닫기</button>
        </div>
      </div>
      <div class="oc-wp-shelf" id="oc-wp-shelf">
        ${list.length ? list.map(x => `
          <div class="oc-wp-item ${x.id === curId ? 'active' : ''}" data-id="${x.id}">
            ${x.kind === 'video' ? '<video muted playsinline preload="metadata"></video>' : '<img alt=""/>'}
            ${x.kind === 'video' ? '<span class="oc-wp-badge">동영상</span>' : x.kind === 'gif' ? '<span class="oc-wp-badge">GIF</span>' : ''}
            <button type="button" class="oc-wp-del" data-del="${x.id}">×</button>
          </div>
        `).join('') : '<div style="opacity:0.65;padding:12px 4px;font-size:12px;">+ 추가 버튼을 눌러 사진·GIF·동영상을 넣어 보세요.</div>'}
      </div>
      ${activeItem ? `
        <div class="oc-wp-alpha">
          <span style="white-space:nowrap;">배경 진하기</span>
          <input type="range" id="oc-wp-range" min="${ALPHA_MIN}" max="${ALPHA_MAX}" value="${alphaPct}"/>
          <span id="oc-wp-val" style="min-width:38px;text-align:right;">${alphaPct}%</span>
        </div>
      ` : ''}
      ${notice ? `<div class="oc-wp-note">${notice}</div>` : ''}
      <div class="oc-wp-hint">꾹 눌러 순서 이동 · GIF와 MP4/WebM은 움직이는 배경이 됩니다. 채팅 글자·버블·사진은 배경화면 뒤 레이어 위에서 선명하게 표시됩니다.</div>
    `;

    panel.querySelector('[data-act="add"]').onclick = () => pickFiles(renderPanel);
    panel.querySelector('[data-act="close"]').onclick = () => panel.remove();

    // Thumbnails (object URLs from IndexedDB blobs).
    panel.querySelectorAll('.oc-wp-item').forEach(el => {
      const id = el.getAttribute('data-id');
      const item = list.find(x => x.id === id);
      const media = el.querySelector('img,video');
      if (item && media) urlFor(item).then(u => { if (u && panel.contains(el)) media.src = u; });
    });

    const range = panel.querySelector('#oc-wp-range');
    if (range) {
      range.oninput = () => {
        const pct = Number(range.value);
        const val = panel.querySelector('#oc-wp-val');
        if (val) val.textContent = pct + '%';
        setAlpha(pct / 100);
        applyAlpha();
      };
    }

    const shelf = panel.querySelector('#oc-wp-shelf');
    shelf.querySelectorAll('.oc-wp-del').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const delId = btn.getAttribute('data-del');
        const next = loadList().filter(x => x.id !== delId);
        saveList(next);
        if (getCur() === delId) setCur('');
        delBlob(delId);
        dropUrl(delId);
        apply();
        renderPanel();
      };
    });

    // Long-press drag-to-reorder (works on both touch and mouse)
    let dragEl = null, pressTimer = null, startX = 0, moved = false, dragging = false;
    shelf.querySelectorAll('.oc-wp-item').forEach(item => {
      item.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.oc-wp-del')) return;
        startX = e.clientX;
        moved = false;
        dragging = false;
        pressTimer = setTimeout(() => {
          dragging = true;
          dragEl = item;
          item.classList.add('dragging');
          try { item.setPointerCapture(e.pointerId); } catch {}
        }, 280);
      });
      item.addEventListener('pointermove', (e) => {
        if (Math.abs(e.clientX - startX) > 6) moved = true;
        if (!dragging || dragEl !== item) return;
        e.preventDefault();
        const others = Array.from(shelf.querySelectorAll('.oc-wp-item')).filter(el => el !== dragEl);
        for (const other of others) {
          const r = other.getBoundingClientRect();
          if (e.clientX >= r.left && e.clientX <= r.right) {
            const after = e.clientX > r.left + r.width / 2;
            shelf.insertBefore(dragEl, after ? other.nextSibling : other);
            break;
          }
        }
      });
      const finish = () => {
        clearTimeout(pressTimer);
        if (dragging && dragEl === item) {
          item.classList.remove('dragging');
          const order = Array.from(shelf.querySelectorAll('.oc-wp-item')).map(el => el.getAttribute('data-id'));
          const map = Object.fromEntries(loadList().map(x => [x.id, x]));
          const reordered = order.map(id => map[id]).filter(Boolean);
          saveList(reordered);
          dragEl = null;
          dragging = false;
        } else if (!moved && !dragging) {
          const id = item.getAttribute('data-id');
          setCur(getCur() === id ? '' : id);
          apply();
          renderPanel();
        }
      };
      item.addEventListener('pointerup', finish);
      item.addEventListener('pointercancel', finish);
    });
  }

  // Pause the video wallpaper while the app is in the background (battery).
  document.addEventListener('visibilitychange', () => {
    const media = document.getElementById(MEDIA_ID);
    if (!media || media.tagName !== 'VIDEO') return;
    try {
      if (document.hidden) media.pause();
      else if (active) { const p = media.play(); if (p && p.catch) p.catch(() => {}); }
    } catch {}
  });

  function boot() {
    ensureLayer();
    apply();
    migrateV1();
  }
  if (document.body) boot();
  else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

  return {
    pick() { renderPanel(); },
    clear() {
      setCur('');
      apply();
      if (document.getElementById(PANEL_ID)) renderPanel();
    },
    isActive() { return active; },
    getAlpha,
    refresh() { apply(); },
  };
})();

/* bounded-response-reader */
const readBoundedBody = typeof boundedBody === 'function' ? boundedBody : async function (response, url, maxBytes) {
  if (response.type === 'opaqueredirect') {
    return { status: 302, headers: [], body: new Uint8Array(0), type: 'opaqueredirect', redirected: true, exceeded: false, limit: 0, length: null };
  }
  const path = new URL(url, location.href).pathname;
  const message = /\/api\/session\/[^/]+\/message(?:\/|$)/.test(path);
  const single = message && (/[?&]limit=1(?:&|$)/.test(url) || /\/api\/session\/[^/]+\/message\/[^/?]+$/.test(path));
  const explicit = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : null;
  const defaultLimit = single ? 64 << 20 : message ? 32 << 20 : 64 << 20;
  const limit = response.status >= 300 ? 65536 : explicit !== null ? explicit : defaultLimit;
  const rawLength = response.headers.get('content-length');
  const parsedLength = rawLength !== null && rawLength.trim() !== '' ? Number(rawLength) : NaN;
  const length = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;
  const declaredOver = response.status < 300 && length !== null && length > limit;
  const budget = response.status >= 300 ? limit : declaredOver ? (message ? 8192 : 0) : limit + 1;
  const chunks = [];
  let size = 0;
  let truncated = declaredOver;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (size < budget) {
        const { done, value } = await reader.read();
        if (done) break;
        const n = Math.min(budget - size, value.length);
        chunks.push(n === value.length ? value : value.slice(0, n));
        size += n;
      }
      if (size === budget) {
        if (response.status < 300 && !declaredOver && size > limit) truncated = true;
        await reader.cancel();
      }
    } finally { reader.releaseLock(); }
  }
  const exceeded = response.status < 300 && (declaredOver || truncated || size > limit);
  const body = new Uint8Array(size);
  let pos = 0;
  for (const chunk of chunks) { body.set(chunk, pos); pos += chunk.length; }
  return { status: response.status, headers: [...response.headers], body, type: response.type ?? 'default', redirected: !!response.redirected, exceeded, limit, length };
};

// Normalize bare mount paths (`/rune` -> `/rune/`) and legacy slashless SPA routes
// (`/settings` -> `/?settings=`, `/server/local/session/ses_...` -> `/?session=ses_...`)
// before kicking off any fetches.
const mountPath = new URL('.', import.meta.url).pathname;
const needsSlash = !/\/$|\.html$/.test(location.pathname);
if (needsSlash) {
  if (location.pathname !== mountPath && location.pathname.startsWith(mountPath)) {
    const relPath = location.pathname.slice(mountPath.length).replace(/^\/+|\/+$/g, '');
    const nextParams = new URLSearchParams(location.search);
    const sessionMatch = relPath.match(/(?:^|\/)session\/(ses_[A-Za-z0-9_-]+)(?:\/|$)/);
    if (sessionMatch && !nextParams.has('session')) {
      nextParams.set('session', sessionMatch[1]);
    } else if ((relPath === 'settings' || relPath.startsWith('settings/')) && !nextParams.has('settings')) {
      nextParams.set('settings', '');
    }
    const qs = nextParams.toString();
    location.replace(`${mountPath}${qs ? `?${qs}` : ''}${location.hash}`);
  } else {
    location.replace(`${location.pathname}/${location.search}${location.hash}`);
  }
}

const PAGE = JSON.parse(document.querySelector('#page')?.textContent ?? '{}');
const isPlayground = PAGE.playground === true;
let messages = PAGE.en ?? {};
const say = (key, vars = {}) => (messages[key] ?? PAGE.en?.[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, n) => vars[n] ?? '');
const statusEl = document.querySelector('#status');
const skeletonEl = document.querySelector('#shell-skeleton');
const params = new URLSearchParams(location.search);
// Validates WebAssembly + reference-types (`externref`) + fixed-width SIMD (`v128.const`)
// + extended-const (`i32.add` in global init): Chrome/Edge 114+, Firefox 112+, Safari/iOS 17.4+.
const hasWasm = typeof WebAssembly === 'object'
  && typeof WebAssembly.validate === 'function'
  && WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,1,111,0,3,2,1,0,6,9,1,127,0,65,1,65,2,106,11,10,23,1,21,0,253,12,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,26,11]));
// Capture the controller at boot start so mismatch recovery can detect a replacement worker
// that another tab began activating while this page was loading.
const bootController = !needsSlash && navigator.serviceWorker ? (navigator.serviceWorker.controller ?? null) : null;

function decodeAuthToken(raw) {
  if (raw === null) return null;
  try {
    const norm = raw.trim().replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
    const pad = norm.padEnd(norm.length + (4 - norm.length % 4) % 4, '=');
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(pad), c => c.charCodeAt(0)));
    const colon = decoded.indexOf(':');
    return colon >= 0 ? decoded.slice(colon + 1) : raw;
  } catch { return raw; }
}

// Strip URL credentials FIRST — before any storage access, theme sync, or locale fetches —
// including in playground mode (where extracted credentials are discarded).
function extractUrlAuth() {
  const rawHash = location.hash;
  const body = rawHash.startsWith('#') ? rawHash.slice(1) : '';
  const hashParams = new URLSearchParams(body);
  const pairCode = hashParams.get('pair')?.trim() || null;
  const hashToken = hashParams.get('token')?.trim() || null;
  const hashStripped = hashParams.has('pair') || hashParams.has('token');
  const cleanHash = hashStripped
    ? (() => {
        const kept = body.split('&').filter(part => {
          if (!part) return false;
          const rawKey = part.includes('=') ? part.slice(0, part.indexOf('=')) : part;
          let k = rawKey;
          try { k = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch {}
          return k !== 'pair' && k !== 'token';
        });
        return kept.length ? `#${kept.join('&')}` : '';
      })()
    : rawHash;
  const queryPassword = params.get('password')?.trim() || null;
  const queryAuthToken = decodeAuthToken(params.get('auth_token'))?.trim() || null;
  const queryStripped = params.has('password') || params.has('auth_token');
  if (queryStripped) { params.delete('password'); params.delete('auth_token'); }
  if (hashStripped || queryStripped) {
    const qs = params.toString();
    try { history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${cleanHash}`); } catch {}
  }
  return isPlayground
    ? { pairCode: null, directToken: null }
    : { pairCode, directToken: hashToken ?? queryAuthToken ?? queryPassword };
}
const initialUrlAuth = needsSlash ? { pairCode: null, directToken: null } : extractUrlAuth();

const SIGNIN_KEY = 'opencode-rune.signin';
const SESSION_TOKEN_KEY = 'opencode-rune.session-token';
const WASM_MISMATCH_KEY = 'opencode-rune.wasm-mismatch-reload';
const PROXY_REAUTH_KEY = 'opencode-rune.proxy-reauth-at';
const PROXY_REAUTH_COOLDOWN_MS = 15000;
const PROXY_REAUTH_WINDOW_MS = 60000;
const PROXY_REAUTH_MAX_ATTEMPTS = 2;
const PROXY_REAUTH_STARTUP_MS = 30000;
const PROXY_REAUTH_SW_ACK_MS = 100;
const WARM_CRASH_KEY = 'opencode-rune.warm-pending';
const LEGACY_SW_CACHE_RE = /^rune-v2-[0-9a-f]{12}$/;
const REDEEM_TIMEOUT_MS = 10000;
const REDEEM_MAX_BYTES = 65536;
const VALID_PAIR_CODE = /^[A-Za-z0-9_-]+$/;
const THEME_COLORS = { light: '#fafafa', dark: '#080808' };
const THEME_KEYS = new Set([
  'opencode.global.dat:rune.settings',
  'opencode.global.dat:theme',
  'opencode.global.dat:settings.v3',
  'opencode-color-scheme',
]);

// Guarded storage access: never throws when browser storage is disabled (e.g. strict privacy /
// sandboxed iframes); falls back cleanly to in-memory startup.
function safeStorage(kind) {
  try { return window[kind] ?? null; } catch { return null; }
}
function safeGetItem(kind, key) {
  try { return safeStorage(kind)?.getItem(key) ?? null; } catch { return null; }
}
function safeSetItem(kind, key, value) {
  try { const s = safeStorage(kind); if (!s) return false; s.setItem(key, value); return true; } catch { return false; }
}
function safeRemoveItem(kind, key) {
  try { safeStorage(kind)?.removeItem(key); } catch {}
}
const readJson = (kind, key, fallback) => {
  try {
    const raw = safeGetItem(kind, key);
    return raw ? (JSON.parse(raw) ?? fallback) : fallback;
  } catch { return fallback; }
};
const writeJson = (kind, key, value) => {
  if (value && Object.keys(value).length) safeSetItem(kind, key, JSON.stringify(value));
  else safeRemoveItem(kind, key);
};

const parseUrl = (input, base) => { try { return base === undefined ? new URL(input) : new URL(input, base); } catch { return null; } };
const normalizeBase = at => (at ?? '').trim().replace(/\/+$/, '');
const normalizeServerBase = raw => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const parsed = parseUrl(trimmed);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
};
const serverKey = at => normalizeServerBase(at) ?? normalizeBase(at);
const isRootKey = key => { const u = parseUrl(key); return !!u && (u.pathname === '' || u.pathname === '/'); };
const loopback = host => ['localhost', '127.0.0.1', '[::1]'].includes(host);
const isBlockedHttp = base => location.protocol === 'https:' && /^http:\/\//i.test(base) && !loopback(parseUrl(base)?.hostname ?? '');
const authOf = pw => pw?.trim() ? `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`opencode:${pw.trim()}`)))}` : '';

// Single server target resolution shared by boot and Rust: reject malformed or conflicting
// explicit `?server=` values instead of silently falling back to the mount base.
function resolvePageServer() {
  if (isPlayground) return { kind: 'playground', url: null, explicit: false };
  const rawServers = params.getAll('server');
  if (rawServers.length > 0) {
    let resolved = null;
    for (const raw of rawServers) {
      const normalized = normalizeServerBase(raw);
      if (!normalized || (resolved !== null && resolved !== normalized)) {
        return { kind: 'invalid', url: null, explicit: true };
      }
      resolved = normalized;
    }
    return { kind: 'ok', url: resolved, explicit: true };
  }
  const mountBase = new URL('./', location.href).href.replace(/\/+$/, '');
  return { kind: 'ok', url: mountBase, explicit: false };
}

// ── Explicit Frame-0 & live `oc-2` theme state machine ───────────────────────────────────────
function normalizeScheme(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return s === 'light' || s === 'dark' || s === 'system' ? s : null;
}
function readStoredScheme() {
  for (const key of THEME_KEYS) {
    try {
      const raw = safeGetItem('localStorage', key);
      if (raw === null) continue;
      const direct = normalizeScheme(raw);
      if (direct) return direct;
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string') { const s = normalizeScheme(parsed); if (s) return s; continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const s = normalizeScheme(parsed.appearance) ?? normalizeScheme(parsed.colorScheme)
        ?? normalizeScheme(parsed.scheme) ?? normalizeScheme(parsed.mode)
        ?? normalizeScheme(parsed.appearance?.colorScheme) ?? normalizeScheme(parsed.appearance?.scheme);
      if (s) return s;
    } catch {}
  }
  return null;
}
function stepTheme(state, event) {
  const resolve = (mode, dark) => (mode === 'system' ? (dark ? 'dark' : 'light') : mode);
  if (event.type === 'init') {
    const mode = event.query ?? event.stored ?? 'system';
    return { state: { mode, effective: resolve(mode, event.systemDark), lastStored: event.stored }, writeAttr: true, writeMeta: true };
  }
  if (event.type === 'storage') {
    if (event.stored === state.lastStored) return { state, writeAttr: false, writeMeta: false };
    const mode = event.query ?? event.stored ?? 'system';
    const effective = resolve(mode, event.systemDark);
    const changed = mode !== state.mode || effective !== state.effective;
    return { state: { mode, effective, lastStored: event.stored }, writeAttr: changed, writeMeta: changed };
  }
  if (event.type === 'media') {
    if (state.mode !== 'system') return { state, writeAttr: false, writeMeta: false };
    return { state: { ...state, effective: event.systemDark ? 'dark' : 'light' }, writeAttr: true, writeMeta: true };
  }
  if (event.type === 'attr') {
    const explicit = event.value === 'light' || event.value === 'dark' ? event.value : null;
    if (explicit) {
      return { state: { ...state, mode: explicit, effective: explicit }, writeAttr: false, writeMeta: true };
    }
    return { state: { ...state, mode: 'system', effective: event.systemDark ? 'dark' : 'light' }, writeAttr: true, writeMeta: true };
  }
  return { state, writeAttr: false, writeMeta: false };
}
function applyInitialAppearance() {
  const root = document.documentElement;
  const qTheme = params.get('theme');
  const queryTheme = qTheme === 'light' || qTheme === 'dark' ? qTheme : null;
  const sidebarClosed = params.get('sidebar-closed');
  const forcedClosed = sidebarClosed !== null && sidebarClosed !== '0' && sidebarClosed !== 'false';
  const queryLayout = params.get('tab-layout');
  let sidebarOpen = false;
  let sidebarWidth = null;
  let mobileTitlebar = 'top';
  let storedScheme = null;

  if (isPlayground) {
    sidebarOpen = !forcedClosed && (queryLayout === 'vertical' || queryLayout === 'inbox');
  } else {
    const runeSettings = readJson('localStorage', 'opencode.global.dat:rune.settings', null);
    const settingsV3 = readJson('localStorage', 'opencode.global.dat:settings.v3', null);
    const layout = readJson('localStorage', 'opencode.global.dat:layout', null);
    storedScheme = readStoredScheme();
    const navObj = settingsV3?.navigation ?? runeSettings?.newNavigation;
    const tabLayout = queryLayout ?? settingsV3?.appearance?.tabLayout ?? runeSettings?.tabLayout;
    const hasSidebar = navObj?.enabled === true
      ? !(navObj?.mode === 'tabs' && navObj?.tabPosition === 'top')
      : (tabLayout === 'vertical' || tabLayout === 'inbox');
    const storedOpen = typeof layout?.sidebar?.opened === 'boolean' ? layout.sidebar.opened
      : typeof settingsV3?.appearance?.sidebarOpen === 'boolean' ? settingsV3.appearance.sidebarOpen
      : typeof runeSettings?.sidebar_open === 'boolean' ? runeSettings.sidebar_open : true;
    sidebarOpen = hasSidebar && !forcedClosed && storedOpen;
    if (typeof layout?.tabsSidebarWidth === 'number' && Number.isFinite(layout.tabsSidebarWidth) && layout.tabsSidebarWidth >= 136 && layout.tabsSidebarWidth <= 640) {
      sidebarWidth = Math.round(layout.tabsSidebarWidth);
    }
    if ((settingsV3?.general?.mobileTitlebarPosition ?? runeSettings?.mobileTitlebarPosition) === 'bottom') {
      mobileTitlebar = 'bottom';
    }
  }

  let themeState = { mode: 'system', effective: 'light', lastStored: null };
  const darkMedia = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
  const dispatchTheme = event => {
    const { state, writeAttr, writeMeta } = stepTheme(themeState, event);
    themeState = state;
    if (writeAttr && root.dataset.scheme !== state.effective) root.dataset.scheme = state.effective;
    if (writeMeta) {
      const color = THEME_COLORS[state.effective] ?? THEME_COLORS.light;
      for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
        let c = color;
        if (state.mode === 'system') {
          const m = meta.getAttribute('media') ?? '';
          if (m.includes('dark')) c = THEME_COLORS.dark;
          else if (m.includes('light')) c = THEME_COLORS.light;
        }
        if (meta.getAttribute('content') !== c) meta.setAttribute('content', c);
      }
    }
  };
  dispatchTheme({ type: 'init', query: queryTheme, stored: storedScheme, systemDark: !!darkMedia?.matches });
  darkMedia?.addEventListener?.('change', () => dispatchTheme({ type: 'media', systemDark: darkMedia.matches }));
  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => dispatchTheme({ type: 'attr', value: root.dataset.scheme ?? '', systemDark: !!darkMedia?.matches }))
      .observe(root, { attributes: true, attributeFilter: ['data-scheme'] });
  }
  const ls = isPlayground ? null : safeStorage('localStorage');
  if (ls) {
    const onThemeStorage = () => dispatchTheme({ type: 'storage', query: queryTheme, stored: readStoredScheme(), systemDark: !!darkMedia?.matches });
    window.addEventListener('storage', ev => { if (ev.key === null || THEME_KEYS.has(ev.key)) onThemeStorage(); });
    try {
      const proto = Storage.prototype;
      for (const fn of ['setItem', 'removeItem', 'clear']) {
        const orig = proto[fn];
        if (typeof orig !== 'function') continue;
        proto[fn] = function () {
          const r = orig.apply(this, arguments);
          if (this === ls && (fn === 'clear' || (typeof arguments[0] === 'string' && THEME_KEYS.has(arguments[0])))) {
            try { onThemeStorage(); } catch {}
          }
          return r;
        };
      }
    } catch {}
  }
  root.dataset.sidebar = sidebarOpen ? 'open' : 'closed';
  if (sidebarOpen && sidebarWidth !== null) root.style.setProperty('--sk-side-w', `${sidebarWidth}px`);
  root.dataset.mobileTitlebar = mobileTitlebar;
  // iOS Home Screen apps can report navigator.standalone === true while display-mode is false.
  if (typeof navigator !== 'undefined' && navigator.standalone === true) root.dataset.standalone = 'true';
  // Use `resizes-content` on Android to avoid Chromium/Brave's `visualViewport.height`
  // bottom-toolbar gap while keeping iOS Safari 27.3+ and desktop on `resizes-visual`.
  if (typeof document !== 'undefined' && typeof navigator !== 'undefined'
    && (navigator.userAgentData?.platform === 'Android' || /\bAndroid\b/i.test(navigator.userAgent ?? ''))) {
    const viewport = document.querySelector('meta[name="viewport"]');
    if (viewport) {
      const raw = viewport.getAttribute('content');
      const content = raw ?? '';
      const trimmed = content.trim().replace(/[,\s]+$/, '');
      const next = /\binteractive-widget\s*=/i.test(content)
        ? content.replace(/\binteractive-widget\s*=\s*resizes-visual\b/i, 'interactive-widget=resizes-content')
        : (trimmed ? `${trimmed},interactive-widget=resizes-content` : 'interactive-widget=resizes-content');
      if (next !== raw) viewport.setAttribute('content', next);
    }
  }
}
if (!needsSlash) applyInitialAppearance();

// ── Explicit `#status` + `#shell-skeleton` state machine ─────────────────────────────────────
let statusState = { kind: 'idle' };
function setStatus(next) {
  statusState = next;
  if (next.kind === 'done') { skeletonEl?.remove(); statusEl?.remove(); return; }
  if (skeletonEl) skeletonEl.hidden = next.kind !== 'loading';
  if (!statusEl) return;
  statusEl.dataset.kind = next.kind;
  if (next.kind === 'idle') { statusEl.textContent = ''; return; }
  if (next.kind === 'loading') { statusEl.textContent = localeState.kind === 'loading' ? '' : say('rune.web.loading'); return; }
  statusEl.textContent = next.key ? (localeState.kind === 'loading' ? '' : say(next.key)) : (next.text ?? '');
}

// ── Explicit locale catalog state machine (`idle | loading | fallback | loaded`) ─────────────
function detectLocale() {
  const tags = PAGE.locales ?? [];
  const known = id => typeof id === 'string' && (id === 'en' || tags.some(([k]) => k === id));
  const arg = params.get('language');
  if (known(arg)) return arg;
  if (!isPlayground) {
    const saved = readJson('localStorage', 'opencode.global.dat:language', null)?.locale;
    if (known(saved)) return saved;
  }
  for (const wanted of navigator.languages ?? [navigator.language]) {
    const w = String(wanted ?? '').toLowerCase();
    const exact = tags.find(([, tag]) => tag.toLowerCase() === w);
    if (exact) return exact[0];
    if (w.startsWith('zh')) return /hant|-tw|-hk|-mo/.test(w) ? 'zht' : 'zh';
    const base = tags.find(([id, tag]) => tag.toLowerCase() === w.split('-')[0] || id === w.split('-')[0]);
    if (base) return base[0];
  }
  return 'en';
}
let localeState = { kind: 'idle', id: needsSlash ? 'en' : detectLocale(), promise: Promise.resolve() };
function stepLocale(state, event) {
  if (event.type === 'start' && state.kind === 'idle') {
    if (needsSlash || state.id === 'en') {
      return { state: { kind: 'loaded', id: state.id, promise: Promise.resolve() }, effects: needsSlash ? [] : ['meta', 'refresh'] };
    }
    return { state: { kind: 'loading', id: state.id, promise: event.promise, resolve: event.resolve }, effects: ['meta', 'fetch'] };
  }
  if (event.type === 'ok' && state.kind === 'loading') {
    return { state: { kind: 'loaded', id: state.id, promise: state.promise }, effects: [{ type: 'install', raw: event.raw, parsed: event.parsed }, 'refresh', { type: 'resolve', fn: state.resolve }] };
  }
  if (event.type === 'fail' && state.kind === 'loading') {
    return { state: { kind: 'fallback', id: state.id, promise: state.promise }, effects: ['refresh', { type: 'resolve', fn: state.resolve }] };
  }
  return { state, effects: [] };
}
function dispatchLocale(event) {
  const { state, effects } = stepLocale(localeState, event);
  localeState = state;
  for (const fx of effects) {
    if (fx === 'meta') {
      const meta = (PAGE.locales ?? []).find(([k]) => k === state.id);
      document.documentElement.lang = meta?.[1] ?? state.id;
      document.documentElement.dir = meta?.[2] ? 'rtl' : 'ltr';
    } else if (fx === 'refresh') {
      if (statusState.kind === 'loading' || (statusState.kind === 'error' && statusState.key)) setStatus(statusState);
    } else if (fx === 'fetch') {
      const localeUrl = PAGE.build ? `i18n/${state.id}.json?b=${encodeURIComponent(PAGE.build)}` : `i18n/${state.id}.json`;
      fetch(localeUrl, { credentials: 'same-origin', redirect: 'manual' })
        .then(async r => {
          if (r.type === 'opaqueredirect' || !r.ok) { dispatchLocale({ type: 'fail' }); return; }
          const raw = await r.text();
          dispatchLocale({ type: 'ok', raw, parsed: JSON.parse(raw) });
        })
        .catch(() => dispatchLocale({ type: 'fail' }));
    } else if (fx.type === 'install') {
      window.opencodeInitialLocale = [state.id, fx.raw];
      const bootMessages = Array.isArray(fx.parsed) ? fx.parsed[1] : fx.parsed;
      messages = bootMessages && typeof bootMessages === 'object' && !Array.isArray(bootMessages) ? bootMessages : {};
    } else if (fx.type === 'resolve') {
      fx.fn?.();
    }
  }
}
let resolveLocale = null;
dispatchLocale({ type: 'start', promise: new Promise(r => { resolveLocale = r; }), resolve: resolveLocale });
if (!needsSlash) setStatus(hasWasm ? { kind: 'loading' } : { kind: 'error', key: 'rune.web.needsWasm' });

// ── Explicit token storage & candidate/verified state machine (same-origin credentials pass) ─
const folder = location.pathname.replace(/[^/]*$/, '') || '/';
function clearLegacyCookies() {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  for (const name of ['opencode-rune-signin', 'opencode-rune-server']) {
    for (const path of new Set([folder, '/'])) {
      try { document.cookie = `${name}=; Path=${path}; Max-Age=0; SameSite=Strict${secure}`; } catch {}
    }
  }
}
function localKeys(at) {
  const key = serverKey(at);
  const keys = new Set([key, (at ?? '').trim(), normalizeBase(at)].filter(Boolean));
  if (key && isRootKey(key)) {
    const origin = parseUrl(at)?.origin;
    if (origin) { keys.add(origin); keys.add(`${origin}/`); }
  }
  return [...keys];
}
function readStoredToken(at) {
  const key = serverKey(at);
  if (!key) return null;
  const sess = readJson('sessionStorage', SESSION_TOKEN_KEY, {})[key];
  if (typeof sess === 'string' && sess.trim()) return sess.trim();
  const page = readJson('localStorage', SIGNIN_KEY, {});
  for (const k of localKeys(at)) {
    if (typeof page[k] === 'string' && page[k].trim()) return page[k].trim();
  }
  return null;
}
function saveStoredToken(at, token) {
  const key = serverKey(at);
  const val = typeof token === 'string' ? token.trim() : '';
  if (!key || !val) return;
  const sess = readJson('sessionStorage', SESSION_TOKEN_KEY, {});
  sess[key] = val;
  writeJson('sessionStorage', SESSION_TOKEN_KEY, sess);
  const page = readJson('localStorage', SIGNIN_KEY, {});
  for (const k of localKeys(at)) { if (k !== key) delete page[k]; }
  page[key] = val;
  writeJson('localStorage', SIGNIN_KEY, page);
}
function revokeMatchingToken(at, expectedAuth) {
  const key = serverKey(at);
  if (key && expectedAuth) {
    const sess = readJson('sessionStorage', SESSION_TOKEN_KEY, {});
    if (typeof sess[key] === 'string' && authOf(sess[key]) === expectedAuth) {
      delete sess[key];
      writeJson('sessionStorage', SESSION_TOKEN_KEY, sess);
    }
    const page = readJson('localStorage', SIGNIN_KEY, {});
    let changed = false;
    for (const k of localKeys(at)) {
      if (typeof page[k] === 'string' && authOf(page[k]) === expectedAuth) { delete page[k]; changed = true; }
    }
    if (changed) writeJson('localStorage', SIGNIN_KEY, page);
  }
  clearLegacyCookies();
}
function forgetStoredToken(at) {
  const key = serverKey(at);
  if (key) {
    const sess = readJson('sessionStorage', SESSION_TOKEN_KEY, {});
    if (key in sess) { delete sess[key]; writeJson('sessionStorage', SESSION_TOKEN_KEY, sess); }
    const page = readJson('localStorage', SIGNIN_KEY, {});
    let changed = false;
    for (const k of localKeys(at)) { if (k in page) { delete page[k]; changed = true; } }
    if (changed) writeJson('localStorage', SIGNIN_KEY, page);
  }
  clearLegacyCookies();
}

// Explicit page credential state machine (`none | candidate | verified`):
// Unverified URL/pair candidates stay in memory until the matching server confirms success,
// preserving any existing verified saved sign-in on rejection or transport failure.
function stepAuth(state, event) {
  switch (event.type) {
    case 'init': {
      const server = serverKey(event.server);
      const token = typeof event.token === 'string' ? event.token.trim() : '';
      if (!server || !token) return { state: { kind: 'none', server }, effects: [] };
      const authHeader = authOf(token);
      if (event.verified) {
        return { state: { kind: 'verified', server, token, authHeader }, effects: [] };
      }
      return { state: { kind: 'candidate', server, token, authHeader }, effects: [] };
    }
    case 'confirmed': {
      const server = serverKey(event.server);
      const authHeader = typeof event.authHeader === 'string' ? event.authHeader : '';
      if (state.kind === 'candidate' && state.server === server && state.authHeader === authHeader) {
        return {
          state: { kind: 'verified', server, token: state.token, authHeader },
          effects: [{ type: 'persist', server, token: state.token }],
        };
      }
      return { state, effects: [] };
    }
    case 'setVerified': {
      const server = serverKey(event.server);
      const token = typeof event.token === 'string' ? event.token.trim() : '';
      if (!server || !token) return { state, effects: [] };
      const effects = [{ type: 'persist', server, token }];
      if (server === state.server) {
        return { state: { kind: 'verified', server, token, authHeader: authOf(token) }, effects };
      }
      return { state, effects };
    }
    case 'rejected': {
      const server = serverKey(event.server);
      const authHeader = typeof event.authHeader === 'string' ? event.authHeader : '';
      if (!server || server !== state.server) return { state, effects: [] };
      if (state.kind === 'candidate' && state.authHeader === authHeader) {
        // Candidate was never written to storage: drop it and preserve any existing verified token.
        return { state: { kind: 'none', server }, effects: [{ type: 'clearFirstReads' }, { type: 'clearLegacyCookies' }] };
      }
      if (state.kind === 'verified' && state.authHeader === authHeader) {
        return {
          state: { kind: 'none', server },
          effects: [{ type: 'clearFirstReads' }, { type: 'revokeMatching', server, authHeader }],
        };
      }
      return { state, effects: [] };
    }
    case 'signOut':
      return {
        state: { kind: 'none', server: state.server },
        effects: [{ type: 'clearFirstReads' }, { type: 'forgetAll', server: state.server }],
      };
    default:
      return { state, effects: [] };
  }
}

async function redeemPairingCode(base, code) {
  const cleanBase = normalizeBase(base);
  const cleanCode = (code ?? '').trim();
  if (!cleanBase || !VALID_PAIR_CODE.test(cleanCode)) return { kind: 'notServer' };
  if (isBlockedHttp(cleanBase)) return { kind: 'insecure' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REDEEM_TIMEOUT_MS);
  try {
    const url = `${cleanBase}/auth/connect/${encodeURIComponent(cleanCode)}`;
    const r = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
      signal: ctrl.signal,
    });
    if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) return { kind: 'notServer' };
    if (r.status === 401 || r.status === 410) return { kind: 'expired' };
    if (r.status === 403) return { kind: 'forbidden' };
    if (r.status === 408 || r.status === 429 || (r.status >= 500 && r.status < 600)) return { kind: 'retryable' };
    if (!r.ok) return { kind: 'notServer' };
    const ct = r.headers.get('content-type') ?? '';
    if (ct && !/\bjson\b/i.test(ct)) return { kind: 'notServer' };
    const done = await readBoundedBody(r, url, REDEEM_MAX_BYTES);
    if (done.exceeded) return { kind: 'notServer' };
    let parsed = null;
    try { parsed = JSON.parse(new TextDecoder().decode(done.body)); } catch {}
    const token = (typeof parsed?.token === 'string' ? parsed.token : typeof parsed?.data?.token === 'string' ? parsed.data.token : '').trim();
    return token ? { kind: 'ok', token } : { kind: 'notServer' };
  } catch {
    return { kind: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

// ── Same-origin reverse-proxy re-auth reload (bounded time-only cooldown + sliding window) ───
let reauthTriggered = false;
let startupReauthDisarmed = false;
let pageServerKey = '';
const OPENCODE_WWW_AUTHENTICATE = 'basic realm="secure area"';
const MAX_AUTH_BODY_BYTES = 16384;
function isSameOriginPageServer(base) {
  const key = serverKey(base);
  if (!key || !pageServerKey || key !== pageServerKey) return false;
  const parsed = parseUrl(key);
  return !!parsed && parsed.origin === location.origin;
}
function isJsonContentType(ct) {
  const media = ct.split(';')[0].trim();
  return media === 'application/json' || media.endsWith('+json');
}
async function readSmallAuthText(r) {
  const cl = Number(r.headers.get('content-length'));
  if (Number.isFinite(cl) && cl > MAX_AUTH_BODY_BYTES) {
    r.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!r.body || typeof r.body.getReader !== 'function') {
    try {
      const text = await r.text();
      return text.length <= MAX_AUTH_BODY_BYTES ? text : null;
    } catch {
      return null;
    }
  }
  const reader = r.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const len = value ? value.byteLength : 0;
      if (total + len > MAX_AUTH_BODY_BYTES) {
        reader.cancel().catch(() => {});
        return null;
      }
      if (len > 0) {
        chunks.push(value);
        total += len;
      }
    }
  } catch {
    reader.cancel().catch(() => {});
    return null;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(out);
}
async function isProxyAuthChallenge(r, isJson) {
  const wwwAuth = (r.headers.get('www-authenticate') ?? '').trim().toLowerCase();
  if (!isJson || (wwwAuth && wwwAuth !== OPENCODE_WWW_AUTHENTICATE)) {
    r.body?.cancel?.().catch(() => {});
    return true;
  }
  const text = await readSmallAuthText(r);
  if (text === null) return true;
  try {
    const parsed = JSON.parse(text);
    const expected = r.status === 401 ? 'UnauthorizedError' : 'ForbiddenError';
    return parsed?._tag !== expected;
  } catch {
    return true;
  }
}
function reloadBypassingSwNav() {
  const controller = navigator.serviceWorker?.controller;
  if (!controller) {
    location.reload();
    return;
  }
  let reloaded = false;
  const go = () => {
    if (reloaded) return;
    reloaded = true;
    location.reload();
  };
  try {
    const channel = new MessageChannel();
    channel.port1.onmessage = go;
    controller.postMessage({ type: 'BYPASS_NEXT_NAV' }, [channel.port2]);
    setTimeout(go, PROXY_REAUTH_SW_ACK_MS);
  } catch {
    try { controller.postMessage({ type: 'BYPASS_NEXT_NAV' }); } catch {}
    go();
  }
}
function triggerSameOriginReauth(base) {
  if (isPlayground || reauthTriggered || startupReauthDisarmed || !navigator.onLine || !isSameOriginPageServer(base)) return false;
  const elapsed = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
  if (elapsed > PROXY_REAUTH_STARTUP_MS) return false;
  const now = Date.now();
  const raw = readJson('sessionStorage', PROXY_REAUTH_KEY, null);
  const stored = Array.isArray(raw) ? raw : (typeof raw === 'number' ? [raw] : []);
  // Pure wall-clock expiration (never cleared by partial-route 200 OK or auth confirmation):
  // retain timestamps within the sliding window (and briefly keep small backward clock jumps).
  const recent = stored.filter(
    t => typeof t === 'number' && Number.isFinite(t) && t > 0 && now - t < PROXY_REAUTH_WINDOW_MS && t - now <= PROXY_REAUTH_WINDOW_MS,
  );
  const last = recent.length > 0 ? Math.max(...recent) : 0;
  if (last > 0 && now - last < PROXY_REAUTH_COOLDOWN_MS) return false;
  if (recent.length >= PROXY_REAUTH_MAX_ATTEMPTS) return false;
  recent.push(now);
  // Fail closed when sessionStorage cannot persist the cooldown window so we never reload-loop.
  if (!safeSetItem('sessionStorage', PROXY_REAUTH_KEY, JSON.stringify(recent))) return false;
  reauthTriggered = true;
  clearFirstReads();
  stopWarming();
  reloadBypassingSwNav();
  return true;
}

// ── Tier-0 prefetches (`window.opencodeStarted`) ─────────────────────────────────────────────
let firstReadControllers = [];
function clearFirstReads() {
  for (const c of firstReadControllers) c.abort();
  firstReadControllers = [];
  delete window.opencodeStarted;
}
function startFirstReads(base, token) {
  const key = serverKey(base);
  if (!key || isBlockedHttp(key)) return;
  clearFirstReads();
  const auth = authOf(token);
  const paths = ['/api/project', '/api/session?parentID=null&archived=false&order=desc&limit=500', '/api/session/active'];
  const rawSid = (params.get('session')?.trim() ?? '').replace(/^@session:/, '');
  const sessionPath = /^ses_[A-Za-z0-9_-]+$/.test(rawSid) ? `/api/session/${encodeURIComponent(rawSid)}/message?limit=12&order=desc` : null;
  if (sessionPath) paths.push(sessionPath);
  const map = new Map();
  for (const path of paths) {
    const url = key + path;
    const headers = auth ? { Authorization: auth } : {};
    if (path === sessionPath) headers['X-OpenCode-Capabilities'] = 'experimental-media-uri';
    const controller = new AbortController();
    firstReadControllers.push(controller);
    const entry = { auth, controller, promise: null, done: undefined };
    entry.promise = fetch(url, { headers, credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: controller.signal }).then(async r => {
      const isRedirect = r.type === 'opaqueredirect' || r.redirected || (r.status >= 300 && r.status < 400);
      const ct = (r.headers.get('content-type') ?? '').toLowerCase();
      const media = ct.split(';')[0].trim();
      const isHtml = media === 'text/html' || media === 'application/xhtml+xml';
      const isHtmlWall = isHtml && (r.ok || r.status === 401 || r.status === 403);
      const isJson = isJsonContentType(ct);
      if ((isRedirect || isHtmlWall || r.status === 401 || r.status === 403) && window.opencodeStarted === map) {
        map.delete(url);
        let shouldReauth = isRedirect || isHtmlWall;
        if (shouldReauth) {
          r.body?.cancel?.().catch(() => {});
        } else {
          shouldReauth = await isProxyAuthChallenge(r, isJson);
        }
        if (shouldReauth) {
          triggerSameOriginReauth(key);
        }
        throw new Error(isRedirect ? `redirected: ${r.status || 302}` : isHtmlWall ? `html login wall: ${r.status}` : `http status: ${r.status}`);
      }
      entry.done = await readBoundedBody(r, url);
      return entry.done;
    });
    entry.promise.catch(() => { if (window.opencodeStarted === map) map.delete(url); });
    map.set(url, entry);
  }
  window.opencodeStarted = map;
}

// ── Streaming Wasm + desktop worker warming ──────────────────────────────────────────────────
const buildSuffix = PAGE.build ? `?v=${encodeURIComponent(PAGE.build)}` : '';
const wasmUrl = `app_bg.wasm${buildSuffix}`;
const appUrl = new URL(`app.js${buildSuffix}`, import.meta.url).href;
const warmPrefix = typeof PAGE.build === 'string' && PAGE.build ? `${WARM_CRASH_KEY}:${PAGE.build}:` : null;
let warmState = { kind: 'idle' };
let warmSentinelKey = null;
function hasWarmSentinel(prefix) {
  try {
    const s = safeStorage('localStorage');
    if (!s) return false;
    for (let i = 0; i < s.length; i++) if (s.key(i)?.startsWith(prefix)) return true;
  } catch {}
  return false;
}
function clearWarmSentinel() {
  if (!warmSentinelKey) return;
  const key = warmSentinelKey;
  warmSentinelKey = null;
  window.removeEventListener('pagehide', clearWarmSentinel);
  safeRemoveItem('localStorage', key);
}
function stopWarming() {
  if (warmState.kind === 'active') {
    for (const t of warmState.timers) clearInterval(t);
    for (const w of warmState.workers) { w.onmessage = null; w.onerror = null; w.terminate(); }
  }
  warmState = { kind: 'stopped' };
  clearWarmSentinel();
}
function startWarming(compiledPromise) {
  const cores = navigator.hardwareConcurrency ?? 2;
  const uad = navigator.userAgentData;
  const headless = !!navigator.webdriver
    || /HeadlessChrome/i.test(navigator.userAgent ?? '')
    || (Array.isArray(uad?.brands) && uad.brands.some(b => /HeadlessChrome/i.test(b?.brand ?? '')));
  const enabled = !needsSlash && hasWasm && !!uad && !uad.mobile && !headless && params.get('warm') !== '0'
    && !(navigator.deviceMemory < 4) && cores >= 4
    && (!warmPrefix || !hasWarmSentinel(warmPrefix));
  if (!enabled) return;
  const count = Math.min(3, Math.max(1, (cores >> 1) - 1));
  const warmerUrl = new URL(`warm.js${buildSuffix}`, import.meta.url);
  const spawn = () => { try { return new Worker(warmerUrl, { name: 'warm' }); } catch { return null; } };
  const lanes = Array.from({ length: count }, spawn).filter(Boolean);
  if (!lanes.length) return;
  warmState = { kind: 'active', workers: new Set(lanes), timers: new Set() };
  compiledPromise.then(compiled => {
    if (warmState.kind !== 'active') return;
    if (!(compiled instanceof WebAssembly.Module) || !WebAssembly.Module.customSections(compiled, 'rune.warm').length) {
      stopWarming();
      return;
    }
    if (warmPrefix) {
      if (hasWarmSentinel(warmPrefix)) { stopWarming(); return; }
      const key = warmPrefix + (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
      if (safeSetItem('localStorage', key, '1')) {
        warmSentinelKey = key;
        window.addEventListener('pagehide', clearWarmSentinel, { once: true });
      }
    }
    const state = warmState;
    const run = (worker, lane, after = -1) => {
      if (warmState !== state) { worker.terminate(); return; }
      let at = after;
      let heard = performance.now();
      const finish = () => {
        clearInterval(watch); state.timers.delete(watch);
        worker.onmessage = null; worker.onerror = null; worker.terminate(); state.workers.delete(worker);
        if (warmState === state && state.workers.size === 0) { warmState = { kind: 'stopped' }; clearWarmSentinel(); }
      };
      const watch = setInterval(() => {
        if (warmState !== state) { clearInterval(watch); return; }
        if (performance.now() - heard < 1000) return;
        finish();
        const next = spawn();
        if (next && warmState === state) { state.workers.add(next); run(next, lane, at + 32); }
        else if (next) next.terminate();
      }, 250);
      state.timers.add(watch);
      worker.onmessage = ({ data }) => {
        if (warmState !== state) { finish(); return; }
        heard = performance.now();
        if (data >= 0) { at = data; return; }
        finish();
      };
      worker.onerror = () => finish();
      worker.postMessage({ module: compiled, lane, count: lanes.length, after });
    };
    lanes.forEach((w, lane) => run(w, lane));
  }, () => stopWarming());
}

// ── Quiet SW registration & one-shot JS/Wasm mismatch recovery ───────────────────────────────
const SW_CHECK_SPACING_MS = 60_000;
const SW_CHECK_INTERVAL_MS = 10 * 60_000;
const SW_APPLY_TIMEOUT_MS = 10_000;
const SW_ACTIVATE_TIMEOUT_MS = 3_000;

function isWasmMismatch(err, phase = 'start') {
  if (typeof WebAssembly === 'object' && typeof WebAssembly.LinkError === 'function' && err instanceof WebAssembly.LinkError) return true;
  const name = err && typeof err === 'object' ? String(err.name ?? '') : '';
  if (name === 'LinkError' || name === 'BuildMismatchError') return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (
    /import function .* must be callable|function import requires a callable|import object field .* is not a function|WebAssembly\.instantiate(?:Streaming)?\(\): Import #|incompatible import type|does not provide an export named|failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|expected a javascript(?:-or-wasm)? module script/i.test(msg)
  ) {
    return true;
  }
  if (phase === 'module' && name === 'SyntaxError' && !/\bJSON\b/i.test(msg)) return true;
  if ((phase === 'module' || phase === 'wasm') && (err instanceof TypeError || name === 'TypeError') && /\bis not a function\b/i.test(msg)) {
    return true;
  }
  return false;
}

function queryWorkerBuild(worker, timeoutMs = 1_000) {
  if (!worker || worker.state === 'redundant') return Promise.resolve(null);
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    try {
      const channel = new MessageChannel();
      channel.port1.onmessage = ev => done(typeof ev.data?.build === 'string' && ev.data.build ? ev.data.build : null);
      worker.postMessage({ type: 'GET_BUILD' }, [channel.port2]);
    } catch {
      done(null);
    }
  });
}

async function isReplacementWorker(worker) {
  if (!worker || worker.state === 'redundant') return false;
  if (bootController && worker !== bootController) return true;
  if (worker.state === 'activating') return true;
  if (PAGE.build) {
    const build = await queryWorkerBuild(worker);
    if (build && build !== PAGE.build) return true;
  }
  return false;
}

async function isConfirmedBrokenWorker(worker) {
  if (!worker || worker.state === 'redundant' || worker.state === 'activating') return false;
  if (bootController && worker !== bootController) return false;
  if (PAGE.build) {
    const build = await queryWorkerBuild(worker);
    if (worker.state === 'redundant' || worker.state === 'activating') return false;
    if (build && build !== PAGE.build) return false;
    if (build === PAGE.build) return true;
  }
  return worker.state !== 'redundant' && worker.state !== 'activating' && !!bootController && worker === bootController;
}

function waitForWorkerState(worker, targetStates, timeoutMs) {
  if (!worker) return Promise.resolve('missing');
  if (targetStates.includes(worker.state)) return Promise.resolve('reached');
  if (worker.state === 'redundant') return Promise.resolve('redundant');
  return new Promise(resolve => {
    let settled = false;
    const done = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeEventListener('statechange', onState);
      resolve(outcome);
    };
    const onState = () => {
      if (targetStates.includes(worker.state)) done('reached');
      else if (worker.state === 'redundant') done('redundant');
    };
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    worker.addEventListener('statechange', onState);
    onState();
  });
}

function waitForActivation(worker, timeoutMs) {
  const sw = navigator.serviceWorker;
  if (!sw || !worker) return Promise.resolve('missing');
  const ready = () => worker.state === 'activated' && sw.controller === worker;
  if (ready()) return Promise.resolve('activated');
  if (worker.state === 'redundant') return Promise.resolve('redundant');
  return new Promise(resolve => {
    let settled = false;
    const done = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeEventListener('statechange', check);
      sw.removeEventListener('controllerchange', check);
      resolve(outcome);
    };
    const check = () => {
      if (ready()) done('activated');
      else if (worker.state === 'redundant') done('redundant');
    };
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    worker.addEventListener('statechange', check);
    sw.addEventListener('controllerchange', check);
    check();
  });
}

async function activateReplacementForRecovery(worker, cleanupBrokenCache) {
  const sw = navigator.serviceWorker;
  if (!sw || !worker) return false;
  await cleanupBrokenCache();
  if (worker.state === 'installed') {
    const activation = waitForActivation(worker, SW_APPLY_TIMEOUT_MS);
    try { worker.postMessage({ type: 'SKIP_WAITING' }); } catch { return false; }
    const outcome = await activation;
    if (outcome === 'activated') {
      location.reload();
      return true;
    }
  } else {
    const outcome = await waitForActivation(worker, SW_APPLY_TIMEOUT_MS);
    if (outcome === 'activated') {
      location.reload();
      return true;
    }
  }
  // Honor activation outcome: only reload if a replacement worker is confirmed both activated
  // and controlling; if it is still activating on a slow device, wait for it instead of reloading early.
  const current = sw.controller ?? null;
  if (current && (await isReplacementWorker(current))) {
    if (current.state === 'activated') {
      location.reload();
      return true;
    }
    if (current.state === 'activating') {
      const waited = await waitForActivation(current, SW_APPLY_TIMEOUT_MS);
      if (waited === 'activated') {
        location.reload();
        return true;
      }
    }
  }
  return false;
}

async function recoverWasmMismatch(err, phase, onFatalError) {
  const sw = navigator.serviceWorker;
  if (isPlayground || !navigator.onLine || !isWasmMismatch(err, phase) || !sw) return false;
  const reg = await sw.getRegistration('./').catch(() => null);
  if (!reg && !sw.controller) return false;
  if (safeGetItem('sessionStorage', WASM_MISMATCH_KEY) === '1') return false;
  if (!safeSetItem('sessionStorage', WASM_MISMATCH_KEY, '1')) return false;
  const scope = new URL('./', location.href);
  const scopePart = encodeURIComponent(scope.pathname);
  const prefix = `rune-v2:${scopePart}:`;
  const stagePrefix = `rune-v2-stage:${scopePart}:`;
  const workboxLegacy = `workbox-precache-v2-${scope.href}`;
  const isLegacy = name =>
    LEGACY_SW_CACHE_RE.test(name) || name === workboxLegacy || name.startsWith(`${workboxLegacy}-`);
  const brokenCaches = new Set(PAGE.build ? [`${prefix}${PAGE.build}`, `${stagePrefix}${PAGE.build}`] : []);
  const cleanupBrokenCache = async () => {
    for (const name of await caches.keys()) {
      if (brokenCaches.has(name) || isLegacy(name)) await caches.delete(name).catch(() => {});
    }
  };
  const observePendingInstall = pending => {
    setStatus({ kind: 'loading' });
    const finishPending = () => {
      if (pending.state === 'installed' || pending.state === 'activated') {
        pending.removeEventListener('statechange', finishPending);
        activateReplacementForRecovery(pending, cleanupBrokenCache).then(reloaded => {
          if (!reloaded) {
            safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
            onFatalError?.(err);
          }
        });
      } else if (pending.state === 'redundant') {
        pending.removeEventListener('statechange', finishPending);
        safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
        onFatalError?.(err);
      }
    };
    pending.addEventListener('statechange', finishPending);
    finishPending();
  };
  try {
    // Check first whether another tab has already started activating or switched to a replacement
    // worker while this tab was loading the old build.
    const existingReplacement =
      sw.controller && (await isReplacementWorker(sw.controller))
        ? sw.controller
        : reg?.active && (await isReplacementWorker(reg.active))
          ? reg.active
          : null;
    if (existingReplacement) {
      const reloaded = await activateReplacementForRecovery(existingReplacement, cleanupBrokenCache);
      if (reloaded) return true;
      safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
      return false;
    }

    await reg?.update().catch(() => {});
    const installing = reg?.installing ?? null;
    if (installing) {
      const outcome = await waitForWorkerState(installing, ['installed', 'activated'], SW_APPLY_TIMEOUT_MS);
      if (outcome === 'timeout' && (installing.state === 'installing' || installing.state === 'activating')) {
        // Slow Wasm download in progress: preserve registration and staged cache, and observe
        // the pending worker to completion instead of destroying the repair build.
        observePendingInstall(installing);
        return true;
      }
    }
    const waiting = reg?.waiting ?? null;
    if (waiting) {
      const reloaded = await activateReplacementForRecovery(waiting, cleanupBrokenCache);
      if (reloaded) return true;
      safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
      return false;
    }
    const postUpdateReplacement =
      sw.controller && (await isReplacementWorker(sw.controller))
        ? sw.controller
        : reg?.active && (await isReplacementWorker(reg.active))
          ? reg.active
          : null;
    if (postUpdateReplacement) {
      const reloaded = await activateReplacementForRecovery(postUpdateReplacement, cleanupBrokenCache);
      if (reloaded) return true;
      safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
      return false;
    }
    if (reg?.installing) {
      observePendingInstall(reg.installing);
      return true;
    }
    const reconcileReplacement = async regCandidate => {
      if (regCandidate?.waiting) {
        const reloaded = await activateReplacementForRecovery(regCandidate.waiting, async () => {});
        if (reloaded) return true;
        safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
        return false;
      }
      if (regCandidate?.installing) {
        observePendingInstall(regCandidate.installing);
        return true;
      }
      const replacement =
        sw.controller && (await isReplacementWorker(sw.controller))
          ? sw.controller
          : regCandidate?.active && (await isReplacementWorker(regCandidate.active))
            ? regCandidate.active
            : null;
      if (replacement) {
        const reloaded = await activateReplacementForRecovery(replacement, async () => {});
        if (reloaded) return true;
        safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
        return false;
      }
      return null;
    };
    // No replacement found yet: remove only the confirmed broken build's caches, then recheck
    // registration and controller identity after async cleanup before unregistering anything.
    await cleanupBrokenCache();
    const freshReg = await sw.getRegistration('./').catch(() => null);
    if (!freshReg && !sw.controller) {
      location.reload();
      return true;
    }
    const initialReconciled = await reconcileReplacement(freshReg);
    if (initialReconciled !== null) return initialReconciled;
    if (freshReg) {
      // Capture candidate active worker and controller BEFORE awaiting `GET_BUILD`, then
      // synchronously recheck that the exact same non-redundant worker is still active,
      // controller is unchanged, and no installing/waiting replacement appeared immediately
      // before calling `unregister()`. Otherwise reconcile the replacement instead.
      const candidateActive = freshReg.active ?? null;
      const candidateController = sw.controller ?? null;
      const canConfirmCandidate =
        !!candidateActive &&
        candidateActive.state !== 'redundant' &&
        candidateActive.state !== 'activating' &&
        (!candidateController || candidateController === candidateActive) &&
        !freshReg.installing &&
        !freshReg.waiting;
      const confirmedBroken = canConfirmCandidate
        ? await isConfirmedBrokenWorker(candidateActive)
        : false;
      if (
        confirmedBroken &&
        candidateActive.state !== 'redundant' &&
        candidateActive.state !== 'activating' &&
        freshReg.active === candidateActive &&
        (sw.controller ?? null) === candidateController &&
        !freshReg.installing &&
        !freshReg.waiting
      ) {
        await freshReg.unregister().catch(() => {});
        location.reload();
        return true;
      }
      const latestReg = await sw.getRegistration('./').catch(() => null);
      if (!latestReg && !sw.controller) {
        location.reload();
        return true;
      }
      const postConfirmReconciled = await reconcileReplacement(latestReg);
      if (postConfirmReconciled !== null) return postConfirmReconciled;
    }
    safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
    return false;
  } catch {
    safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
    return false;
  }
}

// Explicit service-worker update machine (`idle | ready | applying | activating | reloading`,
// matching `packages/gui-plugins/src/updater/web-driver.ts` & `web-machine.ts`): keeps upgrades
// waiting until the user clicks Reload in the in-app `oc-2` toast/pill, and reloads ONLY when
// the replacing worker is confirmed both `state === 'activated'` and `sw.controller === worker`.
let swUpdateState = { kind: 'idle' };
let swApplyTimer = null;
let watchSwWorker = null;
let reconcileSwUpdate = null;
function publishSwUpdateState(kind) {
  window.opencodeWebUpdateState = kind === 'activating' || kind === 'reloading' ? 'applying' : kind;
  window.dispatchEvent(new CustomEvent('opencodewebupdate', { detail: { state: window.opencodeWebUpdateState } }));
}
function stepSwUpdate(state, event) {
  if (state.kind === 'reloading') return { state, effects: [] };
  switch (event.type) {
    case 'waiting':
      if (!event.worker || state.kind === 'applying' || state.kind === 'activating') return { state, effects: [] };
      if (state.kind === 'ready' && state.worker === event.worker) return { state, effects: [] };
      return { state: { kind: 'ready', worker: event.worker }, effects: [{ type: 'publish', kind: 'ready' }] };
    case 'redundant':
      if ((state.kind === 'ready' || state.kind === 'applying' || state.kind === 'activating') && state.worker === event.worker) {
        return {
          state: { kind: 'idle' },
          effects: [{ type: 'clearTimer' }, { type: 'publish', kind: 'idle' }, { type: 'reconcile', target: null }],
        };
      }
      return { state, effects: [] };
    case 'apply':
      if (state.kind !== 'ready') return { state, effects: [] };
      if (state.worker.state === 'activated' && event.controller === state.worker) {
        return {
          state: { kind: 'reloading' },
          effects: [{ type: 'clearTimer' }, { type: 'publish', kind: 'applying' }, { type: 'reload' }],
        };
      }
      if (state.worker.state === 'redundant') {
        return {
          state: { kind: 'idle' },
          effects: [{ type: 'clearTimer' }, { type: 'publish', kind: 'idle' }, { type: 'reconcile', target: null }],
        };
      }
      if (event.controller === state.worker) {
        return {
          state: { kind: 'activating', worker: state.worker },
          effects: [
            { type: 'publish', kind: 'applying' },
            { type: 'armTimer', ms: SW_ACTIVATE_TIMEOUT_MS },
            { type: 'watchWorker', worker: state.worker },
          ],
        };
      }
      return {
        state: { kind: 'applying', worker: state.worker },
        effects: [
          { type: 'publish', kind: 'applying' },
          { type: 'armTimer', ms: SW_APPLY_TIMEOUT_MS },
          { type: 'watchWorker', worker: state.worker },
          { type: 'skipWaiting', worker: state.worker },
        ],
      };
    case 'controllerchange':
      if (state.kind !== 'applying' && state.kind !== 'activating' && !event.replaced) return { state, effects: [] };
      if (!event.controller || event.controller.state === 'redundant') {
        return {
          state: { kind: 'idle' },
          effects: [{ type: 'clearTimer' }, { type: 'publish', kind: 'idle' }, { type: 'reconcile', target: null }],
        };
      }
      if (event.controller.state === 'activated') {
        return {
          state: { kind: 'reloading' },
          effects: [{ type: 'clearTimer' }, { type: 'publish', kind: 'applying' }, { type: 'reload' }],
        };
      }
      return {
        state: { kind: 'activating', worker: event.controller },
        effects: [
          { type: 'publish', kind: 'applying' },
          { type: 'armTimer', ms: SW_ACTIVATE_TIMEOUT_MS },
          { type: 'watchWorker', worker: event.controller },
        ],
      };
    case 'activated':
      if (
        (state.kind === 'activating' || state.kind === 'applying') &&
        state.worker === event.worker &&
        event.controller === event.worker
      ) {
        return { state: { kind: 'reloading' }, effects: [{ type: 'clearTimer' }, { type: 'reload' }] };
      }
      return { state, effects: [] };
    case 'applyTimeout':
      if (state.kind === 'applying' || state.kind === 'activating') {
        return { state, effects: [{ type: 'reconcile', target: state.worker }] };
      }
      return { state, effects: [] };
    case 'reconciled': {
      const controller = event.controller ?? null;
      const isReplacement = !!controller && (controller === event.target || event.controllerReplaced);
      if (isReplacement && controller.state === 'activated') {
        return {
          state: { kind: 'reloading' },
          effects: [{ type: 'clearTimer' }, { type: 'publish', kind: 'applying' }, { type: 'reload' }],
        };
      }
      if (isReplacement && (controller.state === 'activating' || controller.state === 'installed')) {
        return {
          state: { kind: 'activating', worker: controller },
          effects: [
            { type: 'publish', kind: 'applying' },
            { type: 'armTimer', ms: SW_ACTIVATE_TIMEOUT_MS },
            { type: 'watchWorker', worker: controller },
          ],
        };
      }
      if (event.waiting && controller) {
        return {
          state: { kind: 'ready', worker: event.waiting },
          effects: [
            { type: 'clearTimer' },
            { type: 'publish', kind: 'ready' },
            { type: 'watchWorker', worker: event.waiting },
          ],
        };
      }
      const nextEffects = [{ type: 'clearTimer' }, { type: 'publish', kind: 'idle' }];
      if (event.installing) nextEffects.push({ type: 'watchWorker', worker: event.installing });
      return { state: { kind: 'idle' }, effects: nextEffects };
    }
    default:
      return { state, effects: [] };
  }
}
function dispatchSwUpdate(event) {
  const { state, effects } = stepSwUpdate(swUpdateState, event);
  swUpdateState = state;
  for (const fx of effects) {
    if (fx.type === 'publish') publishSwUpdateState(fx.kind);
    else if (fx.type === 'clearTimer') { if (swApplyTimer !== null) { clearTimeout(swApplyTimer); swApplyTimer = null; } }
    else if (fx.type === 'armTimer') {
      if (swApplyTimer !== null) clearTimeout(swApplyTimer);
      if (swUpdateState.kind !== 'reloading') {
        swApplyTimer = setTimeout(() => { swApplyTimer = null; dispatchSwUpdate({ type: 'applyTimeout' }); }, fx.ms);
      }
    } else if (fx.type === 'watchWorker') {
      watchSwWorker?.(fx.worker);
    } else if (fx.type === 'reconcile') {
      reconcileSwUpdate?.(fx.target ?? null);
    } else if (fx.type === 'skipWaiting') {
      try { fx.worker.postMessage({ type: 'SKIP_WAITING' }); } catch { reconcileSwUpdate?.(fx.worker); return false; }
    } else if (fx.type === 'reload') {
      location.reload();
    }
  }
  return true;
}
function registerWebSw() {
  if (isPlayground || !navigator.serviceWorker) return;
  const sw = navigator.serviceWorker;
  let initialController = sw.controller ?? null;
  let activeController = initialController;
  const tracked = new WeakSet();
  const reportBuild = controller => {
    if (controller && PAGE.build) {
      try { controller.postMessage({ type: 'CLIENT_BUILD', build: PAGE.build }); } catch {}
    }
  };
  reportBuild(activeController);
  window.opencodeWebUpdateState = 'idle';
  window.opencodeApplyWebUpdate = () => {
    if (swUpdateState.kind !== 'ready') return false;
    const ok = dispatchSwUpdate({ type: 'apply', controller: sw.controller ?? null });
    return ok && (swUpdateState.kind === 'applying' || swUpdateState.kind === 'activating' || swUpdateState.kind === 'reloading');
  };
  const watchWorker = worker => {
    if (!worker || tracked.has(worker)) return;
    tracked.add(worker);
    const onState = () => {
      if (worker.state === 'installed' && sw.controller) dispatchSwUpdate({ type: 'waiting', worker });
      else if (worker.state === 'activated') dispatchSwUpdate({ type: 'activated', worker, controller: sw.controller ?? null });
      else if (worker.state === 'redundant') dispatchSwUpdate({ type: 'redundant', worker });
    };
    worker.addEventListener('statechange', onState);
    onState();
  };
  watchSwWorker = watchWorker;
  reconcileSwUpdate = target => {
    sw.getRegistration('./')
      .catch(() => null)
      .then(reg => {
        const controller = sw.controller ?? null;
        const controllerReplaced = initialController !== null && controller !== null && controller !== initialController;
        dispatchSwUpdate({
          type: 'reconciled',
          target,
          controller,
          controllerReplaced,
          waiting: reg?.waiting ?? null,
          installing: reg?.installing ?? null,
        });
      });
  };
  sw.addEventListener('controllerchange', () => {
    const prev = activeController;
    const next = sw.controller ?? null;
    activeController = next;
    if (initialController === null && next !== null && swUpdateState.kind !== 'applying' && swUpdateState.kind !== 'activating') {
      initialController = next;
    }
    const replaced = prev !== null && next !== null && next !== prev;
    // Report `PAGE.build` only on initial first-install claim; never post the outgoing build ID
    // to an activating replacement worker right before reloading.
    if (prev === null && next !== null && swUpdateState.kind !== 'applying' && swUpdateState.kind !== 'activating') {
      reportBuild(next);
    }
    dispatchSwUpdate({ type: 'controllerchange', controller: next, replaced });
  });
  sw.register('sw.js', { scope: './', updateViaCache: 'none' })
    .then(reg => {
      reportBuild(sw.controller ?? reg.active);
      if (reg.waiting && sw.controller) { watchWorker(reg.waiting); dispatchSwUpdate({ type: 'waiting', worker: reg.waiting }); }
      if (reg.installing) watchWorker(reg.installing);
      reg.addEventListener('updatefound', () => watchWorker(reg.installing));
      let lastCheck = Date.now();
      const checkForUpdate = () => {
        if (!navigator.onLine) return;
        const now = Date.now();
        if (now - lastCheck < SW_CHECK_SPACING_MS) return;
        lastCheck = now;
        reg.update().catch(() => {});
      };
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
      window.addEventListener('online', checkForUpdate);
      setInterval(() => { if (document.visibilityState === 'visible') checkForUpdate(); }, SW_CHECK_INTERVAL_MS);
    })
    .catch(() => {});
}

// ── Explicit `runepanic` recovery overlay (`oc-2` styling, zero `#009fff`) ───────────────────
let panicState = { kind: 'idle' };
window.addEventListener('runepanic', event => {
  event.preventDefault();
  if (panicState.kind === 'shown') return;
  panicState = { kind: 'shown' };
  stopWarming();
  clearFirstReads();
  for (const el of document.querySelectorAll('canvas[data-rune-canvas]')) el.remove();
  if (skeletonEl) skeletonEl.hidden = true;
  if (statusEl) statusEl.hidden = true;
  const message = typeof event.detail?.message === 'string' && event.detail.message.trim()
    ? event.detail.message.trim().slice(0, 300)
    : 'An unexpected error interrupted this tab.';
  const overlay = document.createElement('div');
  overlay.id = 'panic-recovery';
  overlay.setAttribute('role', 'alertdialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:20;box-sizing:border-box;display:grid;place-items:center;padding:24px;background:var(--bg-deep);touch-action:manipulation;';
  const card = document.createElement('div');
  card.className = 'panic-card';
  const heading = document.createElement('h2');
  heading.textContent = 'OpenCode ran into a problem';
  heading.style.cssText = 'margin:0 0 8px;font-size:14px;font-weight:600;color:var(--fg);';
  const body = document.createElement('p');
  body.textContent = 'Reload this tab to continue. Unsaved changes from the last few seconds may need to be re-entered.';
  body.style.cssText = 'margin:0 0 10px;font-size:13px;line-height:19px;color:var(--fg-muted);';
  const pre = document.createElement('pre');
  pre.textContent = message;
  pre.style.cssText = 'margin:0 0 14px;padding:8px 10px;font:11px/16px ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;border:1px solid var(--border);border-radius:6px;background:var(--bg-deep);color:var(--fg-muted);max-height:120px;overflow:auto;';
  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'panic-btn';
  btn.textContent = 'Reload';
  btn.onclick = () => location.reload();
  actions.append(btn);
  card.append(heading, body, pre, actions);
  overlay.append(card);
  document.body.append(overlay);
  btn.focus();
});

// ── Main boot sequence ───────────────────────────────────────────────────────────────────────
if (!needsSlash) {
  const target = resolvePageServer();
  const pageServer = target.kind === 'ok' ? target.url : null;
  pageServerKey = pageServer ? serverKey(pageServer) : '';
  let authState = { kind: 'none', server: pageServerKey };
  const dispatchAuth = event => {
    const { state, effects } = stepAuth(authState, event);
    authState = state;
    for (const fx of effects) {
      if (fx.type === 'persist') saveStoredToken(fx.server, fx.token);
      else if (fx.type === 'clearFirstReads') clearFirstReads();
      else if (fx.type === 'clearLegacyCookies') clearLegacyCookies();
      else if (fx.type === 'revokeMatching') revokeMatchingToken(fx.server, fx.authHeader);
      else if (fx.type === 'forgetAll') { if (fx.server) forgetStoredToken(fx.server); else clearLegacyCookies(); }
    }
  };

  if (!isPlayground && target.kind === 'ok') {
    window.opencodeSetPageToken = (base, token) => dispatchAuth({ type: 'setVerified', server: base, token });
    const disarmStartupReauth = () => { startupReauthDisarmed = true; };
    window.addEventListener('pointerdown', disarmStartupReauth, { once: true, capture: true, passive: true });
    window.addEventListener('keydown', disarmStartupReauth, { once: true, capture: true, passive: true });
    window.opencodeAuthConfirmed = (base, confirmedAuth) => {
      if (isSameOriginPageServer(base)) startupReauthDisarmed = true;
      dispatchAuth({ type: 'confirmed', server: base, authHeader: confirmedAuth });
    };
    window.opencodeAuthRejected = (rejectedBase, rejectedAuth) => dispatchAuth({ type: 'rejected', server: rejectedBase, authHeader: rejectedAuth });
    window.opencodeAuthIntercepted = interceptedBase => triggerSameOriginReauth(interceptedBase);
    window.opencodeReauthPage = () => {
      safeRemoveItem('sessionStorage', PROXY_REAUTH_KEY);
      reauthTriggered = true;
      clearFirstReads();
      stopWarming();
      reloadBypassingSwNav();
    };
    window.opencodeSignOut = () => {
      dispatchAuth({ type: 'signOut' });
      const nextUrl = new URL(folder, location.origin);
      const next = new URLSearchParams(location.search);
      next.delete('password');
      next.delete('auth_token');
      next.delete('settings');
      if (target.explicit && pageServer) next.set('server', pageServer);
      else next.delete('server');
      nextUrl.search = next.toString();
      location.replace(nextUrl.href);
    };
  }

  (async () => {
    if (!hasWasm) {
      await localeState.promise;
      setStatus({ kind: 'error', key: 'rune.web.needsWasm' });
      return;
    }
    if (target.kind === 'invalid') {
      await localeState.promise;
      setStatus({ kind: 'error', key: 'server.connect.address.invalid' });
      return;
    }

    const appPromise = import(appUrl);
    appPromise.catch(() => {});
    // Defer `chunk-loader.js` and `split-manifest.json` past Frame 0; a thin proxy matching
    // `web-chunk-loader.mjs`'s window globals queues any early split load until it resolves.
    const isSplit = PAGE.split === true;
    let splitLoader = null;
    let splitLoaderPromise = null;
    let resolveSplitMain;
    let rejectSplitMain;
    const splitMainPromise = new Promise((resolve, reject) => {
      resolveSplitMain = resolve;
      rejectSplitMain = reject;
    });
    splitMainPromise.catch(() => {});
    const installSplitProxy = () => {
      if (!isSplit || splitLoader) return;
      window.__runeSplitLoad = (chunkName, loadOptions) =>
        ensureSplitLoader().then(loader => loader.load(chunkName, loadOptions));
      window.__runeSplitPrefetch = (chunkName, loadOptions) => {
        if (typeof chunkName !== 'string' || !chunkName) return Promise.resolve(null);
        return ensureSplitLoader().then(
          loader => loader.prefetch(chunkName, loadOptions),
          () => null,
        );
      };
      window.__runeSplitChunks = () => (splitLoader ? splitLoader.chunks() : []);
    };
    const ensureSplitLoader = () => {
      if (splitLoader) return Promise.resolve(splitLoader);
      if (!splitLoaderPromise) {
        const pending = Promise.all([
          import(new URL(`chunk-loader.js${buildSuffix}`, import.meta.url).href),
          splitMainPromise,
        ])
          .then(([{ createSplitLoader }, main]) => {
            let loader = null;
            try {
              loader = createSplitLoader({
                baseUrl: new URL('.', import.meta.url).href,
                manifestUrl: new URL(`split-manifest.json${buildSuffix}`, import.meta.url).href,
                mainWasmUrl: new URL(`app_bg.wasm${buildSuffix}`, import.meta.url).href,
              });
              loader.bindMain(main.wasm, { mainModule: main.mainModule });
              loader.getManifest().catch(() => {});
              splitLoader = loader;
              return loader;
            } catch (error) {
              loader?.destroy?.();
              installSplitProxy();
              throw error;
            }
          })
          .catch(error => {
            if (splitLoaderPromise === pending) splitLoaderPromise = null;
            throw error;
          });
        splitLoaderPromise = pending;
      }
      return splitLoaderPromise;
    };
    const checkWasmResponse = response => {
      if (response.headers.get('x-opencode-build-mismatch') === '1') {
        const err = new Error(`Build version mismatch while fetching ${wasmUrl} (${response.status})`);
        err.name = 'BuildMismatchError';
        throw err;
      }
      return response;
    };
    const compileWasmBytes = r => r.arrayBuffer().then(b => WebAssembly.compile(b));
    const fetchedWasm = fetch(wasmUrl).then(checkWasmResponse);
    const compiledWasm = typeof WebAssembly.compileStreaming === 'function'
      ? WebAssembly.compileStreaming(fetchedWasm).catch(err => {
          if (err && typeof err === 'object' && err.name === 'BuildMismatchError') throw err;
          return fetch(wasmUrl).then(checkWasmResponse).then(compileWasmBytes);
        })
      : fetchedWasm.then(compileWasmBytes);
    compiledWasm.catch(() => {});
    startWarming(compiledWasm);

    let token = null;
    if (!isPlayground && pageServer) {
      const stored = readStoredToken(pageServer);
      let candidate = null;
      if (initialUrlAuth.pairCode) {
        const redeemed = await redeemPairingCode(pageServer, initialUrlAuth.pairCode);
        if (redeemed.kind === 'ok') {
          candidate = redeemed.token;
        } else {
          window.opencodeInitialPairError = redeemed.kind;
        }
      } else if (initialUrlAuth.directToken) {
        candidate = initialUrlAuth.directToken;
      }
      if (candidate && authOf(candidate) !== authOf(stored)) {
        token = candidate;
        dispatchAuth({ type: 'init', server: pageServer, token, verified: false });
      } else if (stored) {
        token = stored;
        dispatchAuth({ type: 'init', server: pageServer, token, verified: true });
      } else {
        dispatchAuth({ type: 'init', server: pageServer, token: null, verified: false });
      }
      startFirstReads(pageServer, token);
    }

    const showBootError = error => {
      setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
      console.error(error);
    };
    let bootPhase = 'module';
    try {
      const [app, mod] = await Promise.all([appPromise, compiledWasm, localeState.promise]);
      installSplitProxy();
      bootPhase = 'wasm';
      const wasm = await app.default({ module_or_path: mod });
      if (isSplit) resolveSplitMain({ wasm, mainModule: mod });
      globalThis.__runeWasm = wasm;
      stopWarming();
      document.addEventListener('runepresent', () => {
        stopWarming();
        safeRemoveItem('sessionStorage', WASM_MISMATCH_KEY);
        setStatus({ kind: 'done' });
        registerWebSw();
        if (isSplit) ensureSplitLoader().catch(() => {});
      }, { once: true });
      bootPhase = 'start';
      await app.start(pageServer ?? undefined, token ?? undefined);
    } catch (error) {
      if (isSplit) rejectSplitMain(error);
      stopWarming();
      clearFirstReads();
      if (await recoverWasmMismatch(error, bootPhase, showBootError)) return;
      showBootError(error);
    }
  })();
}

// OcDecor v2: animated GIF support, toggleable FAB, overflow-safe panel, wordmark-aware sticker visibility.
window.OcDecor = window.OcDecor || (() => {
  const K_DATA = 'oc-app.decor.v1';
  const K_FAB = 'oc-app.decor.fab';
  const PANEL_ID = 'oc-decor-panel';
  const FAB_ID = 'oc-decor-fab';
  const DRAG_HINT_ID = 'oc-decor-drag-hint';
  const SLOTS = [
    { key: 'logo', label: '로고 스티커 (여러 개 · 새 세션 로고 위)', def: { x: 50, y: 31, size: 56, rot: 0, alpha: 1, radius: 0, homeOnly: true } },
    { key: 'wordmark', label: 'openCode 워드마크 로고 교체', def: { url: '', fit: 'contain', size: 100, height: 100, alpha: 1 } },
    { key: 'plus', label: '프롬프트 + 버튼 이미지', def: { x: 18, y: 55, size: 28, rot: 0, alpha: 1, radius: 8, homeOnly: false } },
    { key: 'send', label: '보내기 버튼 (Send)', def: { x: 50, y: 50, size: 28, rot: 0, alpha: 1, radius: 6, homeOnly: false }, native: true },
    { key: 'stop', label: '정지 · 대기 중 버튼 (Stop)', def: { x: 50, y: 50, size: 28, rot: 0, alpha: 1, radius: 6, homeOnly: false }, native: true },
  ];

  let dragMode = false;
  let activeSlot = 'logo';
  let panelOpen = false;
  let plusRgbaCache = null;
  let plusRgbaVersion = 0;

  // ── Multi-sticker state (the `logo` slot) ──
  // Sticker records live in localStorage under `stickers` (index 0 = bottom, last = top). An
  // existing single `logo` slot is migrated to `stickers[0]` on first load. Each record's GIF
  // frames and compose cache live in `stickerStates` keyed by the record's id.
  const STICKER_DEFAULTS = { x: 50, y: 31, size: 56, rot: 0, alpha: 1, radius: 0, homeOnly: true };
  const FIT_MODES = ['contain', 'cover', 'fill', 'center', 'width', 'height'];
  let stickerStates = new Map();
  let stickersVersion = 1;
  let selectedStickerId = '';
  let padDrag = null;
  // In-memory mirror of the saved sticker records: the slide/pointer-move path updates this
  // without re-parsing localStorage, and a drag flushes the write once when the finger lifts.
  let stickerCache = null;
  let stickerDirty = false;

  function refreshPlusRgba() {
    const st = getSlot('plus');
    if (!st.url) {
      plusRgbaCache = null;
      plusRgbaVersion += 1;
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const W = 64, H = 64;
        const c = document.createElement('canvas');
        c.width = W; c.height = H;
        const ctx = c.getContext('2d');
        ctx.clearRect(0, 0, W, H);
        // Center-crop square cover
        const iw = img.naturalWidth || W, ih = img.naturalHeight || H;
        const side = Math.min(iw, ih);
        const sx = (iw - side) / 2, sy = (ih - side) / 2;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, W, H);
        const raw = ctx.getImageData(0, 0, W, H).data;
        plusRgbaVersion += 1;
        const clampedSize = Math.max(14, Math.min(26, Number(st.size) || 20));
        const clampedRad = Math.max(0, Math.min(14, Number(st.radius) || 5));
        plusRgbaCache = {
          w: W,
          h: H,
          rgba: new Uint8Array(raw.buffer.slice(0)),
          size: clampedSize,
          radius: clampedRad,
          version: plusRgbaVersion,
        };
      } catch {}
    };
    img.src = st.url;
  }

  function getPlusRgba() {
    const st = getSlot('plus');
    if (!st.url) return null;
    if (!plusRgbaCache) {
      refreshPlusRgba();
      return null;
    }
    plusRgbaCache.size = Math.max(14, Math.min(26, Number(st.size) || 20));
    plusRgbaCache.radius = Math.max(0, Math.min(14, Number(st.radius) || 5));
    return plusRgbaCache;
  }

  // ── Composer Send / Stop button icons (drawn natively in Rust; still image or animated GIF) ──
  // Rust polls getActionMeta(kind) and reads getActionRgba(kind). Frames are picked lazily from
  // elapsed time (no JS timer runs when nothing is shown); Rust arms the wake only while visible.
  const ACTION_SIZE = 64;
  const LOGO_SIZE = 128;
  const WORDMARK_MAX_W = 512;
  const WORDMARK_MAX_H = 256;
  const actionStates = { send: newActionState('send'), stop: newActionState('stop'), wordmark: newActionState('wordmark') };
  let actionCanvas = null;
  let logoCanvas = null;
  let logoComposeCanvas = null;
  let wordmarkCanvas = null;
  let wordmarkAlphaSig = '';
  let wordmarkAlphaOut = null;

  function newActionState(kind) {
    return {
      kind: kind || '',
      targetUrl: '', loading: false, frames: null, durations: null, totalMs: 0,
      animated: false, fallbackImg: null, frameIndex: 0, version: 0,
      startedAt: 0, token: 0, failed: '', frameW: 0, frameH: 0,
    };
  }

  function pokeWake() {
    try { if (typeof window.OcWake === 'function') window.OcWake(); } catch {}
  }

  function frameSize(kind) { return kind === 'logo' ? LOGO_SIZE : kind === 'wordmark' ? WORDMARK_MAX_W : ACTION_SIZE; }

  // ── Custom wordmark frames (rectangular, aspect preserved, max 512×256) ──
  function wordmarkDims(sw, sh) {
    const iw = Math.max(1, sw || WORDMARK_MAX_W), ih = Math.max(1, sh || 1);
    const k = Math.min(WORDMARK_MAX_W / iw, WORDMARK_MAX_H / ih, 4);
    return { w: Math.max(1, Math.round(iw * k)), h: Math.max(1, Math.round(ih * k)) };
  }

  function drawWordmarkFrame(src, sw, sh, w, h) {
    if (!wordmarkCanvas) wordmarkCanvas = document.createElement('canvas');
    const c = wordmarkCanvas;
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, w, h);
    const iw = Math.max(1, sw || w), ih = Math.max(1, sh || h);
    const k = Math.min(w / iw, h / ih);
    const dw = iw * k, dh = ih * k;
    try { ctx.drawImage(src, (w - dw) / 2, (h - dh) / 2, dw, dh); } catch {}
    const raw = ctx.getImageData(0, 0, w, h).data;
    return new Uint8Array(raw.buffer.slice(0));
  }

  // One decoded frame for any slot kind: square cover for Send/Stop, square contain for the
  // logo sticker, and aspect-preserved rectangular frames for the custom wordmark.
  function drawActionFrame(src, sw, sh, kind, st) {
    if (kind === 'wordmark') {
      if (!st.frameW || !st.frameH) {
        const dims = wordmarkDims(sw, sh);
        st.frameW = dims.w;
        st.frameH = dims.h;
      }
      return drawWordmarkFrame(src, sw, sh, st.frameW, st.frameH);
    }
    return drawActionCover(src, sw, sh, kind);
  }

  function drawActionCover(src, sw, sh, kind) {
    const S = frameSize(kind || 'send');
    if (!actionCanvas) actionCanvas = document.createElement('canvas');
    const c = actionCanvas;
    c.width = S; c.height = S;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, S, S);
    const iw = sw || S, ih = sh || S;
    if (kind === 'logo') {
      // Logo sticker keeps its own aspect ratio (object-fit: contain) over transparent padding.
      const k = Math.min(S / Math.max(1, iw), S / Math.max(1, ih));
      const dw = iw * k, dh = ih * k;
      try { ctx.drawImage(src, (S - dw) / 2, (S - dh) / 2, dw, dh); } catch {}
    } else {
      const side = Math.max(1, Math.min(iw, ih));
      const sx = (iw - side) / 2, sy = (ih - side) / 2;
      try { ctx.drawImage(src, sx, sy, side, side, 0, 0, S, S); } catch {}
    }
    const raw = ctx.getImageData(0, 0, S, S).data;
    return new Uint8Array(raw.buffer.slice(0));
  }

  function actionFrameAt(st, now) {
    const n = st.frames ? st.frames.length : 0;
    if (!st.animated || n <= 1) return 0;
    const total = st.totalMs > 0 ? st.totalMs : n * 100;
    let t = (now - st.startedAt) % total;
    if (t < 0) t += total;
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += st.durations[i] || 100;
      if (t < acc) return i;
    }
    return n - 1;
  }

  function actionNextDelay(st, now) {
    if (st.fallbackImg) return 80;
    const n = st.frames ? st.frames.length : 0;
    if (!st.animated || n <= 1) return 0;
    const total = st.totalMs > 0 ? st.totalMs : n * 100;
    let t = (now - st.startedAt) % total;
    if (t < 0) t += total;
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += st.durations[i] || 100;
      if (t < acc) return Math.max(8, acc - t);
    }
    return 100;
  }

  function sampleActionFallback(st, kind) {
    if (!st.fallbackImg || !st.frames) return;
    try {
      const img = st.fallbackImg;
      const FS = frameSize(kind || 'send');
      const px = drawActionFrame(img, img.naturalWidth || FS, img.naturalHeight || FS, kind, st);
      const prev = st.frames[0];
      if (prev && prev.length === px.length) {
        let diff = false;
        for (let i = 0; i < px.length; i++) { if (px[i] !== prev[i]) { diff = true; break; } }
        if (!diff) return;
      }
      st.frames[0] = px;
      st.version += 1;
    } catch {}
  }

  function syncState(st, now) {
    if (!st || !st.frames) return st;
    if (st.fallbackImg) { sampleActionFallback(st, st.kind || 'send'); return st; }
    const idx = actionFrameAt(st, now);
    if (idx !== st.frameIndex) { st.frameIndex = idx; st.version += 1; }
    return st;
  }

  function resetState(st) {
    st.token += 1;
    st.targetUrl = '';
    st.loading = false;
    st.frames = null;
    st.durations = null;
    st.totalMs = 0;
    st.animated = false;
    st.fallbackImg = null;
    st.frameIndex = 0;
    st.failed = '';
    st.frameW = 0;
    st.frameH = 0;
    st.version += 1;
  }

  async function loadState(st, kind) {
    const url = st.targetUrl || '';
    if (!url) return;
    const token = st.token;
    st.loading = true;
    try {
      const isGif = /^data:image\/gif/i.test(url);
      if (isGif && typeof ImageDecoder === 'function') {
        let ok = false;
        try {
          const blob = await (await fetch(url)).blob();
          const data = await blob.arrayBuffer();
          if (token !== st.token) return;
          const dec = new ImageDecoder({ data, type: 'image/gif' });
          try {
            await dec.tracks.ready;
            let count = 1;
            try {
              const track = dec.tracks.selectedTrack;
              if (track && track.frameCount > 0) count = track.frameCount;
            } catch {}
            const frames = [], durations = [];
            for (let i = 0; i < count; i++) {
              const r = await dec.decode({ frameIndex: i });
              const vf = r && r.image;
              if (!vf) break;
              if (token !== st.token) { try { vf.close(); } catch {} return; }
              const FS = frameSize(kind);
              const sw = vf.displayWidth || vf.codedWidth || FS;
              const sh = vf.displayHeight || vf.codedHeight || FS;
              frames.push(drawActionFrame(vf, sw, sh, kind, st));
              const dur = Number(r.duration);
              durations.push(isFinite(dur) && dur > 0 ? Math.max(16, dur / 1000) : 100);
              try { vf.close(); } catch {}
            }
            if (token !== st.token) return;
            if (frames.length > 0) {
              st.frames = frames;
              st.durations = durations;
              st.totalMs = durations.reduce((a, b) => a + b, 0) || frames.length * 100;
              st.animated = frames.length > 1;
              st.frameIndex = -1;
              st.startedAt = performance.now();
              st.version += 1;
              ok = true;
            }
          } finally { try { dec.close(); } catch {} }
        } catch (e) { ok = false; }
        if (ok) return;
      }
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('action image load failed'));
        img.src = url;
      });
      if (token !== st.token) return;
      const FS = frameSize(kind);
      const px = drawActionFrame(img, img.naturalWidth || img.width || FS, img.naturalHeight || img.height || FS, kind, st);
      st.frames = [px];
      st.durations = [100];
      st.totalMs = 100;
      st.animated = isGif;
      st.fallbackImg = isGif ? img : null;
      st.frameIndex = 0;
      st.startedAt = performance.now();
      st.version += 1;
    } catch (e) {
      if (token === st.token) {
        st.frames = null;
        st.failed = url;
        st.version += 1;
      }
    } finally {
      if (token === st.token) {
        st.loading = false;
        pokeWake();
      }
    }
  }

  function setActionUrl(kind, url) {
    const st = actionStates[kind];
    if (!st) return;
    url = url || '';
    if ((st.targetUrl || '') === url) {
      if (!url || st.loading || st.frames) return;
    }
    resetState(st);
    st.targetUrl = url;
    if (url) loadState(st, kind);
    else pokeWake();
  }

  function getActionMeta(kind) {
    const st = actionStates[kind];
    if (!st || !st.targetUrl) return null;
    if (!st.frames) {
      if (!st.loading && st.failed !== st.targetUrl) loadState(st, kind);
      return { version: st.version, animated: false, loading: !!st.loading, interval: 0 };
    }
    const now = performance.now();
    syncState(st, now);
    return { version: st.version, animated: !!st.animated, loading: false, interval: actionNextDelay(st, now) };
  }

  function getActionRgba(kind) {
    const st = actionStates[kind];
    if (!st || !st.targetUrl || !st.frames) return null;
    const now = performance.now();
    syncState(st, now);
    const idx = st.frameIndex >= 0 && st.frameIndex < st.frames.length ? st.frameIndex : 0;
    return {
      w: ACTION_SIZE, h: ACTION_SIZE,
      rgba: st.frames[idx],
      size: 28, radius: 6,
      version: st.version,
      animated: !!st.animated,
      interval: actionNextDelay(st, now),
    };
  }

  // ── Logo stickers (multi; painted natively by Rust inside the new-session wordmark) ──
  // Rust polls getStickersMeta() and reads getStickerRgba(index) for each sticker whose per-item
  // version changed. Every RGBA is a 128×128 square with the current GIF frame and that sticker's
  // size / rotation / rounded corners / opacity baked in, so all stickers live at the real logo
  // layer (never above popups, never on the loading screen) and move with the wordmark.
  function newStickerId() {
    return 's' + Date.now().toString(36) + Math.floor(Math.random() * 1679616).toString(36);
  }

  function getStickerRecords() {
    if (!stickerCache) {
      const d = load();
      let list = Array.isArray(d.stickers) ? d.stickers.filter(s => s && typeof s === 'object' && s.id) : null;
      if (!list) {
        // One-time migration: the earlier single `logo` sticker slot becomes `stickers[0]`.
        list = [];
        const legacy = d.logo;
        if (legacy && typeof legacy === 'object' && legacy.url) {
          list.push(Object.assign({}, STICKER_DEFAULTS, legacy, { id: newStickerId() }));
        }
        d.stickers = list;
        delete d.logo;
        save(d);
      } else if (d.logo) {
        delete d.logo;
        save(d);
      }
      stickerCache = list.map(s => Object.assign({}, STICKER_DEFAULTS, s));
    }
    return stickerCache.map(s => Object.assign({}, s));
  }

  function saveStickerRecords(list) {
    stickerCache = list.map(s => Object.assign({}, s));
    stickerDirty = false;
    const d = load();
    d.stickers = list;
    delete d.logo;
    save(d);
  }

  function flushStickerSave() {
    if (!stickerDirty || !stickerCache) return;
    stickerDirty = false;
    const d = load();
    d.stickers = stickerCache;
    delete d.logo;
    save(d);
  }

  function bumpStickers() {
    stickersVersion = (stickersVersion + 1) >>> 0;
    if (stickersVersion === 0) stickersVersion = 1;
  }

  function setStickerUrl(st, url) {
    resetState(st);
    st.targetUrl = url || '';
    if (st.targetUrl) loadState(st, 'logo');
    else pokeWake();
  }

  // Makes `stickerStates` match the saved records (create decoders for new ids, drop deleted
  // ones, reload when the image URL changed) and validates the current selection.
  function ensureStickerStates() {
    const recs = getStickerRecords();
    const alive = new Set(recs.map(r => r.id));
    for (const id of Array.from(stickerStates.keys())) {
      if (!alive.has(id)) {
        const st = stickerStates.get(id);
        if (st) st.token += 1;
        stickerStates.delete(id);
      }
    }
    for (const rec of recs) {
      let st = stickerStates.get(rec.id);
      if (!st) {
        st = newActionState('logo');
        st.id = rec.id;
        st.composeSig = '';
        st.composeOut = null;
        stickerStates.set(rec.id, st);
      }
      const url = rec.url || '';
      if ((st.targetUrl || '') !== url) setStickerUrl(st, url);
    }
    if (selectedStickerId && !alive.has(selectedStickerId)) selectedStickerId = '';
    return recs;
  }

  // The blue selection highlight is only drawn while the 꾸미기 panel is open on the sticker tab
  // (or while position dragging is on), never on the bare logo screen.
  function stickersHighlightOn() {
    return dragMode || (panelOpen && activeSlot === 'logo');
  }

  function getStickersMeta() {
    const recs = ensureStickerStates();
    if (!recs.length) return null;
    const now = performance.now();
    let loading = false, animated = false, intervalMs = 0;
    const items = [];
    for (const rec of recs) {
      const st = stickerStates.get(rec.id);
      if (!st) continue;
      if (!st.frames) {
        if (!st.loading && st.failed !== st.targetUrl && st.targetUrl) loadState(st, 'logo');
        if (st.loading) loading = true;
        items.push({ id: rec.id, version: st.version, ok: false });
        continue;
      }
      syncState(st, now);
      if (st.animated) {
        animated = true;
        const d = actionNextDelay(st, now);
        if (d > 0) intervalMs = intervalMs > 0 ? Math.min(intervalMs, d) : d;
      }
      items.push({ id: rec.id, version: st.version, ok: true });
    }
    return {
      version: stickersVersion,
      items,
      loading,
      animated,
      interval: intervalMs,
      selectedId: selectedStickerId || '',
      highlight: stickersHighlightOn(),
    };
  }

  function getStickerRgba(index) {
    const recs = ensureStickerStates();
    const rec = recs[index];
    if (!rec) return null;
    const st = stickerStates.get(rec.id);
    if (!st || !st.frames) return null;
    const now = performance.now();
    syncState(st, now);
    const S = LOGO_SIZE;
    const idx = st.frameIndex >= 0 && st.frameIndex < st.frames.length ? st.frameIndex : 0;
    const frame = st.frames[idx];
    const size = Math.max(14, Math.min(220, Number(rec.size) || 56));
    const rot = Math.max(-45, Math.min(45, Number(rec.rot) || 0));
    const alpha = Math.max(0.1, Math.min(1, Number(rec.alpha) || 1));
    const radius = Math.max(0, Math.min(60, Number(rec.radius) || 0));
    const xr = Number(rec.x), yr = Number(rec.y);
    const x = isFinite(xr) ? Math.max(0, Math.min(100, xr)) : 50;
    const y = isFinite(yr) ? Math.max(0, Math.min(100, yr)) : 31;
    const rad = (rot * Math.PI) / 180;
    const cs = Math.abs(Math.cos(rad)) + Math.abs(Math.sin(rad));
    const side = size * cs;
    const sig = st.version + '|' + idx + '|' + size + '|' + rot + '|' + alpha + '|' + radius;
    if (st.composeSig !== sig || !st.composeOut) {
      if (!logoCanvas) logoCanvas = document.createElement('canvas');
      const c = logoCanvas;
      c.width = S; c.height = S;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, S, S);
      const inner = S / cs;
      if (!logoComposeCanvas) logoComposeCanvas = document.createElement('canvas');
      const src = logoComposeCanvas;
      src.width = S; src.height = S;
      src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(frame), S, S), 0, 0);
      ctx.save();
      ctx.translate(S / 2, S / 2);
      ctx.rotate(rad);
      const rr = Math.min(inner / 2, (radius / Math.max(1, size)) * inner);
      if (rr > 0.01) {
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(-inner / 2, -inner / 2, inner, inner, rr);
        else ctx.rect(-inner / 2, -inner / 2, inner, inner);
        ctx.clip();
      }
      ctx.drawImage(src, -inner / 2, -inner / 2, inner, inner);
      ctx.restore();
      const raw = ctx.getImageData(0, 0, S, S).data;
      const out = new Uint8Array(raw.buffer.slice(0));
      if (alpha < 0.999) {
        for (let i = 3; i < out.length; i += 4) out[i] = Math.round(out[i] * alpha);
      }
      st.composeSig = sig;
      st.composeOut = out;
    }
    return {
      w: S, h: S,
      rgba: st.composeOut,
      side,
      x,
      y,
      version: st.version,
      animated: !!st.animated,
      interval: actionNextDelay(st, now),
    };
  }

  function selectSticker(id) {
    id = id || '';
    if (selectedStickerId === id) return;
    selectedStickerId = id;
    bumpStickers();
    pokeWake();
  }

  function updateSticker(id, patch, opts) {
    const recs = getStickerRecords();
    const i = recs.findIndex(r => r.id === id);
    if (i < 0) return;
    recs[i] = Object.assign({}, recs[i], patch);
    if (opts && opts.silent) {
      // Dragging: keep it in memory and write localStorage once when the finger lifts.
      stickerCache = recs;
      stickerDirty = true;
    } else {
      saveStickerRecords(recs);
    }
    const st = stickerStates.get(id);
    if (st) st.version += 1;
    bumpStickers();
    pokeWake();
    if (!(opts && opts.silent)) renderLayers();
  }

  function deleteSticker(id) {
    let recs = getStickerRecords();
    const i = recs.findIndex(r => r.id === id);
    if (i < 0) return;
    recs.splice(i, 1);
    saveStickerRecords(recs);
    const st = stickerStates.get(id);
    if (st) { st.token += 1; stickerStates.delete(id); }
    if (selectedStickerId === id) selectedStickerId = recs.length ? recs[Math.min(i, recs.length - 1)].id : '';
    bumpStickers();
    pokeWake();
    renderLayers();
  }

  // dir -1: one layer toward the back (painted earlier), +1: toward the front (on top).
  function moveSticker(id, dir) {
    const recs = getStickerRecords();
    const i = recs.findIndex(r => r.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= recs.length) return;
    const tmp = recs[i];
    recs[i] = recs[j];
    recs[j] = tmp;
    saveStickerRecords(recs);
    bumpStickers();
    pokeWake();
    renderLayers();
  }

  // Picks the topmost sticker when the sticker tab opens with nothing selected, so the sliders
  // always have a target. (An explicit deselect by tapping empty space stays deselected.)
  function autoSelectTopSticker() {
    const recs = ensureStickerStates();
    if (recs.length && !recs.some(r => r.id === selectedStickerId)) {
      selectedStickerId = recs[recs.length - 1].id;
      bumpStickers();
      pokeWake();
    }
  }

  function pickStickers() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*,image/gif';
    inp.multiple = true;
    inp.onchange = async () => {
      const files = Array.from(inp.files || []);
      if (!files.length) return;
      const recs = getStickerRecords();
      let firstId = '';
      for (const f of files) {
        const url = await readFileAsDataUrl(f, 512);
        if (!url) continue;
        const k = recs.length;
        // First sticker starts centred; later ones cascade slightly so each is visible.
        const dx = k === 0 ? 0 : (((k - 1) % 5) - 2) * 10;
        const dy = k === 0 ? 0 : (((Math.floor((k - 1) / 5)) % 3) - 1) * 10;
        const id = newStickerId();
        recs.push(Object.assign({}, STICKER_DEFAULTS, {
          id,
          url,
          x: Math.max(0, Math.min(100, 50 + dx)),
          y: Math.max(0, Math.min(100, 31 + dy)),
        }));
        if (!firstId) firstId = id;
      }
      if (!firstId) return;
      saveStickerRecords(recs);
      ensureStickerStates();
      selectedStickerId = firstId;
      bumpStickers();
      pokeWake();
      renderLayers();
      renderPanel();
    };
    inp.click();
  }

  // ── Custom wordmark (replaces the built-in openCode wordmark; painted natively by Rust) ──
  // Rust polls getWordmarkMeta() and reads getWordmarkRgba(); the rectangular RGBA keeps the
  // source aspect ratio (max 512×256) with the current GIF frame and opacity baked in.
  function getWordmarkMeta() {
    const st = actionStates.wordmark;
    if (!st || !st.targetUrl) return null;
    if (!st.frames) {
      if (!st.loading && st.failed !== st.targetUrl) loadState(st, 'wordmark');
      return { version: st.version, animated: false, loading: !!st.loading, interval: 0 };
    }
    const now = performance.now();
    syncState(st, now);
    return { version: st.version, animated: !!st.animated, loading: false, interval: actionNextDelay(st, now) };
  }

  function getWordmarkRgba() {
    const st = actionStates.wordmark;
    if (!st || !st.targetUrl || !st.frames || !st.frameW || !st.frameH) return null;
    const now = performance.now();
    syncState(st, now);
    const cur = getSlot('wordmark');
    const idx = st.frameIndex >= 0 && st.frameIndex < st.frames.length ? st.frameIndex : 0;
    const frame = st.frames[idx];
    const alpha = Math.max(0.05, Math.min(1, Number(cur.alpha) || 1));
    let out = frame;
    if (alpha < 0.999) {
      const sig = st.version + '|' + idx + '|' + alpha;
      if (wordmarkAlphaSig !== sig || !wordmarkAlphaOut || wordmarkAlphaOut.length !== frame.length) {
        const copy = new Uint8Array(frame);
        for (let i = 3; i < copy.length; i += 4) copy[i] = Math.round(copy[i] * alpha);
        wordmarkAlphaSig = sig;
        wordmarkAlphaOut = copy;
      }
      out = wordmarkAlphaOut;
    }
    const size = Math.max(20, Math.min(300, Number(cur.size) || 100));
    const height = Math.max(20, Math.min(300, Number(cur.height) || 100));
    const fit = FIT_MODES.includes(cur.fit) ? cur.fit : 'contain';
    return {
      w: st.frameW, h: st.frameH,
      rgba: out,
      size, height, fit,
      version: st.version,
      animated: !!st.animated,
      interval: actionNextDelay(st, now),
    };
  }

  function load() {
    try {
      const o = JSON.parse(localStorage.getItem(K_DATA) || '{}');
      return (o && typeof o === 'object') ? o : {};
    } catch { return {}; }
  }
  function save(d) {
    try { localStorage.setItem(K_DATA, JSON.stringify(d)); } catch {}
  }
  function isFabVisible() {
    try {
      const v = localStorage.getItem(K_FAB);
      return v === '1';
    } catch { return false; }
  }
  function setFabVisible(on) {
    try { localStorage.setItem(K_FAB, on ? '1' : '0'); } catch {}
    ensureFab();
    const b = document.getElementById(FAB_ID);
    if (b) b.style.display = on ? 'block' : 'none';
    if (!on) {
      const p = document.getElementById(PANEL_ID);
      if (p) p.style.display = 'none';
      panelOpen = false;
      dragMode = false;
      bumpStickers();
      pokeWake();
      renderLayers();
    }
  }
  function toggleFab() {
    const next = !isFabVisible();
    setFabVisible(next);
    return next;
  }

  function getSlot(key) {
    const meta = SLOTS.find(s => s.key === key) || SLOTS[0];
    const d = load();
    return Object.assign({}, meta.def, d[key] || {});
  }
  function setSlot(key, patch) {
    const d = load();
    const meta = SLOTS.find(s => s.key === key) || SLOTS[0];
    d[key] = Object.assign({}, meta.def, d[key] || {}, patch);
    save(d);
    if (key === 'plus') refreshPlusRgba();
    if (key === 'wordmark') actionStates.wordmark.version += 1;
    if (actionStates[key]) setActionUrl(key, getSlot(key).url);
    pokeWake();
    renderLayers();
  }
  function clearSlot(key) {
    const d = load();
    delete d[key];
    save(d);
    if (key === 'plus') { plusRgbaCache = null; plusRgbaVersion += 1; }
    if (key === 'wordmark') { wordmarkAlphaSig = ''; wordmarkAlphaOut = null; }
    if (actionStates[key]) setActionUrl(key, '');
    pokeWake();
    renderLayers();
  }

  // Clears every logo sticker (the old single-slot `초기화`).
  function clearAllStickers() {
    for (const st of stickerStates.values()) st.token += 1;
    stickerStates = new Map();
    saveStickerRecords([]);
    selectedStickerId = '';
    bumpStickers();
    pokeWake();
    renderLayers();
  }

  function isSettingsRoute() {
    return (location.pathname || '').includes('/settings');
  }
  function isLogoScreen() {
    // If Rust reports live wordmark visibility, trust it 100%!
    if (typeof window.OcWordmarkState === 'object' && window.OcWordmarkState !== null) {
      return !!window.OcWordmarkState.visible;
    }
    const p = (location.pathname || '/').replace(/\/+$/, '') || '/';
    if (p.includes('/settings')) return false;
    if (p.includes('/session/')) return false;
    if (p.includes('/projects') || p.includes('/browse')) return false;
    return true;
  }

  function readFileAsDataUrl(file, maxPx) {
    return new Promise((resolve) => {
      const isGif = file.type === 'image/gif' || /\.gif$/i.test(file.name || '');
      const r = new FileReader();
      r.onload = () => {
        if (isGif) {
          // Preserve animated GIF frames untouched!
          resolve(String(r.result || ''));
          return;
        }
        const img = new Image();
        img.onload = () => {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxPx || h > maxPx) {
            const s = maxPx / Math.max(w, h);
            w = Math.round(w * s);
            h = Math.round(h * s);
          }
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          try { resolve(c.toDataURL('image/png')); }
          catch { resolve(String(r.result || '')); }
        };
        img.onerror = () => resolve(String(r.result || ''));
        img.src = String(r.result || '');
      };
      r.readAsDataURL(file);
    });
  }

  function pickImage(key, onDone) {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*,image/gif';
    inp.onchange = async () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      const url = await readFileAsDataUrl(f, key === 'wordmark' ? 768 : key === 'logo' ? 512 : 256);
      if (!url) return;
      setSlot(key, { url });
      if (onDone) onDone();
    };
    inp.click();
  }

  // Generic DOM element for the remaining legacy slots (never the logo stickers: those are only
  // ever painted natively by Rust inside the wordmark, so no duplicate <img> can appear).
  function ensureStickerEl(slot) {
    const id = 'oc-decor-el-' + slot.key;
    let el = document.getElementById(id);
    if (!el && document.body) {
      el = document.createElement('img');
      el.id = id;
      el.alt = slot.key;
      el.draggable = false;
      el.style.cssText = 'position:fixed;transform-origin:center center;object-fit:contain;z-index:2147483641;user-select:none;-webkit-user-select:none;touch-action:none;';
      let dragging = false, startX = 0, startY = 0, baseX = 0, baseY = 0;
      el.addEventListener('pointerdown', (e) => {
        if (!dragMode) return;
        dragging = true;
        activeSlot = slot.key;
        startX = e.clientX; startY = e.clientY;
        const cur = getSlot(slot.key);
        baseX = cur.x; baseY = cur.y;
        try { el.setPointerCapture(e.pointerId); } catch {}
        e.preventDefault();
        e.stopPropagation();
      });
      el.addEventListener('pointermove', (e) => {
        if (!dragging || !dragMode) return;
        const boxW = Math.max(1, window.innerWidth);
        const boxH = Math.max(1, window.innerHeight);
        const dx = ((e.clientX - startX) / boxW) * 100;
        const dy = ((e.clientY - startY) / boxH) * 100;
        const nx = Math.max(0, Math.min(100, +(baseX + dx).toFixed(2)));
        const ny = Math.max(0, Math.min(100, +(baseY + dy).toFixed(2)));
        setSlot(slot.key, { x: nx, y: ny });
        e.preventDefault();
      });
      const stopDrag = () => { dragging = false; };
      el.addEventListener('pointerup', stopDrag);
      el.addEventListener('pointercancel', stopDrag);
      document.body.appendChild(el);
    }
    return el;
  }

  // ── Sticker hit pad (transparent, native stickers only) ──
  // Every sticker's on-screen square is known here: the wordmark box comes from
  // window.OcWordmarkState (window layout [x, y, w, h] in CSS px) and each sticker's centre is
  // (x%, y%) inside it with side = size × rotation bounding factor. A tap hit-tests the stickers
  // from the topmost down (no layout coordinates needed from Rust beyond the wordmark box) and
  // selects it; dragging moves only the selected sticker. Nothing is ever drawn in this layer.
  function stickerLayout() {
    const wm = (typeof window.OcWordmarkState === 'object' && window.OcWordmarkState !== null) ? window.OcWordmarkState : null;
    if (!wm || !(Number(wm.w) > 0) || !(Number(wm.h) > 0)) return null;
    const recs = getStickerRecords();
    const items = [];
    for (const rec of recs) {
      const size = Math.max(14, Math.min(220, Number(rec.size) || 56));
      const rot = Math.max(-45, Math.min(45, Number(rec.rot) || 0));
      const rad = (rot * Math.PI) / 180;
      const cs = Math.abs(Math.cos(rad)) + Math.abs(Math.sin(rad));
      const side = size * cs;
      const xr = Number(rec.x), yr = Number(rec.y);
      const xp = isFinite(xr) ? Math.max(0, Math.min(100, xr)) : 50;
      const yp = isFinite(yr) ? Math.max(0, Math.min(100, yr)) : 31;
      items.push({
        id: rec.id,
        cx: Number(wm.x) + (xp / 100) * Number(wm.w),
        cy: Number(wm.y) + (yp / 100) * Number(wm.h),
        half: side / 2,
      });
    }
    return { wm, items };
  }

  function hitSticker(px, py) {
    const lay = stickerLayout();
    if (!lay) return null;
    for (let i = lay.items.length - 1; i >= 0; i--) {
      const it = lay.items[i];
      const h = Math.max(it.half, 12) + 2;
      if (px >= it.cx - h && px <= it.cx + h && py >= it.cy - h && py <= it.cy + h) return it.id;
    }
    return null;
  }

  function ensureStickerPad() {
    const id = 'oc-decor-el-logo';
    let el = document.getElementById(id);
    if (!el && document.body) {
      el = document.createElement('div');
      el.id = id;
      el.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483641;background:transparent;display:none;user-select:none;-webkit-user-select:none;touch-action:none;';
      el.addEventListener('pointerdown', (e) => {
        const wm = (typeof window.OcWordmarkState === 'object' && window.OcWordmarkState !== null) ? window.OcWordmarkState : null;
        if (!wm || !(Number(wm.w) > 0) || !(Number(wm.h) > 0)) return;
        e.preventDefault();
        e.stopPropagation();
        const hit = hitSticker(e.clientX, e.clientY);
        let target = hit;
        if (hit) {
          if (selectedStickerId !== hit) {
            selectedStickerId = hit;
            bumpStickers();
            pokeWake();
          }
          if (panelOpen && activeSlot === 'logo') renderPanel();
        } else if (dragMode) {
          // Drag mode: dragging anywhere moves the selected sticker (or the topmost one).
          const recs = getStickerRecords();
          if (!recs.some(r => r.id === selectedStickerId)) selectedStickerId = recs.length ? recs[recs.length - 1].id : '';
          target = selectedStickerId || null;
          bumpStickers();
          pokeWake();
        } else if (selectedStickerId) {
          // Tapping empty space clears the selection (and with it the highlight).
          selectedStickerId = '';
          bumpStickers();
          pokeWake();
          if (panelOpen) renderPanel();
        }
        if (!target) { padDrag = null; return; }
        const rec = getStickerRecords().find(r => r.id === target);
        if (!rec) { padDrag = null; return; }
        padDrag = {
          id: target,
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          baseX: Number(rec.x),
          baseY: Number(rec.y),
          boxW: Math.max(1, Number(wm.w)),
          boxH: Math.max(1, Number(wm.h)),
          moved: false,
        };
        try { el.setPointerCapture(e.pointerId); } catch {}
        el.style.cursor = 'grabbing';
      });
      el.addEventListener('pointermove', (e) => {
        if (!padDrag || e.pointerId !== padDrag.pointerId) return;
        if (!padDrag.moved && Math.abs(e.clientX - padDrag.startX) < 2 && Math.abs(e.clientY - padDrag.startY) < 2) return;
        padDrag.moved = true;
        const dx = ((e.clientX - padDrag.startX) / padDrag.boxW) * 100;
        const dy = ((e.clientY - padDrag.startY) / padDrag.boxH) * 100;
        const nx = Math.max(0, Math.min(100, +(padDrag.baseX + dx).toFixed(2)));
        const ny = Math.max(0, Math.min(100, +(padDrag.baseY + dy).toFixed(2)));
        updateSticker(padDrag.id, { x: nx, y: ny }, { silent: true });
        e.preventDefault();
      });
      const end = (e) => {
        if (!padDrag) return;
        if (e && e.pointerId !== undefined && e.pointerId !== padDrag.pointerId) return;
        const moved = padDrag.moved;
        padDrag = null;
        el.style.cursor = 'grab';
        flushStickerSave();
        renderLayers();
        if (moved && panelOpen && activeSlot === 'logo') renderPanel();
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      document.body.appendChild(el);
    }
    return el;
  }

  function ensureDragHint() {
    if (!document.body) return null;
    let h = document.getElementById(DRAG_HINT_ID);
    if (!h) {
      h = document.createElement('div');
      h.id = DRAG_HINT_ID;
      h.textContent = '스티커를 탭해 선택하고 그대로 끌어 이동';
      h.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:2147483643;pointer-events:none;background:rgba(24,24,27,0.92);color:#f4f4f5;border:1px solid rgba(255,255,255,0.18);border-radius:999px;padding:6px 12px;font:600 12px/1.3 -apple-system,BlinkMacSystemFont,sans-serif;white-space:nowrap;max-width:calc(100vw - 24px);overflow:hidden;text-overflow:ellipsis;box-shadow:0 6px 20px rgba(0,0,0,0.4);display:none;';
      document.body.appendChild(h);
    }
    return h;
  }

  // Returns 'none' | 'select' | 'drag' for the current sticker hit pad.
  function updateStickerPad() {
    const pad = ensureStickerPad();
    if (!pad) return 'none';
    if (padDrag) return 'drag';
    const onLogo = isLogoScreen();
    const wm = (typeof window.OcWordmarkState === 'object' && window.OcWordmarkState !== null) ? window.OcWordmarkState : null;
    const hasStickers = getStickerRecords().length > 0;
    const onWordmark = onLogo && wm && Number(wm.w) > 0 && Number(wm.h) > 0;
    const dragOn = dragMode && onWordmark;
    const selectMode = !dragOn && onWordmark && panelOpen && activeSlot === 'logo';
    if (!hasStickers || !(dragOn || selectMode)) {
      pad.style.display = 'none';
      return 'none';
    }
    pad.style.display = 'block';
    pad.style.cursor = 'grab';
    if (dragOn) {
      // Full-screen pad: dragging anywhere moves the selected sticker.
      pad.style.left = '0px';
      pad.style.top = '0px';
      pad.style.width = '100vw';
      pad.style.height = '100vh';
      return 'drag';
    }
    // Selection pad: the union of the wordmark box and every sticker's bounding square, so a
    // sticker dragged past the logo edge is still grabbable and the composer stays touchable.
    const lay = stickerLayout();
    if (!lay) { pad.style.display = 'none'; return 'none'; }
    let x0 = Number(wm.x) - 8, y0 = Number(wm.y) - 8;
    let x1 = Number(wm.x) + Number(wm.w) + 8, y1 = Number(wm.y) + Number(wm.h) + 8;
    for (const it of lay.items) {
      x0 = Math.min(x0, it.cx - it.half - 8);
      y0 = Math.min(y0, it.cy - it.half - 8);
      x1 = Math.max(x1, it.cx + it.half + 8);
      y1 = Math.max(y1, it.cy + it.half + 8);
    }
    x0 = Math.max(0, Math.round(x0));
    y0 = Math.max(0, Math.round(y0));
    x1 = Math.min(window.innerWidth, Math.round(x1));
    y1 = Math.min(window.innerHeight, Math.round(y1));
    pad.style.left = x0 + 'px';
    pad.style.top = y0 + 'px';
    pad.style.width = Math.max(1, x1 - x0) + 'px';
    pad.style.height = Math.max(1, y1 - y0) + 'px';
    return 'select';
  }

  function renderLayers() {
    if (!document.body) return;
    const onLogo = isLogoScreen();
    for (const slot of SLOTS) {
      if (slot.key === 'logo') continue;
      const el = ensureStickerEl(slot);
      if (!el) continue;
      // 'wordmark', 'plus' and the composer Send/Stop icons are rendered natively by Rust; no JS
      // overlay image is ever drawn for them.
      if (slot.key === 'plus' || slot.key === 'wordmark' || slot.native) {
        el.style.display = 'none';
        continue;
      }
      const st = getSlot(slot.key);
      const show = !!st.url && (dragMode || (!st.homeOnly || onLogo));
      if (!show) {
        el.style.display = 'none';
        continue;
      }
      if (el.tagName === 'IMG' && el.src !== st.url) el.src = st.url;
      el.style.display = 'block';
      el.style.left = st.x + 'vw';
      el.style.top = st.y + 'vh';
      el.style.width = st.size + 'px';
      el.style.height = st.size + 'px';
      el.style.opacity = String(st.alpha);
      el.style.borderRadius = st.radius + 'px';
      el.style.transform = `translate(-50%, -50%) rotate(${st.rot}deg)`;
      el.style.pointerEvents = dragMode ? 'auto' : 'none';
      el.style.outline = dragMode ? '2px dashed #60a5fa' : 'none';
      el.style.cursor = dragMode ? 'grab' : 'default';
      el.style.objectFit = 'cover';
    }
    const padMode = updateStickerPad();
    const hint = ensureDragHint();
    if (hint) {
      const on = padMode !== 'none';
      hint.style.display = on ? 'block' : 'none';
      if (on) {
        hint.textContent = padMode === 'drag'
          ? '스티커를 탭해 선택 · 화면 아무 곳이나 드래그해 선택한 스티커 이동'
          : '스티커를 탭해 선택하고 그대로 끌어 이동';
      }
    }
  }

  function buildPanel() {
    let p = document.getElementById(PANEL_ID);
    if (p) return p;
    p = document.createElement('div');
    p.id = PANEL_ID;
    p.style.cssText = 'box-sizing:border-box;position:fixed;right:28px;bottom:48px;width:288px;max-width:calc(100vw - 44px);max-height:74vh;overflow-y:auto;overflow-x:hidden;background:rgba(24,24,27,0.96);color:#f4f4f5;border:1px solid rgba(255,255,255,0.14);border-radius:14px;padding:12px;z-index:2147483645;font:12.5px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,0.5);backdrop-filter:blur(12px);display:none;';
    document.body.appendChild(p);
    return p;
  }

  function renderPanel() {
    const p = buildPanel();
    const cur = getSlot(activeSlot);
    p.innerHTML = '';

    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;gap:6px;';
    const title = document.createElement('b');
    title.textContent = '꾸미기 (스티커 · GIF · 아이콘)';
    title.style.cssText = 'font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '닫기';
    closeBtn.style.cssText = 'box-sizing:border-box;flex-shrink:0;background:#3f3f46;color:#fff;border:0;border-radius:7px;padding:4px 9px;font-size:11.5px;cursor:pointer;';
    closeBtn.onclick = () => {
      panelOpen = false;
      dragMode = false;
      bumpStickers();
      pokeWake();
      renderLayers();
      p.style.display = 'none';
    };
    hdr.append(title, closeBtn);
    p.appendChild(hdr);

    const tabs = document.createElement('div');
    tabs.style.cssText = 'display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:4px;margin-bottom:10px;';
    const TAB_LABELS = { logo: '로고', wordmark: '로고 교체', plus: '+ 버튼', send: '보내기', stop: '정지' };
    for (const sl of SLOTS) {
      const b = document.createElement('button');
      b.textContent = TAB_LABELS[sl.key] || '탭 아이콘';
      const on = activeSlot === sl.key;
      b.style.cssText = `box-sizing:border-box;border:1px solid ${on ? '#60a5fa' : 'rgba(255,255,255,0.12)'};background:${on ? '#1d4ed8' : '#27272a'};color:#fff;border-radius:8px;padding:6px 2px;font-size:11px;font-weight:${on ? '700' : '500'};cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;
      b.onclick = () => {
        activeSlot = sl.key;
        if (sl.key === 'logo') autoSelectTopSticker();
        bumpStickers();
        pokeWake();
        renderPanel();
        renderLayers();
      };
      tabs.appendChild(b);
    }
    p.appendChild(tabs);

    function addSlider(name, min, max, step, val, unit, onInput) {
      const wrap = document.createElement('label');
      wrap.style.cssText = 'display:block;margin-bottom:7px;';
      const top = document.createElement('div');
      top.style.cssText = 'display:flex;justify-content:space-between;font-size:11.5px;color:#d4d4d8;margin-bottom:2px;';
      const nSpan = document.createElement('span'); nSpan.textContent = name;
      const vSpan = document.createElement('span'); vSpan.textContent = val + unit;
      top.append(nSpan, vSpan);
      const inp = document.createElement('input');
      inp.type = 'range'; inp.min = String(min); inp.max = String(max); inp.step = String(step); inp.value = String(val);
      inp.style.cssText = 'box-sizing:border-box;width:100%;margin:0;';
      inp.oninput = () => {
        const num = Number(inp.value);
        vSpan.textContent = num + unit;
        onInput(num);
      };
      wrap.append(top, inp);
      p.appendChild(wrap);
    }

    if (activeSlot === 'logo') {
      // ── Sticker tab: many stickers, thumbnail chips, the sliders always follow the selected
      // sticker, and tapping a sticker on the logo screen selects / drags it.
      const recs = ensureStickerStates();
      const sel = recs.find(r => r.id === selectedStickerId) || null;

      const lbl = document.createElement('div');
      lbl.textContent = '로고 스티커 — 여러 개 추가 · 탭해 선택 · 드래그/슬라이더로 조절 (PNG · JPG · GIF)'; 
      lbl.style.cssText = 'color:#a1a1aa;font-size:11px;margin-bottom:6px;line-height:1.4;';
      p.appendChild(lbl);

      const chipRow = document.createElement('div');
      chipRow.style.cssText = 'display:flex;gap:8px;overflow-x:auto;padding:4px 6px 8px 2px;margin-bottom:6px;';
      if (!recs.length) {
        const empty = document.createElement('div');
        empty.textContent = '아직 스티커가 없습니다. 아래 “+ 스티커 추가”로 이미지나 GIF를 고르세요.';
        empty.style.cssText = 'color:#71717a;font-size:11.5px;padding:8px 2px;line-height:1.45;';
        chipRow.appendChild(empty);
      }
      for (const rec of recs) {
        const on = rec.id === selectedStickerId;
        const chip = document.createElement('div');
        chip.setAttribute('role', 'button');
        chip.style.cssText = `position:relative;flex:0 0 auto;width:50px;height:50px;border-radius:10px;background:#0f0f12;border:2px solid ${on ? '#60a5fa' : 'rgba(255,255,255,0.16)'};box-shadow:${on ? '0 0 0 2px rgba(96,165,250,0.35)' : 'none'};cursor:pointer;`;
        const img = document.createElement('img');
        img.src = rec.url;
        img.draggable = false;
        img.alt = 'sticker';
        img.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain;border-radius:8px;pointer-events:none;';
        chip.appendChild(img);
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '×';
        del.title = '이 스티커 삭제';
        del.style.cssText = 'position:absolute;right:-7px;top:-7px;width:21px;height:21px;line-height:18px;padding:0;border:1px solid rgba(255,255,255,0.4);border-radius:999px;background:#3f3f46;color:#fff;font:700 13px/1 sans-serif;cursor:pointer;text-align:center;';
        del.onclick = (e) => { e.stopPropagation(); deleteSticker(rec.id); renderPanel(); };
        chip.appendChild(del);
        chip.onclick = () => { selectSticker(rec.id); renderPanel(); };
        chipRow.appendChild(chip);
      }
      p.appendChild(chipRow);

      const addRow = document.createElement('div');
      addRow.style.cssText = 'display:flex;gap:6px;margin-bottom:8px;';
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.textContent = '+ 스티커 추가 (여러 장 선택 가능)';
      addBtn.style.cssText = 'box-sizing:border-box;flex:1;min-width:0;background:#2563eb;color:#fff;border:0;border-radius:8px;padding:8px 8px;font-weight:700;font-size:12px;cursor:pointer;';
      addBtn.onclick = () => pickStickers();
      addRow.appendChild(addBtn);
      if (recs.length) {
        const clrAll = document.createElement('button');
        clrAll.type = 'button';
        clrAll.textContent = '전체 삭제';
        clrAll.style.cssText = 'box-sizing:border-box;flex-shrink:0;background:#3f3f46;color:#fff;border:0;border-radius:8px;padding:8px 9px;font-size:11.5px;cursor:pointer;';
        clrAll.onclick = () => { clearAllStickers(); renderPanel(); };
        addRow.appendChild(clrAll);
      }
      p.appendChild(addRow);

      if (recs.length && !sel) {
        const hint = document.createElement('div');
        hint.textContent = '위 썸네일이나 로고 화면의 스티커를 탭하면 선택되어 파란 테두리로 표시되고, 아래 슬라이더로 조절할 수 있습니다.';
        hint.style.cssText = 'color:#71717a;font-size:11px;line-height:1.45;margin-bottom:8px;';
        p.appendChild(hint);
      }
      if (sel) {
        const mkBtn = (label, fn, disabled) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.disabled = !!disabled;
          b.style.cssText = `box-sizing:border-box;flex:1;min-width:0;background:#27272a;color:${disabled ? '#71717a' : '#e4e4e7'};border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:6px 2px;font-size:11px;cursor:${disabled ? 'default' : 'pointer'};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;
          b.onclick = fn;
          return b;
        };
        const selIdx = recs.findIndex(r => r.id === sel.id);
        const layRow = document.createElement('div');
        layRow.style.cssText = 'display:flex;gap:6px;margin-bottom:8px;';
        layRow.append(
          mkBtn('◀ 뒤로 보내기', () => { moveSticker(sel.id, -1); renderPanel(); }, selIdx <= 0),
          mkBtn(`앞으로 가져오기 ▶ (${selIdx + 1}/${recs.length})`, () => { moveSticker(sel.id, 1); renderPanel(); }, selIdx >= recs.length - 1),
        );
        p.appendChild(layRow);

        const dragBtn = document.createElement('button');
        dragBtn.type = 'button';
        dragBtn.textContent = dragMode ? '드래그 모드 ON — 화면 아무 곳이나 드래그해 선택 스티커 이동' : '드래그 모드 켜기 (화면 아무 곳이나 끌어 이동)';
        dragBtn.style.cssText = `box-sizing:border-box;width:100%;margin-bottom:8px;border:1px solid ${dragMode ? '#60a5fa' : 'rgba(255,255,255,0.14)'};background:${dragMode ? 'rgba(59,130,246,0.22)' : '#27272a'};color:#fff;border-radius:8px;padding:7px 6px;font-weight:600;font-size:11.5px;cursor:pointer;line-height:1.35;`;
        dragBtn.onclick = () => { dragMode = !dragMode; bumpStickers(); pokeWake(); renderLayers(); renderPanel(); };
        p.appendChild(dragBtn);

        const tip = document.createElement('div');
        tip.textContent = '로고 화면에서 스티커를 탭하면 선택되어 파란 테두리로 표시되고, 그대로 끌면 바로 이동합니다. 아래 슬라이더는 선택한 스티커에 적용됩니다.';
        tip.style.cssText = 'color:#a1a1aa;font-size:11px;line-height:1.45;margin-bottom:8px;';
        p.appendChild(tip);

        addSlider('크기', 14, 220, 1, Math.round(Number(sel.size) || 56), 'px', (v) => updateSticker(sel.id, { size: v }));
        addSlider('가로 위치 (X)', 0, 100, 0.5, Number(sel.x), '%', (v) => updateSticker(sel.id, { x: v }));
        addSlider('세로 위치 (Y)', 0, 100, 0.5, Number(sel.y), '%', (v) => updateSticker(sel.id, { y: v }));
        addSlider('회전', -45, 45, 1, Number(sel.rot) || 0, '°', (v) => updateSticker(sel.id, { rot: v }));
        addSlider('투명도', 10, 100, 5, Math.round((Number(sel.alpha) || 1) * 100), '%', (v) => updateSticker(sel.id, { alpha: v / 100 }));
        addSlider('모서리 둥글기', 0, 60, 1, Number(sel.radius) || 0, 'px', (v) => updateSticker(sel.id, { radius: v }));
      }
    } else {
      const slotMeta = SLOTS.find(s => s.key === activeSlot) || SLOTS[0];
      const lbl = document.createElement('div');
      lbl.textContent = slotMeta.label + ' (PNG · JPG · GIF 지원)';
      lbl.style.cssText = 'color:#a1a1aa;font-size:11px;margin-bottom:6px;';
      p.appendChild(lbl);

      const actRow = document.createElement('div');
      actRow.style.cssText = 'display:flex;gap:6px;margin-bottom:10px;';
      const pickBtn = document.createElement('button');
      pickBtn.textContent = cur.url ? '이미지·GIF 변경' : '이미지·GIF 선택';
      pickBtn.style.cssText = 'box-sizing:border-box;flex:1;min-width:0;background:#2563eb;color:#fff;border:0;border-radius:8px;padding:7px 8px;font-weight:600;font-size:12px;cursor:pointer;';
      pickBtn.onclick = () => pickImage(activeSlot, renderPanel);
      const clrBtn = document.createElement('button');
      clrBtn.textContent = activeSlot === 'wordmark' ? '원본 복원' : '초기화';
      clrBtn.style.cssText = 'box-sizing:border-box;flex-shrink:0;background:#3f3f46;color:#fff;border:0;border-radius:8px;padding:7px 10px;font-size:12px;cursor:pointer;';
      clrBtn.onclick = () => { clearSlot(activeSlot); renderPanel(); };
      actRow.append(pickBtn, clrBtn);
      p.appendChild(actRow);

      if (slotMeta.native) {
        const info = document.createElement('div');
        info.textContent = '세션 프롬프트창 오른쪽 버튼에 이 이미지·GIF가 표시됩니다. GIF는 움직이고, 초기화하면 기본 아이콘으로 돌아갑니다.';
        info.style.cssText = 'color:#a1a1aa;font-size:11px;line-height:1.45;margin-bottom:8px;';
        p.appendChild(info);
        if (cur.url && /^data:image\//.test(cur.url)) {
          const pv = document.createElement('img');
          pv.src = cur.url;
          pv.style.cssText = 'display:block;width:72px;height:72px;object-fit:cover;border-radius:12px;margin:0 auto 10px;background:#18181b;border:1px solid rgba(255,255,255,0.12);';
          p.appendChild(pv);
        }
      } else if (activeSlot === 'wordmark') {
        const info = document.createElement('div');
        info.textContent = '새 세션 화면의 openCode 로고 자리에 이 이미지·GIF가 대신 표시됩니다. 맞춤 모드로 로고 길이만큼 꽉 채우거나(채우기), 늘리거나(늘이기), 원본 크기로 중앙에 둘 수 있고 GIF는 움직입니다. 원본 복원을 누르면 기본 openCode 로고로 돌아갑니다.';
        info.style.cssText = 'color:#a1a1aa;font-size:11px;line-height:1.45;margin-bottom:8px;';
        p.appendChild(info);
        if (cur.url && /^data:image\//.test(cur.url)) {
          const pv = document.createElement('img');
          pv.src = cur.url;
          pv.style.cssText = 'display:block;max-width:100%;max-height:84px;object-fit:contain;border-radius:10px;margin:0 auto 10px;background:#18181b;border:1px solid rgba(255,255,255,0.12);padding:6px;box-sizing:border-box;';
          p.appendChild(pv);
        }

        const curFit = FIT_MODES.includes(cur.fit) ? cur.fit : 'contain';
        const FIT_LABELS = { contain: '맞춤', cover: '채우기', fill: '늘이기', center: '원본', width: '가로 꽉', height: '세로 꽉' };
        const fitLbl = document.createElement('div');
        fitLbl.textContent = '맞춤 모드 — 현재: ' + (FIT_LABELS[curFit] || '맞춤');
        fitLbl.style.cssText = 'font-size:11.5px;color:#d4d4d8;margin:0 0 4px;';
        p.appendChild(fitLbl);
        const fitRow = document.createElement('div');
        fitRow.style.cssText = 'display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px;margin-bottom:6px;';
        for (const key of ['contain', 'cover', 'fill', 'center']) {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = FIT_LABELS[key];
          const on = curFit === key;
          b.style.cssText = `box-sizing:border-box;border:1px solid ${on ? '#60a5fa' : 'rgba(255,255,255,0.12)'};background:${on ? '#1d4ed8' : '#27272a'};color:#fff;border-radius:8px;padding:7px 2px;font-size:11.5px;font-weight:${on ? '700' : '500'};cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;
          b.onclick = () => { setSlot('wordmark', { fit: key }); renderPanel(); };
          fitRow.appendChild(b);
        }
        p.appendChild(fitRow);

        const quickLbl = document.createElement('div');
        quickLbl.textContent = '빠른 정렬';
        quickLbl.style.cssText = 'font-size:11.5px;color:#d4d4d8;margin:6px 0 4px;';
        p.appendChild(quickLbl);
        const quickRow = document.createElement('div');
        quickRow.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;margin-bottom:10px;';
        const QUICK = [
          ['중앙', () => setSlot('wordmark', { fit: 'center', size: 100, height: 100 })],
          ['가로 꽉', () => setSlot('wordmark', { fit: 'width', size: 100 })],
          ['세로 꽉', () => setSlot('wordmark', { fit: 'height', height: 100 })],
          ['원본 크기 초기화', () => setSlot('wordmark', { fit: 'contain', size: 100, height: 100 })],
        ];
        for (const [label, fn] of QUICK) {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.style.cssText = 'box-sizing:border-box;background:#27272a;color:#e4e4e7;border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:7px 4px;font-size:11.5px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
          b.onclick = () => { fn(); renderPanel(); };
          quickRow.appendChild(b);
        }
        p.appendChild(quickRow);

        addSlider('크기 (%)', 20, 300, 1, Math.round(Number(cur.size) || 100), '%', (v) => setSlot(activeSlot, { size: v }));
        addSlider('높이 (%)', 20, 300, 1, Math.round(Number(cur.height) || 100), '%', (v) => setSlot(activeSlot, { height: v }));
        addSlider('투명도', 10, 100, 5, Math.round((Number(cur.alpha) || 1) * 100), '%', (v) => setSlot(activeSlot, { alpha: v / 100 }));
      } else {
        const dragBtn = document.createElement('button');
        dragBtn.textContent = dragMode ? '위치 드래그 ON (손가락으로 이동 중)' : '위치 직접 드래그 켜기';
        dragBtn.style.cssText = `box-sizing:border-box;width:100%;margin-bottom:10px;border:1px solid ${dragMode ? '#60a5fa' : 'rgba(255,255,255,0.14)'};background:${dragMode ? 'rgba(59,130,246,0.22)' : '#27272a'};color:#fff;border-radius:8px;padding:7px;font-weight:600;font-size:12px;cursor:pointer;`;
        dragBtn.onclick = () => { dragMode = !dragMode; renderLayers(); renderPanel(); };
        p.appendChild(dragBtn);

        addSlider('크기', 14, 220, 1, cur.size, 'px', (v) => setSlot(activeSlot, { size: v }));
        addSlider('가로 위치 (X)', 0, 100, 0.5, cur.x, '%', (v) => setSlot(activeSlot, { x: v }));
        addSlider('세로 위치 (Y)', 0, 100, 0.5, cur.y, '%', (v) => setSlot(activeSlot, { y: v }));
        addSlider('회전', -45, 45, 1, cur.rot, '°', (v) => setSlot(activeSlot, { rot: v }));
        addSlider('투명도', 10, 100, 5, Math.round(cur.alpha * 100), '%', (v) => setSlot(activeSlot, { alpha: v / 100 }));
        addSlider('모서리 둥글기', 0, 60, 1, cur.radius, 'px', (v) => setSlot(activeSlot, { radius: v }));

        const homeLbl = document.createElement('label');
        homeLbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11.5px;color:#d4d4d8;margin:6px 0 10px;cursor:pointer;';
        const homeChk = document.createElement('input');
        homeChk.type = 'checkbox';
        homeChk.checked = !!cur.homeOnly;
        homeChk.onchange = () => setSlot(activeSlot, { homeOnly: homeChk.checked });
        homeLbl.append(homeChk, document.createTextNode('새 세션 로고 화면에서만 보이기'));
        p.appendChild(homeLbl);
      }
    }

    if (window.OcWallpaper) {
      const wpRow = document.createElement('div');
      wpRow.style.cssText = 'border-top:1px solid rgba(255,255,255,0.12);padding-top:8px;display:flex;gap:6px;';
      const wpPick = document.createElement('button');
      wpPick.textContent = '배경화면 관리';
      wpPick.style.cssText = 'box-sizing:border-box;flex:1;background:#27272a;color:#e4e4e7;border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:6px;font-size:12px;cursor:pointer;';
      wpPick.onclick = () => { try { window.OcWallpaper.pick(); } catch {} };
      const wpClr = document.createElement('button');
      wpClr.textContent = '배경 초기화';
      wpClr.style.cssText = 'box-sizing:border-box;background:#27272a;color:#e4e4e7;border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:6px 9px;font-size:12px;cursor:pointer;';
      wpClr.onclick = () => { try { window.OcWallpaper.clear(); } catch {} };
      wpRow.append(wpPick, wpClr);
      p.appendChild(wpRow);
    }
  }

  function ensureFab() {
    if (!document.body) return;
    let b = document.getElementById(FAB_ID);
    if (!b) {
      b = document.createElement('button');
      b.id = FAB_ID;
      b.type = 'button';
      b.textContent = '꾸미기';
      b.style.cssText = 'position:fixed;right:10px;bottom:10px;z-index:2147483644;background:rgba(24,24,27,0.78);color:#e4e4e7;border:1px solid rgba(255,255,255,0.18);border-radius:999px;padding:4px 10px;font:11px/1.2 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;backdrop-filter:blur(6px);';
      b.onclick = () => toggle();
      document.body.appendChild(b);
    }
    b.style.display = isFabVisible() ? 'block' : 'none';
  }

  function toggle() {
    const p = buildPanel();
    if (p.style.display === 'none' || !p.style.display) {
      panelOpen = true;
      if (activeSlot === 'logo') autoSelectTopSticker();
      bumpStickers();
      pokeWake();
      renderPanel();
      p.style.display = 'block';
      renderLayers();
    } else {
      panelOpen = false;
      dragMode = false;
      bumpStickers();
      pokeWake();
      renderLayers();
      p.style.display = 'none';
    }
  }

  function hookRoutes() {
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function () {
      const r = origPush.apply(this, arguments);
      setTimeout(renderLayers, 40);
      return r;
    };
    history.replaceState = function () {
      const r = origReplace.apply(this, arguments);
      setTimeout(renderLayers, 40);
      return r;
    };
    window.addEventListener('popstate', () => setTimeout(renderLayers, 40));
    setInterval(renderLayers, 500);
  }

  function init() {
    ensureFab();
    refreshPlusRgba();
    setActionUrl('send', getSlot('send').url);
    setActionUrl('stop', getSlot('stop').url);
    setActionUrl('wordmark', getSlot('wordmark').url);
    ensureStickerStates();
    renderLayers();
    hookRoutes();
  }

  if (document.body) init();
  else window.addEventListener('DOMContentLoaded', init, { once: true });

  return {
    open: () => { panelOpen = true; if (activeSlot === 'logo') autoSelectTopSticker(); bumpStickers(); pokeWake(); renderPanel(); buildPanel().style.display = 'block'; renderLayers(); },
    getPlusRgba,
    getActionRgba,
    getActionMeta,
    getStickersMeta,
    getStickerRgba,
    selectSticker,
    getWordmarkRgba,
    getWordmarkMeta,
    refreshPlusRgba,
    toggle,
    renderLayers,
    renderPanel,
    pickImage,
    pickStickers,
    clearSlot,
    isFabVisible,
    setFabVisible,
    toggleFab,
  };
})();
