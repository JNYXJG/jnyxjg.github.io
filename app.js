/* ============================================================
 * jnyxjg · 模特资料管理（静态前端 + Supabase）
 * 权限、数据隔离全部由 Supabase RLS 兜底，前端只做呈现与交互
 * ============================================================ */
(function () {
  'use strict';

  var CFG = window.APP_CONFIG || {};
  var sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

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

  var state = {
    session: null,
    profile: null,
    models: [],
    photos: {},
    fields: [],
    urls: {},
    filters: {},
    search: '',
    sort: 'updated_desc',
    viewMode: 'card',
    editingId: null,
    pendingFiles: [],
    keepPhotos: [],
    reportFile: null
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
  function numOrNull(v) { var n = parseFloat(v); return isNaN(n) ? null : n; }
  function nowIso() { return new Date().toISOString(); }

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
  async function loadAll() {
    var out = await Promise.all([
      sb.from('models').select('*').order('updated_at', { ascending: false }),
      sb.from('model_photos').select('*').order('sort', { ascending: true }),
      sb.from('custom_fields').select('*').order('sort_order', { ascending: true })
    ]);
    if (out[0].error) { toast('读取资料失败：' + out[0].error.message, 'err'); return; }
    state.models = out[0].data || [];
    state.fields = out[2].error ? [] : (out[2].data || []);
    state.photos = {};
    (out[1].data || []).forEach(function (p) {
      (state.photos[p.model_id] = state.photos[p.model_id] || []).push(p);
    });
    await signPhotos();
    renderFilters();
    renderList();
    renderFields();
    renderAccounts();
  }

  async function signPhotos() {
    var paths = [];
    Object.keys(state.photos).forEach(function (mid) {
      state.photos[mid].forEach(function (p) { paths.push(p.path); });
    });
    state.urls = {};
    if (!paths.length) return;
    var chunk = paths.slice(0, 200);
    var r = await sb.storage.from('model-photos').createSignedUrls(chunk, 3600);
    (r.data || []).forEach(function (x) { if (x.signedUrl) state.urls[x.path] = x.signedUrl; });
  }

  function photoUrl(mid) {
    var list = state.photos[mid] || [];
    for (var i = 0; i < list.length; i++) {
      var u = state.urls[list[i].path];
      if (u) return u;
    }
    return '';
  }

  // ---------------- 筛选逻辑 ----------------
  function filtersActiveCount() {
    var n = 0;
    Object.keys(state.filters).forEach(function (k) {
      var f = state.filters[k];
      if (!f) return;
      if (f.kind === 'multi' && f.values.size) n++;
      if (f.kind === 'range' && (f.min !== null || f.max !== null)) n++;
      if (f.kind === 'text' && f.q) n++;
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
    // 全局搜索
    if (state.search) {
      var q = state.search.toLowerCase();
      var hay = [m.name, m.code, m.hometown, m.residence, m.note, (m.interests || []).join(' ')]
        .join(' ').toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    Object.keys(state.filters).forEach(function (id) {
      if (!pass || id === excludeId) return;
      var f = state.filters[id];
      var def = defById(id);
      if (!f || !def) return;
      if (f.kind === 'multi') {
        if (!f.values.size) return;
        var vals = rowValues(m, def);
        var hit = false;
        f.values.forEach(function (x) { if (vals.indexOf(x) !== -1) hit = true; });
        if (!hit) pass = false;
      } else if (f.kind === 'range') {
        var n = parseFloat(getVal(m, def));
        if (f.min !== null && !(n >= f.min)) pass = false;
        if (f.max !== null && !(n <= f.max)) pass = false;
      } else if (f.kind === 'text') {
        if (!f.q) return;
        var s = String(getVal(m, def) === null || getVal(m, def) === undefined ? '' : getVal(m, def)).toLowerCase();
        if (s.indexOf(f.q.toLowerCase()) === -1) pass = false;
      }
    });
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

  function renderFilters() {
    var panel = $('#filter-panel');
    var html = '<div class="filter-grid">';
    defs().forEach(function (def) {
      if (def.type === 'textarea' && def.key === 'note') { /* 仍可筛 */ }
      html += '<div class="fgroup" data-def="' + def.id + '"><h4>' + esc(def.label) + '</h4>';
      if (def.type === 'number') {
        var f = state.filters[def.id] || { kind: 'range', min: null, max: null };
        html += '<div class="range">' +
          '<input type="number" data-range="min" placeholder="最小" value="' + (f.min === null ? '' : f.min) + '">' +
          '<span class="muted">~</span>' +
          '<input type="number" data-range="max" placeholder="最大" value="' + (f.max === null ? '' : f.max) + '">' +
          '</div>';
      } else if (def.type === 'select' || def.type === 'bool' || def.type === 'tags' || def.type === 'multiselect') {
        var opts = def.type === 'bool' ? ['是', '否', '未填'] : (def.options || []);
        if (def.type === 'tags' || def.type === 'multiselect') {
          var set = {};
          state.models.forEach(function (m) { rowValues(m, def).forEach(function (v) { set[v] = 1; }); });
          Object.keys(set).forEach(function (v) { if (opts.indexOf(v) === -1) opts.push(v); });
        }
        var cur = state.filters[def.id] || { kind: 'multi', values: new Set() };
        html += '<div class="opts">';
        opts.forEach(function (o) {
          var base = state.models.filter(function (m) { return matchRow(m, def.id); });
          var cnt = base.filter(function (m) { return rowValues(m, def).indexOf(o) !== -1; }).length;
          var on = cur.values.has(o);
          html += '<label class="opt' + (on ? ' on' : '') + '"><input type="checkbox" data-opt="' + esc(o) + '"' +
            (on ? ' checked' : '') + '>' + esc(o) + ' <span class="muted">' + cnt + '</span></label>';
        });
        html += '</div>';
      } else {
        var tf = state.filters[def.id] || { kind: 'text', q: '' };
        html += '<input type="text" data-text="1" placeholder="包含…" value="' + esc(tf.q) + '">';
      }
      html += '</div>';
    });
    html += '</div><div class="filter-foot"><span>多选取“或”，字段之间取“且”，数字按区间</span>' +
      '<button class="btn ghost small" id="clear-filters">清空全部筛选</button></div>';
    panel.innerHTML = html;

    // 事件
    $$('.fgroup', panel).forEach(function (g) {
      var id = g.getAttribute('data-def');
      var def = defById(id);
      $$('input[data-opt]', g).forEach(function (cb) {
        cb.addEventListener('change', function () {
          var f = state.filters[id] || { kind: 'multi', values: new Set() };
          f.kind = 'multi';
          if (cb.checked) f.values.add(cb.getAttribute('data-opt'));
          else f.values.delete(cb.getAttribute('data-opt'));
          state.filters[id] = f;
          renderFilters(); renderChips(); renderList();
        });
      });
      $$('input[data-range]', g).forEach(function (inp) {
        inp.addEventListener('input', function () {
          var f = state.filters[id] || { kind: 'range', min: null, max: null };
          f.kind = 'range';
          f[inp.getAttribute('data-range')] = inp.value === '' ? null : parseFloat(inp.value);
          state.filters[id] = f;
          renderChips(); renderList();
        });
        inp.addEventListener('change', function () { renderFilters(); });
      });
      var tx = $('input[data-text]', g);
      if (tx) {
        tx.addEventListener('input', function () {
          state.filters[id] = { kind: 'text', q: tx.value };
          renderChips(); renderList();
        });
      }
    });
    var clr = $('#clear-filters');
    if (clr) clr.addEventListener('click', function () {
      state.filters = {}; state.search = ''; $('#search').value = '';
      renderFilters(); renderChips(); renderList();
    });
    var badge = $('#filter-badge');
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
        var arr = Array.from(f.values);
        html += '<span class="chip">' + esc(def.label) + '：' + esc(arr.join(' / ')) +
          ' <button data-chip="' + id + '">✕</button></span>';
      }
      if (f.kind === 'range' && (f.min !== null || f.max !== null)) {
        html += '<span class="chip">' + esc(def.label) + '：' + (f.min === null ? '不限' : f.min) + '~' +
          (f.max === null ? '不限' : f.max) + ' <button data-chip="' + id + '">✕</button></span>';
      }
      if (f.kind === 'text' && f.q) {
        html += '<span class="chip">' + esc(def.label) + ' 含「' + esc(f.q) + '」 <button data-chip="' + id + '">✕</button></span>';
      }
    });
    box.innerHTML = html;
    $$('button[data-chip]', box).forEach(function (b) {
      b.addEventListener('click', function () {
        delete state.filters[b.getAttribute('data-chip')];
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
      rows.forEach(function (m) {
        var u = photoUrl(m.id);
        var tags = '';
        if (m.height) tags += '<span class="tag">' + esc(m.height) + 'cm</span>';
        if (m.weight) tags += '<span class="tag">' + esc(m.weight) + 'kg</span>';
        if (m.residence) tags += '<span class="tag">' + esc(m.residence) + '</span>';
        if (m.genetic_disease === true) tags += '<span class="tag warn">遗传病</span>';
        if (m.infectious_disease === true) tags += '<span class="tag warn">传染病</span>';
        if (m.has_medical_report === true) tags += '<span class="tag ok">有体检</span>';
        h += '<article class="mcard" data-id="' + m.id + '">' +
          '<div class="mcard-photo" style="' + (u ? 'background-image:url(\'' + u + '\')' : '') + '">' +
          (u ? '' : '<span class="noimg">J</span>') + '</div>' +
          '<div class="mcard-body">' +
          '<div class="mcard-name"><span>' + esc(m.name || '未命名') + '</span>' +
          '<span class="mcard-code">' + esc(m.code || '') + '</span></div>' +
          '<div class="mcard-meta">' + esc([m.education, m.hometown].filter(Boolean).join(' · ') || '—') + '</div>' +
          '<div class="tags">' + tags + '</div>' +
          '</div></article>';
      });
      $('#grid').innerHTML = h;
      $$('.mcard').forEach(function (c) {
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
      $('#table-wrap').innerHTML = t;
      $$('#table-wrap tbody tr').forEach(function (tr) {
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
    var html = '<div class="gallery">' +
      '<div class="gallery-main" id="gmain" style="' +
      (photos.length && state.urls[photos[0].path] ? 'background-image:url(\'' + state.urls[photos[0].path] + '\')' : '') + '">' +
      (photos.length ? '' : '<span class="noimg">J</span>') + '</div>';
    if (photos.length > 1) {
      html += '<div class="thumbs">';
      photos.forEach(function (p, i) {
        var u = state.urls[p.path] || '';
        html += '<div class="thumb' + (i === 0 ? ' on' : '') + '" data-u="' + u + '" style="background-image:url(\'' + u + '\')"></div>';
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
    if (isAdmin) {
      html += '<div class="drawer-foot"><button class="btn primary" id="d-edit">编辑</button>' +
        '<button class="btn danger" id="d-del">删除</button></div>';
    }
    $('#d-title').textContent = (m.name || '未命名') + (m.code ? ' · ' + m.code : '');
    $('#drawer-body').innerHTML = html;
    $('#drawer').classList.remove('hidden');
    $('#drawer-mask').classList.remove('hidden');

    $$('#drawer-body .thumb').forEach(function (t) {
      t.addEventListener('click', function () {
        $$('#drawer-body .thumb').forEach(function (x) { x.classList.remove('on'); });
        t.classList.add('on');
        $('#gmain').style.backgroundImage = 'url(\'' + t.getAttribute('data-u') + '\')';
      });
    });
    var rp = $('#open-report');
    if (rp) rp.addEventListener('click', async function () {
      var r = await sb.storage.from('model-reports').createSignedUrl(m.medical_report_path, 600);
      if (r.error) { toast('报告读取失败：' + r.error.message, 'err'); return; }
      window.open(r.data.signedUrl, '_blank');
    });
    var ed = $('#d-edit');
    if (ed) ed.addEventListener('click', function () { closeDrawer(); openForm(id); });
    var dl = $('#d-del');
    if (dl) dl.addEventListener('click', function () { removeModel(id); });
  }

  function closeDrawer() {
    $('#drawer').classList.add('hidden');
    $('#drawer-mask').classList.add('hidden');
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
    state.reportFile = null;
    var m = id ? findModel(id) : null;
    $('#modal-title').textContent = m ? '编辑资料' : '新增资料';
    var html = '';
    defs().forEach(function (def) {
      var v = m ? getVal(m, def) : (def.type === 'tags' ? [] : null);
      html += '<label class="' + (def.type === 'textarea' ? 'full' : '') + '">' + esc(def.label) +
        (def.required ? ' <span style="color:#d9534f">*</span>' : '') + fieldInput(def, v) + '</label>';
      if (def.noteKey) {
        html += '<label class="' + '' + '">' + esc(def.noteLabel) +
          '<input data-note="' + def.noteKey + '" value="' + esc(m && m[def.noteKey] ? m[def.noteKey] : '') + '"></label>';
      }
    });
    // 照片
    html += '<div class="full"><label>照片（可多选，私有存储）</label><div class="upload-box">' +
      '<input type="file" id="photo-input" accept="image/*" multiple>' +
      '<div class="hint">支持 JPG/PNG/WebP，单张建议不超过 5MB</div>' +
      '<div class="photo-preview" id="photo-preview"></div></div></div>';
    // 体检报告
    html += '<div class="full"><label>体检报告文件（PDF/图片，可选）</label><div class="upload-box">' +
      '<input type="file" id="report-input" accept="application/pdf,image/*">' +
      '<div class="hint" id="report-hint">' + (m && m.medical_report_path ? '已上传，重新选择将覆盖' : '未上传') + '</div></div></div>';

    $('#form-fields').innerHTML = html;
    $('#modal').classList.remove('hidden');
    $('#modal-mask').classList.remove('hidden');

    // 已有照片预览（带删除）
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
    ri.addEventListener('change', function () { state.reportFile = (ri.files || [])[0] || null; });
    $$('#form-fields .opts').forEach(function (box) {
      $$('input[type=checkbox]', box).forEach(function (cb) {
        cb.addEventListener('change', function () { cb.closest('.opt').classList.toggle('on', cb.checked); });
      });
    });
  }

  function renderPhotoPreview() {
    var box = $('#photo-preview');
    if (!box) return;
    var html = '';
    state.keepPhotos.forEach(function (p) {
      var u = state.urls[p.path] || '';
      html += '<div class="p" style="background-image:url(\'' + u + '\')"><button data-del="' + p.id + '">✕</button></div>';
    });
    state.pendingFiles.forEach(function (f, i) {
      html += '<div class="p" style="background-image:url(\'' + URL.createObjectURL(f) + '\')"><button data-pend="' + i + '">✕</button></div>';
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
        if (!confirm('删除这张照片？')) return;
        await sb.from('model_photos').delete().eq('id', pid);
        await sb.storage.from('model-photos').remove([p.path]);
        state.keepPhotos = state.keepPhotos.filter(function (x) { return x.id !== pid; });
        renderPhotoPreview();
        toast('照片已删除', 'ok');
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
        if (def.type === 'multiselect') {
          payload.custom = payload.custom || {};
          payload.custom[def.key] = $$('input:checked', box).map(function (c) { return c.value; });
        } else {
          payload.custom = payload.custom || {};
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

    // 上传照片
    var saved = 0;
    for (var i = 0; i < state.pendingFiles.length; i++) {
      var f = state.pendingFiles[i];
      var ext = (f.name.split('.').pop() || 'jpg').toLowerCase();
      var path = mid + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
      var up = await sb.storage.from('model-photos').upload(path, f, { contentType: f.type, upsert: false });
      if (up.error) { toast('照片上传失败：' + up.error.message, 'err'); continue; }
      var ins = await sb.from('model_photos').insert({ model_id: mid, path: path, sort: (state.photos[mid] || []).length + i });
      if (!ins.error) saved++;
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
    toast(state.editingId ? '已保存' : '已新增' + (saved ? '，' + saved + ' 张照片' : ''), 'ok');
    await loadAll();
  }

  function closeModal() {
    $('#modal').classList.add('hidden');
    $('#modal-mask').classList.add('hidden');
    state.pendingFiles = [];
  }

  async function removeModel(id) {
    var m = findModel(id);
    if (!m) return;
    if (!confirm('确认删除「' + (m.name || '未命名') + '」的全部资料和照片？此操作不可恢复。')) return;
    var files = (state.photos[id] || []).map(function (p) { return p.path; });
    var r = await sb.from('models').delete().eq('id', id);
    if (r.error) { toast('删除失败：' + r.error.message, 'err'); return; }
    if (files.length) await sb.storage.from('model-photos').remove(files);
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
    // 清理数据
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

  // ---------------- 导出 ----------------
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
    reloadTimer = setTimeout(function () { loadAll(); }, 400);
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

    $('#search').addEventListener('input', function (e) {
      state.search = e.target.value.trim();
      renderList();
    });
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
    $('#export-btn').addEventListener('click', exportCsv);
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

  bind();
  boot();
})();
