/*
 * Каталог предзаказов. Без фреймворков, без сборки.
 * Код намеренно написан на ES5 (var, function), чтобы работать
 * на старых Android-телефонах и во встроенном браузере WhatsApp.
 * Данные: config.json и products.json рядом с этим файлом.
 */
(function () {
  'use strict';

  var state = {
    config: null,
    products: [],
    sections: [],          // [{name, count}]
    activeSection: null,
    query: '',
    selected: {},          // id товара -> индекс выбранного варианта
    modalId: null,
    modalPushed: false
  };

  var NBSP = ' ';

  /* ---------- утилиты ---------- */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 18500 -> "18 500" (разделитель задаётся: обычный пробел для сообщения, неразрывный для страницы)
  function groupNum(n, sep) {
    var s = String(Math.round(Number(n) || 0));
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  }
  function priceHtml(n) { return groupNum(n, NBSP) + NBSP + '₸'; }
  function priceText(n) { return groupNum(n, ' ') + ' ₸'; }

  var MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля',
    'августа', 'сентября', 'октября', 'ноября', 'декабря'];

  function parseDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? { y: m[1], m: m[2], d: m[3] } : null;
  }
  function dateLong(iso) {
    var p = parseDate(iso);
    return p ? (parseInt(p.d, 10) + ' ' + MONTHS[parseInt(p.m, 10) - 1] + ' ' + p.y) : (iso || '');
  }
  function dateShort(iso) {
    var p = parseDate(iso);
    return p ? (p.d + '.' + p.m + '.' + p.y) : (iso || '');
  }

  // Поиск без учёта регистра и разницы «е/ё»
  function norm(s) {
    return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  }

  function cleanNumber(raw) {
    var d = String(raw || '').replace(/\D/g, '');
    if (d.length === 11 && d.charAt(0) === '8') d = '7' + d.slice(1);
    return d;
  }
  function numberOk(d) { return /^7\d{10}$/.test(d); }
  function phonePretty(d) {
    if (!numberOk(d)) return d ? '+' + d : '';
    return '+7 ' + d.slice(1, 4) + ' ' + d.slice(4, 7) + ' ' + d.slice(7, 9) + ' ' + d.slice(9, 11);
  }

  function waLink(text) {
    var num = cleanNumber(state.config.whatsappNumber);
    return 'https://wa.me/' + num + (text ? '?text=' + encodeURIComponent(text) : '');
  }

  function loadJSON(url, cb) {
    var xhr = new XMLHttpRequest();
    // метка времени, чтобы телефон не показывал старые цены из кэша
    xhr.open('GET', url + '?v=' + Date.now(), true);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status >= 200 && xhr.status < 300 || (xhr.status === 0 && xhr.responseText)) {
        try { cb(null, JSON.parse(xhr.responseText)); }
        catch (e) { cb(new Error('Ошибка в файле ' + url + ': ' + e.message)); }
      } else {
        cb(new Error('Не удалось загрузить ' + url));
      }
    };
    xhr.send();
  }

  /* ---------- данные ---------- */

  function sectionOrder() {
    var cfg = state.config.sections || [];
    var order = [];
    var i;
    for (i = 0; i < cfg.length; i++) order.push(cfg[i].name);
    for (i = 0; i < state.products.length; i++) {
      var s = state.products[i].section;
      if (s && order.indexOf(s) === -1) order.push(s);
    }
    return order;
  }

  function buildSections() {
    var order = sectionOrder();
    var counts = {};
    state.products.forEach(function (p) { counts[p.section] = (counts[p.section] || 0) + 1; });
    // раздел без товаров не показываем
    state.sections = order.filter(function (name) { return counts[name] > 0; })
      .map(function (name) { return { name: name, count: counts[name] }; });
    state.activeSection = state.sections.length ? state.sections[0].name : null;
  }

  function validProduct(p) {
    return p && p.id && p.title && p.variants && p.variants.length;
  }

  function findProduct(id) {
    for (var i = 0; i < state.products.length; i++) if (state.products[i].id === id) return state.products[i];
    return null;
  }

  function currentVariant(p) {
    var idx = state.selected[p.id] || 0;
    return p.variants[idx] || p.variants[0];
  }

  function priceDateOf(p) { return p.priceDate || state.config.pricesUpdatedAt; }

  function isTree(p) { return /^[её]лка/i.test(norm(p.title)); }

  /* ---------- сообщение в WhatsApp (главная функция) ---------- */

  function orderMessage(p, v) {
    var name = p.title + (p.variants.length > 1 ? ', ' + v.label : '');
    var head = p.inStock === false
      ? 'Здравствуйте! Подскажите, есть ли в наличии:'
      : 'Здравствуйте! Хочу заказать:';
    return head + '\n' +
      'Товар: ' + name + '\n' +
      'Код: ' + v.code + '\n' +
      'Цена: ' + priceText(v.price) + ' (на ' + dateShort(priceDateOf(p)) + ')';
  }

  /* ---------- отрисовка ---------- */

  function cheapHint(p, v) {
    var limit = Number(state.config.freeDeliveryFrom) || 0;
    if (!limit || v.price >= limit) return '';
    var text = isTree(p)
      ? 'Добавьте гирлянду или шары: от ' + priceHtml(limit) + ' доставка бесплатная'
      : 'Добавьте к ёлке: так заказ выйдет с бесплатной доставкой';
    return '<p class="hint">' + text + '</p>';
  }

  function orderButton(p, v, extraClass) {
    var out = p.inStock === false;
    return '<a class="btn ' + (out ? 'btn--outline' : 'btn--wa') + ' ' + (extraClass || '') + ' js-order" ' +
      'href="' + esc(waLink(orderMessage(p, v))) + '" target="_blank" rel="noopener" data-id="' + esc(p.id) + '">' +
      (out ? 'Узнать о наличии' : 'Заказать') + '</a>';
  }

  function variantsHtml(p) {
    if (p.variants.length < 2) return '';
    var sel = state.selected[p.id] || 0;
    return '<div class="variants" role="group" aria-label="Размер">' +
      p.variants.map(function (v, i) {
        return '<button type="button" class="variant js-variant" data-id="' + esc(p.id) + '" data-i="' + i + '" aria-pressed="' + (i === sel) + '">' + esc(v.label) + '</button>';
      }).join('') + '</div>';
  }

  function badgesHtml(p) {
    var h = '';
    if (p.badge) h += '<span class="badge">' + esc(p.badge) + '</span>';
    if (p.inStock === false) h += '<span class="badge badge--out">Нет в наличии</span>';
    return h;
  }

  function cardHtml(p) {
    var v = currentVariant(p);
    var img = (p.images && p.images[0]) || 'favicon.svg';
    return '<article class="card" data-id="' + esc(p.id) + '">' +
      '<button type="button" class="card__photo js-open" data-id="' + esc(p.id) + '" aria-label="Подробнее: ' + esc(p.title) + '">' +
        badgesHtml(p) +
        '<img src="' + esc(img) + '" alt="' + esc(p.title) + '" width="800" height="800" loading="lazy" decoding="async">' +
      '</button>' +
      '<div class="card__body">' +
        '<h3 class="card__title"><button type="button" class="js-open" data-id="' + esc(p.id) + '">' + esc(p.title) + '</button></h3>' +
        variantsHtml(p) +
        '<div class="card__bottom">' +
          '<div><div class="price js-price">' + priceHtml(v.price) + '</div>' +
          '<div class="card__code">Код: <span class="js-code">' + esc(v.code) + '</span></div></div>' +
          '<div class="js-hint">' + cheapHint(p, v) + '</div>' +
          orderButton(p, v) +
        '</div>' +
      '</div>' +
    '</article>';
  }

  function visibleProducts() {
    var q = norm(state.query);
    if (q) {
      var words = q.split(' ');
      return state.products.filter(function (p) {
        var hay = norm(p.title + ' ' + p.id);
        for (var i = 0; i < words.length; i++) if (hay.indexOf(words[i]) === -1) return false;
        return true;
      });
    }
    return state.products.filter(function (p) { return p.section === state.activeSection; });
  }

  function renderSections() {
    var box = $('#sections');
    var searching = !!norm(state.query);
    box.innerHTML = state.sections.map(function (s) {
      var on = !searching && s.name === state.activeSection;
      return '<button type="button" class="chip js-section" role="tab" aria-selected="' + on + '" data-name="' + esc(s.name) + '">' +
        esc(s.name) + '<span class="chip__count">' + s.count + '</span></button>';
    }).join('');
    box.hidden = state.sections.length < 1;
  }

  function renderGrid() {
    var list = visibleProducts();
    var grid = $('#grid');
    var status = $('#status');
    if (!list.length) {
      grid.innerHTML = '<div class="empty"><p>' +
        (state.query ? 'По запросу «' + esc(state.query) + '» ничего не нашлось.' : 'Здесь пока нет товаров.') +
        '</p><p>Нужен товар, которого нет в каталоге? Напишите, подберём.</p>' +
        '<a class="btn btn--wa" href="' + esc(waLink('Здравствуйте! Ищу товар: ' + (state.query || ''))) + '" target="_blank" rel="noopener">Спросить в WhatsApp</a></div>';
    } else {
      grid.innerHTML = list.map(cardHtml).join('');
    }
    status.textContent = state.query ? ('Найдено: ' + list.length) : '';
  }

  function updateCard(p) {
    var v = currentVariant(p);
    $all('.card[data-id="' + p.id + '"], .modal__content[data-id="' + p.id + '"]').forEach(function (root) {
      var price = $('.js-price', root); if (price) price.innerHTML = priceHtml(v.price);
      var code = $('.js-code', root); if (code) code.textContent = v.code;
      var hint = $('.js-hint', root); if (hint) hint.innerHTML = cheapHint(p, v);
      var btn = $('.js-order', root); if (btn) btn.setAttribute('href', waLink(orderMessage(p, v)));
      $all('.js-variant', root).forEach(function (b) {
        b.setAttribute('aria-pressed', String(Number(b.getAttribute('data-i')) === (state.selected[p.id] || 0)));
      });
    });
  }

  /* ---------- подробное окно ---------- */

  function openModal(id, fromHash) {
    var p = findProduct(id);
    if (!p) return;
    var v = currentVariant(p);
    var c = state.config;
    var imgs = (p.images && p.images.length ? p.images : ['favicon.svg']).slice(0, 3);
    var gallery = '<div class="gallery"><div class="gallery__track" id="gallery-track">' +
      imgs.map(function (src, i) {
        return '<img src="' + esc(src) + '" alt="' + esc(p.title) + (imgs.length > 1 ? ', фото ' + (i + 1) : '') + '" width="800" height="800">';
      }).join('') + '</div>' +
      (imgs.length > 1 ? '<div class="gallery__dots" id="gallery-dots">' + imgs.map(function (_, i) { return '<span' + (i ? '' : ' class="on"') + '></span>'; }).join('') + '</div>' : '') +
      '</div>';

    $('#modal-body').innerHTML = gallery +
      '<div class="modal__content" data-id="' + esc(p.id) + '">' +
        (p.badge ? '<div><span class="badge" style="position:static">' + esc(p.badge) + '</span></div>' : '') +
        '<h2 class="modal__title" id="modal-title">' + esc(p.title) + '</h2>' +
        (p.description ? '<p class="modal__desc">' + esc(p.description) + '</p>' : '') +
        variantsHtml(p) +
        '<div><div class="modal__price js-price">' + priceHtml(v.price) + '</div>' +
        '<div class="card__code">Код: <span class="js-code">' + esc(v.code) + '</span> · цена на ' + esc(dateLong(priceDateOf(p))) + '</div></div>' +
        '<div class="js-hint">' + cheapHint(p, v) + '</div>' +
        (p.inStock === false ? '<p class="hint">Сейчас нет в наличии. Напишите, сообщу, когда появится.</p>' : '') +
        orderButton(p, v, 'btn--block') +
        '<ul class="modal__terms">' +
          '<li>🚚 Доставка в Булаево: ' + esc(c.deliveryDays || '4–5') + ' дней после оплаты</li>' +
          '<li>💳 Оплата переводом на Kaspi Gold по реквизитам из WhatsApp</li>' +
          '<li>↩️ Возврат 14 дней, если товар не использован</li>' +
          '<li>🧾 Бесплатная доставка до меня от ' + priceHtml(c.freeDeliveryFrom || 5000) + '</li>' +
        '</ul>' +
      '</div>';

    var track = $('#gallery-track');
    var dots = $('#gallery-dots');
    if (track && dots) {
      track.addEventListener('scroll', function () {
        var i = Math.round(track.scrollLeft / (track.clientWidth || 1));
        $all('span', dots).forEach(function (d, k) { d.className = k === i ? 'on' : ''; });
      });
    }

    var modal = $('#modal');
    modal.hidden = false;
    document.body.className += ' modal-open';
    state.modalId = id;
    // Кнопка «Назад» на Android закрывает окно, а не уходит со страницы
    if (!fromHash && window.history && history.pushState) {
      history.pushState({ modal: id }, '', '#' + id);
      state.modalPushed = true;
    }
    var close = $('.modal__close', modal);
    if (close) close.focus();
  }

  function hideModal() {
    $('#modal').hidden = true;
    document.body.className = document.body.className.replace(/\s*modal-open/g, '');
    var last = state.modalId;
    state.modalId = null;
    state.modalPushed = false;
    var btn = last && $('.card[data-id="' + last + '"] .js-open');
    if (btn) btn.focus();
  }

  function closeModal() {
    if (state.modalPushed) { history.back(); }          // popstate спрячет окно
    else {
      hideModal();
      if (location.hash && window.history && history.replaceState) history.replaceState(null, '', location.pathname + location.search);
    }
  }

  /* ---------- шапка, условия, предупреждения ---------- */

  function fillStatic() {
    var c = state.config;
    var num = cleanNumber(c.whatsappNumber);
    var seller = c.sellerName || 'Максим';
    function setAll(sel, html) { $all(sel).forEach(function (el) { el.innerHTML = html; }); }

    if (c.shopName) { $('#shop-name').textContent = c.shopName; $('#footer-shop').textContent = c.shopName; }
    if (c.tagline) $('#shop-tagline').textContent = c.tagline;
    setAll('.js-seller-name', esc(seller));
    if (c.village) setAll('.js-village', esc(c.village));
    setAll('.js-days', esc(c.deliveryDays || '4–5'));
    setAll('.js-free-from', priceHtml(c.freeDeliveryFrom || 5000));
    setAll('.js-recipient', esc(c.kaspiRecipient || c.sellerName || 'имя будет указано в WhatsApp'));
    setAll('.js-phone', esc(phonePretty(num) || 'номер не указан'));
    $('#prices-date').textContent = dateLong(c.pricesUpdatedAt);
    if (c.about) $('#about-text').textContent = c.about;
    if (c.sellerPhoto) $('#seller-photo').setAttribute('src', c.sellerPhoto);
    $('#seller-photo').setAttribute('alt', 'Фото продавца: ' + seller);

    $all('.js-wa-general').forEach(function (a) {
      a.setAttribute('href', waLink('Здравствуйте! Пишу с сайта каталога.'));
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener');
    });

    // Заметное предупреждение, чтобы случайно не опубликовать сайт без номера
    var problems = [];
    if (!num) problems.push('Укажите номер WhatsApp в <code>config.json</code> (поле whatsappNumber, формат 77XXXXXXXXX)');
    else if (!numberOk(num)) problems.push('Номер WhatsApp в <code>config.json</code> указан неверно: нужно 11 цифр, начиная с 7 (77XXXXXXXXX)');
    if (!c.sellerName) problems.push('Укажите имя продавца в <code>config.json</code> (поле sellerName)');
    var box = $('#config-warning');
    if (problems.length) { box.innerHTML = problems.join('<br>'); box.hidden = false; }
  }

  /* ---------- события ---------- */

  function bind() {
    var search = $('#search');
    var clear = $('#search-clear');
    var t = null;
    function onSearch() {
      state.query = search.value;
      clear.hidden = !search.value;
      renderSections();
      renderGrid();
    }
    search.addEventListener('input', function () { clearTimeout(t); t = setTimeout(onSearch, 80); });
    search.addEventListener('search', onSearch);
    search.addEventListener('keydown', function (e) { if (e.keyCode === 13) search.blur(); });
    clear.addEventListener('click', function () { search.value = ''; onSearch(); search.focus(); });

    document.addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== document && !(el.classList && (el.classList.contains('js-section') || el.classList.contains('js-variant') || el.classList.contains('js-open') || el.hasAttribute('data-close')))) {
        el = el.parentNode;
      }
      if (!el || el === document) return;

      if (el.classList.contains('js-section')) {
        state.activeSection = el.getAttribute('data-name');
        if (state.query) { state.query = ''; search.value = ''; clear.hidden = true; }
        renderSections();
        renderGrid();
      } else if (el.classList.contains('js-variant')) {
        var id = el.getAttribute('data-id');
        state.selected[id] = Number(el.getAttribute('data-i'));
        updateCard(findProduct(id));
      } else if (el.classList.contains('js-open')) {
        openModal(el.getAttribute('data-id'));
      } else if (el.hasAttribute('data-close')) {
        closeModal();
      }
    });

    document.addEventListener('keydown', function (e) {
      if ((e.key === 'Escape' || e.keyCode === 27) && state.modalId) closeModal();
    });

    window.addEventListener('popstate', function () {
      var id = (location.hash || '').slice(1);
      if (state.modalId && id !== state.modalId) hideModal();
      else if (!state.modalId && id && findProduct(id)) openModal(id, true);
    });
  }

  function showFatal(msg) {
    $('#grid').innerHTML = '<div class="empty"><p><b>Каталог не загрузился.</b></p><p>' + esc(msg) +
      '</p><p>Обновите страницу. Если не помогает, напишите нам в WhatsApp.</p></div>';
  }

  function start() {
    loadJSON('config.json', function (err, cfg) {
      if (err) { state.config = { whatsappNumber: '' }; return showFatal(err.message); }
      state.config = cfg || {};
      fillStatic();
      loadJSON('products.json', function (err2, list) {
        if (err2) return showFatal(err2.message);
        state.products = (list || []).filter(validProduct);
        buildSections();
        bind();
        renderSections();
        renderGrid();
        // ссылка вида сайт/#NG-005 сразу открывает товар
        var id = (location.hash || '').slice(1);
        if (id && findProduct(id)) {
          var p = findProduct(id);
          state.activeSection = p.section;
          renderSections(); renderGrid();
          openModal(id, true);
        }
      });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
