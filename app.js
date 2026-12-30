/* ============================================================
 * jnyxjg · 模特资料管理（静态前端 + Supabase）
 * 权限、数据隔离全部由 Supabase RLS 兜底，前端只做呈现与交互
 *
 * 2026-12-30 更新：
 *  - 筛选精简：主要筛选（去其他城市 / 出国 / 体检报告）+ 次要筛选（眼睛颜色 / 眼皮）
 *  - 导出改为 PDF：单条或当前筛选结果，一条模特一页，打印对话框里「另存为 PDF」
 *  - 照片支持图片与视频上传，图片上传前自动压缩，列表/缩略图懒加载
 *  - 修复详情里除封面外照片空白：打开详情时自动刷新签名链接
 *  - 性能：筛选计数一次算完、搜索防抖、签名链接缓存
 * ============================================================ */
(function () {
  'use strict';

  var CFG = window.APP_CONFIG || {};
  var sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

  var BUCKET = 'model-photos';
  var SIGN_TTL = 7200;                       // 签名链接有效期（秒）
  var IMG_MAX_EDGE = 1600;                   // 图片上传前最长边
  var VIDEO_WARN_SIZE = 60 * 1024 * 1024;    // 视频体积提醒阈值

  var FIELDS = [
    { key: 'code', label: '编号', type: 'text' },
    { key: 'name', label: '姓名', type: 'text', required: true },
    { key: 'height', label: '身高', type: 'number', unit: 'cm' },
    { key: 'weight', label: '体重', type: 'number', unit: 'kg' },
    { key: 'education', label: '学历', type: 'select', options: ['小学', '初中', '高中/中专', '大专', '本科', '硕士', '博士'] },
    { key: 'blood_type', label: '血型', type: 'select', options: ['A 型', 'B 型', 'AB 型', 'O 型', '未知'] },
    { key: 'interests', label: '兴趣', type: 'tags' },
    { key: 'hometown', label: '籍贯', type: 'text' },
    { key: 'residence', label: '现居地', type: 'text' },
    { key: 'eye_color', label: '眼睛颜色', type: 'select', options: ['黑色', '深棕', '棕色', '琥珀色', '绿色', '蓝色', '灰色', '其他'] },
    { key: 'eyelid', label: '眼皮', type: 'select', options: ['单眼皮', '双眼皮', '内双'] },
    { key: 'hair_color', label: '头发颜色', type: 'select', options: ['黑色', '深棕', '棕色', '亚麻色', '金色', '红色', '挑染', '其他'] },
    { key: 'genetic_disease', label: '是否有遗传病', type: 'bool', noteKey: 'genetic_note', noteLabel: '遗传病说明' },
    { key: 'infectious_disease', label: '是否有传染病', type: 'bool', noteKey: 'infectious_note', noteLabel: '传染病说明' },
    { key: 'has_medical_report', label: '是否有体检报告', type: 'bool' },
    { key: 'smoking', label: '是否吸烟', type: 'bool' },
    { key: 'drinking', label: '是否饮酒', type: 'bool' },
    { key: 'accept_relocate', label: '是否接受去其他城市', type: 'select', options: ['接受', '不接受', '可商议'] },
    { key: 'accept_abroad', label: '是否接受出国', type: 'select', options: ['接受', '不接受', '可商议'] },
    { key: 'note', label: '备注', type: 'textarea', full: true }
  ];

  // 精简后的筛选字段：主要 / 次要
  var FILTER_PRIMARY = ['accept_relocate', 'accept_abroad', 'has_medical_report'];
  var FILTER_SECONDARY = ['eye_color', 'eyelid'];

  var VIDEO_RE = /\.(mp4|m4v|mov|webm|ogv|ogg|avi|mkv|3gp)$/i;

  var state = {
    session: null,
    profile: null,
    models: [],
    photos: {},       // model_id -> [{id, path, sort}]
    fields: [],
    urls: {},         // path -> 签名 URL
    urlExp: {},       // path -> 过期时间戳
    filters: {},
    search: '',
    sort: 'updated_desc',
    viewMode: 'card',
    editingId: null,
    pendingFiles: [],
    blobUrls: [],
    keepPhotos: [],
    reportFile: null,
    secondaryOpen: false,
    countCache: null
  };

  // ---------------- 小工具 ----------------
  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function toast(msg, kind) {
    var t = $('#toast');
    t.textContent = msg;
    t.className = 'toast ' + (kind || '');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.className = 'toast hidden'; }, 2600);
  }
  function boolStr(v) { return v === true ? '是' : v === false ? '否' : '未填'; }
  function nowIso() { return new Date().toISOString(); }
  function uniq(arr) {
    var seen = {}, out = [];
    arr.forEach(function (x) { if (x && !seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }
  function debounce(fn, wait) {
    var t = null;
    return function () {
      var args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(self, args); }, wait);
    };
  }
  function isVideoPath(p) { return VIDEO_RE.test(String(p || '')); }
  // 缩略图约定：原图 path 后面加 .t.jpg（约 320px，20~40KB），列表和缩略条都读它
  function thumbPath(p) { return p + '.t.jpg'; }

  function defs() {
    var list = FIELDS.map(function (f) { return Object.assign({ id: 'f_' + f.key }, f); });
    state.fields.forEach(function (c) {
      list.push({
        id: 'c_' + c.key, key: c.key, label: c.label, type: c.type, custom: true,
        options: Array.isArray(c.options) ? c.options : [], required: c.required,
        show_in_list: c.show_in_list
      });
    });
    return list;
  }
  function defById(id) {
    var all = defs();
    for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
    return null;
  }
  function getVal(m, def) {
    if (!def) return null;
    if (def.custom) return (m.custom || {})[def.key];
    return m[def.key];
  }
  function display(def, v) {
    if (v === null || v === undefined || v === '') return '—';
    if (def.type === 'bool') return boolStr(v);
    if (def.type === 'tags' || def.type === 'multiselect') return Array.isArray(v) ? v.join('、') : String(v);
    if (def.type === 'number') return String(v) + (def.unit || '');
    return String(v);
  }

  // ---------------- 登录 ----------------
  function showLogin(msg, isErr) {
    $('#app-view').classList.add('hidden');
    $('#login-view').classList.remove('hidden');
    var box = $('#login-msg');
    box.textContent = msg || '';
    box.className = 'login-msg' + (isErr ? ' err' : '');
  }

  async function boot() {
    var res = await sb.auth.getSession();
    var session = res.data ? res.data.session : null;
    if (session) await enter(session);
    else showLogin();
    sb.auth.onAuthStateChange(function (_e, s) {
      if (!s) { state.session = null; state.profile = null; showLogin(); }
    });
  }

  async function enter(session) {
    state.session = session;
    var uid = session.user.id;
    var r = await sb.from('profiles').select('*').eq('id', uid).maybeSingle();
    var prof = r.data;
    if (r.error) { showLogin('读取账号信息失败：' + r.error.message, true); return; }
    if (!prof) {
      await sb.auth.signOut();
      showLogin('账号资料尚未初始化，请让管理员在数据库里补建档案后重试。', true);
      return;
    }
    if (!prof.active || prof.role === 'pending') {
      await sb.auth.signOut();
      showLogin('账号已创建，但还没有开通权限。请联系管理员在「账号管理」里把你设为浏览者。', true);
      return;
    }
    state.profile = prof;
    $('#login-view').classList.add('hidden');
    $('#app-view').classList.remove('hidden');
    $('#who').innerHTML = '<b>' + esc(prof.email || '') + '</b><br>' +
      (prof.role === 'admin' ? '管理员 · 可编辑' : '浏览者 · 只读');
    $$('.admin-only').forEach(function (el) { el.classList.toggle('hidden', prof.role !== 'admin'); });
    await loadAll();
    subscribeRealtime();
  }

  // ---------------- 数据加载 ----------------
  async function fetchAll() {
    return Promise.all([
      sb.from('models').select('*').order('updated_at', { ascending: false }),
      sb.from('model_photos').select('*').order('sort', { ascending: true }),
      sb.from('custom_fields').select('*').order('sort_order', { ascending: true })
    ]);
  }

  async function loadAll() {
    var out = await fetchAll();
    if (out[0].error) {                       // 偶发的首次请求失败，重试一次
      await new Promise(function (r) { setTimeout(r, 350); });
      out = await fetchAll();
    }
    if (out[0].error) {
      toast('读取资料失败：' + out[0].error.message, 'err');
      renderList();
      return;
    }
    state.models = out[0].data || [];
    state.fields = out[2].error ? [] : (out[2].data || []);
    state.photos = {};
    (out[1].data || []).forEach(function (p) {
      (state.photos[p.model_id] = state.photos[p.model_id] || []).push(p);
    });
    state.countCache = null;
    // 先出列表，再异步补签名链接（避免等图片地址时整页空白）
    renderFilters();
    renderChips();
    renderList();
    renderFields();
    if (!$('#view-accounts').classList.contains('hidden')) renderAccounts();
    ensureSigned(allPaths()).then(function () {
      renderList();
      if (!$('#drawer').classList.contains('hidden')) {
        var openId = $('#d-title').getAttribute('data-id');
        if (openId) openDetail(openId);
      }
      setTimeout(backfillThumbs, 900);
    });
  }

  function allPaths() {
    var paths = [];
    Object.keys(state.photos).forEach(function (mid) {
      state.photos[mid].forEach(function (p) {
        if (!p.path) return;
        paths.push(p.path);
        if (!isVideoPath(p.path)) paths.push(thumbPath(p.path));
      });
    });
    return uniq(paths);
  }

  // 只给缺失或即将过期的路径签名，避免每次都全量重签
  async function ensureSigned(paths) {
    var now = Date.now(), need = [];
    paths.forEach(function (p) {
      if (!p) return;
      if (!state.urls[p] || (state.urlExp[p] || 0) < now + 60000) need.push(p);
    });
    need = uniq(need);
    if (!need.length) return;
    for (var i = 0; i < need.length; i += 100) {
      var chunk = need.slice(i, i + 100);
      var r = await sb.storage.from(BUCKET).createSignedUrls(chunk, SIGN_TTL);
      (r.data || []).forEach(function (x) {
        if (x && x.signedUrl && x.path) {
          state.urls[x.path] = x.signedUrl;
          state.urlExp[x.path] = Date.now() + SIGN_TTL * 1000;
        }
      });
    }
  }

  // 某个模特的全部媒体（图片 + 视频），已带签名链接
  function mediaOf(mid) {
    return (state.photos[mid] || []).map(function (p) {
      var vid = isVideoPath(p.path);
      return {
        id: p.id, path: p.path, sort: p.sort || 0, isVideo: vid,
        url: state.urls[p.path] || '',
        thumb: vid ? '' : (state.urls[thumbPath(p.path)] || '')
      };
    });
  }

  function mediaTag(item, opt) {
    opt = opt || {};
    if (!item) return '';
    var src = opt.thumb ? (item.thumb || item.url) : item.url;
    if (!src) return '';
    var cls = opt.cls ? ' class="' + opt.cls + '"' : '';
    if (item.isVideo) {
      return '<video' + cls + ' src="' + esc(src) + '" muted playsinline preload="' +
        (opt.controls ? 'metadata' : 'none') + '"' + (opt.controls ? ' controls' : '') + '></video>';
    }
    return '<img' + cls + ' src="' + esc(src) + '" alt="" loading="' + (opt.eager ? 'eager' : 'lazy') + '" decoding="async">';
  }

  // ---------------- 筛选逻辑 ----------------
  function filtersActiveCount() {
    var n = 0;
    Object.keys(state.filters).forEach(function (k) {
      var f = state.filters[k];
      if (!f) return;
      if (f.kind === 'multi' && f.values.size) n++;
      if (f.kind === 'text' && f.q) n++;
    });
    return n;
  }
  function secondaryActiveCount() {
    var n = 0;
    FILTER_SECONDARY.forEach(function (key) {
      var f = state.filters['f_' + key];
      if (f && f.kind === 'multi' && f.values.size) n++;
    });
    return n;
  }

  function rowValues(m, def) {
    var v = getVal(m, def);
    if (def.type === 'bool') return [boolStr(v)];
    if (def.type === 'tags' || def.type === 'multiselect') {
      return Array.isArray(v) ? v.map(String) : (v ? [String(v)] : []);
    }
    if (v === null || v === undefined || v === '') return [];
    return [String(v)];
  }

  function matchRow(m, excludeId) {
    var pass = true;
    if (state.search) {
      var q = state.search.toLowerCase();
      var hay = [m.name, m.code, m.hometown, m.residence, m.note, (m.interests || []).join(' ')]
        .join(' ').toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    var ids = Object.keys(state.filters);
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (id === excludeId) continue;
      var f = state.filters[id];
      var def = defById(id);
      if (!f || !def) continue;
      if (f.kind === 'multi') {
        if (!f.values.size) continue;
        var vals = rowValues(m, def), hit = false;
        f.values.forEach(function (x) { if (vals.indexOf(x) !== -1) hit = true; });
        if (!hit) return false;
      } else if (f.kind === 'text') {
        if (!f.q) continue;
        var raw = getVal(m, def);
        var s = String(raw === null || raw === undefined ? '' : raw).toLowerCase();
        if (s.indexOf(f.q.toLowerCase()) === -1) return false;
      }
    }
    return pass;
  }

  function filtered() {
    var rows = state.models.filter(function (m) { return matchRow(m, null); });
    var s = state.sort;
    rows.sort(function (a, b) {
      if (s === 'height_asc') return (a.height || 0) - (b.height || 0);
      if (s === 'height_desc') return (b.height || 0) - (a.height || 0);
      if (s === 'weight_asc') return (a.weight || 0) - (b.weight || 0);
      if (s === 'weight_desc') return (b.weight || 0) - (a.weight || 0);
      return (b.updated_at || '').localeCompare(a.updated_at || '');
    });
    return rows;
  }

  // 每个选项的计数：一次算完，后面复用（原来是每个选项都全表过滤一遍）
  function buildCounts() {
    if (state.countCache) return state.countCache;
    var cache = {};
    defs().forEach(function (def) {
      if (FILTER_PRIMARY.indexOf(def.key) === -1 && FILTER_SECONDARY.indexOf(def.key) === -1) return;
      var map = {};
      state.models.forEach(function (m) {
        if (!matchRow(m, def.id)) return;
        rowValues(m, def).forEach(function (v) { map[v] = (map[v] || 0) + 1; });
      });
      cache[def.id] = map;
    });
    state.countCache = cache;
    return cache;
  }

  function fgroupHtml(def, counts) {
    var opts = def.type === 'bool' ? ['是', '否', '未填'] : (def.options || []);
    var cur = state.filters[def.id] || { kind: 'multi', values: new Set() };
    var cnt = counts[def.id] || {};
    var html = '<div class="fgroup" data-def="' + def.id + '"><h4>' + esc(def.label) + '</h4><div class="opts">';
    opts.forEach(function (o) {
      var on = cur.values.has(o);
      html += '<label class="opt' + (on ? ' on' : '') + '"><input type="checkbox" data-opt="' + esc(o) + '"' +
        (on ? ' checked' : '') + '>' + esc(o) + ' <span class="cnt muted">' + (cnt[o] || 0) + '</span></label>';
    });
    return html + '</div></div>';
  }

  function renderFilters() {
    var panel = $('#filter-panel');
    var counts = buildCounts();
    var byKey = {};
    defs().forEach(function (d) { byKey[d.key] = d; });

    var primary = FILTER_PRIMARY.map(function (k) { return byKey[k]; }).filter(Boolean);
    var second = FILTER_SECONDARY.map(function (k) { return byKey[k]; }).filter(Boolean);
    var secActive = secondaryActiveCount();
    var open = state.secondaryOpen || secActive > 0;

    var html = '<div class="fsec"><div class="fsec-h">主要筛选</div><div class="filter-grid">' +
      primary.map(function (d) { return fgroupHtml(d, counts); }).join('') + '</div></div>';

    html += '<div class="fsec"><button type="button" class="fsec-h toggle" id="fsec-toggle">' +
      '次要筛选（眼睛颜色 / 眼皮）' + (secActive ? ' <span class="badge">' + secActive + '</span>' : '') +
      '<span class="caret">' + (open ? '▾' : '▸') + '</span></button>' +
      '<div class="filter-grid' + (open ? '' : ' hidden') + '" id="fsec-body">' +
      second.map(function (d) { return fgroupHtml(d, counts); }).join('') + '</div></div>';

    html += '<div class="filter-foot"><span>多选取「或」，组之间取「且」</span>' +
      '<button class="btn ghost small" id="clear-filters">清空全部筛选</button></div>';
    panel.innerHTML = html;

    $$('.fgroup', panel).forEach(function (g) {
      var id = g.getAttribute('data-def');
      $$('input[data-opt]', g).forEach(function (cb) {
        cb.addEventListener('change', function () {
          var f = state.filters[id] || { kind: 'multi', values: new Set() };
          f.kind = 'multi';
          if (cb.checked) f.values.add(cb.getAttribute('data-opt'));
          else f.values.delete(cb.getAttribute('data-opt'));
          if (f.values.size) state.filters[id] = f; else delete state.filters[id];
          state.countCache = null;
          cb.closest('.opt').classList.toggle('on', cb.checked);
          refreshFilterCounts();
          renderChips(); renderList(); updateBadge();
        });
      });
    });

    var tg = $('#fsec-toggle');
    if (tg) tg.addEventListener('click', function () {
      state.secondaryOpen = !open;
      renderFilters();
    });
    var clr = $('#clear-filters');
    if (clr) clr.addEventListener('click', function () {
      state.filters = {}; state.search = '';
      if ($('#search')) $('#search').value = '';
      state.countCache = null;
      renderFilters(); renderChips(); renderList();
    });
    updateBadge();
  }

  // 只更新数字与次要筛选徽标，不重建 DOM
  function refreshFilterCounts() {
    var counts = buildCounts();
    $$('#filter-panel .fgroup').forEach(function (g) {
      var map = counts[g.getAttribute('data-def')] || {};
      $$('input[data-opt]', g).forEach(function (cb) {
        var span = cb.parentNode.querySelector('.cnt');
        if (span) span.textContent = map[cb.getAttribute('data-opt')] || 0;
      });
    });
    var secActive = secondaryActiveCount();
    var tg = $('#fsec-toggle');
    if (tg) {
      var b = tg.querySelector('.badge');
      if (secActive) {
        if (!b) { b = document.createElement('span'); b.className = 'badge'; tg.insertBefore(b, tg.querySelector('.caret')); }
        b.textContent = secActive;
      } else if (b) b.remove();
    }
  }

  function updateBadge() {
    var badge = $('#filter-badge');
    if (!badge) return;
    var n = filtersActiveCount();
    badge.textContent = n;
    badge.classList.toggle('hidden', n === 0);
  }

  function renderChips() {
    var box = $('#chips');
    var html = '';
    Object.keys(state.filters).forEach(function (id) {
      var f = state.filters[id];
      var def = defById(id);
      if (!f || !def) return;
      if (f.kind === 'multi' && f.values.size) {
        html += '<span class="chip">' + esc(def.label) + '：' + esc(Array.from(f.values).join(' / ')) +
          ' <button data-chip="' + id + '">✕</button></span>';
      }
      if (f.kind === 'text' && f.q) {
        html += '<span class="chip">' + esc(def.label) + ' 含「' + esc(f.q) + '」 <button data-chip="' + id + '">✕</button></span>';
      }
    });
    box.innerHTML = html;
    $$('button[data-chip]', box).forEach(function (b) {
      b.addEventListener('click', function () {
        delete state.filters[b.getAttribute('data-chip')];
        state.countCache = null;
        renderFilters(); renderChips(); renderList();
      });
    });
  }

  // ---------------- 列表渲染 ----------------
  function renderList() {
    var rows = filtered();
    $('#count').textContent = rows.length;
    $('#empty').classList.toggle('hidden', rows.length > 0);
    var isCard = state.viewMode === 'card';
    $('#grid').classList.toggle('hidden', !isCard);
    $('#table-wrap').classList.toggle('hidden', isCard);
    if (!rows.length) { $('#grid').innerHTML = ''; $('#table-wrap').innerHTML = ''; return; }

    if (isCard) {
      var h = '';
      rows.forEach(function (m, idx) {
        var media = mediaOf(m.id);
        var cover = media[0];
        var tags = '';
        if (m.height) tags += '<span class="tag">' + esc(m.height) + 'cm</span>';
        if (m.weight) tags += '<span class="tag">' + esc(m.weight) + 'kg</span>';
        if (m.residence) tags += '<span class="tag">' + esc(m.residence) + '</span>';
        if (m.genetic_disease === true) tags += '<span class="tag warn">遗传病</span>';
        if (m.infectious_disease === true) tags += '<span class="tag warn">传染病</span>';
        if (m.has_medical_report === true) tags += '<span class="tag ok">有体检</span>';
        h += '<article class="mcard" data-id="' + m.id + '">' +
          '<div class="mcard-photo">' +
          (cover && (cover.url || cover.thumb)
            ? mediaTag(cover, { cls: 'cover', thumb: true, eager: idx < 8 }) + (cover.isVideo ? '<span class="vbadge">▶</span>' : '')
            : '<span class="noimg">J</span>') +
          '</div>' +
          '<div class="mcard-body">' +
          '<div class="mcard-name"><span>' + esc(m.name || '未命名') + '</span>' +
          '<span class="mcard-code">' + esc(m.code || '') + '</span></div>' +
          '<div class="mcard-meta">' + esc([m.education, m.hometown].filter(Boolean).join(' · ') || '—') + '</div>' +
          '<div class="tags">' + tags + '</div>' +
          '</div></article>';
      });
      var grid = $('#grid');
      grid.innerHTML = h;
      $$('.mcard', grid).forEach(function (c) {
        c.addEventListener('click', function () { openDetail(c.getAttribute('data-id')); });
      });
    } else {
      var t = '<table><thead><tr><th>姓名</th><th>编号</th><th>身高(cm)</th><th>体重(kg)</th>' +
        '<th>学历</th><th>籍贯</th><th>现居地</th><th>更新时间</th></tr></thead><tbody>';
      rows.forEach(function (m) {
        t += '<tr data-id="' + m.id + '"><td><b>' + esc(m.name || '未命名') + '</b></td>' +
          '<td>' + esc(m.code || '—') + '</td>' +
          '<td>' + esc(m.height || '—') + '</td>' +
          '<td>' + esc(m.weight || '—') + '</td>' +
          '<td>' + esc(m.education || '—') + '</td>' +
          '<td>' + esc(m.hometown || '—') + '</td>' +
          '<td>' + esc(m.residence || '—') + '</td>' +
          '<td>' + esc((m.updated_at || '').slice(0, 16).replace('T', ' ')) + '</td></tr>';
      });
      t += '</tbody></table>';
      var wrap = $('#table-wrap');
      wrap.innerHTML = t;
      $$('tbody tr', wrap).forEach(function (tr) {
        tr.addEventListener('click', function () { openDetail(tr.getAttribute('data-id')); });
      });
    }
  }

  // ---------------- 详情 ----------------
  function findModel(id) {
    for (var i = 0; i < state.models.length; i++) if (state.models[i].id === id) return state.models[i];
    return null;
  }

  async function openDetail(id) {
    var m = findModel(id);
    if (!m) return;
    var isAdmin = state.profile && state.profile.role === 'admin';
    var photos = state.photos[id] || [];
    // 打开详情时确认签名链接仍然有效（过期会导致除封面外全部空白）
    var need = photos.map(function (p) { return p.path; });
    var stale = need.some(function (p) {
      return !state.urls[p] || (state.urlExp[p] || 0) < Date.now() + 60000;
    });
    if (stale) await ensureSigned(need);
    var media = mediaOf(id);

    var coverBg = media.length && media[0].thumb
      ? ' style="background-image:url(&quot;' + esc(media[0].thumb) + '&quot;)"' : '';
    var html = '<div class="gallery"><div class="gallery-main" id="gmain"' + coverBg + '>' +
      (media.length ? mediaTag(media[0], { cls: 'main-media', controls: true, eager: true }) : '<span class="noimg">J</span>') +
      (media.length && media[0].isVideo ? '<span class="vbadge big">视频</span>' : '') +
      '</div>';
    if (media.length > 1) {
      html += '<div class="thumbs">';
      media.forEach(function (item, i) {
        html += '<button type="button" class="thumb' + (i === 0 ? ' on' : '') + '" data-i="' + i + '">' +
          mediaTag(item, { cls: 'thumb-media', thumb: true, eager: true }) +
          (item.isVideo ? '<span class="vbadge sm">▶</span>' : '') + '</button>';
      });
      html += '</div>';
    }
    html += '</div><div class="info-grid">';
    defs().forEach(function (def) {
      var v = display(def, getVal(m, def));
      html += '<div class="info' + (def.type === 'textarea' ? ' full' : '') + '"><dt>' + esc(def.label) + '</dt><dd>' + esc(v) + '</dd></div>';
      if (def.noteKey && m[def.noteKey]) {
        html += '<div class="info full"><dt>' + esc(def.noteLabel) + '</dt><dd>' + esc(m[def.noteKey]) + '</dd></div>';
      }
    });
    html += '<div class="info"><dt>创建时间</dt><dd>' + esc((m.created_at || '').slice(0, 16).replace('T', ' ')) + '</dd></div>';
    html += '<div class="info"><dt>更新时间</dt><dd>' + esc((m.updated_at || '').slice(0, 16).replace('T', ' ')) + '</dd></div>';
    html += '</div>';

    if (m.medical_report_path) {
      html += '<div class="sec-title">体检报告</div><div><button class="btn ghost small" id="open-report">打开体检报告</button></div>';
    }
    html += '<div class="drawer-foot">' +
      '<button class="btn ghost" id="d-pdf">导出 PDF</button>' +
      (isAdmin ? '<button class="btn primary" id="d-edit">编辑</button><button class="btn danger" id="d-del">删除</button>' : '') +
      '</div>';

    $('#d-title').textContent = (m.name || '未命名') + (m.code ? ' · ' + m.code : '');
    $('#d-title').setAttribute('data-id', id);
    $('#drawer-body').innerHTML = html;
    $('#drawer').classList.remove('hidden');
    $('#drawer-mask').classList.remove('hidden');

    $$('#drawer-body .thumb').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var i = parseInt(btn.getAttribute('data-i'), 10);
        var item = media[i];
        if (!item) return;
        $$('#drawer-body .thumb').forEach(function (x) { x.classList.remove('on'); });
        btn.classList.add('on');
        var box = $('#gmain');
        box.style.backgroundImage = item.thumb ? 'url("' + item.thumb + '")' : '';
        box.innerHTML = mediaTag(item, { cls: 'main-media', controls: true, eager: true }) +
          (item.isVideo ? '<span class="vbadge big">视频</span>' : '');
      });
    });

    var rp = $('#open-report');
    if (rp) rp.addEventListener('click', async function () {
      var r = await sb.storage.from('model-reports').createSignedUrl(m.medical_report_path, 600);
      if (r.error) { toast('报告读取失败：' + r.error.message, 'err'); return; }
      window.open(r.data.signedUrl, '_blank');
    });
    var pdf = $('#d-pdf');
    if (pdf) pdf.addEventListener('click', function () { exportPdf([id]); });
    var ed = $('#d-edit');
    if (ed) ed.addEventListener('click', function () { closeDrawer(); openForm(id); });
    var dl = $('#d-del');
    if (dl) dl.addEventListener('click', function () { removeModel(id); });
  }

  function closeDrawer() {
    $('#drawer').classList.add('hidden');
    $('#drawer-mask').classList.add('hidden');
    var box = $('#gmain');
    if (box) box.innerHTML = '';
  }

  // ---------------- 新增 / 编辑 ----------------
  function fieldInput(def, value) {
    var v = value;
    var id = 'in_' + def.id;
    if (def.type === 'textarea') {
      return '<textarea id="' + id + '" data-def="' + def.id + '">' + esc(v || '') + '</textarea>';
    }
    if (def.type === 'number') {
      return '<input id="' + id + '" data-def="' + def.id + '" type="number" step="0.1" value="' +
        (v === null || v === undefined ? '' : esc(v)) + '">';
    }
    if (def.type === 'bool') {
      return '<select id="' + id + '" data-def="' + def.id + '">' +
        '<option value="">未填</option>' +
        '<option value="true"' + (v === true ? ' selected' : '') + '>是</option>' +
        '<option value="false"' + (v === false ? ' selected' : '') + '>否</option></select>';
    }
    if (def.type === 'select') {
      var h = '<select id="' + id + '" data-def="' + def.id + '"><option value="">请选择</option>';
      (def.options || []).forEach(function (o) {
        h += '<option value="' + esc(o) + '"' + (v === o ? ' selected' : '') + '>' + esc(o) + '</option>';
      });
      return h + '</select>';
    }
    if (def.type === 'multiselect') {
      var cur = Array.isArray(v) ? v : [];
      var s = '<div class="upload-box" id="' + id + '" data-def="' + def.id + '" data-multi="1"><div class="opts">';
      (def.options || []).forEach(function (o) {
        s += '<label class="opt' + (cur.indexOf(o) !== -1 ? ' on' : '') + '"><input type="checkbox" value="' + esc(o) + '"' +
          (cur.indexOf(o) !== -1 ? ' checked' : '') + '>' + esc(o) + '</label>';
      });
      return s + '</div></div>';
    }
    if (def.type === 'date') {
      return '<input id="' + id + '" data-def="' + def.id + '" type="date" value="' + esc(v || '') + '">';
    }
    if (def.type === 'tags') {
      return '<input id="' + id + '" data-def="' + def.id + '" value="' + esc(Array.isArray(v) ? v.join(', ') : (v || '')) +
        '" placeholder="用逗号分隔，例如：摄影, 旅行">';
    }
    return '<input id="' + id + '" data-def="' + def.id + '" value="' + esc(v || '') + '">';
  }

  function openForm(id) {
    state.editingId = id || null;
    state.pendingFiles = [];
    state.keepPhotos = [];
    state.blobUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    state.blobUrls = [];
    state.reportFile = null;
    var m = id ? findModel(id) : null;
    $('#modal-title').textContent = m ? '编辑资料' : '新增资料';
    var html = '';
    defs().forEach(function (def) {
      var v = m ? getVal(m, def) : (def.type === 'tags' ? [] : null);
      html += '<label class="' + (def.type === 'textarea' ? 'full' : '') + '">' + esc(def.label) +
        (def.required ? ' <span style="color:#d9534f">*</span>' : '') + fieldInput(def, v) + '</label>';
      if (def.noteKey) {
        html += '<label>' + esc(def.noteLabel) +
          '<input data-note="' + def.noteKey + '" value="' + esc(m && m[def.noteKey] ? m[def.noteKey] : '') + '"></label>';
      }
    });
    html += '<div class="full"><label>照片 / 视频（可多选，私有存储）</label><div class="upload-box">' +
      '<input type="file" id="photo-input" accept="image/*,video/*" multiple>' +
      '<div class="hint">支持图片（JPG/PNG/WebP，自动压缩到长边 1600px）与视频（MP4/MOV/WebM，单个建议不超过 50MB）</div>' +
      '<div class="photo-preview" id="photo-preview"></div></div></div>';
    html += '<div class="full"><label>体检报告文件（PDF/图片，可选）</label><div class="upload-box">' +
      '<input type="file" id="report-input" accept="application/pdf,image/*">' +
      '<div class="hint" id="report-hint">' + (m && m.medical_report_path ? '已上传，重新选择将覆盖' : '未上传') + '</div></div></div>';

    $('#form-fields').innerHTML = html;
    $('#modal').classList.remove('hidden');
    $('#modal-mask').classList.remove('hidden');

    if (m) {
      state.keepPhotos = (state.photos[m.id] || []).map(function (p) { return p; });
      renderPhotoPreview();
    }
    var pi = $('#photo-input');
    pi.addEventListener('change', function () {
      state.pendingFiles = state.pendingFiles.concat(Array.prototype.slice.call(pi.files || []));
      pi.value = '';
      renderPhotoPreview();
    });
    var ri = $('#report-input');
    ri.addEventListener('change', function () {
      state.reportFile = (ri.files || [])[0] || null;
      if (state.reportFile) $('#report-hint').textContent = '已选择：' + state.reportFile.name;
    });
    $$('#form-fields .opts').forEach(function (box) {
      $$('input[type=checkbox]', box).forEach(function (cb) {
        cb.addEventListener('change', function () { cb.closest('.opt').classList.toggle('on', cb.checked); });
      });
    });
  }

  function renderPhotoPreview() {
    var box = $('#photo-preview');
    if (!box) return;
    state.blobUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    state.blobUrls = [];
    var html = '';
    state.keepPhotos.forEach(function (p) {
      var vid = isVideoPath(p.path);
      var item = {
        path: p.path, isVideo: vid, url: state.urls[p.path] || '',
        thumb: vid ? '' : (state.urls[thumbPath(p.path)] || '')
      };
      html += '<div class="p" data-kind="' + (item.isVideo ? 'video' : 'image') + '">' +
        ((item.thumb || item.url) ? mediaTag(item, { cls: 'pv-media', thumb: true, eager: true }) : '<span class="pv-none">无预览</span>') +
        (item.isVideo ? '<span class="vbadge sm">▶</span>' : '') +
        '<button type="button" data-del="' + p.id + '">✕</button></div>';
    });
    state.pendingFiles.forEach(function (f, i) {
      var isVid = /^video\//.test(f.type) || VIDEO_RE.test(f.name);
      var u = URL.createObjectURL(f);
      state.blobUrls.push(u);
      html += '<div class="p">' +
        (isVid
          ? '<video class="pv-media" src="' + esc(u) + '" muted playsinline preload="metadata"></video><span class="vbadge sm">▶</span>'
          : '<img class="pv-media" src="' + esc(u) + '" alt="">') +
        '<button type="button" data-pend="' + i + '">✕</button></div>';
    });
    box.innerHTML = html;
    $$('button[data-pend]', box).forEach(function (b) {
      b.addEventListener('click', function () {
        state.pendingFiles.splice(parseInt(b.getAttribute('data-pend'), 10), 1);
        renderPhotoPreview();
      });
    });
    $$('button[data-del]', box).forEach(function (b) {
      b.addEventListener('click', async function () {
        var pid = b.getAttribute('data-del');
        var p = state.keepPhotos.filter(function (x) { return x.id === pid; })[0];
        if (!p) return;
        if (!confirm('删除这个文件？')) return;
        await sb.from('model_photos').delete().eq('id', pid);
        await sb.storage.from(BUCKET).remove([p.path]);
        state.keepPhotos = state.keepPhotos.filter(function (x) { return x.id !== pid; });
        renderPhotoPreview();
        toast('已删除', 'ok');
        scheduleReload();
      });
    });
  }

  function collectForm() {
    var payload = {};
    var notes = {};
    defs().forEach(function (def) {
      if (def.custom) {
        var box = $('#in_' + def.id);
        if (!box) return;
        payload.custom = payload.custom || {};
        if (def.type === 'multiselect') {
          payload.custom[def.key] = $$('input:checked', box).map(function (c) { return c.value; });
        } else {
          payload.custom[def.key] = readOne(box, def);
        }
        return;
      }
      var el = $('#in_' + def.id);
      payload[def.key] = readOne(el, def);
      if (def.noteKey) {
        var n = $('[data-note="' + def.noteKey + '"]');
        notes[def.noteKey] = n ? (n.value || null) : null;
      }
    });
    Object.keys(notes).forEach(function (k) { payload[k] = notes[k]; });
    return payload;
  }

  function readOne(el, def) {
    if (!el) return null;
    var v = el.value;
    if (def.type === 'number') return v === '' ? null : parseFloat(v);
    if (def.type === 'bool') return v === '' ? null : v === 'true';
    if (def.type === 'tags') return v.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (v === '') return null;
    return v;
  }

  // 图片上传前压缩：长边不超过 1600px，转 JPEG
  function shrinkImage(file) {
    return new Promise(function (resolve) {
      if (!/^image\//.test(file.type) || /gif/i.test(file.type) || /svg/i.test(file.type)) { resolve(file); return; }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var w = img.naturalWidth, h = img.naturalHeight;
          var scale = Math.min(1, IMG_MAX_EDGE / Math.max(w, h));
          var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
          var cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          cv.getContext('2d').drawImage(img, 0, 0, cw, ch);
          cv.toBlob(function (blob) {
            URL.revokeObjectURL(url);
            if (!blob) { resolve(file); return; }
            var name = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
            resolve(new File([blob], name, { type: 'image/jpeg' }));
          }, 'image/jpeg', 0.85);
        } catch (e) {
          URL.revokeObjectURL(url);
          resolve(file);
        }
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  // 生成缩略图并上传（原图 path + .t.jpg）
  function makeThumbBlob(blob, maxEdge, quality) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        try {
          var w = img.naturalWidth || 1, h = img.naturalHeight || 1;
          var scale = Math.min(1, (maxEdge || 320) / Math.max(w, h));
          var cv = document.createElement('canvas');
          cv.width = Math.max(1, Math.round(w * scale));
          cv.height = Math.max(1, Math.round(h * scale));
          cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
          cv.toBlob(function (b) { URL.revokeObjectURL(url); resolve(b); }, 'image/jpeg', quality || 0.8);
        } catch (e) { URL.revokeObjectURL(url); resolve(null); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  async function uploadThumb(path, blob) {
    try {
      var tb = await makeThumbBlob(blob, 480, 0.8);
      if (!tb) return false;
      var r = await sb.storage.from(BUCKET).upload(thumbPath(path), tb, { contentType: 'image/jpeg', upsert: true });
      return !r.error;
    } catch (e) { return false; }
  }

  // 老照片补缩略图：管理员登录后台静默执行一次，之后列表就是秒开
  var THUMB_MISS = 'jnyx_thumb_miss';
  var backfilling = false;
  function missList() { try { return JSON.parse(localStorage.getItem(THUMB_MISS) || '[]'); } catch (e) { return []; } }
  function pushMiss(arr) { try { localStorage.setItem(THUMB_MISS, JSON.stringify(arr.slice(-300))); } catch (e) { } }

  async function backfillThumbs() {
    if (backfilling || !state.profile || state.profile.role !== 'admin') return;
    var miss = missList(), todo = [];
    Object.keys(state.photos).forEach(function (mid) {
      state.photos[mid].forEach(function (p) {
        if (isVideoPath(p.path)) return;
        if (state.urls[thumbPath(p.path)]) return;
        if (miss.indexOf(p.path) > -1) return;
        todo.push(p.path);
      });
    });
    if (!todo.length) return;
    backfilling = true;
    var list = todo.slice(0, 80), failed = [], ok = 0;
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      try {
        var src = state.urls[p];
        if (!src) throw new Error('no url');
        var r = await fetch(src, { signal: AbortSignal.timeout(25000) });
        if (!r.ok) throw new Error('http ' + r.status);
        var blob = await r.blob();
        if (!(await uploadThumb(p, blob))) throw new Error('upload');
        ok++;
      } catch (e) { failed.push(p); }
    }
    backfilling = false;
    if (failed.length) pushMiss(missList().concat(failed));
    if (ok) {
      await ensureSigned(allPaths());
      renderList();
      toast('已为 ' + ok + ' 张照片生成缩略图，加载更快了', 'ok');
    }
  }

  async function saveForm(e) {
    e.preventDefault();
    var payload = collectForm();
    if (!payload.name) { toast('姓名不能为空', 'err'); return; }
    var hadCustom = state.editingId ? (findModel(state.editingId).custom || {}) : {};
    payload.custom = Object.assign({}, hadCustom, payload.custom || {});
    payload.created_by = state.session.user.id;
    var mid = state.editingId;

    var res;
    if (mid) {
      res = await sb.from('models').update(payload).eq('id', mid).select().single();
    } else {
      res = await sb.from('models').insert(payload).select().single();
    }
    if (res.error) { toast('保存失败：' + res.error.message, 'err'); return; }
    mid = res.data.id;

    // 上传图片 / 视频
    var saved = 0, failed = 0;
    var base = (state.photos[mid] || []).length;
    for (var i = 0; i < state.pendingFiles.length; i++) {
      var f = state.pendingFiles[i];
      var isVid = /^video\//.test(f.type) || VIDEO_RE.test(f.name);
      var blob = f;
      var ext;
      if (isVid) {
        if (f.size > VIDEO_WARN_SIZE) { toast('视频「' + f.name + '」超过 60MB，已跳过', 'err'); failed++; continue; }
        ext = (f.name.split('.').pop() || 'mp4').toLowerCase();
      } else {
        blob = await shrinkImage(f);
        ext = 'jpg';
      }
      var path = mid + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
      if (state.pendingFiles.length > 1) toast('正在上传 ' + (i + 1) + '/' + state.pendingFiles.length + '…');
      var up = await sb.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || f.type, upsert: false });
      if (up.error) { toast('上传失败：' + up.error.message, 'err'); failed++; continue; }
      var ins = await sb.from('model_photos').insert({ model_id: mid, path: path, sort: base + i });
      if (!ins.error) {
        saved++;
        if (!isVid) await uploadThumb(path, blob);
      } else failed++;
    }
    // 上传体检报告
    if (state.reportFile) {
      var rf = state.reportFile;
      var rext = (rf.name.split('.').pop() || 'pdf').toLowerCase();
      var rpath = mid + '/report-' + Date.now() + '.' + rext;
      var ur = await sb.storage.from('model-reports').upload(rpath, rf, { contentType: rf.type, upsert: true });
      if (!ur.error) {
        await sb.from('models').update({ medical_report_path: rpath, has_medical_report: true }).eq('id', mid);
      } else {
        toast('报告上传失败：' + ur.error.message, 'err');
      }
    }
    // 审计日志
    await sb.from('audit_logs').insert({
      actor: state.session.user.id, actor_email: state.profile.email,
      action: state.editingId ? 'update' : 'create', target: mid,
      detail: { name: payload.name }
    }).then(function () { }, function () { });

    closeModal();
    toast((state.editingId ? '已保存' : '已新增') + (saved ? '，' + saved + ' 个媒体文件' : '') + (failed ? '，' + failed + ' 个失败' : ''), failed ? 'err' : 'ok');
    await loadAll();
  }

  function closeModal() {
    $('#modal').classList.add('hidden');
    $('#modal-mask').classList.add('hidden');
    state.pendingFiles = [];
    state.blobUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    state.blobUrls = [];
  }

  async function removeModel(id) {
    var m = findModel(id);
    if (!m) return;
    if (!confirm('确认删除「' + (m.name || '未命名') + '」的全部资料和照片？此操作不可恢复。')) return;
    var files = (state.photos[id] || []).map(function (p) { return p.path; });
    var r = await sb.from('models').delete().eq('id', id);
    if (r.error) { toast('删除失败：' + r.error.message, 'err'); return; }
    if (files.length) await sb.storage.from(BUCKET).remove(files);
    if (m.medical_report_path) await sb.storage.from('model-reports').remove([m.medical_report_path]);
    await sb.from('audit_logs').insert({
      actor: state.session.user.id, actor_email: state.profile.email,
      action: 'delete', target: id, detail: { name: m.name }
    }).then(function () { }, function () { });
    closeDrawer();
    toast('已删除', 'ok');
    await loadAll();
  }

  // ---------------- 字段管理 ----------------
  function renderFields() {
    var box = $('#fields-list');
    if (!box) return;
    if (!state.fields.length) { box.innerHTML = '<div class="row"><span class="muted">还没有自定义字段</span></div>'; return; }
    var html = '';
    state.fields.forEach(function (f) {
      html += '<div class="row"><div><div class="main-t">' + esc(f.label) + '</div>' +
        '<div class="sub">类型：' + esc(f.type) + (f.options && f.options.length ? ' · 选项：' + esc(f.options.join(' / ')) : '') +
        (f.required ? ' · 必填' : '') + '</div></div>' +
        '<div class="acts"><button class="btn danger small" data-fdel="' + f.id + '" data-fkey="' + esc(f.key) + '">删除</button></div></div>';
    });
    box.innerHTML = html;
    $$('button[data-fdel]', box).forEach(function (b) {
      b.addEventListener('click', function () { deleteField(b.getAttribute('data-fdel'), b.getAttribute('data-fkey')); });
    });
  }

  async function addField(e) {
    e.preventDefault();
    var label = $('#f-label').value.trim();
    var type = $('#f-type').value;
    if (!label) return;
    var key = 'cf_' + Date.now().toString(36);
    var options = $('#f-options').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    if ((type === 'select' || type === 'multiselect') && !options.length) { toast('请填写选项', 'err'); return; }
    var r = await sb.from('custom_fields').insert({
      key: key, label: label, type: type, options: options,
      required: $('#f-required').checked, show_in_list: $('#f-list').checked,
      sort_order: (state.fields.length + 1) * 10
    });
    if (r.error) { toast('添加失败：' + r.error.message, 'err'); return; }
    $('#field-form').reset();
    $('#f-list').checked = true;
    toast('字段已添加', 'ok');
    await loadAll();
  }

  async function deleteField(id, key) {
    if (!confirm('删除这个字段？所有资料里该字段的数据会被清空，且不可恢复。')) return;
    var r = await sb.from('custom_fields').delete().eq('id', id);
    if (r.error) { toast('删除失败：' + r.error.message, 'err'); return; }
    var rows = await sb.from('models').select('id, custom').not('custom', 'is', null);
    if (!rows.error) {
      var jobs = [];
      (rows.data || []).forEach(function (m) {
        if (m.custom && Object.prototype.hasOwnProperty.call(m.custom, key)) {
          var c = Object.assign({}, m.custom);
          delete c[key];
          jobs.push(sb.from('models').update({ custom: c }).eq('id', m.id));
        }
      });
      await Promise.all(jobs);
    }
    toast('字段已删除', 'ok');
    await loadAll();
  }

  // ---------------- 账号管理 ----------------
  async function renderAccounts() {
    var box = $('#accounts-list');
    if (!box || !state.profile || state.profile.role !== 'admin') return;
    var r = await sb.from('profiles').select('*').order('created_at', { ascending: true });
    if (r.error) { box.innerHTML = '<div class="row"><span class="muted">读取失败：' + esc(r.error.message) + '</span></div>'; return; }
    var html = '';
    r.data.forEach(function (p) {
      var mine = p.id === state.profile.id;
      html += '<div class="row"><div><div class="main-t">' + esc(p.email || p.id) +
        ' <span class="pill ' + p.role + '">' + ({ admin: '管理员', viewer: '浏览者', pending: '未开通' }[p.role] || p.role) + '</span>' +
        (p.active ? '' : ' <span class="pill">已停用</span>') + '</div>' +
        '<div class="sub">创建于 ' + esc((p.created_at || '').slice(0, 10)) + '</div></div>' +
        '<div class="acts">' +
        '<select data-role="' + p.id + '" class="select"' + (mine ? ' disabled' : '') + '>' +
        ['admin', 'viewer', 'pending'].map(function (x) {
          return '<option value="' + x + '"' + (p.role === x ? ' selected' : '') + '>' +
            ({ admin: '管理员', viewer: '浏览者', pending: '未开通' }[x]) + '</option>';
        }).join('') + '</select>' +
        '<button class="btn ghost small" data-active="' + p.id + '" data-cur="' + (p.active ? '1' : '0') + '"' + (mine ? ' disabled' : '') + '>' +
        (p.active ? '停用' : '启用') + '</button>' +
        '</div></div>';
    });
    box.innerHTML = html || '<div class="row"><span class="muted">暂无其他账号</span></div>';
    $$('select[data-role]', box).forEach(function (s) {
      s.addEventListener('change', async function () {
        var r2 = await sb.from('profiles').update({ role: s.value }).eq('id', s.getAttribute('data-role'));
        if (r2.error) { toast('修改失败：' + r2.error.message, 'err'); return; }
        toast('权限已更新', 'ok');
        renderAccounts();
      });
    });
    $$('button[data-active]', box).forEach(function (b) {
      b.addEventListener('click', async function () {
        var next = b.getAttribute('data-cur') === '1' ? false : true;
        var r3 = await sb.from('profiles').update({ active: next }).eq('id', b.getAttribute('data-active'));
        if (r3.error) { toast('修改失败：' + r3.error.message, 'err'); return; }
        toast(next ? '已启用' : '已停用', 'ok');
        renderAccounts();
      });
    });
  }

  // ---------------- 导出 PDF ----------------
  function pdfCss() {
    return [
      '@page{size:A4;margin:12mm}',
      '*{box-sizing:border-box}',
      'body{margin:0;color:#12262b;font:12px/1.62 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#fff}',
      '.sheet{padding:0 2mm 6mm}',
      '.sheet + .sheet{page-break-before:always}',
      '.hd{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #0f2e31;padding-bottom:6px;margin-bottom:10px}',
      '.hd h1{font-size:20px;margin:0}',
      '.hd .meta{font-size:10.5px;color:#7d9198;text-align:right;line-height:1.5}',
      '.gal{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}',
      '.gal figure{margin:0;width:calc(33.33% - 4px);height:62mm;overflow:hidden;border-radius:6px;background:#eef2f3}',
      '.gal img{width:100%;height:100%;object-fit:cover;display:block}',
      '.gal figcaption{font-size:9px;color:#7d9198;margin-top:2px}',
      '.grid{display:grid;grid-template-columns:1fr 1fr;gap:4px 10px}',
      '.it{border:1px solid #e2e8ea;border-radius:6px;padding:4px 8px;break-inside:avoid}',
      '.it dt{font-size:9.5px;color:#7d9198;margin:0}',
      '.it dd{margin:0;font-size:11.5px;font-weight:600;word-break:break-word}',
      '.it.full{grid-column:1/-1}',
      '.note{margin-top:8px;font-size:10.5px;color:#7d9198}',
      '.tip{position:fixed;left:0;right:0;bottom:0;background:#0f2e31;color:#fff;padding:8px 14px;font-size:11px;text-align:center}',
      '@media print{.tip{display:none}}'
    ].join('');
  }

  function pdfSheet(m) {
    var media = mediaOf(m.id);
    var imgs = media.filter(function (x) { return !x.isVideo && x.url; });
    var vids = media.filter(function (x) { return x.isVideo; });
    var h = '<section class="sheet">';
    h += '<div class="hd"><div><h1>' + esc(m.name || '未命名') + '</h1>' +
      '<div class="note">编号：' + esc(m.code || '—') + '</div></div>' +
      '<div class="meta">资料导出 · ' + esc(new Date().toLocaleString('zh-CN')) +
      '<br>更新于 ' + esc((m.updated_at || '').slice(0, 16).replace('T', ' ')) + '</div></div>';
    if (imgs.length) {
      h += '<div class="gal">';
      imgs.slice(0, 3).forEach(function (x, i) {
        h += '<figure><img src="' + esc(x.url) + '" alt=""><figcaption>照片 ' + (i + 1) + '</figcaption></figure>';
      });
      h += '</div>';
    }
    if (imgs.length > 3) {
      h += '<div class="gal">';
      imgs.slice(3, 6).forEach(function (x, i) {
        h += '<figure><img src="' + esc(x.url) + '" alt=""><figcaption>照片 ' + (i + 4) + '</figcaption></figure>';
      });
      h += '</div>';
    }
    h += '<div class="grid">';
    defs().forEach(function (def) {
      var v = display(def, getVal(m, def));
      h += '<div class="it' + (def.type === 'textarea' ? ' full' : '') + '"><dt>' + esc(def.label) + '</dt><dd>' + esc(v) + '</dd></div>';
      if (def.noteKey && m[def.noteKey]) {
        h += '<div class="it full"><dt>' + esc(def.noteLabel) + '</dt><dd>' + esc(m[def.noteKey]) + '</dd></div>';
      }
    });
    h += '</div>';
    var extra = [];
    if (vids.length) extra.push('视频 ' + vids.length + ' 个（PDF 无法放置视频，请在系统详情页播放）');
    if (m.medical_report_path) extra.push('体检报告已上传（可在系统详情页打开）');
    if (extra.length) h += '<div class="note">' + extra.map(esc).join(' ｜ ') + '</div>';
    return h + '</section>';
  }

  function exportPdf(ids) {
    var list = (ids && ids.length ? ids.map(findModel) : filtered()).filter(Boolean);
    if (!list.length) { toast('没有可导出的资料', 'err'); return; }
    var title = '模特资料 · ' + (list.length === 1 ? (list[0].name || '未命名') : (list.length + ' 份'));
    var html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<title>' + esc(title) + '</title><style>' + pdfCss() + '</style></head><body>' +
      list.map(pdfSheet).join('') +
      '<div class="tip">在打印窗口里把「目标」选成「另存为 PDF」，点保存即可得到 PDF 文件</div>' +
      '</body></html>';
    var w = window.open('', '_blank');
    if (!w) { toast('浏览器拦截了新窗口，请允许弹窗后重试', 'err'); return; }
    w.document.open();
    w.document.write(html);
    w.document.close();
    toast('正在生成 PDF 预览（共 ' + list.length + ' 份）', 'ok');
    var printed = false;
    var go = function () {
      if (printed) return;
      printed = true;
      try { w.focus(); w.print(); } catch (e) { }
    };
    w.onload = function () { setTimeout(go, 800); };
    setTimeout(go, 3000);   // 图片很慢时也保证弹出打印
  }

  // 保留 CSV 导出（字段管理里可继续用）
  function exportCsv() {
    var rows = filtered();
    var cols = defs();
    var head = ['姓名'].concat(cols.filter(function (d) { return d.key !== 'name'; }).map(function (d) { return d.label; }));
    var lines = [head.map(csvCell).join(',')];
    rows.forEach(function (m) {
      var line = [m.name || ''];
      cols.filter(function (d) { return d.key !== 'name'; }).forEach(function (d) {
        line.push(display(d, getVal(m, d)).replace('—', ''));
      });
      lines.push(line.map(csvCell).join(','));
    });
    var blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'jnyxjg-' + new Date().toISOString().slice(0, 10) + '.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }
  function csvCell(v) { return '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"'; }

  // ---------------- 实时同步 ----------------
  var reloadTimer = null;
  function scheduleReload() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(function () { loadAll(); }, 500);
  }
  function subscribeRealtime() {
    sb.channel('jnyxjg-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'models' }, function () {
        toast('资料有更新，正在同步…');
        scheduleReload();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'model_photos' }, function () { scheduleReload(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'custom_fields' }, function () {
        toast('字段有更新，正在同步…');
        scheduleReload();
      })
      .subscribe();
  }

  // ---------------- 事件绑定 ----------------
  function bind() {
    $('#login-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      var email = $('#login-email').value.trim();
      var pwd = $('#login-password').value;
      var btn = $('#login-submit');
      btn.disabled = true; btn.textContent = '登录中…';
      var r = await sb.auth.signInWithPassword({ email: email, password: pwd });
      btn.disabled = false; btn.textContent = '登录';
      if (r.error) { showLogin('登录失败：' + r.error.message, true); return; }
      await enter(r.data.session);
    });

    $('#signup-btn').addEventListener('click', async function () {
      var email = $('#login-email').value.trim();
      var pwd = $('#login-password').value;
      if (!email || pwd.length < 6) { showLogin('请先填写邮箱和至少 6 位密码，再点注册。', true); return; }
      var r = await sb.auth.signUp({ email: email, password: pwd });
      if (r.error) { showLogin('注册失败：' + r.error.message, true); return; }
      showLogin('账号已创建（' + email + '）。如果开启了邮箱验证，请先点邮件里的确认链接；随后由管理员在「账号管理」里把你设为浏览者即可浏览。');
    });

    $('#logout-btn').addEventListener('click', async function () { await sb.auth.signOut(); showLogin('已退出登录'); });

    $('#pwd-btn').addEventListener('click', async function () {
      var p1 = prompt('请输入新密码（至少 6 位）');
      if (!p1) return;
      if (p1.length < 6) { toast('密码太短，至少 6 位', 'err'); return; }
      var p2 = prompt('请再输入一次确认');
      if (p1 !== p2) { toast('两次输入不一致', 'err'); return; }
      var r = await sb.auth.updateUser({ password: p1 });
      if (r.error) { toast('修改失败：' + r.error.message, 'err'); return; }
      toast('密码已修改', 'ok');
    });

    $$('.nav-item').forEach(function (b) {
      b.addEventListener('click', function () {
        $$('.nav-item').forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        var v = b.getAttribute('data-view');
        $('#view-list').classList.toggle('hidden', v !== 'list');
        $('#view-fields').classList.toggle('hidden', v !== 'fields');
        $('#view-accounts').classList.toggle('hidden', v !== 'accounts');
        if (v === 'accounts') renderAccounts();
        if (v === 'fields') renderFields();
      });
    });

    var onSearch = debounce(function (val) {
      state.search = val;
      renderList();
    }, 160);
    $('#search').addEventListener('input', function (e) { onSearch(e.target.value.trim()); });
    $('#sort').addEventListener('change', function (e) { state.sort = e.target.value; renderList(); });
    $$('.seg-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        $$('.seg-btn').forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        state.viewMode = b.getAttribute('data-viewmode');
        renderList();
      });
    });
    $('#toggle-filter').addEventListener('click', function () {
      $('#filter-panel').classList.toggle('hidden');
    });
    $('#add-btn').addEventListener('click', function () { openForm(null); });
    $('#export-btn').addEventListener('click', function () { exportPdf(); });
    $('#field-form').addEventListener('submit', addField);
    $('#f-type').addEventListener('change', function () {
      var t = $('#f-type').value;
      $('#f-options-wrap').classList.toggle('hidden', !(t === 'select' || t === 'multiselect'));
    });
    $('#drawer-close').addEventListener('click', closeDrawer);
    $('#drawer-mask').addEventListener('click', closeDrawer);
    $('#modal-close').addEventListener('click', closeModal);
    $('#modal-cancel').addEventListener('click', closeModal);
    $('#modal-mask').addEventListener('click', closeModal);
    $('#model-form').addEventListener('submit', saveForm);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closeDrawer(); closeModal(); }
    });
  }

  // 供排障使用（不暴露任何写操作）
  window.__JNYX = {
    state: state,
    filtered: filtered,
    openDetail: openDetail,
    exportPdf: exportPdf,
    exportCsv: exportCsv,
    backfill: backfillThumbs,
    uploadThumb: uploadThumb,
    makeThumbBlob: makeThumbBlob,
    sb: sb
  };

  bind();
  boot();
})();
