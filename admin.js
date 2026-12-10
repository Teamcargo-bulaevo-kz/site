/*
 * Админка каталога: добавление, редактирование и удаление товаров.
 * Работает прямо в браузере и сохраняет products.json, config.json и фото
 * в репозиторий GitHub одним коммитом (через GitHub API и личный токен).
 * Сайт на GitHub Pages обновляется сам через 1–2 минуты.
 *
 * Закупочная цена (цена Kaspi) используется только для расчёта и НИКУДА не сохраняется.
 */
(function () {
  'use strict';

  var API = 'https://api.github.com';
  var S = {
    token: '', repo: '', branch: 'main',
    products: [], config: {},
    origProducts: '', origConfig: '',
    files: {},        // path -> {b64, dataUrl}  новые фото
    remove: {},       // path -> true             фото на удаление
    data: { links: {}, costs: {} }, // приватные данные: ссылки и цены Kaspi (хранятся зашифрованными)
    origData: '', origDataRaw: '', dataKey: null,
    edit: null,       // черновик редактируемого товара
    editIndex: -1     // -1 = новый товар
  };

  /* ---------------- утилиты ---------------- */

  function $(s, r) { return (r || document).querySelector(s); }
  function $all(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function money(n) { return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₸'; }
  function today() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function b64encodeUtf8(str) { return btoa(unescape(encodeURIComponent(str))); }
  function b64decodeUtf8(b64) { return decodeURIComponent(escape(atob(b64.replace(/\s/g, '')))); }
  function toJSON(o) { return JSON.stringify(o, null, 2) + '\n'; }

  var toastT;
  function toast(msg, ms) {
    var t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(function () { t.hidden = true; }, ms || 2500);
  }

  function gh(method, path, body) {
    return fetch(API + path, {
      method: method,
      headers: {
        'Authorization': 'Bearer ' + S.token,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    }).then(function (r) {
      return r.text().then(function (t) {
        var data = null; try { data = t ? JSON.parse(t) : null; } catch (e) { data = t; }
        if (!r.ok) {
          var msg = (data && data.message) || ('Ошибка ' + r.status);
          if (r.status === 401) msg = 'Токен не подходит или устарел';
          if (r.status === 403 || r.status === 404) msg = 'Нет доступа к репозиторию. Проверьте токен: нужен доступ Contents: Read and write к репозиторию ' + S.repo;
          var err = new Error(msg); err.status = r.status; throw err;
        }
        return data;
      });
    });
  }

  // Файл, которого может не быть (тогда пустая строка)
  function getFileOpt(path) {
    return getFile(path).catch(function (e) { if (e.status === 404) return ''; throw e; });
  }

  function getFile(path) {
    return gh('GET', '/repos/' + S.repo + '/contents/' + path + '?ref=' + encodeURIComponent(S.branch) + '&t=' + Date.now())
      .then(function (d) { return b64decodeUtf8(d.content); });
  }

  /* ---------------- вход ---------------- */

  /* Ключ GitHub хранится в репозитории в файле admin-key.json в зашифрованном виде
     (AES-GCM, ключ шифрования получается из логина и пароля через PBKDF2).
     Без пароля из файла ничего не достать. */

  var KEY_FILE = 'admin-key.json';
  var ITER = 310000;

  function bufToB64(buf) { var s = '', a = new Uint8Array(buf); for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); }
  function b64ToBuf(b64) { var s = atob(b64), a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }

  function deriveKey(login, pass, salt, iter) {
    var enc = new TextEncoder();
    return crypto.subtle.importKey('raw', enc.encode(login.toLowerCase() + ':' + pass), 'PBKDF2', false, ['deriveKey'])
      .then(function (base) {
        return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: iter, hash: 'SHA-256' },
          base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      });
  }
  function encryptToken(login, pass, token) {
    var salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    return deriveKey(login, pass, salt, ITER).then(function (key) {
      return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(token));
    }).then(function (ct) { return { salt: bufToB64(salt), iv: bufToB64(iv), ct: bufToB64(ct), iter: ITER }; });
  }
  function decryptToken(login, pass, rec) {
    return deriveKey(login, pass, b64ToBuf(rec.salt), rec.iter || ITER).then(function (key) {
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(rec.iv) }, key, b64ToBuf(rec.ct));
    }).then(function (buf) { return new TextDecoder().decode(buf); });
  }

  /* Приватные данные (ссылки на Kaspi и цены Kaspi) лежат в admin-data.json, зашифрованные
     случайным ключом dataKey. Сам dataKey хранится вместе с ключом GitHub в admin-key.json,
     зашифрованный логином и паролем. Покупатель эти данные не увидит. */
  var DATA_FILE = 'admin-data.json';
  function newDataKey() { return bufToB64(crypto.getRandomValues(new Uint8Array(32))); }
  function dataCryptoKey() { return crypto.subtle.importKey('raw', b64ToBuf(S.dataKey), 'AES-GCM', false, ['encrypt', 'decrypt']); }
  function encryptData(obj) {
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return dataCryptoKey().then(function (key) {
      return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
    }).then(function (ct) {
      return JSON.stringify({ v: 1, note: 'Зашифрованные данные админки', iv: bufToB64(iv), ct: bufToB64(ct) }, null, 2) + '\n';
    });
  }
  function decryptData(text) {
    var f = JSON.parse(text);
    return dataCryptoKey().then(function (key) {
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(f.iv) }, key, b64ToBuf(f.ct));
    }).then(function (buf) { return JSON.parse(new TextDecoder().decode(buf)); });
  }
  // В записи пользователя зашифрован либо просто ключ GitHub (старый формат), либо {token, dataKey}
  function unpackSecret(str) {
    if (str.charAt(0) === '{') { try { var o = JSON.parse(str); return { token: o.token, dataKey: o.dataKey || null }; } catch (e) { /* ниже */ } }
    return { token: str, dataKey: null };
  }
  function packSecret() { return JSON.stringify({ token: S.token, dataKey: S.dataKey }); }

  // Перезаписываем запись пользователя (нужна, когда добавляется dataKey или меняется пароль)
  function saveUserRecord(name, pass, message) {
    var sha = null, file = { v: 1, note: 'Зашифрованный ключ доступа админки. Без логина и пароля расшифровать нельзя.', users: {} };
    return gh('GET', '/repos/' + S.repo + '/contents/' + KEY_FILE + '?ref=' + encodeURIComponent(S.branch)).then(function (d) {
      sha = d.sha;
      try { var old = JSON.parse(b64decodeUtf8(d.content)); if (old && old.users) file.users = old.users; } catch (e) { /* перезапишем */ }
    }).catch(function (e) { if (e.status !== 404) throw e; }).then(function () {
      return encryptToken(name, pass, packSecret());
    }).then(function (rec) {
      file.users[name] = rec;
      var body = { message: message, content: b64encodeUtf8(JSON.stringify(file, null, 2) + '\n'), branch: S.branch };
      if (sha) body.sha = sha;
      return gh('PUT', '/repos/' + S.repo + '/contents/' + KEY_FILE, body);
    });
  }

  // Читаем файл с ключами: сначала свежий из GitHub (публичный репозиторий, без токена), иначе с самого сайта
  function readKeyFile(repo, branch) {
    return fetch(API + '/repos/' + repo + '/contents/' + KEY_FILE + '?ref=' + encodeURIComponent(branch) + '&t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
      .then(function (d) { return JSON.parse(b64decodeUtf8(d.content)); })
      .catch(function () {
        return fetch(KEY_FILE + '?v=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
      });
  }

  function showLogin(err, setup) {
    $('#login').hidden = false; $('#list-view').hidden = true; $('#edit-view').hidden = true; $('#logout').hidden = true;
    $('#login-card').hidden = !!setup; $('#setup-card').hidden = !setup;
    $('#repo').value = localStorage.getItem('adm_repo') || 'Teamcargo-bulaevo-kz/site';
    $('#branch').value = localStorage.getItem('adm_branch') || 'main';
    var e = $(setup ? '#setup-error' : '#login-error'); e.hidden = !err; e.textContent = err || '';
  }

  function enter(remember) {
    var store = remember ? localStorage : sessionStorage;
    ['adm_token', 'adm_dkey'].forEach(function (k) { localStorage.removeItem(k); sessionStorage.removeItem(k); });
    store.setItem('adm_token', S.token);
    store.setItem('adm_dkey', S.dataKey);
    localStorage.setItem('adm_repo', S.repo);
    localStorage.setItem('adm_branch', S.branch);
    $('#login').hidden = true; $('#logout').hidden = false;
    showList();
  }

  function login() {
    var name = $('#login-name').value.trim().toLowerCase(), pass = $('#login-pass').value;
    if (!name || !pass) return showLogin('Введите логин и пароль');
    if (!window.crypto || !crypto.subtle) return showLogin('Этот браузер слишком старый для входа. Откройте админку в Chrome.');
    S.repo = $('#repo').value.trim(); S.branch = $('#branch').value.trim() || 'main';
    var btn = $('#login-btn'); btn.disabled = true; btn.textContent = 'Проверяю…';
    readKeyFile(S.repo, S.branch).then(function (file) {
      if (!file || !file.users) throw new Error('Админка ещё не настроена. Нажмите «Первая настройка» ниже.');
      var rec = file.users[name];
      if (!rec) throw new Error('Неверный логин или пароль');
      return decryptToken(name, pass, rec).catch(function () { throw new Error('Неверный логин или пароль'); });
    }).then(function (secret) {
      var sec = unpackSecret(secret);
      S.token = sec.token; S.dataKey = sec.dataKey;
      var migrate = !S.dataKey;
      if (migrate) S.dataKey = newDataKey();
      return load().catch(function (e) {
        if (e.status === 401) throw new Error('Ключ GitHub устарел или отозван. Сделайте новый в «Первая настройка / сменить пароль».');
        throw e;
      }).then(function () {
        // первый вход после обновления админки: добавляем ключ для приватных данных
        if (migrate) return saveUserRecord(name, pass, 'Админка: обновление ключей входа (' + name + ')');
      });
    }).then(function () {
      $('#login-pass').value = '';
      enter($('#remember').checked);
    }).catch(function (e) {
      showLogin(e.message);
    }).then(function () { btn.disabled = false; btn.textContent = 'Войти'; });
  }

  function setup() {
    var token = $('#token').value.trim(), name = $('#new-name').value.trim().toLowerCase();
    var p1 = $('#new-pass').value, p2 = $('#new-pass2').value;
    var fail = function (m) { showLogin(m, true); };
    if (!token) return fail('Вставьте ключ GitHub');
    if (!/^[a-z0-9._-]{2,30}$/.test(name)) return fail(/@/.test(name) ? 'Логин — не почта, а короткое слово латиницей, например maxim (логин виден в файле на GitHub, почту туда лучше не писать)' : 'Логин: латинские буквы и цифры без пробелов, например maxim');
    if (p1.length < 8) return fail('Пароль должен быть не короче 8 символов');
    if (p1 !== p2) return fail('Пароли не совпадают');
    if (!window.crypto || !crypto.subtle) return fail('Этот браузер слишком старый. Откройте админку в Chrome.');
    S.token = token; S.repo = $('#repo').value.trim(); S.branch = $('#branch').value.trim() || 'main';
    var btn = $('#setup-btn'); btn.disabled = true; btn.textContent = 'Сохраняю…';
    var oldName = $('#old-name').value.trim().toLowerCase(), oldPass = $('#old-pass').value;
    var lostData = false;
    // ключ приватных данных берём из старой записи (если указан прежний пароль), иначе новый
    readKeyFile(S.repo, S.branch).then(function (file) {
      var rec = oldName && oldPass && file && file.users && file.users[oldName];
      if (oldName && oldPass && !rec) throw new Error('Прежний логин не найден');
      if (!rec) return null;
      return decryptToken(oldName, oldPass, rec).catch(function () { throw new Error('Прежний логин или пароль неверный'); });
    }).then(function (secret) {
      var sec = secret ? unpackSecret(secret) : null;
      S.dataKey = (sec && sec.dataKey) || newDataKey();
      return load().then(function () { lostData = S.dataLost; });
    }).then(function () {
      return saveUserRecord(name, p1, 'Админка: настройка входа (' + name + ')');
    }).then(function () {
      $('#token').value = ''; $('#new-pass').value = ''; $('#new-pass2').value = ''; $('#old-pass').value = '';
      $('#login-name').value = name;
      toast(lostData ? 'Вход настроен. Ссылки и цены Kaspi из прошлой настройки прочитать нельзя: укажите их заново' : 'Готово! Теперь входите по логину «' + name + '» и паролю', 6000);
      enter(true);
    }).catch(function (e) {
      fail(e.status === 401 ? 'Ключ GitHub не подходит. Скопируйте его ещё раз целиком.' : e.message);
    }).then(function () { btn.disabled = false; btn.textContent = 'Сохранить и войти'; });
  }

  function load() {
    return Promise.all([getFile('products.json'), getFile('config.json'), getFileOpt(DATA_FILE)]).then(function (r) {
      S.origProducts = r[0]; S.origConfig = r[1]; S.origDataRaw = r[2];
      S.products = JSON.parse(r[0]); S.config = JSON.parse(r[1]);
      S.files = {}; S.remove = {}; S.dataLost = false;
      var empty = { links: {}, costs: {}, meta: {} };
      var dataP = !r[2] || !S.dataKey ? Promise.resolve(empty)
        : decryptData(r[2]).catch(function () { S.dataLost = true; return empty; });
      return dataP.then(function (d) {
        S.data = { links: d.links || {}, costs: d.costs || {}, meta: d.meta || {} };
        if (d.ai) S.data.ai = d.ai;
        // у старых товаров дата добавления неизвестна: берём дату цены
        S.products.forEach(function (p) { if (!S.data.meta[p.id]) S.data.meta[p.id] = { added: p.priceDate || today() }; });
        // если прочитать не удалось, пустые данные всё равно должны сохраниться при публикации
        S.origData = S.dataLost ? '' : JSON.stringify(S.data);
        snapshotBase();
        updateSavebar();
        return S.crm ? null : loadCrm();
      });
    });
  }

  /* ---------------- список ---------------- */

  function sections() {
    var list = (S.config.sections || []).map(function (s) { return s.name; });
    S.products.forEach(function (p) { if (list.indexOf(p.section) === -1) list.push(p.section); });
    return list;
  }
  function sectionCfg(name) { var a = S.config.sections || []; for (var i = 0; i < a.length; i++) if (a[i].name === name) return a[i]; return null; }

  var previewCache = {}; // фото, только что опубликованные: Pages отдаст их через 1–2 минуты
  function imgSrc(path) { return S.files[path] ? S.files[path].dataUrl : (previewCache[path] || path); }

  /* Снимок «как было» на момент входа/последней публикации: с ним сравниваем новые цены */
  function snapshotBase() {
    S.baseCosts = clone(S.data.costs || {});
    S.basePrices = {};
    try { JSON.parse(S.origProducts).forEach(function (p) { p.variants.forEach(function (v) { S.basePrices[v.code] = v.price; }); }); } catch (e) { /* пусто */ }
  }
  function baseCost(code) { return (S.baseCosts || {})[code] || null; }
  function setCost(code, cost) {
    var b = baseCost(code);
    var rec = { p: cost, d: today() };
    if (b) rec.prev = { p: b.p, d: b.d };
    S.data.costs[code] = rec;
  }
  function shortDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); if (!m) return '';
    var mon = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'][parseInt(m[2], 10) - 1];
    return parseInt(m[3], 10) + ' ' + mon + (m[1] !== today().slice(0, 4) ? ' ' + m[1] : '');
  }
  // Строка «было → стало» под размером
  function wasHtml(code, newCost, newPrice) {
    var b = baseCost(code), oldPrice = S.basePrices ? S.basePrices[code] : null, out = '';
    if (b) out += 'Kaspi было <b>' + money(b.p) + '</b> · ' + shortDate(b.d);
    else out += 'Цену Kaspi ещё не вносили';
    if (newCost > 0 && b) {
      var d = newCost - b.p, pct = b.p ? Math.round(d / b.p * 1000) / 10 : 0;
      out += d === 0 ? ' <span class="delta delta--same">= не изменилась</span>'
        : ' <span class="delta ' + (d > 0 ? 'delta--up' : 'delta--down') + '">' + (d > 0 ? '▲ +' : '▼ −') + money(Math.abs(d)) + ' (' + (d > 0 ? '+' : '−') + String(Math.abs(pct)).replace('.', ',') + '%)</span>';
    }
    if (oldPrice != null && newPrice && newPrice !== oldPrice) out += '<br>Клиенту: ' + money(oldPrice) + ' → <b>' + money(newPrice) + '</b>';
    else if (oldPrice != null) out += '<br>Клиенту сейчас ' + money(oldPrice);
    return out;
  }

  var STALE_DAYS = 3;
  function ageDays(p) {
    var d = p.priceDate || S.config.pricesUpdatedAt; if (!d) return 999;
    return Math.floor((new Date(today()) - new Date(d)) / 86400000);
  }
  function isStale(p) { return p.inStock !== false && ageDays(p) > STALE_DAYS; }
  function ageText(p) { var a = ageDays(p); return a <= 0 ? 'сегодня' : a === 1 ? 'вчера' : a + ' дн. назад'; }

  function priceRange(p) {
    var ps = p.variants.map(function (v) { return v.price; });
    var mn = Math.min.apply(null, ps), mx = Math.max.apply(null, ps);
    return mn === mx ? money(mn) : money(mn) + ' – ' + money(mx);
  }

  function showList() {
    S.edit = null;
    $('#edit-view').hidden = true; $('#prices-view').hidden = true; $('#tasks-view').hidden = true; $('#ai-view').hidden = true; $('#chat-view').hidden = true; $('#orders-view').hidden = true; $('#stats-view').hidden = true; $('#list-view').hidden = false;
    markOwner();
    $('#prices-date').value = S.config.pricesUpdatedAt || '';
    $('#q-markup').value = markup();
    var q = $('#filter').value.toLowerCase().replace(/ё/g, 'е');
    var html = '';
    sections().forEach(function (sec) {
      var items = S.products.map(function (p, i) { return { p: p, i: i }; }).filter(function (x) {
        return x.p.section === sec && (!q || (x.p.title + ' ' + x.p.id).toLowerCase().replace(/ё/g, 'е').indexOf(q) !== -1);
      });
      if (!items.length) return;
      html += '<div class="group-title">' + esc(sec) + ' · ' + items.length + '</div>';
      items.forEach(function (x) {
        var p = x.p;
        html += '<div class="row" data-i="' + x.i + '">' +
          '<img src="' + esc(imgSrc((p.images || [])[0] || 'favicon.svg')) + '" alt="">' +
          '<div class="row__body"><div class="row__title">' + esc(p.title) + '</div>' +
          '<div class="row__meta">' + esc(p.id) + ' · ' + p.variants.length + ' вар. · ' + priceRange(p) + ' · добавлен ' + esc(shortDate(metaOf(p.id).added)) +
          (p.inStock === false ? '<span class="row__flag">нет в наличии</span>' : '') +
          (isStale(p) ? '<span class="row__flag row__flag--stale">цена ' + ageText(p) + '</span>' : '') + '</div></div>' +
          '<span class="muted">›</span></div>';
      });
    });
    $('#list').innerHTML = html || '<p class="muted" style="margin-top:20px">Товаров нет. Нажмите «+ Товар».</p>';
    var stale = S.products.filter(isStale).length;
    $('#prices-btn').innerHTML = 'Обновить цены' + (stale ? ' <b class="count">' + stale + '</b>' : '');
    var oc = S.crm ? S.crm.orders.filter(function (o) { return o.status !== 'done' && o.status !== 'cancelled'; }).length : 0;
    $('#orders-btn').innerHTML = '📋 Заказы' + (oc ? ' <b class="count count--soft">' + oc + '</b>' : '');
    var tc = taskCount();
    $('#tasks-btn').innerHTML = 'План и ревизия' + (tc ? ' <b class="count count--soft">' + tc + '</b>' : '');
    window.scrollTo(0, 0);
  }

  /* ---------------- учёт и ревизия ---------------- */

  var REV_DAYS = 14;
  function metaOf(id) { return S.data.meta[id] || {}; }
  function daysSince(iso) { return iso ? Math.floor((new Date(today()) - new Date(iso)) / 864e5) : 9999; }
  function siteLink(id) { return location.origin + location.pathname.replace(/admin(\.html)?$/, '') + '#/p/' + encodeURIComponent(id); }
  function copyText(t, what) {
    var done = function () { toast((what || 'Ссылка') + ' скопирована'); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done, function () { prompt('Скопируйте', t); });
    else prompt('Скопируйте', t);
  }
  function isDemo(p) { return !p.images || !p.images.length || p.images.every(function (s) { return /\.svg$/i.test(s); }); }

  // Все задачи по товарам. type — для группировки, act — что делать
  function collectTasks() {
    var t = [];
    S.products.forEach(function (p, i) {
      var m = metaOf(p.id);
      if (isStale(p)) t.push({ g: 'price', i: i, text: 'цена проверена ' + ageText(p) });
      var noLink = !S.data.links[p.id], noCost = p.variants.some(function (v) { return !S.data.costs[v.code]; });
      if (!isOrderSec(p.section) && (noLink || noCost)) t.push({ g: 'kaspi', i: i, text: noLink && noCost ? 'нет ссылки и цены Kaspi' : noLink ? 'нет ссылки Kaspi' : 'не записана цена Kaspi' });
      if (isDemo(p)) t.push({ g: 'photo', i: i, text: 'нет настоящего фото' });
      if (p.inStock === false) t.push({ g: 'stock', i: i, text: 'нет в наличии — вернуть или удалить' });
      if (daysSince(m.rev || m.added) > REV_DAYS) t.push({ g: 'rev', i: i, text: m.rev ? 'ревизия ' + daysSince(m.rev) + ' дн. назад' : 'добавлен ' + daysSince(m.added) + ' дн. назад, ревизии не было' });
    });
    return t;
  }
  var TASK_GROUPS = [
    ['price', 'Обновить цены', 'Цены старше ' + STALE_DAYS + ' дней. Откройте «Обновить цены».'],
    ['kaspi', 'Ссылка и цена Kaspi', 'Без ссылки товар не найти, без цены Kaspi не видно наценки и изменения цен.'],
    ['photo', 'Поставить фото', 'Сейчас картинка-заглушка.'],
    ['stock', 'Нет в наличии', 'Проверьте на Kaspi: вернуть в продажу или удалить.'],
    ['rev', 'Ревизия карточки', 'Раз в ' + REV_DAYS + ' дней: товар есть на Kaspi, фото, название, размеры, описание в порядке.']
  ];

  function showTasks() {
    S.edit = null;
    $('#list-view').hidden = true; $('#edit-view').hidden = true; $('#prices-view').hidden = true;
    var box = $('#tasks-view'); box.hidden = false;
    var tasks = collectTasks();
    var html = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-ta="back" type="button">‹ Назад</button><h1>План и ревизия</h1></div>' +
      '<div class="card plan"><b>Порядок работы</b><ol>' +
        '<li><b>Каждые 2–3 дня</b> — «Обновить цены» (сверить с Kaspi).</li>' +
        '<li><b>Раз в неделю</b> — пройти задачи ниже: ссылки, фото, наличие, ревизия карточек.</li>' +
        '<li><b>Новый товар</b> — только со ссылкой Kaspi, ценой Kaspi и своим фото.</li>' +
        '<li><b>Заказ пришёл</b> — проверить цену на Kaspi, подтвердить клиенту, через день выкупить.</li>' +
        '<li><b>Раз в месяц</b> — скачать список товаров (копия на всякий случай), убрать то, что не продаётся.</li>' +
      '</ol></div>' +
      '<div class="toolbar"><button class="btn btn--ghost btn--block" data-ta="csv" type="button">⬇ Скачать список товаров (Excel)</button></div>';
    if (!tasks.length) html += '<p class="muted" style="margin-top:16px">Задач нет — всё в порядке 👍</p>';
    TASK_GROUPS.forEach(function (g) {
      var items = tasks.filter(function (t) { return t.g === g[0]; });
      if (!items.length) return;
      html += '<div class="group-title">' + esc(g[1]) + ' · ' + items.length + '</div><p class="muted" style="margin:0 0 6px">' + esc(g[2]) + '</p>';
      items.forEach(function (t) {
        var p = S.products[t.i];
        html += '<div class="row task" data-i="' + t.i + '">' +
          '<img src="' + esc(imgSrc((p.images || [])[0] || 'favicon.svg')) + '" alt="">' +
          '<div class="row__body" data-ta="open"><div class="row__title">' + esc(p.title) + '</div><div class="row__meta">' + esc(p.id) + ' · ' + esc(t.text) + '</div></div>' +
          (g[0] === 'rev' ? '<button class="btn btn--small" data-ta="rev" type="button">✓ Проверено</button>'
            : g[0] === 'price' ? '<button class="btn btn--small" data-ta="prices" type="button">Цены</button>'
            : '<button class="btn btn--ghost btn--small" data-ta="open" type="button">Открыть</button>') +
          '</div>';
      });
    });
    box.innerHTML = html;
    window.scrollTo(0, 0);
  }

  function csvCell(v) { v = v == null ? '' : String(v); return /[";\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
  function exportCsv() {
    var rows = [['Код товара', 'Код варианта', 'Категория', 'Название', 'Вариант', 'Цена Kaspi', 'Дата цены Kaspi', 'Цена клиенту', 'Наценка ₸', 'В наличии', 'Дата цены на сайте', 'Добавлен', 'Ревизия', 'Ссылка Kaspi', 'Ссылка на сайте', 'Заметка']];
    S.products.forEach(function (p) {
      var m = metaOf(p.id);
      p.variants.forEach(function (v) {
        var c = S.data.costs[v.code];
        rows.push([p.id, v.code, p.section, p.title, v.label, c ? c.p : '', c ? c.d : '', v.price, c ? v.price - c.p : '',
          p.inStock === false ? 'нет' : 'да', p.priceDate || '', m.added || '', m.rev || '', S.data.links[p.id] || '', siteLink(p.id), m.note || '']);
      });
    });
    var text = '﻿' + rows.map(function (r) { return r.map(csvCell).join(';'); }).join('\r\n');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    a.download = 'tovary-' + today() + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
  }

  function taskCount() {
    var ids = {};
    collectTasks().forEach(function (t) { ids[t.i] = 1; });
    return Object.keys(ids).length;
  }

  /* ---------------- помощник (Gemini): товар по скриншотам ---------------- */

  var AI_MODEL = 'gemini-flash-latest';
  function aiCfg() { return (S.crm && S.crm.ai) || S.data.ai || {}; }

  // Подключаемые ИИ. Gemini хранится как раньше (ai.key / ai.model), остальные — ai.groq / ai.openrouter / ai.xai
  var PROVIDERS = {
    gemini: { name: 'Gemini (Google)', link: 'https://aistudio.google.com/apikey',
      note: 'Бесплатно. Видит скриншоты. Иногда бывает перегружен и думает долго.' },
    groq: { name: 'Groq', base: 'https://api.groq.com/openai/v1/', link: 'https://console.groq.com/keys', def: 'meta-llama/llama-4-scout-17b-16e-instruct',
      prefer: ['meta-llama/llama-4-maverick-17b-128e-instruct', 'meta-llama/llama-4-scout-17b-16e-instruct', 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile'],
      note: 'Бесплатно и очень быстро (отвечает за 1–3 секунды). Вход через Google. Модель Llama 4 видит скриншоты.' },
    openrouter: { name: 'OpenRouter', base: 'https://openrouter.ai/api/v1/', link: 'https://openrouter.ai/keys', def: 'meta-llama/llama-3.3-70b-instruct:free',
      note: 'Десятки моделей, есть бесплатные (около 50 запросов в день). Админка сама выберет бесплатную.' },
    xai: { name: 'Grok (xAI)', base: 'https://api.x.ai/v1/', link: 'https://console.x.ai', def: 'grok-4-fast-non-reasoning',
      note: 'Grok от xAI. Платный: нужен баланс на console.x.ai, бесплатного тарифа обычно нет.' }
  };
  var PROV_ORDER = ['gemini', 'groq', 'openrouter', 'xai'];
  function provKey(p) { var c = aiCfg(); return p === 'gemini' ? c.key : (c[p] && c[p].key); }
  function provModel(p) { var c = aiCfg(); return p === 'gemini' ? (S.aiModel || c.model || AI_MODEL) : ((c[p] && c[p].model) || PROVIDERS[p].def); }
  // настройки ИИ для изменения (переносим старые из admin-data.json в admin-crm.json)
  function myAiCfg() {
    if (!S.crm.ai) S.crm.ai = JSON.parse(JSON.stringify(S.data.ai || {}));
    return S.crm.ai;
  }
  function hasAi() { return PROV_ORDER.some(provKey); }
  function aiProviders() {
    var c = aiCfg(), on = PROV_ORDER.filter(provKey);
    var first = c.primary && provKey(c.primary) ? c.primary : on[0];
    return first ? [first].concat(on.filter(function (p) { return p !== first; })) : [];
  }
  // какой это ключ — по виду
  function guessProvider(k) {
    if (/^AIza/.test(k)) return 'gemini';
    if (/^gsk_/.test(k)) return 'groq';
    if (/^sk-or-/.test(k)) return 'openrouter';
    if (/^xai-/.test(k)) return 'xai';
    return null;
  }

  function showAi() {
    S.edit = null;
    ['#list-view', '#edit-view', '#prices-view', '#tasks-view', '#chat-view', '#orders-view'].forEach(function (id) { $(id).hidden = true; });
    var box = $('#ai-view'); box.hidden = false;
    var has = hasAi(), first = aiProviders()[0];
    var provs = PROV_ORDER.map(function (p) {
      var P = PROVIDERS[p], k = provKey(p);
      return '<div class="prov' + (k ? ' prov--on' : '') + '"><div class="prov__head"><b>' + P.name + '</b>' +
          (k ? '<span class="prov__ok">✓ ' + esc(provModel(p)) + '</span>' : '<span class="muted">не подключён</span>') + '</div>' +
        '<p class="muted">' + P.note + ' Ключ: <a href="' + P.link + '" target="_blank" rel="noopener">' + P.link.replace('https://', '') + '</a></p>' +
        (k ? '<div class="prov__row"><label class="prov__main"><input type="radio" name="ai-primary" value="' + p + '"' + (first === p ? ' checked' : '') + '> основной</label>' +
            '<button class="bar__link" data-ai="prov-del" data-p="' + p + '" type="button">Убрать ключ</button></div>'
          : '<div class="link-row"><input id="key-' + p + '" type="password" autocomplete="off" placeholder="ключ ' + P.name + '">' +
            '<button class="btn btn--small btn--primary" data-ai="prov-save" data-p="' + p + '" type="button">Проверить</button></div>') +
      '</div>';
    }).join('');
    box.innerHTML = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-ai="back" type="button">‹ Назад</button><h1>Настройки ИИ</h1></div>' +
      '<div class="card"><b>Подключения</b>' +
        '<p class="muted">Подключите один или несколько ИИ. Помощник отвечает основным, а если тот занят или думает дольше минуты — сам переключается на следующий. ' +
        'Ключи хранятся зашифрованными, расшифровать их можно только вашим логином и паролем.</p>' + provs +
        (has ? '<button class="btn btn--primary btn--block" data-ai="to-chat" type="button">Открыть чат</button>' : '') +
      '</div>' +
      '<div class="card"><b>Новый товар по скриншотам</b>' +
        '<p class="muted">Скиньте скриншоты из Kaspi (цена, размеры, характеристики) и фото товара. Помощник заполнит карточку: название, описание, характеристики, размеры, цены с наценкой и выберет фото. Вы проверите и нажмёте «Добавить товар».</p>' +
        '<label class="img-add img-add--wide">+ Скриншоты и фото<input type="file" accept="image/*" multiple id="ai-files"></label>' +
        '<div class="imgs" id="ai-thumbs"></div>' +
        '<label class="field"><span>Подсказка (необязательно)</span><textarea id="ai-hint" placeholder="Например: только 150 см, цена Kaspi 4800, ссылка https://kaspi.kz/shop/p/…"></textarea></label>' +
        '<button class="btn btn--primary btn--block" data-ai="run" type="button"' + (has ? '' : ' disabled') + '>Разобрать</button>' +
        '<p class="muted" id="ai-status"></p>' +
      '</div>';
    S.aiFiles = [];
    window.scrollTo(0, 0);
  }

  // уменьшаем для отправки (до 1600 px), возвращаем {b64, img}
  function loadForAi(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onerror = function () { reject(new Error('Не удалось прочитать файл')); };
      fr.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('Формат фото не поддерживается, сохраните как JPG')); };
        img.onload = function () {
          var k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
          var c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          resolve({ b64: c.toDataURL('image/jpeg', 0.85).split(',')[1], file: file, thumb: c.toDataURL('image/jpeg', 0.5) });
        };
        img.src = fr.result;
      };
      fr.readAsDataURL(file);
    });
  }
  function aiPrompt(hint) {
    return 'Ты помощник интернет-магазина предзаказов в Казахстане. Товары закупаются на Kaspi.kz и продаются с наценкой.\n' +
      'На изображениях — скриншоты карточки товара из приложения Kaspi и/или фото товара. Изображения пронумерованы с 0 в порядке передачи.\n' +
      'Собери данные ОДНОГО товара и верни только JSON:\n' +
      '{"title": "короткое понятное название на русском, без слов «новогодняя», без бренда магазина-продавца, можно бренд товара",\n' +
      ' "section": "одна из категорий: ' + sections().join(', ') + ' (или новая короткая категория, если ни одна не подходит)",\n' +
      ' "description": "1–2 простых предложения для покупателя, без рекламы и без цен",\n' +
      ' "specs": {"Характеристика": "значение"} — 3–8 самых полезных характеристик со скриншотов, кратко,\n' +
      ' "variants": [{"label": "размер/вариант, например «150 см» или «Набор»", "kaspiPrice": число в тенге или null}],\n' +
      ' "kaspiUrl": "ссылка на товар Kaspi, если видна или есть в подсказке, иначе null",\n' +
      ' "kaspiCode": "код товара Kaspi (цифры), если виден, иначе null",\n' +
      ' "photo": {"image": номер изображения с лучшим чистым фото товара, "box_2d": [ymin, xmin, ymax, xmax] рамка вокруг самого товара в шкале 0–1000},\n' +
      ' "notes": "что не удалось найти или в чём сомневаешься, коротко; пусто если всё ясно"}\n' +
      'Правила: цены бери только те, что видны или указаны в подсказке, не выдумывай. Если на скриншоте выбран один размер, а другие видны кнопками без цены — укажи их с kaspiPrice null. ' +
      'Фото выбирай без текста, цен и элементов интерфейса; рамка — только товар целиком.' +
      (hint ? '\nПодсказка владельца (важнее скриншотов): ' + hint : '');
  }

  // Запросы к ИИ. На Cloudflare — через свой сервер (/api/gemini/, /api/ai/…): он держит связь,
  // пока модель думает (без ошибки 524). На GitHub Pages — напрямую.
  var VIA_PROXY = !/github\.io$/.test(location.hostname) && location.protocol === 'https:';
  var GEMINI_BASE = 'https://generativelanguage.googleapis.com/';
  function aiErr(msg, kind) { var e = new Error(msg); e.kind = kind; return e; }
  function parseJson(t) { try { return JSON.parse(t); } catch (e) { return null; } }

  // → Promise<{status, ok, data}>; при обрыве сети/тайм-ауте — ошибка с kind 'net' / 'timeout'
  function aiHttp(prov, path, o) {
    o = o || {};
    var name = PROVIDERS[prov].name, headers = { 'Content-Type': 'application/json' };
    if (prov === 'gemini') headers['x-goog-api-key'] = o.key;
    else {
      headers.Authorization = 'Bearer ' + o.key;
      if (prov === 'openrouter') { headers['HTTP-Referer'] = location.origin; headers['X-Title'] = 'Zakazy admin'; }
    }
    var direct = (prov === 'gemini' ? GEMINI_BASE : PROVIDERS[prov].base) + path;
    var proxy = (prov === 'gemini' ? '/api/gemini/' : '/api/ai/' + prov + '/') + path;
    var ctl = window.AbortController ? new AbortController() : null, timedOut = false;
    var timer = ctl && setTimeout(function () { timedOut = true; ctl.abort(); }, o.timeout || 90000);
    function go(url, keep) {
      var h = {}; Object.keys(headers).forEach(function (k) { h[k] = headers[k]; });
      if (keep) h['x-keepalive'] = '1';
      return fetch(url, { method: o.method || 'GET', headers: h, body: o.body ? JSON.stringify(o.body) : undefined, signal: ctl ? ctl.signal : undefined })
        .then(function (r) {
          return r.text().then(function (t) {
            var d = parseJson(t.trim());
            if (r.headers.get('x-keepalive') && d && d.__status) {
              var inner = parseJson(d.__body);
              return { status: d.__status, ok: d.__status >= 200 && d.__status < 300, data: inner || { error: { message: 'ошибка ' + d.__status } } };
            }
            return { status: r.status, ok: r.ok, data: d || { error: { message: 'ошибка ' + r.status } }, html: !d };
          });
        });
    }
    var p = !VIA_PROXY ? go(direct) : go(proxy, true).then(function (res) {
      // старая версия сайта без пересылки — пробуем напрямую
      return res.status === 404 && res.html ? go(direct) : res;
    }, function (e) { if (timedOut) throw e; return go(direct); });
    return p.then(function (res) { clearTimeout(timer); return res; }, function (e) {
      clearTimeout(timer);
      if (timedOut) throw aiErr(name + ' думает слишком долго', 'timeout');
      throw aiErr('Нет связи с ' + name + ' (' + (e && e.message || 'сеть') + ')', 'net');
    });
  }
  function errText(res) { var d = res.data || {}; return (d.error && (d.error.message || d.error)) || d.message || ('ошибка ' + res.status); }

  // Проверка ключа и выбор модели → Promise<модель>
  function checkProvider(prov, k) {
    var P = PROVIDERS[prov];
    if (prov === 'gemini') {
      return aiHttp('gemini', 'v1beta/models?pageSize=1', { key: k, timeout: 20000 }).then(function (res) {
        if (!res.ok) throw new Error('Google не принял ключ: ' + errText(res));
        return AI_MODEL;
      });
    }
    return aiHttp(prov, 'models', { key: k, timeout: 20000 }).then(function (res) {
      if (!res.ok) throw new Error(P.name + ' не принял ключ: ' + errText(res));
      var list = (res.data && res.data.data) || [];
      var ids = list.map(function (m) { return m.id; });
      if (prov === 'groq') {
        return P.prefer.filter(function (m) { return ids.indexOf(m) !== -1; })[0] ||
          ids.filter(function (m) { return /llama-4|gpt-oss|llama-3\.3/.test(m); })[0] || P.def;
      }
      if (prov === 'openrouter') {
        var free = list.filter(function (m) {
          var pr = m.pricing || {}, sp = m.supported_parameters || [];
          return Number(pr.prompt) === 0 && Number(pr.completion) === 0 && sp.indexOf('tools') !== -1 && !/^openrouter\//.test(m.id);
        });
        free.sort(function (a, b) {
          var img = function (m) { return ((m.architecture || {}).input_modalities || []).indexOf('image') !== -1 ? 1 : 0; };
          return (img(b) - img(a)) || ((b.context_length || 0) - (a.context_length || 0));
        });
        return free.length ? free[0].id : P.def;
      }
      if (prov === 'xai') {
        return ids.filter(function (m) { return /grok-4.*fast.*non-reasoning/.test(m); })[0] ||
          ids.filter(function (m) { return /grok-4.*fast/.test(m); })[0] || ids.filter(function (m) { return /grok/.test(m) && !/image|vision/.test(m); })[0] || P.def;
      }
      return P.def;
    });
  }

  var AI_FALLBACK = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  var noThink = {};

  // меньше «размышлений» — ответ в разы быстрее
  function thinkCfg(model) {
    if (noThink[model] || /2\.0/.test(model)) return null;
    if (/2\.5/.test(model)) return /lite/.test(model) ? null : { thinkingBudget: 512 };
    return { thinkingLevel: 'low' };
  }

  // История хранится в формате Gemini. Служебные поля (_id, _from) Google не принимает — убираем.
  function geminiContents(history, model) {
    return history.map(function (c) {
      var signed = false;
      return { role: c.role, parts: (c.parts || []).map(function (p) {
        var q = {}; Object.keys(p).forEach(function (k) { if (k.charAt(0) !== '_') q[k] = p[k]; });
        // ответ другого ИИ: Gemini 3 требует подпись у вызова инструмента — ставим разрешённую заглушку
        if (q.functionCall && c._from && !q.thoughtSignature && !signed && !/2\.0/.test(model)) q.thoughtSignature = 'skip_thought_signature_validator';
        if (q.functionCall) signed = true;
        return q;
      }) };
    });
  }

  // Запрос в Gemini: модель перегружена (503) — ждём и пробуем снова, потом берём другую модель.
  function geminiRequest(makeBody, opts) {
    opts = opts || {};
    var first = provModel('gemini');
    var models = [first].concat(AI_FALLBACK.filter(function (m) { return m !== first; })).slice(0, opts.maxModels || 5);
    var lastErr = null;
    function attempt(mi, tryN) {
      if (mi >= models.length) throw lastErr || new Error('Gemini не отвечает, попробуйте позже');
      var model = models[mi], body = makeBody(model), th = thinkCfg(model);
      body.generationConfig = body.generationConfig || {};
      if (th) body.generationConfig.thinkingConfig = th;
      return aiHttp('gemini', 'v1beta/models/' + encodeURIComponent(model) + ':generateContent', { method: 'POST', key: provKey('gemini'), body: body, timeout: opts.timeout })
        .then(function (res) {
          var d = res.data || {};
          if (res.ok) { S.aiModel = model; return d; }
          var m = errText(res);
          if (res.status === 400 && th && /thinking/i.test(m)) { noThink[model] = true; return attempt(mi, tryN); }
          if (res.status === 400 && /API key/i.test(m)) throw new Error('Gemini: ключ не подходит — замените его в настройках ИИ');
          var busy = res.status === 503 || res.status === 500 || res.status === 504 || res.status === 524 || /overloaded|high demand|unavailable/i.test(m);
          lastErr = new Error('Gemini: ' + (res.status === 429 ? 'исчерпан лимит запросов' : busy ? 'сервис Google перегружен' : m));
          if (busy && tryN < 1) {
            if (opts.onStatus) opts.onStatus('Gemini занят, пробую ещё раз…');
            return wait(2000).then(function () { return attempt(mi, tryN + 1); });
          }
          if (busy || res.status === 404 || res.status === 429) {
            if (mi + 1 < models.length && opts.onStatus) opts.onStatus('Пробую другую модель Gemini…');
            return attempt(mi + 1, 0);
          }
          throw lastErr;
        }, function (e) {
          lastErr = e;
          if (e.kind === 'timeout' && mi + 1 < models.length) {
            if (opts.onStatus) opts.onStatus('Gemini думает слишком долго, пробую быструю модель…');
            return attempt(mi + 1, 0);
          }
          throw e;
        });
    }
    return attempt(0, 0);
  }

  function geminiTurn(req) {
    return geminiRequest(function (model) {
      var b = { contents: geminiContents(req.history, model), generationConfig: { temperature: req.json ? 0.2 : 0.3 } };
      if (req.system) b.systemInstruction = { parts: [{ text: req.system }] };
      if (req.tools) b.tools = [{ functionDeclarations: req.tools }];
      if (req.json) b.generationConfig.responseMimeType = 'application/json';
      return b;
    }, { onStatus: req.onStatus, timeout: req.timeout, maxModels: aiProviders().length > 1 ? 2 : 5 }).then(function (d) {
      var c = d.candidates && d.candidates[0];
      if (!c || !c.content || !c.content.parts) throw new Error('Gemini не ответил' + (c && c.finishReason ? ' (' + c.finishReason + ')' : ''));
      return { role: 'model', parts: c.content.parts };
    });
  }

  /* --- Groq, OpenRouter, Grok: формат OpenAI --- */
  function oaiSchema(s) {
    var o = {};
    Object.keys(s).forEach(function (k) {
      var v = s[k];
      if (k === 'type') o.type = String(v).toLowerCase();
      else if (k === 'properties') { o.properties = {}; Object.keys(v).forEach(function (n) { o.properties[n] = oaiSchema(v[n]); }); }
      else if (k === 'items') o.items = oaiSchema(v);
      else o[k] = v;
    });
    return o;
  }
  function oaiTools(tools) {
    return tools.map(function (t) {
      return { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters ? oaiSchema(t.parameters) : { type: 'object', properties: {} } } };
    });
  }
  function toOpenAI(history, system) {
    var msgs = system ? [{ role: 'system', content: system }] : [], ids = [];
    history.forEach(function (c, ci) {
      var parts = c.parts || [];
      if (c.role === 'model') {
        var text = parts.filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join('');
        var calls = parts.filter(function (p) { return p.functionCall; });
        ids = calls.map(function (p, i) { return p._id || ('call_' + ci + '_' + i); });
        var m = { role: 'assistant', content: text || (calls.length ? null : '…') };
        if (calls.length) m.tool_calls = calls.map(function (p, i) { return { id: ids[i], type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) } }; });
        msgs.push(m);
        return;
      }
      var k = 0, content = [];
      parts.forEach(function (p) {
        if (p.functionResponse) msgs.push({ role: 'tool', tool_call_id: p._id || ids[k++] || ('call_x' + k), content: JSON.stringify(p.functionResponse.response || {}) });
        else if (p.inline_data) content.push({ type: 'image_url', image_url: { url: 'data:' + (p.inline_data.mime_type || 'image/jpeg') + ';base64,' + p.inline_data.data } });
        else if (p.text) content.push({ type: 'text', text: p.text });
      });
      if (content.length) {
        var onlyText = content.every(function (x) { return x.type === 'text'; });
        msgs.push({ role: 'user', content: onlyText ? content.map(function (x) { return x.text; }).join('\n') : content });
      }
    });
    return msgs;
  }
  function fromOpenAI(msg) {
    var parts = [];
    if (msg.content) parts.push({ text: String(msg.content) });
    (msg.tool_calls || []).forEach(function (tc) {
      var args = parseJson((tc.function && tc.function.arguments) || '{}') || {};
      parts.push({ functionCall: { name: tc.function.name, args: args }, _id: tc.id });
    });
    if (!parts.length) parts.push({ text: 'Готово.' });
    return { role: 'model', parts: parts, _from: 'oai' };
  }
  function oaiTurn(prov, req) {
    var name = PROVIDERS[prov].name, model = provModel(prov);
    var body = { model: model, messages: toOpenAI(req.history, req.system), temperature: req.json ? 0.2 : 0.3, max_tokens: 4096 };
    if (req.tools) { body.tools = oaiTools(req.tools); body.tool_choice = 'auto'; }
    function attempt(n) {
      return aiHttp(prov, 'chat/completions', { method: 'POST', key: provKey(prov), body: body, timeout: req.timeout }).then(function (res) {
        var d = res.data || {};
        if (res.ok && d.choices && d.choices[0] && d.choices[0].message) return fromOpenAI(d.choices[0].message);
        var m = res.ok ? 'пустой ответ' : errText(res);
        // модель криво вызвала инструмент или сервер занят — пробуем ещё раз
        if (n < 1 && (res.status >= 500 || /tool_use_failed|failed to call a function/i.test(m))) return attempt(n + 1);
        throw new Error(name + ': ' + (res.status === 401 ? 'ключ не подходит' : res.status === 429 ? 'исчерпан лимит запросов' : res.status === 402 ? 'нужно пополнить баланс' : m));
      });
    }
    return attempt(0);
  }

  // Один ответ ИИ (формат Gemini). Основной не отвечает — берём следующий подключённый.
  function aiTurn(req) {
    // кто не ответил за последние 3 минуты — в конец очереди, чтобы не ждать его снова
    var now = Date.now(), bad = S.aiBad || (S.aiBad = {});
    var all = aiProviders(), list = all.filter(function (p) { return !(now - (bad[p] || 0) < 180000); })
      .concat(all.filter(function (p) { return now - (bad[p] || 0) < 180000; })), errs = [];
    function next(i) {
      if (!list.length) return Promise.reject(new Error('ИИ не подключён. Добавьте ключ в «Настройках ИИ»'));
      if (i >= list.length) return Promise.reject(new Error(errs.join('; ')));
      var p = list[i];
      if (i > 0 && req.onStatus) req.onStatus('Переключаюсь на ' + PROVIDERS[p].name + '…');
      var run = p === 'gemini' ? geminiTurn(req) : oaiTurn(p, req);
      return run.then(function (c) { S.aiProv = p; delete bad[p]; return c; }, function (e) { errs.push(e.message); bad[p] = Date.now(); return next(i + 1); });
    }
    return next(0);
  }

  function callGemini(parts) {
    return aiTurn({ history: [{ role: 'user', parts: parts }], json: true, timeout: 90000,
      onStatus: function (t) { var st = $('#ai-status'); if (st) st.textContent = t; }
    }).then(function (c) {
      var t = c.parts.map(function (p) { return (!p.thought && p.text) || ''; }).join('');
      if (!t) throw new Error('ИИ ничего не ответил, попробуйте ещё раз');
      t = t.replace(/^```(?:json)?\s*|\s*```$/g, '');
      var r = parseJson(t) || parseJson((t.match(/\{[\s\S]*\}/) || [''])[0]);
      if (!r) throw new Error('ИИ ответил не по формату, попробуйте ещё раз');
      return r;
    });
  }
  function runAi() {
    var st = $('#ai-status'), btn = $('[data-ai="run"]');
    if (!S.aiFiles.length) return toast('Добавьте скриншоты');
    btn.disabled = true; st.textContent = 'Смотрю скриншоты… 10–30 секунд';
    var hint = $('#ai-hint').value.trim();
    var parts = [{ text: aiPrompt(hint) }];
    S.aiFiles.forEach(function (f, k) { parts.push({ text: 'Изображение ' + k + ':' }); parts.push({ inline_data: { mime_type: 'image/jpeg', data: f.b64 } }); });
    callGemini(parts).then(function (r) {
      st.textContent = '';
      buildDraft(r);
    }).catch(function (e) {
      st.textContent = e.message;
    }).then(function () { if (btn) btn.disabled = false; });
  }

  function buildDraft(r) {
    var secs = sections(), sec = secs.indexOf(r.section) !== -1 ? r.section : (secs[0] || 'Новый год');
    var vs = (r.variants || []).filter(function (v) { return v && v.label; });
    if (!vs.length) vs = [{ label: 'Шт', kaspiPrice: null }];
    var link = r.kaspiUrl && /^https?:\/\/(www\.)?kaspi\.kz\//.test(r.kaspiUrl) ? r.kaspiUrl
      : r.kaspiCode && /^\d{5,}$/.test(String(r.kaspiCode)) ? 'https://kaspi.kz/shop/p/-' + r.kaspiCode + '/' : '';
    S.editIndex = -1; S.backTo = null;
    S.edit = {
      id: nextId(sec), section: sec, title: String(r.title || '').slice(0, 90), description: String(r.description || ''),
      images: [], inStock: true, priceDate: today(), specs: {},
      variants: vs.map(function (v) { var c = parseInt(v.kaspiPrice, 10) || 0; return { code: '', label: String(v.label).slice(0, 30), price: c ? withMarkup(c) : 0, _cost: c }; }),
      _kaspi: link, _note: r.notes ? 'Помощник: ' + r.notes : ''
    };
    if (r.specs && typeof r.specs === 'object') Object.keys(r.specs).slice(0, 10).forEach(function (k) { if (r.specs[k] != null && r.specs[k] !== '') S.edit.specs[k] = String(r.specs[k]); });
    fixCodes(S.edit);
    // фото: открываем обрезку на выбранном изображении, рамка уже стоит вокруг товара
    var ph = r.photo || {}, idx = parseInt(ph.image, 10), f = S.aiFiles[idx >= 0 && idx < S.aiFiles.length ? idx : 0];
    var b = ph.box_2d;
    if (f && b && b.length === 4) f.file._box = { y1: b[0] / 1000, x1: b[1] / 1000, y2: b[2] / 1000, x2: b[3] / 1000 };
    $('#ai-view').hidden = true;
    renderEditor();
    var after = function () {
      var miss = S.edit.variants.some(function (v) { return !v._cost; });
      toast(miss ? 'Готово. Не у всех размеров нашлась цена Kaspi — впишите' : 'Карточка заполнена. Проверьте и нажмите «Добавить товар»', 5000);
    };
    if (f) addFiles([f.file], after); else after();
  }

  /* ---------------- заказы и память помощника (admin-crm.json, сохраняется сразу) ---------------- */

  var CRM_FILE = 'admin-crm.json';
  var ORDER_STATUS = [
    ['new', 'Новый', 'клиент заказал, ещё не выкуплен'],
    ['ordered', 'Заказан на Kaspi', 'выкуплен, едет'],
    ['arrived', 'Пришёл', 'у вас на руках, отдать клиенту'],
    ['done', 'Отдан', 'клиент забрал'],
    ['cancelled', 'Отменён', '']
  ];
  function statusName(s) { for (var i = 0; i < ORDER_STATUS.length; i++) if (ORDER_STATUS[i][0] === s) return ORDER_STATUS[i][1]; return s; }
  function emptyCrm() { return { orders: [], memory: [], nextNo: 1 }; }

  function loadCrm() {
    return getFileOpt(CRM_FILE).then(function (t) {
      S.crmSha = null;
      if (!t || !S.dataKey) { S.crm = emptyCrm(); return; }
      return decryptData(t).then(function (d) {
        S.crm = { orders: d.orders || [], memory: d.memory || [], nextNo: d.nextNo || ((d.orders || []).length + 1) };
        if (d.ai) S.crm.ai = d.ai;
      }).catch(function () { S.crm = emptyCrm(); S.crmLost = true; });
    });
  }

  // Сохраняем с задержкой, одним коммитом в файл admin-crm.json (каталог при этом не публикуется)
  var crmTimer = null;
  function saveCrm() {
    clearTimeout(crmTimer);
    setCrmState('Сохраняю…');
    crmTimer = setTimeout(doSaveCrm, 1500);
  }
  function doSaveCrm() {
    if (S.crmSaving) { S.crmAgain = true; return; }
    S.crmSaving = true;
    var path = '/repos/' + S.repo + '/contents/' + CRM_FILE;
    encryptData(S.crm).then(function (text) {
      return gh('GET', path + '?ref=' + encodeURIComponent(S.branch) + '&t=' + Date.now()).then(function (d) { return d.sha; }, function (e) { if (e.status === 404) return null; throw e; })
        .then(function (sha) {
          var body = { message: 'Админка: заказы и память помощника', content: b64encodeUtf8(text), branch: S.branch };
          if (sha) body.sha = sha;
          return gh('PUT', path, body);
        });
    }).then(function () { setCrmState('Сохранено ✓'); }, function (e) { setCrmState('Не сохранилось: ' + e.message + ' — повторю'); setTimeout(saveCrm, 8000); })
      .then(function () { S.crmSaving = false; if (S.crmAgain) { S.crmAgain = false; doSaveCrm(); } });
  }
  function setCrmState(t) { S.crmState = t; $all('.crm-state').forEach(function (el) { el.textContent = t; }); }

  function orderTotals(o) {
    var sum = 0, cost = 0, known = true;
    (o.items || []).forEach(function (it) {
      var q = it.qty || 1; sum += (it.price || 0) * q;
      if (it.cost) cost += it.cost * q; else known = false;
    });
    return { sum: sum, profit: known && sum ? sum - cost : null };
  }
  function findOrder(no) {
    no = parseInt(String(no).replace(/\D/g, ''), 10);
    for (var i = 0; i < S.crm.orders.length; i++) if (S.crm.orders[i].no === no) return S.crm.orders[i];
    throw new Error('Заказ №' + no + ' не найден');
  }
  // позиция заказа: по коду варианта подтягиваем название, цену и цену Kaspi
  function makeItem(it) {
    var code = String(it.code || '').toUpperCase(), hit = null;
    if (code) S.products.forEach(function (p) { p.variants.forEach(function (v) { if (v.code.toUpperCase() === code) hit = { p: p, v: v }; }); });
    var c = hit && S.data.costs[hit.v.code];
    return {
      code: hit ? hit.v.code : (code || ''),
      title: it.title || (hit ? hit.p.title + (hit.p.variants.length > 1 ? ', ' + hit.v.label : '') : '') || 'Товар',
      qty: Math.max(1, parseInt(it.qty, 10) || 1),
      price: parseInt(it.price, 10) || (hit ? hit.v.price : 0),
      cost: parseInt(it.cost, 10) || (c ? c.p : 0)
    };
  }
  function addOrder(a) {
    if (!a.client) throw new Error('Укажите клиента');
    var o = { no: S.crm.nextNo++, client: String(a.client).trim(), phone: String(a.phone || '').trim(), status: a.status || 'new',
      items: (a.items || []).map(makeItem), note: String(a.note || ''), created: today(), updated: today(), log: [today() + ': создан'] };
    S.crm.orders.unshift(o); saveCrm();
    return o;
  }
  function setOrderStatus(o, st) {
    if (o.status === st) return;
    o.status = st; o.updated = today(); o.log = (o.log || []).concat(today() + ': ' + statusName(st));
  }
  function orderLine(o) {
    var t = orderTotals(o);
    return '№' + o.no + ' ' + o.client + ' — ' + (o.items || []).map(function (i) { return i.title + (i.qty > 1 ? ' ×' + i.qty : ''); }).join(', ') + ' — ' + statusName(o.status) + (t.sum ? ', ' + money(t.sum) : '');
  }

  function showOrders(filter) {
    S.edit = null;
    ['#list-view', '#edit-view', '#prices-view', '#tasks-view', '#ai-view', '#chat-view'].forEach(function (id) { $(id).hidden = true; });
    var box = $('#orders-view'); box.hidden = false;
    S.ordFilter = filter || S.ordFilter || 'active';
    var list = S.crm.orders.filter(function (o) {
      return S.ordFilter === 'all' || (S.ordFilter === 'active' ? o.status !== 'done' && o.status !== 'cancelled' : o.status === S.ordFilter);
    });
    var act = S.crm.orders.filter(function (o) { return o.status !== 'done' && o.status !== 'cancelled'; });
    var profit = 0; S.crm.orders.forEach(function (o) { if (o.status === 'done') { var t = orderTotals(o); profit += t.profit || 0; } });
    var html = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-or="back" type="button">‹ Назад</button><h1>Заказы</h1>' +
      '<button class="btn btn--primary btn--small" data-or="new" type="button">+ Заказ</button></div>' +
      '<p class="muted">В работе: <b>' + act.length + '</b> · отдано: ' + S.crm.orders.filter(function (o) { return o.status === 'done'; }).length +
      (profit ? ' · прибыль с отданных: <b>' + money(profit) + '</b>' : '') + ' · <span class="crm-state">' + esc(S.crmState || '') + '</span></p>' +
      '<div class="chips">' + [['active', 'В работе'], ['new', 'Новые'], ['ordered', 'Заказаны'], ['arrived', 'Пришли'], ['done', 'Отданы'], ['all', 'Все']].map(function (f) {
        return '<button type="button" class="chip' + (S.ordFilter === f[0] ? ' chip--on' : '') + '" data-or="filter" data-f="' + f[0] + '">' + f[1] + '</button>';
      }).join('') + '</div>';
    if (!list.length) html += '<p class="muted" style="margin-top:16px">Здесь пусто. Нажмите «+ Заказ» или скажите помощнику: «запиши заказ: Айгуль, гирлянда 50 м и 2 набора шаров».</p>';
    list.forEach(function (o) {
      var t = orderTotals(o), i = ORDER_STATUS.map(function (s) { return s[0]; }).indexOf(o.status), next = ORDER_STATUS[i + 1];
      html += '<div class="ord ord--' + o.status + '" data-no="' + o.no + '">' +
        '<div class="ord__head"><b>№' + o.no + ' · ' + esc(o.client) + '</b><span class="ord__st">' + esc(statusName(o.status)) + '</span></div>' +
        (o.phone ? '<a class="ord__phone" href="https://wa.me/' + esc(o.phone.replace(/\D/g, '').replace(/^8/, '7')) + '" target="_blank" rel="noopener">' + esc(o.phone) + '</a>' : '') +
        '<ul>' + (o.items || []).map(function (it) { return '<li>' + esc(it.title) + (it.qty > 1 ? ' × ' + it.qty : '') + (it.price ? ' — ' + money(it.price * it.qty) : '') + '</li>'; }).join('') + '</ul>' +
        (o.note ? '<p class="muted">' + esc(o.note) + '</p>' : '') +
        '<div class="ord__foot"><span class="muted">' + (t.sum ? 'Сумма ' + money(t.sum) : '') + (t.profit != null ? ' · прибыль ' + money(t.profit) : '') + ' · ' + esc(shortDate(o.created)) + '</span></div>' +
        '<div class="pc__actions">' +
          (next && o.status !== 'cancelled' && next[0] !== 'cancelled' ? '<button class="btn btn--small" data-or="next" type="button">→ ' + esc(next[1]) + '</button>' : '') +
          '<button class="btn btn--ghost btn--small" data-or="edit" type="button">Изменить</button></div>' +
      '</div>';
    });
    box.innerHTML = html;
    window.scrollTo(0, 0);
  }

  function orderForm(o) {
    var isNew = !o;
    o = o || { client: '', phone: '', items: [{ code: '', title: '', qty: 1, price: 0 }], note: '', status: 'new' };
    var opts = '<option value="">— свой текст —</option>' + S.products.map(function (p) {
      return p.variants.map(function (v) { return '<option value="' + esc(v.code) + '">' + esc(p.title + (p.variants.length > 1 ? ', ' + v.label : '') + ' — ' + money(v.price)) + '</option>'; }).join('');
    }).join('');
    S.ordEdit = { o: o, isNew: isNew };
    var box = $('#orders-view');
    box.innerHTML = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-or="cancel-form" type="button">‹ Назад</button><h1>' + (isNew ? 'Новый заказ' : 'Заказ №' + o.no) + '</h1></div>' +
      '<div class="card">' +
        '<label class="field"><span>Клиент *</span><input id="of-client" value="' + esc(o.client) + '" placeholder="Айгуль, соседка"></label>' +
        '<label class="field"><span>Телефон / WhatsApp</span><input id="of-phone" type="tel" value="' + esc(o.phone) + '" placeholder="8 705 …"></label>' +
        '<label class="field"><span>Статус</span><select id="of-status">' + ORDER_STATUS.map(function (s) { return '<option value="' + s[0] + '"' + (s[0] === o.status ? ' selected' : '') + '>' + s[1] + '</option>'; }).join('') + '</select></label>' +
      '</div><h2>Что заказал</h2><div id="of-items">' +
      (o.items.length ? o.items : [{ code: '', title: '', qty: 1, price: 0 }]).map(function (it, k) {
        return '<div class="card of-item" data-k="' + k + '">' +
          '<select data-it="code">' + opts.replace('value="' + esc(it.code) + '"', 'value="' + esc(it.code) + '" selected') + '</select>' +
          '<input data-it="title" value="' + esc(it.title) + '" placeholder="или своими словами: набор шаров красный">' +
          '<div class="grid3s"><label class="field"><span>Кол-во</span><input data-it="qty" type="number" inputmode="numeric" value="' + (it.qty || 1) + '"></label>' +
          '<label class="field"><span>Цена клиенту</span><input data-it="price" type="number" inputmode="numeric" value="' + (it.price || '') + '"></label>' +
          '<label class="field"><span>Цена Kaspi</span><input data-it="cost" type="number" inputmode="numeric" value="' + (it.cost || '') + '"></label></div>' +
          '<button type="button" class="bar__link" data-or="item-del">Убрать позицию</button></div>';
      }).join('') + '</div>' +
      '<button class="btn btn--ghost btn--small" data-or="item-add" type="button">+ Позиция</button>' +
      '<label class="field"><span>Заметка</span><textarea id="of-note" placeholder="Когда отдать, предоплата, адрес…">' + esc(o.note || '') + '</textarea></label>' +
      '<button class="btn btn--primary btn--block" data-or="save" type="button">Сохранить</button>' +
      (isNew ? '' : '<button class="btn btn--danger btn--block" data-or="delete" type="button">Удалить заказ</button>') +
      (o.log && o.log.length ? '<p class="muted">История: ' + esc(o.log.join(' · ')) + '</p>' : '');
    window.scrollTo(0, 0);
  }
  function readOrderForm() {
    var items = $all('.of-item').map(function (el) {
      var g = function (n) { return $('[data-it="' + n + '"]', el).value.trim(); };
      return { code: g('code'), title: g('title'), qty: g('qty'), price: g('price'), cost: g('cost') };
    }).filter(function (it) { return it.code || it.title; });
    return { client: $('#of-client').value.trim(), phone: $('#of-phone').value.trim(), status: $('#of-status').value, note: $('#of-note').value.trim(), items: items };
  }

  function showMemory() {
    var box = $('#chat-view');
    box.innerHTML = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-ch="back-chat" type="button">‹ Чат</button><h1>Память помощника</h1></div>' +
      '<p class="muted">Это помощник помнит между разговорами. Можно дописать самому или удалить лишнее. Сохраняется сразу (<span class="crm-state">' + esc(S.crmState || '') + '</span>).</p>' +
      (S.crm.memory.length ? S.crm.memory.map(function (m, k) {
        return '<div class="row mem"><div class="row__body"><div class="mem__t">' + esc(m.t) + '</div><div class="row__meta">' + esc(shortDate(m.d)) + '</div></div>' +
          '<button class="icon-x" data-ch="mem-del" data-k="' + k + '" type="button">×</button></div>';
      }).join('') : '<p class="muted">Пока пусто. Скажите помощнику «запомни: …» — или он сам будет записывать важное.</p>') +
      '<div class="link-row" style="margin-top:12px"><input id="mem-new" placeholder="Например: со школы №2 берём подарки к 25 декабря"><button class="btn btn--small" data-ch="mem-add" type="button">Добавить</button></div>';
  }

  /* ---------------- помощник-чат (Gemini с инструментами) ---------------- */

  // Квадратное фото 800×800 по рамке товара (доли 0–1); поля заливаются цветом фона
  function squareCrop(img, box) {
    var W = img.naturalWidth, H = img.naturalHeight;
    var b = box || { x1: 0, y1: 0, x2: 1, y2: 1 };
    var bw = Math.max(0.05, b.x2 - b.x1) * W, bh = Math.max(0.05, b.y2 - b.y1) * H;
    var side = Math.max(bw, bh) * 1.06, cx = (b.x1 + b.x2) / 2 * W, cy = (b.y1 + b.y2) / 2 * H;
    side = Math.min(side, Math.max(W, H));
    var c = document.createElement('canvas'); c.width = 800; c.height = 800;
    var x = c.getContext('2d'), k = 800 / side;
    var probe = document.createElement('canvas'); probe.width = 1; probe.height = 1;
    var pc = probe.getContext('2d'); pc.drawImage(img, Math.max(0, Math.min(W - 1, b.x1 * W)), Math.max(0, Math.min(H - 1, cy)), 1, 1, 0, 0, 1, 1);
    var d = pc.getImageData(0, 0, 1, 1).data;
    x.fillStyle = 'rgb(' + d[0] + ',' + d[1] + ',' + d[2] + ')'; x.fillRect(0, 0, 800, 800);
    x.drawImage(img, (side / 2 - cx) * k, (side / 2 - cy) * k, W * k, H * k);
    var q = 0.85, url = c.toDataURL('image/jpeg', q);
    while (url.length * 0.75 > 140 * 1024 && q > 0.5) { q -= 0.07; url = c.toDataURL('image/jpeg', q); }
    return url;
  }
  function boxFrom(b) { return b && b.length === 4 ? { y1: b[0] / 1000, x1: b[1] / 1000, y2: b[2] / 1000, x2: b[3] / 1000 } : null; }

  function findP(id) {
    id = String(id || '').trim().toUpperCase();
    for (var i = 0; i < S.products.length; i++) if (S.products[i].id.toUpperCase() === id) return i;
    throw new Error('Товар ' + id + ' не найден');
  }
  function shortP(p) {
    return { id: p.id, title: p.title, section: p.section, inStock: p.inStock !== false, priceDate: p.priceDate, photos: (p.images || []).length,
      demoPhoto: isDemo(p), kaspiLink: !!S.data.links[p.id],
      variants: p.variants.map(function (v) { var c = S.data.costs[v.code]; return { code: v.code, label: v.label, price: v.price, kaspiPrice: c ? c.p : null }; }) };
  }
  function chatImg(n) {
    var f = S.chat.images[parseInt(n, 10)];
    if (!f) throw new Error('Нет изображения №' + n + ' (в чате их ' + S.chat.images.length + ')');
    return f;
  }
  function addChatPhoto(p, image, box) {
    var f = chatImg(image), url = squareCrop(f.img, boxFrom(box));
    var path = 'images/' + slug(p.id + '-' + p.title) + '-' + Date.now().toString(36) + (S.chat.n++) + '.jpg';
    S.files[path] = { b64: url.split(',')[1], dataUrl: url };
    p.images = (p.images || []).filter(function (s) { return !/\.svg$/i.test(s); }).concat(path).slice(0, 5);
    return path;
  }
  function svcCfg() { return (S.config && S.config.china) || {}; }
  function isOrderSec(name) { return !!name && name === svcCfg().section; }
  // услуга «подберу и закажу»: pct% (не меньше minFee), с суммы сверх bigFrom — bigPct%; итог вверх до 100 ₸
  function svcTotal(price) {
    var c = svcCfg(), fee = Math.max(Number(c.minFee) || 0, Math.min(price, Number(c.bigFrom) || Infinity) * (Number(c.pct) || 0) / 100 + Math.max(0, price - (Number(c.bigFrom) || Infinity)) * (Number(c.bigPct) || 0) / 100);
    return Math.ceil((price + fee) / 100) * 100;
  }
  // варианты: [{label, kaspiPrice?, price?, cnPrice?}] → заменяем, коды и цены считаются сами
  function applyVariants(p, list) {
    var old = clone(p);
    var oldBy = {}; p.variants.forEach(function (v) { oldBy[v.label] = v; });
    p.variants = list.filter(function (v) { return v && v.label; }).map(function (v) {
      var c = parseInt(v.kaspiPrice, 10) || 0, pr = parseInt(v.price, 10) || 0, was = oldBy[v.label];
      // «Под заказ»: цена на площадке + услуга
      var cn = parseInt(v.cnPrice, 10) || 0;
      if (cn) { c = cn; pr = pr || svcTotal(cn); }
      return { code: '', label: String(v.label).slice(0, 30), price: pr || (c ? withMarkup(c) : (was ? was.price : 0)), _cost: c, _was: was && S.data.costs[was.code] };
    });
    if (!p.variants.length) throw new Error('Нужен хотя бы один вариант');
    fixCodes(p);
    forgetPrivate(old, p);
    p.variants.forEach(function (v) {
      if (v._cost) setCost(v.code, v._cost); else if (v._was && !S.data.costs[v.code]) S.data.costs[v.code] = v._was;
      delete v._cost; delete v._was;
    });
    if (p.variants.some(function (v) { return !(v.price > 0); })) throw new Error('Не у всех вариантов есть цена: укажите kaspiPrice или price');
  }

  var SPECS_SCHEMA = { type: 'ARRAY', description: 'характеристики: список {name, value}, например {name:"Высота", value:"150 см"}',
    items: { type: 'OBJECT', properties: { name: { type: 'STRING' }, value: { type: 'STRING' } }, required: ['name', 'value'] } };
  // характеристики от ИИ: список {name, value} или объект «название»: «значение»
  function normSpecs(x) {
    var o = {};
    if (Array.isArray(x)) x.forEach(function (it) { if (it && it.name && it.value != null && it.value !== '') o[String(it.name)] = String(it.value); });
    else if (x && typeof x === 'object') Object.keys(x).forEach(function (k) { if (x[k] != null && x[k] !== '') o[k] = String(x[k]); });
    return o;
  }

  var AGENT_TOOLS = [
    { name: 'list_products', description: 'Список товаров (кратко). query — поиск по названию или коду, необязательно.',
      parameters: { type: 'OBJECT', properties: { query: { type: 'STRING' } } } },
    { name: 'get_product', description: 'Полная карточка товара: описание, характеристики, фото, ссылка Kaspi, цены Kaspi, заметка, даты.',
      parameters: { type: 'OBJECT', properties: { id: { type: 'STRING' } }, required: ['id'] } },
    { name: 'update_product', description: 'Изменить поля товара. Передавай только то, что меняешь. specs заменяет характеристики целиком.',
      parameters: { type: 'OBJECT', properties: { id: { type: 'STRING' }, title: { type: 'STRING' }, description: { type: 'STRING' }, section: { type: 'STRING' },
        inStock: { type: 'BOOLEAN' }, specs: SPECS_SCHEMA, kaspiUrl: { type: 'STRING' }, note: { type: 'STRING', description: 'заметка для владельца' } }, required: ['id'] } },
    { name: 'set_variants', description: 'Заменить размеры/варианты товара целиком. Цена клиенту считается из kaspiPrice с наценкой, если price не указан.',
      parameters: { type: 'OBJECT', properties: { id: { type: 'STRING' }, variants: { type: 'ARRAY', items: { type: 'OBJECT', properties: { label: { type: 'STRING' }, kaspiPrice: { type: 'NUMBER' }, price: { type: 'NUMBER' }, cnPrice: { type: 'NUMBER', description: 'только для категории «Под заказ»: цена товара на площадке (Kaspi, WB, Ozon, Pinduoduo), ₸' } }, required: ['label'] } } }, required: ['id', 'variants'] } },
    { name: 'set_prices', description: 'Обновить цены по кодам вариантов. kaspiPrice — новая цена Kaspi (цена клиенту пересчитается с наценкой), или price — цена клиенту напрямую. same:true — цена Kaspi не изменилась, просто отметить проверку.',
      parameters: { type: 'OBJECT', properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { code: { type: 'STRING' }, kaspiPrice: { type: 'NUMBER' }, price: { type: 'NUMBER' }, same: { type: 'BOOLEAN' } }, required: ['code'] } } }, required: ['items'] } },
    { name: 'add_product', description: 'Добавить новый товар. Фото берётся из изображений чата: photo.image — номер, photo.box_2d — рамка вокруг товара [ymin,xmin,ymax,xmax] 0–1000.',
      parameters: { type: 'OBJECT', properties: { title: { type: 'STRING' }, section: { type: 'STRING' }, description: { type: 'STRING' }, specs: SPECS_SCHEMA,
        variants: { type: 'ARRAY', items: { type: 'OBJECT', properties: { label: { type: 'STRING' }, kaspiPrice: { type: 'NUMBER' }, price: { type: 'NUMBER' }, cnPrice: { type: 'NUMBER', description: 'только для категории «Под заказ»: цена товара на площадке (Kaspi, WB, Ozon, Pinduoduo), ₸' } }, required: ['label'] } },
        kaspiUrl: { type: 'STRING' }, note: { type: 'STRING' },
        photo: { type: 'OBJECT', properties: { image: { type: 'INTEGER' }, box_2d: { type: 'ARRAY', items: { type: 'NUMBER' } } } } }, required: ['title', 'section', 'variants'] } },
    { name: 'add_photo', description: 'Добавить фото товару из изображения чата (рамка вокруг товара 0–1000). main:true — сделать главным. replace:true — убрать старые фото.',
      parameters: { type: 'OBJECT', properties: { id: { type: 'STRING' }, image: { type: 'INTEGER' }, box_2d: { type: 'ARRAY', items: { type: 'NUMBER' } }, main: { type: 'BOOLEAN' }, replace: { type: 'BOOLEAN' } }, required: ['id', 'image'] } },
    { name: 'delete_product', description: 'Удалить товар. Только если владелец явно попросил удалить.',
      parameters: { type: 'OBJECT', properties: { id: { type: 'STRING' } }, required: ['id'] } },
    { name: 'get_tasks', description: 'Задачи по товарам: устаревшие цены, нет ссылки/цены Kaspi, нет фото, нет в наличии, ревизия.' },
    { name: 'mark_reviewed', description: 'Отметить ревизию карточек (проверены сегодня).',
      parameters: { type: 'OBJECT', properties: { ids: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['ids'] } },
    { name: 'list_orders', description: 'Заказы клиентов. status: new (новый), ordered (заказан на Kaspi), arrived (пришёл), done (отдан), cancelled, active (все незавершённые), all. По умолчанию active.',
      parameters: { type: 'OBJECT', properties: { status: { type: 'STRING' }, query: { type: 'STRING', description: 'поиск по клиенту или товару' } } } },
    { name: 'add_order', description: 'Записать новый заказ клиента. items: code — код варианта товара из каталога (если товар есть на сайте), иначе title своими словами; qty; price — цена клиенту, если отличается от сайта; cost — цена Kaspi, если известна.',
      parameters: { type: 'OBJECT', properties: { client: { type: 'STRING' }, phone: { type: 'STRING' }, status: { type: 'STRING' }, note: { type: 'STRING' },
        items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { code: { type: 'STRING' }, title: { type: 'STRING' }, qty: { type: 'NUMBER' }, price: { type: 'NUMBER' }, cost: { type: 'NUMBER' } } } } }, required: ['client', 'items'] } },
    { name: 'update_order', description: 'Изменить заказ по номеру: статус, клиент, телефон, заметка (note заменяет, add_note дописывает), items — заменить позиции, add_items — добавить позиции.',
      parameters: { type: 'OBJECT', properties: { no: { type: 'NUMBER' }, status: { type: 'STRING' }, client: { type: 'STRING' }, phone: { type: 'STRING' }, note: { type: 'STRING' }, add_note: { type: 'STRING' },
        items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { code: { type: 'STRING' }, title: { type: 'STRING' }, qty: { type: 'NUMBER' }, price: { type: 'NUMBER' }, cost: { type: 'NUMBER' } } } },
        add_items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { code: { type: 'STRING' }, title: { type: 'STRING' }, qty: { type: 'NUMBER' }, price: { type: 'NUMBER' }, cost: { type: 'NUMBER' } } } } }, required: ['no'] } },
    { name: 'delete_order', description: 'Удалить заказ (только по прямой просьбе; обычно лучше статус cancelled).',
      parameters: { type: 'OBJECT', properties: { no: { type: 'NUMBER' } }, required: ['no'] } },
    { name: 'remember', description: 'Записать в долгую память то, что пригодится потом: предпочтения и правила владельца, договорённости, факты о клиентах и поставщиках. Коротко, одной фразой.',
      parameters: { type: 'OBJECT', properties: { text: { type: 'STRING' } }, required: ['text'] } },
    { name: 'forget', description: 'Удалить запись из памяти по номеру (номера видны в списке памяти).',
      parameters: { type: 'OBJECT', properties: { n: { type: 'NUMBER' } }, required: ['n'] } },
    { name: 'get_site', description: 'Настройки сайта: категории, баннеры, текст «О продавце», наценка.' },
    { name: 'update_site', description: 'Изменить настройки сайта: banners (список {title,text,emoji,link}), about, markupPercent, add_section {name,prefix 2–3 латинские буквы,icon}.',
      parameters: { type: 'OBJECT', properties: { banners: { type: 'ARRAY', items: { type: 'OBJECT', properties: { title: { type: 'STRING' }, text: { type: 'STRING' }, emoji: { type: 'STRING' }, link: { type: 'STRING' } } } },
        about: { type: 'STRING' }, markupPercent: { type: 'NUMBER' },
        add_section: { type: 'OBJECT', properties: { name: { type: 'STRING' }, prefix: { type: 'STRING' }, icon: { type: 'STRING' } } } } } }
  ];

  var agentRun = {
    list_products: function (a) {
      var q = String(a.query || '').toLowerCase().replace(/ё/g, 'е');
      return { products: S.products.filter(function (p) { return !q || (p.title + ' ' + p.id + ' ' + p.section).toLowerCase().replace(/ё/g, 'е').indexOf(q) !== -1; }).map(shortP) };
    },
    get_product: function (a) {
      var p = S.products[findP(a.id)], m = metaOf(p.id), r = shortP(p);
      r.description = p.description || ''; r.specs = p.specs || {}; r.images = p.images || []; r.kaspiUrl = S.data.links[p.id] || null;
      r.note = m.note || ''; r.added = m.added || null; r.reviewed = m.rev || null; r.siteUrl = siteLink(p.id);
      r.variants.forEach(function (v) { var c = S.data.costs[v.code]; v.kaspiDate = c ? c.d : null; });
      return r;
    },
    update_product: function (a) {
      var i = findP(a.id), p = S.products[i], ch = [];
      if (a.title != null) { p.title = String(a.title).trim(); ch.push('название'); }
      if (a.description != null) { if (String(a.description).trim()) p.description = String(a.description).trim(); else delete p.description; ch.push('описание'); }
      if (a.section != null) { p.section = String(a.section).trim(); ch.push('категория'); }
      if (a.inStock != null) { p.inStock = !!a.inStock; ch.push(p.inStock ? 'в наличии' : 'нет в наличии'); }
      if (a.specs && typeof a.specs === 'object') { p.specs = normSpecs(a.specs); if (!Object.keys(p.specs).length) delete p.specs; ch.push('характеристики'); }
      if (a.kaspiUrl != null) { if (a.kaspiUrl) S.data.links[p.id] = String(a.kaspiUrl).trim(); else delete S.data.links[p.id]; ch.push('ссылка Kaspi'); }
      if (a.note != null) { var m = S.data.meta[p.id] || (S.data.meta[p.id] = { added: today() }); if (a.note) m.note = String(a.note); else delete m.note; ch.push('заметка'); }
      S.products[i] = orderKeys(p);
      return { ok: true, changed: ch, log: p.id + ': ' + ch.join(', ') };
    },
    set_variants: function (a) {
      var i = findP(a.id), p = S.products[i];
      applyVariants(p, a.variants || []); touchPrice(p); S.products[i] = orderKeys(p);
      return { ok: true, variants: shortP(p).variants, log: p.id + ': размеры — ' + p.variants.map(function (v) { return v.label + ' ' + money(v.price); }).join(', ') };
    },
    set_prices: function (a) {
      var done = [];
      (a.items || []).forEach(function (it) {
        var code = String(it.code || '').toUpperCase(), hit = null;
        S.products.forEach(function (p) { p.variants.forEach(function (v) { if (v.code.toUpperCase() === code) hit = { p: p, v: v }; }); });
        if (!hit) { done.push(code + ': не найден'); return; }
        var c = parseInt(it.kaspiPrice, 10) || 0, pr = parseInt(it.price, 10) || 0, was = hit.v.price;
        if (it.same) { var b = baseCost(hit.v.code); if (b) setCost(hit.v.code, b.p); }
        if (c) { setCost(hit.v.code, c); hit.v.price = withMarkup(c); }
        if (pr) hit.v.price = pr;
        touchPrice(hit.p);
        done.push(hit.v.code + ': ' + (it.same && !c && !pr ? 'цена та же' : money(was) + ' → ' + money(hit.v.price) + (c ? ' (Kaspi ' + money(c) + ')' : '')));
      });
      return { ok: true, results: done, log: 'Цены: ' + done.join('; ') };
    },
    add_product: function (a) {
      var sec = String(a.section || '').trim();
      if (!sectionCfg(sec) && sections().indexOf(sec) === -1) throw new Error('Нет категории «' + sec + '». Сначала создай её через update_site.add_section или выбери из: ' + sections().join(', '));
      var p = { id: nextId(sec), section: sec, title: String(a.title).trim(), description: String(a.description || '').trim(), images: [], inStock: true, priceDate: today(), specs: {}, variants: [] };
      if (a.specs && typeof a.specs === 'object') p.specs = normSpecs(a.specs);
      applyVariants(p, a.variants || []);
      if (a.photo && a.photo.image != null) addChatPhoto(p, a.photo.image, a.photo.box_2d);
      if (!p.images.length) throw new Error('Нужно фото: укажи photo.image из изображений чата');
      if (!p.description) delete p.description;
      if (!Object.keys(p.specs).length) delete p.specs;
      S.products.push(orderKeys(p));
      if (a.kaspiUrl) S.data.links[p.id] = String(a.kaspiUrl).trim();
      S.data.meta[p.id] = { added: today(), rev: today() };
      if (a.note) S.data.meta[p.id].note = String(a.note);
      S.config.pricesUpdatedAt = today();
      return { ok: true, id: p.id, siteUrl: siteLink(p.id), log: 'Добавлен ' + p.id + ' «' + p.title + '»' + (a.kaspiUrl || isOrderSec(sec) ? '' : ' (без ссылки Kaspi)') };
    },
    add_photo: function (a) {
      var i = findP(a.id), p = S.products[i];
      if (a.replace) { var old = p.images || []; p.images = []; S.products[i] = p; old.forEach(dropImageAgent); }
      var path = addChatPhoto(p, a.image, a.box_2d);
      if (a.main) { p.images.splice(p.images.indexOf(path), 1); p.images.unshift(path); }
      return { ok: true, images: p.images, log: p.id + ': фото добавлено' + (a.replace ? ' (старые убраны)' : '') };
    },
    delete_product: function (a) {
      var i = findP(a.id), removed = S.products.splice(i, 1)[0];
      forgetPrivate(removed, null); delete S.data.meta[removed.id];
      (removed.images || []).forEach(dropImageAgent);
      return { ok: true, log: 'Удалён ' + removed.id + ' «' + removed.title + '»' };
    },
    get_tasks: function () {
      return { tasks: collectTasks().map(function (t) { return { id: S.products[t.i].id, title: S.products[t.i].title, type: t.g, text: t.text }; }) };
    },
    mark_reviewed: function (a) {
      var ok = [];
      (a.ids || []).forEach(function (id) { try { var p = S.products[findP(id)]; (S.data.meta[p.id] || (S.data.meta[p.id] = {})).rev = today(); ok.push(p.id); } catch (e) { /* пропускаем */ } });
      return { ok: true, reviewed: ok, log: 'Ревизия: ' + ok.join(', ') };
    },
    list_orders: function (a) {
      var st = a.status || 'active', q = String(a.query || '').toLowerCase();
      var list = S.crm.orders.filter(function (o) {
        var okS = st === 'all' || (st === 'active' ? o.status !== 'done' && o.status !== 'cancelled' : o.status === st);
        var okQ = !q || (o.client + ' ' + o.phone + ' ' + (o.items || []).map(function (i) { return i.title; }).join(' ')).toLowerCase().indexOf(q) !== -1;
        return okS && okQ;
      });
      return { orders: list.map(function (o) { var t = orderTotals(o); return { no: o.no, client: o.client, phone: o.phone, status: o.status, items: o.items, note: o.note, created: o.created, updated: o.updated, sum: t.sum, profit: t.profit }; }) };
    },
    add_order: function (a) { var o = addOrder(a); return { ok: true, no: o.no, log: 'Заказ ' + orderLine(o) }; },
    update_order: function (a) {
      var o = findOrder(a.no), ch = [];
      if (a.client) { o.client = String(a.client); ch.push('клиент'); }
      if (a.phone != null) { o.phone = String(a.phone); ch.push('телефон'); }
      if (a.items) { o.items = a.items.map(makeItem); ch.push('позиции'); }
      if (a.add_items) { o.items = (o.items || []).concat(a.add_items.map(makeItem)); ch.push('+позиции'); }
      if (a.note != null) { o.note = String(a.note); ch.push('заметка'); }
      if (a.add_note) { o.note = (o.note ? o.note + '\n' : '') + today() + ': ' + a.add_note; ch.push('заметка'); }
      if (a.status) {
        if (!ORDER_STATUS.some(function (x) { return x[0] === a.status; })) throw new Error('Статус: new, ordered, arrived, done или cancelled');
        setOrderStatus(o, a.status); ch.push('статус');
      }
      o.updated = today(); saveCrm();
      return { ok: true, log: 'Заказ ' + orderLine(o) + ' (' + ch.join(', ') + ')' };
    },
    delete_order: function (a) {
      var o = findOrder(a.no); S.crm.orders.splice(S.crm.orders.indexOf(o), 1); saveCrm();
      return { ok: true, log: 'Удалён заказ №' + o.no + ' ' + o.client };
    },
    remember: function (a) {
      var t = String(a.text || '').trim(); if (!t) throw new Error('пустая заметка');
      S.crm.memory.push({ d: today(), t: t.slice(0, 300) }); if (S.crm.memory.length > 150) S.crm.memory.shift(); saveCrm();
      return { ok: true, log: 'Запомнил: ' + t };
    },
    forget: function (a) {
      var i = parseInt(a.n, 10) - 1, m = S.crm.memory[i]; if (!m) throw new Error('нет записи №' + a.n);
      S.crm.memory.splice(i, 1); saveCrm();
      return { ok: true, log: 'Забыл: ' + m.t };
    },
    get_site: function () {
      return { sections: S.config.sections || [], banners: S.config.banners || [], about: S.config.about || '', markupPercent: markup(), pricesUpdatedAt: S.config.pricesUpdatedAt };
    },
    update_site: function (a) {
      var ch = [];
      if (a.banners) { S.config.banners = a.banners; ch.push('баннеры'); }
      if (a.about != null) { S.config.about = String(a.about); ch.push('о продавце'); }
      if (a.markupPercent) { localStorage.setItem('adm_markup', String(a.markupPercent)); ch.push('наценка ' + a.markupPercent + '%'); }
      if (a.add_section && a.add_section.name) {
        var pre = String(a.add_section.prefix || '').toUpperCase();
        if (!/^[A-Z]{2,3}$/.test(pre)) throw new Error('Префикс категории — 2–3 латинские буквы');
        S.config.sections = S.config.sections || [];
        if (!sectionCfg(a.add_section.name)) S.config.sections.push({ name: a.add_section.name, prefix: pre, icon: a.add_section.icon || '🛍️' });
        ch.push('категория «' + a.add_section.name + '»');
      }
      return { ok: true, log: 'Сайт: ' + ch.join(', ') };
    }
  };
  function dropImageAgent(path) { var keep = S.editIndex; S.editIndex = -1; dropImage(path); S.editIndex = keep; }

  function agentSystem() {
    var mem = (S.crm.memory || []).map(function (m, k) { return (k + 1) + '. [' + m.d + '] ' + m.t; }).join('\n');
    var act = S.crm.orders.filter(function (o) { return o.status !== 'done' && o.status !== 'cancelled'; });
    return [
      'Ты — помощник Максима, владельца небольшого магазина предзаказов «Заказы Булаево» (г. Булаево, СКО, Казахстан). Ты работаешь внутри админки его сайта-каталога и сам делаешь работу через инструменты. Ты — как толковый сотрудник: делаешь, а не советуешь.',
      '',
      'КАК УСТРОЕН БИЗНЕС',
      '- Товары выкупаются на Kaspi.kz и перепродаются в Булаево с наценкой ' + markup() + '% (цена клиенту = цена Kaspi + наценка, округление вверх до 100 ₸ — инструменты считают сами).',
      '- Клиент выбирает товар на сайте и пишет в WhatsApp. Предоплату не берём. Порядок: заявка → подтвердить цену на Kaspi → выждать день (вдруг клиент передумает) → выкупить на Kaspi → товар пришёл → отдать клиенту, получить деньги.',
      '- Статусы заказа: new (новый) → ordered (заказан на Kaspi) → arrived (пришёл) → done (отдан) или cancelled (отменён).',
      '- Сейчас сезон Нового года: ёлки, гирлянды, игрушки, подарки. На Kaspi бесплатная доставка от 5 000 ₸.',
      '- Второе направление — «Подберу и закажу выгодно»: ищем товар на Kaspi, Wildberries, Ozon и в Китае (Pinduoduo), где дешевле и надёжнее. Запчасти, инструмент, техника; одежду и мелочи не берём' + (svcCfg().minOrder ? ' (заказ от ' + svcCfg().minOrder + ' ₸)' : '') + '. Клиент платит 100% сразу (оформляем вместе): цена товара + услуга ' + (svcCfg().pct || 15) + '%' + (svcCfg().minFee ? ' (минимум ' + svcCfg().minFee + ' ₸)' : '') + ', с суммы сверх ' + (svcCfg().bigFrom || 50000) + ' ₸ — ' + (svcCfg().bigPct || 10) + '% (считается само). Про НДС клиенту не пишем — он входит в цену товара.',
      '- Категория «' + (svcCfg().section || 'Под заказ') + '» — витрина примеров. Для её товаров передавай в variants cnPrice (цена товара на площадке, как на скриншоте); цена клиенту с услугой считается сама.',
      '',
      'ЧТО ТЫ УМЕЕШЬ',
      '- Каталог: смотреть, добавлять (в т.ч. по скриншотам Kaspi), менять, удалять товары; размеры и цены; фото из скриншотов; наличие; заметки; ревизия; баннеры, «О продавце», категории, наценка.',
      '- Заказы клиентов: записывать, менять статус, дописывать заметки, считать суммы и прибыль.',
      '- Долгая память: remember / forget. Память сохраняется между разговорами.',
      '',
      'ПРАВИЛА',
      '- Пиши по-русски, коротко, без воды. В конце — что сделал (1–3 строки). Не пересказывай то, что уже видно в строках «✓».',
      '- Сначала смотри данные инструментами, потом меняй. Не выдумывай цены, размеры, характеристики и имена: только со скриншотов или со слов Максима. Если неясно — один короткий уточняющий вопрос.',
      '- Если Максим просит сделать — делай сразу, без «могу ли я». Удаление товаров и заказов — только по прямой просьбе. Для больших изменений (больше 5 товаров) — одной строкой план и делай.',
      '- Заказы: когда Максим пишет «клиент взял…», «запиши…», «пришло…», «отдал…» — сразу записывай или меняй статус. Товар из каталога указывай кодом варианта (code), чтобы подтянулись цены. Если клиент без имени — подпиши так, как назвал Максим («клиент 5», «соседка»).',
      '- Память: если узнал что-то полезное надолго (правило Максима, договорённость, предпочтение клиента, поставщик, решение) — сразу remember, одной фразой. Не записывай то, что уже есть в каталоге или заказах. Устаревшее — forget.',
      '- Каталог меняется черновиком: на сайте появится после кнопки «Опубликовать» внизу — напоминай об этом после правок каталога. Заказы и память сохраняются сразу сами.',
      '- Описание товара: 1–2 простых предложения без рекламы и без цен. Название — короткое, понятное, без лишних слов.',
      '- Изображения в чате пронумерованы с 0. Для фото товара выбирай чистое фото без текста и интерфейса, рамку — вокруг товара.',
      '- Код и дизайн сайта ты не меняешь. Если просят то, чего не умеешь, — так и скажи и предложи, как сделать иначе.',
      '',
      'СЕГОДНЯ: ' + today() + '. Категории: ' + sections().join(', ') + '. Товаров: ' + S.products.length + '. Заказов в работе: ' + act.length + '.',
      act.length ? 'Заказы в работе:\n' + act.slice(0, 30).map(orderLine).join('\n') : '',
      '',
      'ПАМЯТЬ (твои записи):\n' + (mem || '(пока пусто)')
    ].join('\n');
  }

  function showChat() {
    S.edit = null;
    ['#list-view', '#edit-view', '#prices-view', '#tasks-view', '#ai-view', '#orders-view'].forEach(function (id) { $(id).hidden = true; });
    var box = $('#chat-view'); box.hidden = false;
    if (!hasAi()) { showAi(); return; }
    if (!S.chat) S.chat = loadChat();
    box.innerHTML = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-ch="back" type="button">‹ Назад</button><h1>Помощник</h1>' +
      '<button class="btn btn--ghost btn--small" data-ch="memory" type="button">🧠 ' + S.crm.memory.length + '</button>' +
      '<button class="btn btn--ghost btn--small" data-ch="chats" type="button" title="Все чаты">💬</button>' +
      '<button class="btn btn--ghost btn--small" data-ch="new" type="button" title="Новый чат">＋</button>' +
      '<button class="btn btn--ghost btn--small" data-ch="settings" type="button" title="Настройки ИИ">⚙</button></div>' +
      '<div class="chat" id="chat-log"></div>' +
      '<div class="chat-input"><div class="imgs" id="chat-pending"></div>' +
        '<div class="chat-row"><label class="chat-attach" title="Скриншоты и фото">📎<input type="file" accept="image/*" multiple id="chat-files"></label>' +
        '<textarea id="chat-text" rows="1" placeholder="Напишите задание…"></textarea>' +
        '<button class="btn btn--primary" data-ch="send" type="button">➤</button></div>' +
      '</div>';
    S.chat.pending = [];
    drawChat();
  }

  // Чаты хранятся на этом устройстве (без картинок, до 30 штук), долгая память — в admin-crm.json
  var CHATS_KEY = 'adm_chats';
  function chatsAll() {
    var d = null;
    try { d = JSON.parse(localStorage.getItem(CHATS_KEY) || 'null'); } catch (e) { /* пусто */ }
    if (!d) {
      d = { cur: null, list: [] };
      // переносим единственный старый чат
      try {
        var old = JSON.parse(localStorage.getItem('adm_chat') || 'null');
        if (old && old.history && old.history.length) { var id = 'c' + Date.now().toString(36); d.list.push({ id: id, title: chatTitle(old.history), at: Date.now(), history: old.history, view: old.view || [] }); d.cur = id; }
      } catch (e) { /* пусто */ }
    }
    return d;
  }
  function chatsPut(d) {
    var n = d.list.length;
    while (n > 0) {
      try { localStorage.setItem(CHATS_KEY, JSON.stringify(d)); localStorage.removeItem('adm_chat'); return; }
      catch (e) { d.list = d.list.slice(0, --n); } // нет места — убираем самые старые
    }
  }
  function chatTitle(h) {
    for (var i = 0; i < h.length; i++) {
      var t = h[i].role === 'user' && (h[i].parts || []).filter(function (p) { return p.text && !/^Изображение \d+:$/.test(p.text) && p.text.charAt(0) !== '['; })[0];
      if (t) return t.text.replace(/\s+/g, ' ').slice(0, 70);
    }
    return 'Без названия';
  }
  function newChat() { return { id: 'c' + Date.now().toString(36), history: [], images: [], n: 0, view: [] }; }
  function loadChat(id) {
    var d = chatsAll(), e = d.list.filter(function (c) { return c.id === (id || d.cur); })[0];
    if (!e) return newChat();
    return { id: e.id, history: e.history || [], images: [], n: 0, view: e.view || [] };
  }
  function storeChat() {
    if (!S.chat || !S.chat.history.length) return;
    var h = S.chat.history.map(function (c) {
      var o = { role: c.role, parts: (c.parts || []).map(function (p) {
        if (p.inline_data) return { text: '[изображение — в этом разговоре уже недоступно]' };
        // длинные ответы инструментов в архиве сокращаем
        if (p.functionResponse) {
          var t = JSON.stringify(p.functionResponse.response || {});
          if (t.length > 2500) { var q = {}; Object.keys(p).forEach(function (k) { q[k] = p[k]; }); q.functionResponse = { name: p.functionResponse.name, response: { cut: t.slice(0, 2500) + '…' } }; return q; }
        }
        return p;
      }) };
      if (c._from) o._from = c._from;
      return o;
    });
    // оставляем последние ~40 сообщений, начиная с реплики владельца
    if (h.length > 40) {
      var k = h.length - 40;
      while (k < h.length && !(h[k].role === 'user' && h[k].parts.some(function (p) { return p.text && !p.functionResponse; }))) k++;
      h = h.slice(k);
    }
    var v = S.chat.view.filter(function (m) { return !m.tmp; }).slice(-80).map(function (m) { return { kind: m.kind, text: m.text }; });
    var d = chatsAll();
    var e = { id: S.chat.id, title: chatTitle(S.chat.history), at: Date.now(), history: h, view: v };
    d.list = [e].concat(d.list.filter(function (c) { return c.id !== S.chat.id; })).slice(0, 30);
    d.cur = S.chat.id;
    chatsPut(d);
  }
  function setCurChat(id) { var d = chatsAll(); d.cur = id; chatsPut(d); }

  function showChats() {
    var d = chatsAll(), box = $('#chat-view');
    box.innerHTML = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-ch="back-chat" type="button">‹ Чат</button><h1>Чаты</h1>' +
      '<button class="btn btn--primary btn--small" data-ch="new" type="button">+ Новый</button></div>' +
      (d.list.length ? d.list.map(function (c) {
        var dt = new Date(c.at), n = (c.view || []).filter(function (m) { return m.kind === 'me'; }).length;
        return '<div class="chats__item' + (S.chat && S.chat.id === c.id ? ' chats__item--cur' : '') + '" data-ch="open" data-id="' + esc(c.id) + '">' +
          '<div class="chats__main"><div class="chats__title">' + esc(c.title || 'Без названия') + '</div>' +
          '<div class="chats__meta">' + dt.toLocaleDateString('ru-RU') + ' ' + dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) + ' · сообщений: ' + n + '</div></div>' +
          '<button class="icon-x" data-ch="chat-del" data-id="' + esc(c.id) + '" type="button" title="Удалить">×</button></div>';
      }).join('') : '<p class="muted">Чатов пока нет.</p>') +
      '<p class="muted">Чаты хранятся на этом устройстве (до 30 последних). Важное помощник записывает в память 🧠 — она общая для всех устройств.</p>';
    window.scrollTo(0, 0);
  }

  function drawChat() {
    var log = $('#chat-log'); if (!log) return;
    var mb = $('[data-ch="memory"]'); if (mb) mb.textContent = '🧠 ' + S.crm.memory.length;
    log.innerHTML = S.chat.view.length ? S.chat.view.map(function (m) {
      if (m.kind === 'act') return '<div class="msg msg--act">' + esc(m.text) + '</div>';
      return '<div class="msg msg--' + m.kind + '">' + (m.imgs ? '<div class="msg__imgs">' + m.imgs.map(function (t) { return '<img src="' + t + '" alt="">'; }).join('') + '</div>' : '') +
        esc(m.text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>') + '</div>';
    }).join('') : '<p class="muted">Дайте задание своими словами. Можно прикрепить скриншоты Kaspi и фото (📎). Помощник видит все товары, цены, ссылки Kaspi и задачи. Изменения появятся на сайте после «Опубликовать».</p>' +
      '<div class="chat-hints">' + ['Что нужно сделать по товарам?', 'Добавь товар по скриншотам', 'Обнови цены по скриншотам', 'Проверь описания и поправь, где плохо'].map(function (t) {
        return '<button type="button" class="chip" data-ch="hint">' + esc(t) + '</button>'; }).join('') + '</div>' +
      '<button class="bar__link" data-ch="old" type="button">Товар по скриншотам с ручной обрезкой фото →</button>';
    var pend = $('#chat-pending');
    pend.innerHTML = (S.chat.pending || []).map(function (f, k) { return '<div class="img-item img-item--sm"><img src="' + f.thumb + '" alt=""><button type="button" data-ch="unpend" data-k="' + k + '">×</button></div>'; }).join('');
    log.scrollTop = log.scrollHeight;
    window.scrollTo(0, document.body.scrollHeight);
  }

  function sendChat(textArg) {
    var ta = $('#chat-text'), text = (textArg || ta.value).trim(), pend = S.chat.pending || [];
    if (S.chat.busy || (!text && !pend.length)) return;
    ta.value = ''; ta.style.height = '';
    var parts = [], first = S.chat.images.length;
    pend.forEach(function (f, k) {
      S.chat.images.push(f);
      parts.push({ text: 'Изображение ' + (first + k) + ':' }); parts.push({ inline_data: { mime_type: 'image/jpeg', data: f.b64 } });
    });
    parts.push({ text: text || 'Разбери изображения.' });
    S.chat.view.push({ kind: 'me', text: text || '(изображения)', imgs: pend.length ? pend.map(function (f) { return f.thumb; }) : null });
    S.chat.pending = [];
    S.chat.history.push({ role: 'user', parts: parts });
    S.chat.busy = true; S.chat.view.push({ kind: 'act', text: 'Думаю…', tmp: true }); drawChat();
    agentLoop(0).catch(function (e) {
      S.chat.view.push({ kind: 'bot', text: '⚠ ' + e.message });
    }).then(function () {
      S.chat.busy = false;
      S.chat.view = S.chat.view.filter(function (m) { return !m.tmp; });
      storeChat();
      updateSavebar(); drawChat();
    });
  }

  function agentLoop(step) {
    if (step > 12) return Promise.reject(new Error('Слишком много шагов, задание остановлено. Разбейте его на части.'));
    return geminiChat().then(function (content) {
      S.chat.history.push(content);
      var calls = (content.parts || []).filter(function (p) { return p.functionCall; });
      var text = (content.parts || []).filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join('').trim();
      if (!calls.length) { S.chat.view.push({ kind: 'bot', text: text || 'Готово.' }); return; }
      if (text) S.chat.view.push({ kind: 'bot', text: text });
      var responses = calls.map(function (c) {
        var fc = c.functionCall, res;
        try {
          if (!agentRun[fc.name]) throw new Error('нет такого инструмента');
          res = agentRun[fc.name](fc.args || {});
          if (res && res.log) S.chat.view.push({ kind: 'act', text: '✓ ' + res.log });
        } catch (e) {
          res = { error: e.message };
          S.chat.view.push({ kind: 'act', text: '✗ ' + fc.name + ': ' + e.message });
        }
        return { functionResponse: { name: fc.name, response: res }, _id: c._id };
      });
      S.chat.history.push({ role: 'user', parts: responses });
      updateSavebar(); drawChat();
      return agentLoop(step + 1);
    });
  }

  function geminiChat() {
    return aiTurn({
      system: agentSystem(), history: S.chat.history, tools: AGENT_TOOLS, timeout: 60000,
      onStatus: function (t) { var m = S.chat.view.filter(function (x) { return x.tmp; })[0]; if (m) { m.text = t; drawChat(); } }
    });
  }

  /* ---------------- посетители сайта (счётчик на Cloudflare) ---------------- */

  var STATS_BASE = /zakazy\.bulaevo\.workers\.dev$/.test(location.hostname) ? '/api/' : 'https://zakazy.bulaevo.workers.dev/api/';
  function statsFetch(path, method) {
    return fetch(STATS_BASE + path, { method: method || 'GET', headers: { Authorization: 'Bearer ' + S.token }, cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) throw new Error((d.error && d.error.message) || ('ошибка ' + r.status)); return d; }); });
  }
  // этот браузер и IP — владелец, их не считаем
  function markOwner() {
    try { localStorage.setItem('zk_own', '1'); } catch (e) { /* приватный режим */ }
    if (S.ownMarked || !S.token) return;
    S.ownMarked = true;
    statsFetch('own', 'POST').catch(function () { S.ownMarked = false; });
  }

  function showStats() {
    $('#list-view').hidden = true;
    var box = $('#stats-view'); box.hidden = false;
    box.innerHTML = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-st="back" type="button">‹ Назад</button><h1>Посетители</h1></div><p class="muted">Загружаю…</p>';
    window.scrollTo(0, 0);
    statsFetch('stats').then(function (d) { drawStats(d); }).catch(function (e) {
      box.innerHTML = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-st="back" type="button">‹ Назад</button><h1>Посетители</h1></div>' +
        '<div class="card"><p>Не удалось загрузить: ' + esc(e.message) + '</p><button class="btn btn--block" data-st="reload" type="button">Ещё раз</button></div>';
    });
  }
  function drawStats(d) {
    var byDay = {}; (d.days || []).forEach(function (x) { byDay[x.day] = x; });
    var z = { u: 0, v: 0, o: 0 }, t = byDay[d.today] || z, y = byDay[d.yesterday] || z;
    function tile(name, x) {
      x = x || z;
      return '<div class="st-tile"><span>' + name + '</span><b>' + (x.u || 0) + '</b><small>' + plural(x.u || 0, 'человек', 'человека', 'человек') +
        '<br>просмотров ' + (x.v || 0) + ' · «Заказать» ' + (x.o || 0) + '</small></div>';
    }
    var max = Math.max.apply(null, [1].concat((d.days || []).map(function (x) { return x.u; })));
    var bars = '', base = new Date(d.today + 'T12:00:00Z');
    for (var i = 0; i < 14; i++) {
      var k = new Date(base - i * 86400000).toISOString().slice(0, 10), x = byDay[k] || z;
      bars += '<div class="st-bar"><span>' + k.slice(8) + '.' + k.slice(5, 7) + '</span><i style="width:' + Math.round((x.u || 0) / max * 100) + '%"></i><b>' + (x.u || 0) + '</b></div>';
    }
    function title(id) { var p = S.products.filter(function (q) { return q.id === id; })[0]; return p ? p.title : id; }
    function list(name, rows, fmt) {
      if (!rows || !rows.length) return '';
      return '<div class="card"><b>' + name + '</b>' + rows.map(function (r) {
        return '<div class="st-row"><span>' + esc(fmt ? fmt(r.k) : r.k) + '</span><b>' + r.n + '</b></div>';
      }).join('') + '</div>';
    }
    var recent = (d.recent || []).map(function (r) {
      var dt = new Date(r.ts);
      return '<div class="st-row st-row--sm"><span>' + dt.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) + ' ' + dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) +
        ' · ' + esc(r.city || '?') + ' · ' + esc(r.dev || '') + ' · гость ' + esc(r.who) + '</span><span>' + (r.ev === 'order' ? '💬 Заказать' : '👀') + (r.prod ? ' ' + esc(title(r.prod)) : '') + '</span></div>';
    }).join('');
    $('#stats-view').innerHTML = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-st="back" type="button">‹ Назад</button><h1>Посетители</h1>' +
      '<button class="btn btn--ghost btn--small" data-st="reload" type="button">↻</button></div>' +
      '<div class="st-tiles">' + tile('Сегодня', t) + tile('Вчера', y) + tile('7 дней', d.d7) + tile('30 дней', d.d30) + '</div>' +
      '<div class="card"><b>Люди по дням</b>' + bars + '</div>' +
      list('Смотрели товары (людей)', d.prods, title) +
      list('Нажали «Заказать»', d.orders, title) +
      list('Откуда пришли', d.refs) + list('Города', d.cities) + list('Устройства', d.devs) +
      (recent ? '<div class="card"><b>Последние заходы</b>' + recent + '</div>' : '') +
      '<p class="muted">Человек = уникальный IP за день (сам IP не хранится). Ваши заходы не считаются' + (d.ownToday ? ' (сегодня отсеяно ' + d.ownToday + ')' : '') +
      '. Если открываете сайт в другом браузере или в Telegram — откройте там один раз ссылку <b>' + esc(location.origin + location.pathname.replace(/admin(\.html)?$/, '')) + '?me=1</b>, и он тоже перестанет считаться.</p>';
  }
  function plural(n, a, b, c) { var m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; }

  /* ---------------- картинки с ценами для WhatsApp ---------------- */

  var promoFont = null;
  function loadPromoFont() {
    if (promoFont) return promoFont;
    var fb = 'system-ui, -apple-system, Roboto, Arial, sans-serif';
    var ranges = { latin: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+20B8, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD',
      cyrillic: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116' };
    promoFont = (window.FontFace && document.fonts ? Promise.all(['latin', 'cyrillic'].map(function (n) {
      return new FontFace('InterPromo', 'url(fonts/inter-' + n + '-wght-normal.woff2)', { weight: '100 900', unicodeRange: ranges[n] }).load().then(function (f) { document.fonts.add(f); });
    })).then(function () { return 'InterPromo, ' + fb; }) : Promise.reject()).catch(function () { return fb; });
    return promoFont;
  }
  function loadImg(src) {
    return new Promise(function (ok) { var i = new Image(); i.onload = function () { ok(i); }; i.onerror = function () { ok(null); }; i.src = src; });
  }
  function promoPrice(n) { return String(Math.round(Number(n) || 0)) + ' ТГ'; }
  // текст с разрядкой букв (letterSpacing есть не во всех браузерах — рисуем по буквам)
  function spacedW(x, text, sp) { var ch = String(text).split(''); return ch.reduce(function (a, c) { return a + x.measureText(c).width; }, 0) + sp * (ch.length - 1); }
  function spaced(x, text, px, y, sp, right) {
    var chars = String(text).split(''), w = spacedW(x, text, sp);
    var cx = right ? px - w : px;
    chars.forEach(function (ch) { x.fillText(ch, cx, y); cx += x.measureText(ch).width + sp; });
    return w;
  }
  function spacedLines(x, text, maxW, sp, maxLines) {
    var words = String(text).split(/\s+/), lines = [], cur = '';
    var width = function (t) { return spacedW(x, t, sp); };
    words.forEach(function (w) { var t = cur ? cur + ' ' + w : w; if (width(t) > maxW && cur) { lines.push(cur); cur = w; } else cur = t; });
    if (cur) lines.push(cur);
    return lines.slice(0, maxLines);
  }
  function promoCanvas(p) {
    return Promise.all([loadPromoFont(), loadImg(imgSrc((p.images || [])[0] || 'og-cover.jpg'))]).then(function (r) {
      var F = r[0], img = r[1], W = 1080, m = 150, rowH = 92, sp = 7;
      var c = document.createElement('canvas'), x = c.getContext('2d');
      var vs = (p.variants || []).filter(function (v) { return v.price > 0; });
      x.font = '700 40px ' + F;
      var tl = spacedLines(x, String(p.title).toUpperCase(), W - m * 2 + 60, 5, 2);
      var titleH = 40 + tl.length * 54 + 14;
      var H = W + titleH + vs.length * rowH + 50;
      c.width = W; c.height = H;
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, W, H);
      if (img) {
        var k = Math.max(W / img.naturalWidth, W / img.naturalHeight);
        x.save(); x.beginPath(); x.rect(0, 0, W, W); x.clip();
        x.drawImage(img, (W - img.naturalWidth * k) / 2, (W - img.naturalHeight * k) / 2, img.naturalWidth * k, img.naturalHeight * k);
        x.restore();
      }
      x.fillStyle = '#1a1a1a'; x.textBaseline = 'middle';
      var y = W + 40 + 27;
      x.font = '700 40px ' + F;
      tl.forEach(function (t) { spaced(x, t, (W - spacedW(x, t, 5)) / 2, y, 5); y += 54; });
      y += 14 - 27;
      x.font = '700 46px ' + F;
      vs.forEach(function (v, i) {
        var cy = y + i * rowH + rowH / 2;
        if (i > 0 || tl.length) { x.fillStyle = '#e2e2e2'; x.fillRect(m, y + i * rowH, W - m * 2, 2); x.fillStyle = '#1a1a1a'; }
        spaced(x, String(v.label).toUpperCase(), m, cy, sp);
        spaced(x, promoPrice(v.price), W - m, cy, sp, true);
      });
      return c;
    });
  }
  function promoText(list) {
    return list.map(function (p) {
      var vs = (p.variants || []).filter(function (v) { return v.price > 0; });
      return p.title + '\n' + vs.map(function (v) { return v.label + ' — ' + promoPrice(v.price).toLowerCase(); }).join('\n');
    }).join('\n\n');
  }

  function showPromo(list) {
    var box = $('#promo'), allIds = list ? list.map(function (p) { return p.id; }) : null;
    var prods = list || S.products;
    S.promo = { prods: prods, files: [] };
    box.innerHTML = '<div class="crop__box promo__box"><div class="promo__head"><b>Картинки для WhatsApp</b><button class="icon-x" data-pr="close" type="button">×</button></div>' +
      (list ? '' : '<p class="muted">Отметьте товары. По умолчанию — всё, что есть в наличии.</p><div class="promo__pick">' + prods.map(function (p) {
        return '<label class="promo__item"><input type="checkbox" value="' + esc(p.id) + '"' + (p.inStock === false ? '' : ' checked') + '> ' + esc(p.title) + '</label>';
      }).join('') + '</div><button class="btn btn--primary btn--block" data-pr="make" type="button">Сделать картинки</button>') +
      '<div id="promo-out"></div></div>';
    box.hidden = false;
    if (list) makePromo(allIds);
  }
  function makePromo(ids) {
    var out = $('#promo-out'), prods = S.promo.prods.filter(function (p) { return ids.indexOf(p.id) !== -1; });
    if (!prods.length) return toast('Отметьте хотя бы один товар');
    out.innerHTML = '<p class="muted">Рисую…</p>';
    var files = [];
    prods.reduce(function (ch, p) {
      return ch.then(function () { return promoCanvas(p); }).then(function (c) {
        return new Promise(function (ok) { c.toBlob(function (b) { files.push({ p: p, blob: b, url: URL.createObjectURL(b), name: slug(p.id + '-' + p.title) + '.jpg' }); ok(); }, 'image/jpeg', 0.9); });
      });
    }, Promise.resolve()).then(function () {
      S.promo.files = files; S.promo.sel = prods;
      var canShare = !!(navigator.canShare && window.File && navigator.canShare({ files: [new File([files[0].blob], files[0].name, { type: 'image/jpeg' })] }));
      out.innerHTML = '<div class="promo__acts">' +
          (canShare ? '<button class="btn btn--primary" data-pr="share-all" type="button">Отправить ' + (files.length > 1 ? 'все (' + files.length + ')' : '') + ' в WhatsApp</button>' : '') +
          '<button class="btn' + (canShare ? ' btn--ghost' : ' btn--primary') + '" data-pr="dl-all" type="button">Скачать' + (files.length > 1 ? ' все' : '') + '</button>' +
          '<button class="btn btn--ghost" data-pr="text" type="button">Копировать текст</button></div>' +
        files.map(function (f, k) {
          return '<div class="promo__card"><img src="' + f.url + '" alt="">' +
            '<div class="promo__acts">' + (canShare ? '<button class="btn btn--small" data-pr="share" data-k="' + k + '" type="button">Отправить</button>' : '') +
            '<a class="btn btn--small btn--ghost" href="' + f.url + '" download="' + esc(f.name) + '">Скачать</a></div></div>';
        }).join('') +
        '<p class="muted">«Отправить» откроет выбор приложения — выберите WhatsApp и группу. «Копировать текст» — названия и цены текстом.</p>';
    }).catch(function (e) { out.innerHTML = '<p>Не получилось: ' + esc(e.message) + '</p>'; });
  }
  function sharePromo(list) {
    var files = list.map(function (f) { return new File([f.blob], f.name, { type: 'image/jpeg' }); });
    navigator.share({ files: files }).catch(function (e) { if (e && e.name !== 'AbortError') toast('Не удалось отправить: ' + e.message, 5000); });
  }

  /* ---------------- экран «Обновить цены» ---------------- */

  function showPrices() {
    S.edit = null;
    $('#list-view').hidden = true; $('#edit-view').hidden = true; $('#tasks-view').hidden = true;
    var box = $('#prices-view'); box.hidden = false;
    var stale = S.products.filter(isStale).length;
    var html = '<div class="ed-head"><button class="btn btn--ghost btn--small" data-pa="back" type="button">‹ Назад</button><h1>Обновить цены</h1></div>' +
      '<p class="muted">' + (stale ? 'Давно не проверяли: <b>' + stale + '</b>. Они вверху. ' : 'Все цены свежие. ') +
      'Откройте товар на Kaspi, впишите цену Kaspi — цена клиенту посчитается сама (наценка ' + markup() + '%). ' +
      'Если цена не изменилась, нажмите «Цена та же». В конце — «Опубликовать» внизу.</p>';
    var order = S.products.map(function (p, i) { return i; }).sort(function (a, b) {
      var sa = isStale(S.products[a]) ? 0 : 1, sb = isStale(S.products[b]) ? 0 : 1;
      return sa - sb || ageDays(S.products[b]) - ageDays(S.products[a]) || a - b;
    });
    order.forEach(function (i) { html += priceCard(i); });
    box.innerHTML = html;
    window.scrollTo(0, 0);
  }

  function priceCard(i) {
    var p = S.products[i], link = S.data.links[p.id];
    return '<div class="pc' + (isStale(p) ? ' pc--stale' : '') + '" data-i="' + i + '">' +
      '<div class="pc__head"><img src="' + esc(imgSrc((p.images || [])[0] || 'favicon.svg')) + '" alt="">' +
        '<div class="pc__title"><b>' + esc(p.title) + '</b><span class="pc__age">' + (p.inStock === false ? 'нет в наличии · ' : '') + 'цена проверена ' + ageText(p) + '</span></div></div>' +
      '<div class="pc__actions">' +
        (link ? '<a class="btn btn--ghost btn--small" href="' + esc(link) + '" target="_blank" rel="noopener">Открыть на Kaspi ↗</a>'
              : '<button type="button" class="btn btn--ghost btn--small" data-pa="link">+ Ссылка Kaspi</button>') +
        '<button type="button" class="btn btn--ghost btn--small" data-pa="same">✓ Цена та же</button>' +
      '</div>' +
      '<div class="pc__row pc__hdr"><span></span><span>Цена Kaspi</span><span>Клиенту</span></div>' +
      p.variants.map(function (v, k) {
        var c = S.data.costs[v.code], b = baseCost(v.code);
        var cur = c && c !== b && c.d === today() && (!b || c.p !== b.p || c.d !== b.d) ? c.p : '';
        return '<div class="pc__row" data-k="' + k + '"><span class="pc__label">' + esc(p.variants.length > 1 ? v.label : 'Цена') + '</span>' +
          '<input data-pv="cost" type="number" inputmode="numeric" placeholder="' + (b ? 'было ' + b.p : 'Kaspi ₸') + '" value="' + cur + '">' +
          '<input data-pv="price" type="number" inputmode="numeric" value="' + v.price + '"></div>' +
          '<div class="was" data-was="' + k + '">' + wasHtml(v.code, cur, v.price) + '</div>';
      }).join('') +
    '</div>';
  }

  function touchPrice(p) {
    p.priceDate = today();
    S.config.pricesUpdatedAt = today();
    updateSavebar();
  }

  function refreshCardAge(card, p) {
    card.className = 'pc' + (isStale(p) ? ' pc--stale' : '') + ' pc--done';
    $('.pc__age', card).textContent = (p.inStock === false ? 'нет в наличии · ' : '') + 'цена проверена ' + ageText(p);
  }

  /* ---------------- редактор ---------------- */

  function nextId(section) {
    var cfg = sectionCfg(section);
    var prefix = cfg && cfg.prefix ? cfg.prefix : 'XX';
    var max = 0;
    S.products.forEach(function (p) {
      var m = new RegExp('^' + prefix + '-(\\d+)$').exec(p.id);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    return prefix + '-' + ('00' + (max + 1)).slice(-3);
  }

  function codeFor(id, label, n, idx) {
    if (n < 2) return id;
    var digits = String(label || '').replace(',', '.').match(/\d+(\.\d+)?/);
    return id + '-' + (digits ? digits[0].replace('.', '') : String(idx + 1));
  }
  function fixCodes(p) {
    var seen = {};
    p.variants.forEach(function (v, i) {
      var c = codeFor(p.id, v.label, p.variants.length, i);
      while (seen[c]) c += 'x';
      seen[c] = true; v.code = c;
    });
  }

  function markup() { var m = parseFloat(localStorage.getItem('adm_markup')); return isNaN(m) ? 30 : m; }
  function withMarkup(cost) { return Math.ceil(cost * (1 + markup() / 100) / 100) * 100; }

  function backFromEditor() { var t = S.backTo; S.backTo = null; if (t === 'tasks') showTasks(); else showList(); }

  function openEditor(i) {
    S.editIndex = i;
    if (i >= 0) {
      S.edit = clone(S.products[i]);
    } else {
      var sec = sections()[0] || 'Новый год';
      S.edit = { id: nextId(sec), section: sec, title: '', description: '', images: [], inStock: true, priceDate: today(),
        variants: [{ code: '', label: '', price: 0 }], specs: {} };
    }
    if (!S.edit.specs) S.edit.specs = {};
    renderEditor();
  }

  function renderEditor() {
    var p = S.edit, isNew = S.editIndex < 0;
    var secOptions = sections().map(function (s) { return '<option' + (s === p.section ? ' selected' : '') + '>' + esc(s) + '</option>'; }).join('') +
      '<option value="__new">+ Новая категория…</option>';
    var specKeys = Object.keys(p.specs);

    var html =
      '<div class="ed-head"><button class="btn btn--ghost btn--small" data-a="back" type="button">‹ Назад</button>' +
      '<h1>' + (isNew ? 'Новый товар' : 'Редактирование') + '</h1></div>' +

      '<div class="card">' +
        '<label class="field"><span>Название *</span><input data-f="title" value="' + esc(p.title) + '" placeholder="Ёлка «Метелица» со снегом"></label>' +
        '<div class="grid2">' +
          '<label class="field"><span>Категория</span><select data-f="section">' + secOptions + '</select></label>' +
          '<label class="field"><span>Код товара</span><input data-f="id" value="' + esc(p.id) + '"></label>' +
        '</div>' +
        '<div id="new-section" class="grid2" hidden>' +
          '<label class="field"><span>Название категории</span><input id="ns-name" placeholder="Инструменты"></label>' +
          '<div class="grid2"><label class="field"><span>Префикс</span><input id="ns-prefix" placeholder="TL" maxlength="3"></label>' +
          '<label class="field"><span>Иконка</span><input id="ns-icon" placeholder="🛠️"></label></div>' +
        '</div>' +
        '<label class="field"><span>Описание</span><textarea data-f="description" placeholder="1–2 предложения">' + esc(p.description || '') + '</textarea></label>' +
        '<div class="grid2">' +
          '<label class="check"><input type="checkbox" data-f="inStock"' + (p.inStock !== false ? ' checked' : '') + '> В наличии</label>' +
          '<label class="field"><span>Метка (Хит, Выгодно; сейчас скрыты на сайте)</span><input data-f="badge" value="' + esc(p.badge || '') + '"></label>' +
        '</div>' +
      '</div>' +

      '<h2>Фото (до 5, первое — главное)</h2><div class="imgs">' +
        (p.images || []).map(function (src, k) {
          return '<div class="img-item"><img src="' + esc(imgSrc(src)) + '" alt="">' +
            (k ? '<button type="button" class="left" data-a="img-first" data-k="' + k + '" title="Сделать главным">★</button>' : '') +
            '<button type="button" class="edit" data-a="img-edit" data-k="' + k + '" title="Редактировать">✎</button>' +
            '<button type="button" data-a="img-del" data-k="' + k + '" title="Убрать">×</button></div>';
        }).join('') +
        ((p.images || []).length < 5 ? '<label class="img-add">+ Фото<br>с телефона<input type="file" accept="image/*" multiple data-a="img-add"></label>' : '') +
      '</div>' +
      '<p class="muted">Фото само уменьшится до 800 px. Можно также указать путь или ссылку: ' +
        '<input id="img-url" placeholder="images/elka.jpg или https://…" style="margin-top:6px"></p>' +

      '<h2>Варианты и цены</h2>' +
      '<label class="field"><span>Ссылка на товар в Kaspi (видна только в админке)</span>' +
        '<div class="link-row"><input id="kaspi-url" type="url" inputmode="url" placeholder="https://kaspi.kz/shop/p/…" value="' + esc(p._kaspi != null ? p._kaspi : (S.data.links[p.id] || '')) + '">' +
        '<a class="btn btn--ghost btn--small" id="kaspi-open" target="_blank" rel="noopener" href="' + esc(p._kaspi || S.data.links[p.id] || '#') + '">Открыть</a></div></label>' +
      '<div class="calc"><div class="grid3">' +
        '<label class="field" style="margin:0"><span>Наценка, %</span><input id="markup" type="number" inputmode="numeric" value="' + markup() + '"></label>' +
        '<span></span><span class="muted">Цена Kaspi + наценка, округление вверх до 100 ₸</span>' +
      '</div><p>Цена и ссылка Kaspi хранятся зашифрованными, покупатели их не видят.</p></div>' +
      '<details class="quick"' + (isNew ? ' open' : '') + '><summary>Быстро: размеры и цены Kaspi списком</summary>' +
        '<textarea id="quick-sizes" placeholder="120 см 3010\n180 см 6350\n210 см 8360"></textarea>' +
        '<p class="muted">Каждый размер с новой строки: сначала размер, в конце цена Kaspi. Цена клиенту посчитается сама.</p>' +
        '<button type="button" class="btn btn--small" data-a="quick-fill">Заполнить варианты</button></details>' +
      '<div class="head-labels" style="margin-top:10px"><span>Размер / вариант</span><span>Цена Kaspi</span><span>Цена клиенту *</span><span></span></div>' +
      p.variants.map(function (v, k) {
        return '<div class="variant-row" data-k="' + k + '">' +
          '<input data-v="label" value="' + esc(v.label) + '" placeholder="180 см">' +
          '<input data-v="cost" type="number" inputmode="numeric" placeholder="' + (baseCost(v.code) ? 'было ' + baseCost(v.code).p : 'Kaspi ₸') + '" value="' + (v._cost || '') + '">' +
          '<input data-v="price" type="number" inputmode="numeric" value="' + (v.price || '') + '" placeholder="Клиенту ₸">' +
          '<button type="button" class="icon-x" data-a="var-del" data-k="' + k + '"' + (p.variants.length < 2 ? ' disabled' : '') + '>×</button></div>' +
          (v.code ? '<div class="was" data-was="' + k + '">' + wasHtml(v.code, v._cost, v.price) + '</div>' : '');
      }).join('') +
      '<button type="button" class="btn btn--ghost btn--small" data-a="var-add">+ Вариант</button>' +
      '<p class="muted" id="codes"></p>' +
      '<label class="field"><span>Дата цены</span><input data-f="priceDate" type="date" value="' + esc(p.priceDate || today()) + '"></label>' +

      '<h2>Характеристики</h2>' +
      specKeys.map(function (k, n) {
        return '<div class="spec-row" data-n="' + n + '"><input data-s="k" value="' + esc(k) + '" placeholder="Высота"><input data-s="v" value="' + esc(p.specs[k]) + '" placeholder="180 см">' +
          '<button type="button" class="icon-x" data-a="spec-del" data-n="' + n + '">×</button></div>';
      }).join('') +
      '<button type="button" class="btn btn--ghost btn--small" data-a="spec-add">+ Характеристика</button>' +

      '<h2>Учёт</h2><div class="card acc">' +
        (isNew ? '<p class="muted">Дата добавления поставится сама.</p>'
          : '<p>Добавлен: <b>' + esc(shortDate(metaOf(p.id).added) || '—') + '</b> · ревизия: <b>' + esc(metaOf(p.id).rev ? shortDate(metaOf(p.id).rev) : 'не было') + '</b></p>' +
            '<div class="link-row"><input readonly value="' + esc(siteLink(p.id)) + '"><button type="button" class="btn btn--ghost btn--small" data-a="copy-link">Копировать</button></div>' +
            '<p class="muted">Ссылка на товар на сайте — для клиентов и статуса WhatsApp.</p>' +
            '<button type="button" class="btn btn--block btn--promo" data-a="promo">📣 Картинка с ценами для WhatsApp</button>') +
        '<label class="field"><span>Заметка для себя (видна только в админке)</span><textarea id="ed-note" placeholder="Продавец, сроки, договорённости…">' + esc(p._note != null ? p._note : (metaOf(p.id).note || '')) + '</textarea></label>' +
      '</div>' +
      '<div class="card">' +
        '<button type="button" class="btn btn--primary btn--block" data-a="apply">' + (isNew ? 'Добавить товар' : 'Готово') + '</button>' +
        (isNew ? '' : '<button type="button" class="btn btn--ghost btn--block" data-a="dup">Копия товара</button>' +
          '<button type="button" class="btn btn--danger btn--block" data-a="delete">Удалить товар</button>') +
        '<p class="error" id="ed-error" hidden></p>' +
        '<p class="muted">Изменения сначала копятся. Чтобы они появились на сайте, нажмите «Опубликовать» внизу.</p>' +
      '</div>';

    var box = $('#edit-view');
    box.innerHTML = html; box.hidden = false; $('#list-view').hidden = true; $('#tasks-view').hidden = true; $('#prices-view').hidden = true;
    showCodes();
  }

  // Считываем форму в черновик (без перерисовки, чтобы не сбивать ввод)
  function readForm() {
    var p = S.edit, box = $('#edit-view');
    $all('[data-f]', box).forEach(function (el) {
      var f = el.getAttribute('data-f');
      if (f === 'inStock') p.inStock = el.checked;
      else if (f === 'section') { if (el.value !== '__new') p.section = el.value; }
      else p[f] = el.value.trim();
    });
    if (!p.badge) delete p.badge;
    if (!p.description) delete p.description;
    $all('.variant-row', box).forEach(function (row) {
      var v = p.variants[Number(row.getAttribute('data-k'))];
      v.label = $('[data-v="label"]', row).value.trim();
      v.price = parseInt($('[data-v="price"]', row).value, 10) || 0;
      v._cost = parseInt($('[data-v="cost"]', row).value, 10) || 0;
    });
    var ku = $('#kaspi-url', box); if (ku) p._kaspi = ku.value.trim();
    var nt = $('#ed-note', box); if (nt) p._note = nt.value.trim();
    var specs = {};
    $all('.spec-row', box).forEach(function (row) {
      var k = $('[data-s="k"]', row).value.trim(), v = $('[data-s="v"]', row).value.trim();
      if (k) specs[k] = v;
    });
    p.specs = specs;
    fixCodes(p);
  }

  function showCodes() {
    readForm();
    var el = $('#codes');
    if (el) el.textContent = 'Коды для WhatsApp: ' + S.edit.variants.map(function (v) { return v.code; }).join(', ');
  }

  function validate(p) {
    if (!p.title) return 'Укажите название';
    if (!/^[A-Za-z0-9-]+$/.test(p.id)) return 'Код товара: только латиница, цифры и дефис (например NG-009)';
    for (var i = 0; i < S.products.length; i++) if (i !== S.editIndex && S.products[i].id === p.id) return 'Код ' + p.id + ' уже занят другим товаром';
    if (!p.variants.length) return 'Нужен хотя бы один вариант';
    for (var k = 0; k < p.variants.length; k++) {
      if (p.variants.length > 1 && !p.variants[k].label) return 'У каждого варианта нужен размер или название';
      if (!(p.variants[k].price > 0)) return 'Укажите цену клиенту для всех вариантов';
    }
    if (!p.images || !p.images.length) return 'Добавьте хотя бы одно фото';
    if (S.editIndex < 0 && !p._kaspi) return 'Вставьте ссылку на товар в Kaspi — чтобы товар не потерялся и цену было где проверить';
    return '';
  }

  function applyEdit() {
    readForm();
    var p = S.edit;
    // новая категория
    if ($('select[data-f="section"]').value === '__new') {
      var name = $('#ns-name').value.trim(), prefix = $('#ns-prefix').value.trim().toUpperCase(), icon = $('#ns-icon').value.trim() || '🛍️';
      if (!name || !/^[A-Z]{2,3}$/.test(prefix)) return edError('Новая категория: укажите название и префикс из 2–3 латинских букв');
      S.config.sections = S.config.sections || [];
      if (!sectionCfg(name)) S.config.sections.push({ name: name, prefix: prefix, icon: icon });
      p.section = name;
    }
    if (p.variants.length === 1 && !p.variants[0].label) p.variants[0].label = 'Шт';
    fixCodes(p);
    var err = validate(p);
    if (err) return edError(err);
    if (!p.specs || !Object.keys(p.specs).length) delete p.specs;
    var ordered = orderKeys(p);
    // приватные данные: ссылка Kaspi и цены Kaspi
    if (S.editIndex >= 0) forgetPrivate(S.products[S.editIndex], ordered);
    if (p._kaspi) S.data.links[p.id] = p._kaspi; else delete S.data.links[p.id];
    var m = S.data.meta[p.id] || (S.data.meta[p.id] = { added: today() });
    if (S.editIndex < 0) { m.added = today(); m.rev = today(); }
    if (p._note) m.note = p._note; else delete m.note;
    p.variants.forEach(function (v) {
      if (v._cost) setCost(v.code, v._cost);
    });
    if (S.editIndex >= 0) {
      var before = S.products[S.editIndex].images || [];
      before.forEach(function (src) { if ((ordered.images || []).indexOf(src) === -1) dropImage(src); });
      S.products[S.editIndex] = ordered;
    } else S.products.push(ordered);
    S.edit = null; // черновик закрыт: фото, которые в нём убрали, не загружаем
    updateSavebar();
    toast(S.editIndex >= 0 ? 'Изменено. Не забудьте «Опубликовать»' : 'Товар добавлен. Не забудьте «Опубликовать»');
    backFromEditor();
  }

  // убираем ссылку и цены Kaspi старого товара (или кодов, которых больше нет)
  function forgetPrivate(oldP, newP) {
    var keepCodes = newP ? newP.variants.map(function (v) { return v.code; }) : [];
    if (!newP || newP.id !== oldP.id) {
      delete S.data.links[oldP.id];
      if (newP && S.data.meta[oldP.id]) S.data.meta[newP.id] = S.data.meta[oldP.id];
      delete S.data.meta[oldP.id];
    }
    oldP.variants.forEach(function (v) { if (keepCodes.indexOf(v.code) === -1) delete S.data.costs[v.code]; });
  }

  function orderKeys(p) {
    var o = {};
    ['id', 'section', 'title', 'description', 'images', 'badge', 'inStock', 'priceDate', 'specs', 'variants'].forEach(function (k) { if (p[k] !== undefined) o[k] = p[k]; });
    o.variants = p.variants.map(function (v) { return { code: v.code, label: v.label, price: v.price }; });
    delete o._kaspi;
    return o;
  }

  function edError(msg) { var e = $('#ed-error'); e.textContent = msg; e.hidden = false; e.scrollIntoView({ block: 'center' }); }

  function usedElsewhere(path) {
    return S.products.some(function (q, i) { return i !== S.editIndex && (q.images || []).indexOf(path) !== -1; });
  }
  // Файл фото удаляем из репозитория, только если им больше не пользуется ни один товар
  function dropImage(path) {
    if (S.files[path]) { delete S.files[path]; return; }
    if (/^images\//.test(path) && !usedElsewhere(path)) S.remove[path] = true;
  }

  /* ---------------- фото ---------------- */

  // «120 см 3010» → {label:'120 см', cost:3010}; пробелы в цене («6 350») допустимы
  function parseSizes(text) {
    return String(text || '').split(/\n/).map(function (line) {
      line = line.replace(/[₸тТ]+\.?\s*$/, '').trim();
      var m = /^(.*?)[\s:;=—–-]+(\d{1,3}(?:[\s ]\d{3})+|\d+)$/.exec(line);
      if (!m) return null;
      var label = m[1].replace(/[\s:;=—–-]+$/, '').trim(), cost = parseInt(m[2].replace(/[\s ]/g, ''), 10);
      if (/^\d+$/.test(label)) label += ' см';
      return label && cost > 0 ? { label: label, cost: cost } : null;
    }).filter(Boolean);
  }

  // Обрезка фото в квадрат: двигаете пальцем, ползунок — масштаб. Поля заливаются цветом фона фото.
  function cropFile(file) {
    return new Promise(function (resolve) {
      var fr = new FileReader();
      fr.onerror = function () { toast('Не удалось прочитать файл', 4000); resolve(null); };
      fr.onload = function () {
        var img = new Image();
        img.onerror = function () { toast('Этот формат фото не поддерживается, сохраните как JPG', 4000); resolve(null); };
        img.onload = function () { openCropper(img, resolve, file._box); };
        img.src = fr.result;
      };
      fr.readAsDataURL(file);
    });
  }

  // поворот на 90° по часовой
  function rotated(img) {
    var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height, c = document.createElement('canvas');
    c.width = h; c.height = w;
    var x = c.getContext('2d'); x.translate(h, 0); x.rotate(Math.PI / 2); x.drawImage(img, 0, 0);
    return c;
  }

  function openCropper(img, done, init, fx) {
    var box = $('#crop'), cv = $('#crop-canvas'), zoom = $('#crop-zoom'), ctx = cv.getContext('2d');
    var W = img.naturalWidth || img.width, H = img.naturalHeight || img.height, N = 600;
    fx = fx || { b: 100, c: 100, white: false };
    var br = $('#crop-bright'), co = $('#crop-contrast'), wh = $('#crop-white');
    br.value = fx.b; co.value = fx.c; wh.checked = fx.white;
    cv.width = N; cv.height = N;
    var contain = N / Math.max(W, H), cover = N / Math.min(W, H);
    // масштаб и центр кадра в координатах фото
    var st = { s: contain, cx: W / 2, cy: H / 2 };
    var zmax = cover * 3 / contain;
    var probe = document.createElement('canvas'); probe.width = W; probe.height = H;
    var pctx = probe.getContext('2d'); pctx.drawImage(img, 0, 0);
    function px(x, y) {
      x = Math.max(0, Math.min(W - 1, Math.round(x))); y = Math.max(0, Math.min(H - 1, Math.round(y)));
      try { var d = pctx.getImageData(x, y, 1, 1).data; return 'rgb(' + d[0] + ',' + d[1] + ',' + d[2] + ')'; } catch (e) { return '#fff'; }
    }
    function bg() {
      // цвет у края видимой части фото, ближе к середине кадра
      var half = N / 2 / st.s;
      if (st.cx - half < 0) return px(0, st.cy);
      if (st.cy - half < 0) return px(st.cx, 0);
      if (st.cx + half > W) return px(W - 1, st.cy);
      return px(st.cx, H - 1);
    }
    function draw(c, size) {
      var k = size / N, x = c.getContext('2d');
      x.filter = 'none';
      x.fillStyle = fx.white ? '#fff' : bg(); x.fillRect(0, 0, size, size);
      if (fx.b !== 100 || fx.c !== 100) x.filter = 'brightness(' + fx.b + '%) contrast(' + fx.c + '%)';
      x.drawImage(img, (N / 2 - st.cx * st.s) * k, (N / 2 - st.cy * st.s) * k, W * st.s * k, H * st.s * k);
    }
    function clampC() {
      var half = N / 2 / st.s;
      st.cx = W / 2 <= half ? W / 2 : Math.max(half, Math.min(W - half, st.cx));
      st.cy = H / 2 <= half ? H / 2 : Math.max(half, Math.min(H - half, st.cy));
    }
    function render() { clampC(); draw(cv, N); }
    zoom.min = 0; zoom.max = 100; zoom.value = 0;
    // подсказка помощника: рамка вокруг товара (доли 0–1)
    if (init) {
      var bw = (init.x2 - init.x1) * W, bh = (init.y2 - init.y1) * H;
      st.cx = (init.x1 + init.x2) / 2 * W; st.cy = (init.y1 + init.y2) / 2 * H;
      st.s = Math.max(contain, Math.min(contain * zmax, N / (Math.max(bw, bh) * 1.06)));
      zoom.value = Math.round(Math.log(st.s / contain) / Math.log(zmax) * 100);
    }
    zoom.oninput = function () { var t = zoom.value / 100; st.s = contain * Math.pow(zmax, t); render(); };
    var drag = null;
    cv.onpointerdown = function (e) { drag = { x: e.clientX, y: e.clientY, cx: st.cx, cy: st.cy }; cv.setPointerCapture(e.pointerId); };
    cv.onpointermove = function (e) {
      if (!drag) return;
      var r = N / cv.getBoundingClientRect().width;
      st.cx = drag.cx - (e.clientX - drag.x) * r / st.s; st.cy = drag.cy - (e.clientY - drag.y) * r / st.s; render();
    };
    cv.onpointerup = cv.onpointercancel = function () { drag = null; };
    function off() { zoom.oninput = cv.onpointerdown = cv.onpointermove = br.oninput = co.oninput = wh.onchange = null; $('#crop-ok').onclick = $('#crop-skip').onclick = $('#crop-fit').onclick = $('#crop-rot').onclick = $('#crop-reset').onclick = null; }
    function close(url) { box.hidden = true; off(); done(url); }
    br.oninput = function () { fx.b = Number(br.value); render(); };
    co.oninput = function () { fx.c = Number(co.value); render(); };
    wh.onchange = function () { fx.white = wh.checked; render(); };
    $('#crop-reset').onclick = function () { fx.b = 100; fx.c = 100; br.value = co.value = 100; render(); };
    $('#crop-rot').onclick = function () { off(); openCropper(rotated(img), done, null, fx); };
    $('#crop-fit').onclick = function () { st.s = contain; zoom.value = 0; st.cx = W / 2; st.cy = H / 2; render(); };
    $('#crop-skip').onclick = function () { close(null); };
    $('#crop-ok').onclick = function () {
      var out = document.createElement('canvas'), size = 800; out.width = size; out.height = size; draw(out, size);
      var q = 0.85, url;
      try { url = out.toDataURL('image/jpeg', q); } catch (e) { toast('Это фото с другого сайта — его нельзя изменить. Скачайте и добавьте с телефона', 6000); return close(null); }
      while (url.length * 0.75 > 140 * 1024 && q > 0.5) { q -= 0.07; url = out.toDataURL('image/jpeg', q); }
      close(url);
    };
    box.hidden = false; render();
  }

  // открыть уже добавленное фото в редакторе и заменить его
  function editImage(k) {
    readForm();
    var p = S.edit, old = p.images[k], img = new Image();
    img.onerror = function () { toast('Фото ещё не загрузилось на сайт — попробуйте через пару минут', 5000); };
    img.onload = function () {
      openCropper(img, function (url) {
        if (!url) return;
        var path = 'images/' + slug(p.id + '-' + p.title) + '-' + Date.now().toString(36) + '.jpg';
        S.files[path] = { b64: url.split(',')[1], dataUrl: url };
        p.images[k] = path;
        if (S.files[old]) delete S.files[old];
        toast('Фото изменено');
        renderEditor();
      }, null);
    };
    img.src = imgSrc(old);
  }

  function slug(s) {
    var map = { а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'c',ч:'ch',ш:'sh',щ:'sch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya' };
    return String(s).toLowerCase().split('').map(function (ch) { return map[ch] !== undefined ? map[ch] : ch; }).join('')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'foto';
  }

  function addFiles(list, cb) {
    readForm();
    var p = S.edit;
    var files = Array.prototype.slice.call(list, 0, 5 - (p.images || []).length);
    var urls = [];
    files.reduce(function (chain, f) {
      return chain.then(function () { return cropFile(f); }).then(function (u) { if (u) urls.push(u); });
    }, Promise.resolve()).then(function () {
      if (!urls.length) { if (cb) cb(); return; }
      urls.forEach(function (url, k) {
        var path = 'images/' + slug(p.id + '-' + p.title) + '-' + Date.now().toString(36) + k + '.jpg';
        S.files[path] = { b64: url.split(',')[1], dataUrl: url };
        p.images = (p.images || []).concat(path);
      });
      toast(urls.length > 1 ? 'Фото добавлены' : 'Фото добавлено');
      renderEditor();
      if (cb) cb();
    }).catch(function (e) { toast(e.message, 4000); });
  }

  /* ---------------- публикация ---------------- */

  function dirty() {
    return toJSON(S.products) !== S.origProducts || toJSON(S.config) !== S.origConfig || JSON.stringify(S.data) !== S.origData ||
      Object.keys(S.files).length > 0 || Object.keys(S.remove).length > 0;
  }
  function updateSavebar() {
    // фото, которое снова используется, не удаляем
    Object.keys(S.remove).forEach(function (path) {
      if (S.products.some(function (q) { return (q.images || []).indexOf(path) !== -1; })) delete S.remove[path];
    });
    // фото, которые в итоге никто не использует, не загружаем
    Object.keys(S.files).forEach(function (path) {
      var used = S.products.some(function (q) { return (q.images || []).indexOf(path) !== -1; }) ||
        (S.edit && (S.edit.images || []).indexOf(path) !== -1);
      if (!used) delete S.files[path];
    });
    $('#savebar').hidden = !dirty();
    document.body.classList.toggle('has-savebar', !$('#savebar').hidden);
  }

  function publish() {
    var btn = $('#save-btn'); btn.disabled = true; btn.textContent = 'Публикую…';
    var base, baseTree;
    var ref = '/repos/' + S.repo + '/git';
    // проверяем, что файлы на GitHub не меняли с момента загрузки
    var dataText = null;
    Promise.all([getFile('products.json'), getFile('config.json'), getFileOpt(DATA_FILE)]).then(function (r) {
      if (r[0] !== S.origProducts || r[1] !== S.origConfig || r[2] !== S.origDataRaw) {
        throw new Error('Товары изменились на GitHub (кто-то сохранил раньше). Нажмите «Отменить», чтобы загрузить свежую версию, и повторите правки.');
      }
      return JSON.stringify(S.data) !== S.origData ? encryptData(S.data).then(function (t) { dataText = t; }) : null;
    }).then(function () {
      return gh('GET', ref + '/ref/heads/' + encodeURIComponent(S.branch));
    }).then(function (r) {
      base = r.object.sha;
      return gh('GET', ref + '/commits/' + base);
    }).then(function (c) {
      baseTree = c.tree.sha;
      var blobs = [];
      if (toJSON(S.products) !== S.origProducts) blobs.push({ path: 'products.json', content: b64encodeUtf8(toJSON(S.products)) });
      if (toJSON(S.config) !== S.origConfig) blobs.push({ path: 'config.json', content: b64encodeUtf8(toJSON(S.config)) });
      if (dataText) blobs.push({ path: DATA_FILE, content: b64encodeUtf8(dataText) });
      Object.keys(S.files).forEach(function (path) { blobs.push({ path: path, content: S.files[path].b64 }); });
      return Promise.all(blobs.map(function (b) {
        return gh('POST', ref + '/blobs', { content: b.content, encoding: 'base64' }).then(function (r) {
          return { path: b.path, mode: '100644', type: 'blob', sha: r.sha };
        });
      }));
    }).then(function (tree) {
      Object.keys(S.remove).forEach(function (path) { tree.push({ path: path, mode: '100644', type: 'blob', sha: null }); });
      return gh('POST', ref + '/trees', { base_tree: baseTree, tree: tree });
    }).then(function (t) {
      return gh('POST', ref + '/commits', { message: 'Админка: обновление каталога (' + S.products.length + ' товаров)', tree: t.sha, parents: [base] });
    }).then(function (c) {
      return gh('PATCH', ref + '/refs/heads/' + encodeURIComponent(S.branch), { sha: c.sha });
    }).then(function () {
      S.origProducts = toJSON(S.products); S.origConfig = toJSON(S.config);
      if (dataText) { S.origDataRaw = dataText; S.origData = JSON.stringify(S.data); S.dataLost = false; }
      snapshotBase();
      // новые фото теперь лежат в репозитории, но Pages ещё их не отдаёт — оставим превью
      Object.keys(S.files).forEach(function (p) { previewCache[p] = S.files[p].dataUrl; });
      S.files = {}; S.remove = {};
      updateSavebar();
      toast('Опубликовано! Сайт обновится через 1–2 минуты', 5000);
      // из чата, заказов и задач не выкидываем — остаёмся на том же экране
      if (!$('#list-view').hidden || !$('#edit-view').hidden) showList();
      else if (!$('#tasks-view').hidden) showTasks();
    }).catch(function (e) {
      toast(e.message, 7000);
    }).then(function () { btn.disabled = false; btn.textContent = 'Опубликовать'; });
  }

  function discard() {
    if (!confirm('Отменить все неопубликованные изменения?')) return;
    load().then(showList).catch(function (e) { toast(e.message, 5000); });
  }

  /* ---------------- события ---------------- */

  function bind() {
    $('#login-btn').addEventListener('click', login);
    $('#login-pass').addEventListener('keydown', function (e) { if (e.key === 'Enter') login(); });
    $('#setup-btn').addEventListener('click', setup);
    $('#to-setup').addEventListener('click', function () { showLogin('', true); });
    $('#to-login').addEventListener('click', function () { showLogin(''); });
    $('#logout').addEventListener('click', function () {
      if (dirty() && !confirm('Есть неопубликованные изменения. Всё равно выйти?')) return;
      ['adm_token', 'adm_dkey'].forEach(function (k) { localStorage.removeItem(k); sessionStorage.removeItem(k); });
      S.token = ''; S.dataKey = null; $('#savebar').hidden = true; showLogin();
    });
    $('#filter').addEventListener('input', showList);
    $('#add-btn').addEventListener('click', function () { S.backTo = null; openEditor(-1); });
    $('#list').addEventListener('click', function (e) {
      var row = e.target.closest('.row'); if (row) { S.backTo = null; openEditor(Number(row.getAttribute('data-i'))); }
    });
    // Быстрый калькулятор: только цена Kaspi
    function quickCalc() {
      var c = parseFloat($('#q-cost').value), out = $('#q-out');
      if (!(c > 0)) { out.innerHTML = 'Впишите цену с Kaspi — покажу цену для клиента'; return; }
      var pr = withMarkup(c);
      out.innerHTML = 'Клиенту: <b>' + money(pr) + '</b><span>ваша наценка ' + money(pr - c) + '</span>';
    }
    function chinaCalcAdm() {
      var cfg = svcCfg(), out = $('#q-cn-out'), v = parseFloat($('#q-cn').value);
      if (!(v > 0)) { out.innerHTML = 'Цена товара на площадке — посчитаю итог с услугой'; return; }
      var t = svcTotal(v);
      out.innerHTML = (v < (Number(cfg.minOrder) || 0) ? '⚠ меньше минимального заказа ' + money(cfg.minOrder) + '<br>' : '') +
        'Клиенту: <b>' + money(t) + '</b><span>ваша услуга ' + money(t - v) + '</span>';
    }
    if ($('#q-cn')) { $('#q-cn').addEventListener('input', chinaCalcAdm); chinaCalcAdm(); }
    $('#q-markup').value = markup();
    $('#q-cost').addEventListener('input', quickCalc);
    $('#q-markup').addEventListener('input', function () {
      if (this.value !== '' && !isNaN(parseFloat(this.value))) localStorage.setItem('adm_markup', this.value);
      quickCalc();
    });
    $('#prices-date').addEventListener('change', function () { S.config.pricesUpdatedAt = this.value; updateSavebar(); });
    $('#save-btn').addEventListener('click', publish);
    $('#discard-btn').addEventListener('click', discard);
    window.addEventListener('beforeunload', function (e) { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });

    $('#prices-btn').addEventListener('click', showPrices);
    $('#tasks-btn').addEventListener('click', showTasks);
    $('#ai-btn').addEventListener('click', showChat);
    $('#orders-btn').addEventListener('click', function () { showOrders(); });
    $('#stats-btn').addEventListener('click', showStats);
    $('#promo-btn').addEventListener('click', function () { showPromo(); });
    $('#promo').addEventListener('click', function (e) {
      var el = e.target.closest('[data-pr]'); if (!el) return;
      var a = el.getAttribute('data-pr'), P = S.promo;
      if (a === 'close') { $('#promo').hidden = true; (P.files || []).forEach(function (f) { URL.revokeObjectURL(f.url); }); return; }
      if (a === 'make') return makePromo(Array.prototype.slice.call(document.querySelectorAll('#promo .promo__pick input:checked')).map(function (i) { return i.value; }));
      if (a === 'share') return sharePromo([P.files[Number(el.getAttribute('data-k'))]]);
      if (a === 'share-all') return sharePromo(P.files);
      if (a === 'text') return copyText(promoText(P.sel), 'Подпись');
      if (a === 'dl-all') P.files.forEach(function (f, k) { setTimeout(function () { var l = document.createElement('a'); l.href = f.url; l.download = f.name; document.body.appendChild(l); l.click(); l.remove(); }, k * 400); });
    });
    $('#stats-view').addEventListener('click', function (e) {
      var el = e.target.closest('[data-st]'); if (!el) return;
      var a = el.getAttribute('data-st');
      if (a === 'back') return showList();
      if (a === 'reload') return showStats();
    });
    var ov = $('#orders-view');
    ov.addEventListener('click', function (e) {
      var el = e.target.closest('[data-or]'); if (!el) return;
      var a = el.getAttribute('data-or');
      if (a === 'back') return showList();
      if (a === 'filter') return showOrders(el.getAttribute('data-f'));
      if (a === 'new') return orderForm(null);
      if (a === 'cancel-form') return showOrders();
      var card = el.closest('.ord');
      if (card) {
        var o = findOrder(card.getAttribute('data-no'));
        if (a === 'edit') return orderForm(clone(o));
        if (a === 'next') {
          var i = ORDER_STATUS.map(function (s) { return s[0]; }).indexOf(o.status);
          setOrderStatus(o, ORDER_STATUS[i + 1][0]); saveCrm(); toast('№' + o.no + ': ' + statusName(o.status)); return showOrders();
        }
      }
      if (a === 'item-add' || a === 'item-del') {
        var f = readOrderForm(); f.no = S.ordEdit.o.no; f.log = S.ordEdit.o.log; f.created = S.ordEdit.o.created;
        if (a === 'item-add') f.items.push({ code: '', title: '', qty: 1, price: 0 });
        else { var k = Number(el.closest('.of-item').getAttribute('data-k')); f.items.splice(k, 1); }
        var isNew = S.ordEdit.isNew; orderForm(f); S.ordEdit.isNew = isNew; return;
      }
      if (a === 'save') {
        var d = readOrderForm();
        if (!d.client) return toast('Укажите клиента');
        if (!d.items.length) return toast('Добавьте хотя бы одну позицию');
        if (S.ordEdit.isNew) { var n = addOrder(d); toast('Заказ №' + n.no + ' записан'); }
        else {
          var o2 = findOrder(S.ordEdit.o.no);
          o2.client = d.client; o2.phone = d.phone; o2.note = d.note; o2.items = d.items.map(makeItem);
          setOrderStatus(o2, d.status); o2.updated = today(); saveCrm(); toast('Сохранено');
        }
        return showOrders();
      }
      if (a === 'delete') {
        if (!confirm('Удалить заказ №' + S.ordEdit.o.no + '?')) return;
        var o3 = findOrder(S.ordEdit.o.no); S.crm.orders.splice(S.crm.orders.indexOf(o3), 1); saveCrm(); return showOrders();
      }
    });
    ov.addEventListener('change', function (e) {
      // выбрали товар из каталога — подставим цену
      if (e.target.getAttribute('data-it') !== 'code') return;
      var it = makeItem({ code: e.target.value }), card = e.target.closest('.of-item');
      if (e.target.value) { $('[data-it="price"]', card).value = it.price || ''; $('[data-it="cost"]', card).value = it.cost || ''; }
    });
    var cv = $('#chat-view');
    cv.addEventListener('click', function (e) {
      var el = e.target.closest('[data-ch]'); if (!el) return;
      var a = el.getAttribute('data-ch');
      if (a === 'back') return showList();
      if (a === 'old') return showAi();
      if (a === 'new') { if (S.chat && S.chat.busy) return toast('Дождитесь ответа'); S.chat = newChat(); return showChat(); }
      if (a === 'chats') return showChats();
      if (a === 'chat-del') {
        e.stopPropagation();
        if (!confirm('Удалить этот чат?')) return;
        var dd = chatsAll(), did = el.getAttribute('data-id');
        dd.list = dd.list.filter(function (c) { return c.id !== did; }); if (dd.cur === did) dd.cur = null; chatsPut(dd);
        if (S.chat && S.chat.id === did) S.chat = newChat();
        return showChats();
      }
      if (a === 'open') { if (S.chat && S.chat.busy) return toast('Дождитесь ответа'); S.chat = loadChat(el.getAttribute('data-id')); setCurChat(S.chat.id); return showChat(); }
      if (a === 'memory') return showMemory();
      if (a === 'settings') return showAi();
      if (a === 'back-chat') return showChat();
      if (a === 'mem-del') { S.crm.memory.splice(Number(el.getAttribute('data-k')), 1); saveCrm(); return showMemory(); }
      if (a === 'mem-add') { var t = $('#mem-new').value.trim(); if (t) { S.crm.memory.push({ d: today(), t: t }); saveCrm(); } return showMemory(); }
      if (a === 'send') return sendChat();
      if (a === 'hint') { $('#chat-text').value = el.textContent; $('#chat-text').focus(); return; }
      if (a === 'unpend') { S.chat.pending.splice(Number(el.getAttribute('data-k')), 1); drawChat(); }
    });
    cv.addEventListener('keydown', function (e) { if (e.target.id === 'chat-text' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendChat(); } });
    cv.addEventListener('input', function (e) { if (e.target.id === 'chat-text') { e.target.style.height = 'auto'; e.target.style.height = Math.min(160, e.target.scrollHeight) + 'px'; } });
    cv.addEventListener('change', function (e) {
      if (e.target.id !== 'chat-files' || !e.target.files.length) return;
      var files = Array.prototype.slice.call(e.target.files, 0, 8);
      Promise.all(files.map(loadForAi)).then(function (r) {
        return Promise.all(r.map(function (f) { return new Promise(function (ok) { var im = new Image(); im.onload = function () { f.img = im; ok(f); }; im.src = 'data:image/jpeg;base64,' + f.b64; }); }));
      }).then(function (r) { S.chat.pending = (S.chat.pending || []).concat(r); drawChat(); e.target.value = ''; })
        .catch(function (err) { toast(err.message, 4000); });
    });
    var av = $('#ai-view');
    av.addEventListener('click', function (e) {
      var el = e.target.closest('[data-ai]'); if (!el) return;
      var a = el.getAttribute('data-ai');
      if (a === 'back') return hasAi() ? showChat() : showList();
      if (a === 'to-chat') return showChat();
      if (a === 'run') return runAi();
      var prov = el.getAttribute('data-p');
      if (a === 'prov-del') {
        var c0 = myAiCfg();
        if (prov === 'gemini') { delete c0.key; delete c0.model; } else delete c0[prov];
        if (c0.primary === prov) delete c0.primary;
        if (S.data.ai) { delete S.data.ai; updateSavebar(); }
        saveCrm(); toast('Ключ ' + PROVIDERS[prov].name + ' убран'); return showAi();
      }
      if (a === 'prov-save') {
        var k = $('#key-' + prov).value.replace(/\s+/g, '');
        if (k.length < 20) return toast('Ключ слишком короткий — скопируйте его целиком', 4000);
        // вставили ключ не в то поле — сами понимаем, чей он
        var g = guessProvider(k);
        if (g && g !== prov) { toast('Это ключ ' + PROVIDERS[g].name + ' — сохраняю туда', 4000); prov = g; }
        el.disabled = true; el.textContent = 'Проверяю…';
        checkProvider(prov, k).then(function (model) {
          var c = myAiCfg();
          if (prov === 'gemini') { c.key = k; c.model = model; } else c[prov] = { key: k, model: model };
          if (!c.primary || !provKey(c.primary)) c.primary = prov;
          saveCrm();
          toast(PROVIDERS[prov].name + ': ключ работает, модель ' + model, 5000);
          showAi();
        }).catch(function (err) {
          toast(err.message, 8000); el.disabled = false; el.textContent = 'Проверить';
        });
        return;
      }
      if (a === 'ai-del') { S.aiFiles.splice(Number(el.getAttribute('data-k')), 1); drawAiThumbs(); }
    });
    av.addEventListener('change', function (e) {
      if (e.target.name === 'ai-primary') { myAiCfg().primary = e.target.value; saveCrm(); return toast('Основной: ' + PROVIDERS[e.target.value].name); }
      if (e.target.id !== 'ai-files' || !e.target.files.length) return;
      var files = Array.prototype.slice.call(e.target.files, 0, 8 - S.aiFiles.length);
      Promise.all(files.map(loadForAi)).then(function (r) { S.aiFiles = S.aiFiles.concat(r); drawAiThumbs(); e.target.value = ''; })
        .catch(function (err) { toast(err.message, 4000); });
    });
    function drawAiThumbs() {
      $('#ai-thumbs').innerHTML = S.aiFiles.map(function (f, k) {
        return '<div class="img-item"><img src="' + f.thumb + '" alt=""><button type="button" data-ai="ai-del" data-k="' + k + '">×</button></div>';
      }).join('');
    }
    $('#tasks-view').addEventListener('click', function (e) {
      var el = e.target.closest('[data-ta]'); if (!el) return;
      var a = el.getAttribute('data-ta');
      if (a === 'back') return showList();
      if (a === 'csv') return exportCsv();
      if (a === 'prices') return showPrices();
      var i = Number(el.closest('.row').getAttribute('data-i')), p = S.products[i];
      if (a === 'open') { S.backTo = 'tasks'; return openEditor(i); }
      if (a === 'rev') {
        (S.data.meta[p.id] || (S.data.meta[p.id] = {})).rev = today();
        updateSavebar(); toast('Отмечено: карточка проверена'); showTasks();
      }
    });
    var pv = $('#prices-view');
    pv.addEventListener('click', function (e) {
      var el = e.target.closest('[data-pa]'); if (!el) return;
      var a = el.getAttribute('data-pa');
      if (a === 'back') return showList();
      var card = el.closest('.pc'), p = S.products[Number(card.getAttribute('data-i'))];
      if (a === 'same') {
        p.variants.forEach(function (v) { var b = baseCost(v.code); if (b) setCost(v.code, b.p); });
        touchPrice(p); refreshCardAge(card, p); toast('Отмечено: цена актуальна');
      }
      if (a === 'link') {
        var url = prompt('Вставьте ссылку на этот товар в Kaspi', 'https://kaspi.kz/shop/p/');
        if (url && /^https?:\/\/\S+$/.test(url.trim()) && url.trim() !== 'https://kaspi.kz/shop/p/') {
          S.data.links[p.id] = url.trim(); updateSavebar();
          card.outerHTML = priceCard(Number(card.getAttribute('data-i')));
        }
      }
    });
    pv.addEventListener('input', function (e) {
      var el = e.target, kind = el.getAttribute('data-pv'); if (!kind) return;
      var card = el.closest('.pc'), row = el.closest('.pc__row');
      var p = S.products[Number(card.getAttribute('data-i'))], v = p.variants[Number(row.getAttribute('data-k'))];
      if (kind === 'cost') {
        var cost = parseInt(el.value, 10);
        if (cost > 0) {
          setCost(v.code, cost);
          v.price = withMarkup(cost);
          $('[data-pv="price"]', row).value = v.price;
        } else return;
      } else {
        var pr = parseInt(el.value, 10); if (!(pr > 0)) return;
        v.price = pr;
      }
      var k2 = row.getAttribute('data-k');
      $('[data-was="' + k2 + '"]', card).innerHTML = wasHtml(v.code, parseInt($('[data-pv="cost"]', row).value, 10) || 0, v.price);
      touchPrice(p); refreshCardAge(card, p);
    });

    var ed = $('#edit-view');
    ed.addEventListener('click', function (e) {
      var el = e.target.closest('[data-a]'); if (!el) return;
      var a = el.getAttribute('data-a');
      if (a === 'img-add') return;
      readForm();
      var p = S.edit, k = Number(el.getAttribute('data-k')), n = Number(el.getAttribute('data-n'));
      if (a === 'back') {
        // фото, добавленные в отменённом черновике, не нужны
        var orig = S.editIndex >= 0 ? S.products[S.editIndex].images || [] : [];
        (p.images || []).forEach(function (src) { if (orig.indexOf(src) === -1 && S.files[src]) delete S.files[src]; });
        S.edit = null; updateSavebar(); backFromEditor();
      }
      else if (a === 'img-del') { p.images.splice(k, 1); renderEditor(); } // сам файл удалится при «Готово»
      else if (a === 'img-edit') editImage(k);
      else if (a === 'img-first') { p.images.unshift(p.images.splice(k, 1)[0]); renderEditor(); }
      else if (a === 'var-add') { p.variants.push({ code: '', label: '', price: 0 }); renderEditor(); }
      else if (a === 'var-del') { p.variants.splice(k, 1); renderEditor(); }
      else if (a === 'spec-add') { p.specs[''] = ''; renderEditor(); }
      else if (a === 'spec-del') { var key = Object.keys(p.specs)[n]; delete p.specs[key]; renderEditor(); }
      else if (a === 'quick-fill') {
        var rows = parseSizes($('#quick-sizes').value);
        if (!rows.length) return toast('Не понял список. Пример: 180 см 6350', 4000);
        p.variants = rows.map(function (r) { return { code: '', label: r.label, price: withMarkup(r.cost), _cost: r.cost }; });
        fixCodes(p); renderEditor(); toast('Варианты заполнены: ' + rows.length);
      }
      else if (a === 'copy-link') copyText(siteLink(p.id));
      else if (a === 'promo') { readForm(); showPromo([p]); }
      else if (a === 'apply') applyEdit();
      else if (a === 'dup') {
        var copy = clone(p); copy.id = nextId(p.section); copy.title = p.title + ' (копия)';
        S.editIndex = -1; S.edit = copy; fixCodes(copy); renderEditor(); toast('Это копия. Измените и нажмите «Добавить товар»');
      }
      else if (a === 'delete') {
        if (!confirm('Удалить «' + p.title + '»?')) return;
        var removed = S.products.splice(S.editIndex, 1)[0];
        forgetPrivate(removed, null);
        S.editIndex = -1;
        (removed.images || []).forEach(dropImage);
        updateSavebar(); toast('Товар удалён. Не забудьте «Опубликовать»'); backFromEditor();
      }
    });
    ed.addEventListener('change', function (e) {
      var el = e.target;
      if (el.getAttribute('data-a') === 'img-add' && el.files.length) return addFiles(el.files);
      if (el.getAttribute('data-f') === 'section') {
        $('#new-section').hidden = el.value !== '__new';
        if (el.value !== '__new' && S.editIndex < 0) { S.edit.section = el.value; $('[data-f="id"]').value = nextId(el.value); }
        if (el.value === '__new') $('#ns-name').focus();
      }
      if (el.id === 'img-url' && el.value.trim()) {
        readForm(); S.edit.images = (S.edit.images || []).concat(el.value.trim()); renderEditor();
      }
      if (el.id === 'ns-prefix' && S.editIndex < 0) {
        var pre = el.value.trim().toUpperCase(); if (/^[A-Z]{2,3}$/.test(pre)) $('[data-f="id"]').value = pre + '-001';
      }
    });
    ed.addEventListener('input', function (e) {
      var el = e.target;
      if (el.id === 'markup') { localStorage.setItem('adm_markup', el.value); $all('[data-v="cost"]').forEach(recalc); return; }
      if (el.getAttribute('data-v') === 'cost') recalc(el);
      if (el.getAttribute('data-v') === 'price') updateWas(el.parentNode);
      if (el.id === 'kaspi-url') $('#kaspi-open').setAttribute('href', el.value.trim() || '#');
      if (el.getAttribute('data-v') === 'label' || el.getAttribute('data-f') === 'id') showCodes();
    });
    function recalc(costEl) {
      var row = costEl.parentNode, cost = parseFloat(costEl.value);
      if (cost > 0) row.querySelector('[data-v="price"]').value = withMarkup(cost);
      updateWas(row);
    }
    function updateWas(row) {
      var k = row.getAttribute('data-k'), was = $('[data-was="' + k + '"]', $('#edit-view'));
      var v = S.edit && S.edit.variants[Number(k)];
      if (!was || !v || !v.code) return;
      was.innerHTML = wasHtml(v.code, parseInt(row.querySelector('[data-v="cost"]').value, 10) || 0, parseInt(row.querySelector('[data-v="price"]').value, 10) || 0);
    }
  }

  /* ---------------- старт ---------------- */

  bind();
  S.token = localStorage.getItem('adm_token') || sessionStorage.getItem('adm_token') || '';
  S.dataKey = localStorage.getItem('adm_dkey') || sessionStorage.getItem('adm_dkey') || null;
  if (S.token && !S.dataKey) {
    // вход был сделан до обновления админки: просим войти заново один раз
    ['adm_token', 'adm_dkey'].forEach(function (k) { localStorage.removeItem(k); sessionStorage.removeItem(k); });
    S.token = '';
    showLogin('Админка обновилась: войдите ещё раз по логину и паролю');
  } else if (S.token) {
    S.repo = localStorage.getItem('adm_repo') || 'Teamcargo-bulaevo-kz/site';
    S.branch = localStorage.getItem('adm_branch') || 'main';
    $('#repo').value = S.repo; $('#branch').value = S.branch;
    load().then(function () { $('#logout').hidden = false; showList(); }).catch(function (e) {
      ['adm_token', 'adm_dkey'].forEach(function (k) { localStorage.removeItem(k); sessionStorage.removeItem(k); });
      showLogin(e.status === 401 ? 'Сессия устарела, войдите заново' : e.message);
    });
  } else showLogin();
})();
