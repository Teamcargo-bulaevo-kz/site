/*
 * Каталог: карточки товаров и кнопка «Заказать» в WhatsApp.
 * Без фреймворков и сборки. Код на ES5 (var, function), чтобы работал
 * на старых Android и во встроенном браузере WhatsApp.
 * Данные: config.json и products.json рядом с этим файлом.
 */
(function () {
  'use strict';

  var config = {};
  var products = [];
  var selected = {}; // id товара -> индекс выбранного варианта
  var NBSP = ' ';

  function $(sel, root) { return (root || document).querySelector(sel); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 18500 -> «18 500 ₸»
  function groupNum(n, sep) { return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, sep); }
  function priceHtml(n) { return groupNum(n, NBSP) + NBSP + '₸'; }
  function priceText(n) { return groupNum(n, ' ') + ' ₸'; }

  var MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля',
    'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  function parseDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? { y: m[1], m: m[2], d: m[3] } : null;
  }
  function dateLong(iso) { var p = parseDate(iso); return p ? parseInt(p.d, 10) + ' ' + MONTHS[parseInt(p.m, 10) - 1] : (iso || ''); }
  function dateShort(iso) { var p = parseDate(iso); return p ? p.d + '.' + p.m + '.' + p.y : (iso || ''); }

  function cleanNumber(raw) {
    var d = String(raw || '').replace(/\D/g, '');
    if (d.length === 11 && d.charAt(0) === '8') d = '7' + d.slice(1);
    return d;
  }
  function numberOk(d) { return /^7\d{10}$/.test(d); }

  function loadJSON(url, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url + '?v=' + Date.now(), true); // всегда свежие цены
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if ((xhr.status >= 200 && xhr.status < 300) || (xhr.status === 0 && xhr.responseText)) {
        try { cb(null, JSON.parse(xhr.responseText)); } catch (e) { cb(new Error('Ошибка в файле ' + url)); }
      } else { cb(new Error('Не удалось загрузить ' + url)); }
    };
    xhr.send();
  }

  function variantOf(p) { return p.variants[selected[p.id] || 0] || p.variants[0]; }

  /* ---------- сообщение в WhatsApp ---------- */

  function orderLink(p, v) {
    var name = p.title + (p.variants.length > 1 ? ', ' + v.label : '');
    var text = (p.inStock === false ? 'Здравствуйте! Подскажите, есть ли в наличии:' : 'Здравствуйте! Хочу заказать:') + '\n' +
      'Товар: ' + name + '\n' +
      'Код: ' + v.code + '\n' +
      'Цена: ' + priceText(v.price) + ' (на ' + dateShort(p.priceDate || config.pricesUpdatedAt) + ')';
    return 'https://wa.me/' + cleanNumber(config.whatsappNumber) + '?text=' + encodeURIComponent(text);
  }

  /* ---------- карточки ---------- */

  function cardHtml(p) {
    var v = variantOf(p);
    var sel = selected[p.id] || 0;
    var img = (p.images && p.images[0]) || 'favicon.svg';
    var variants = p.variants.length < 2 ? '' :
      '<div class="variants" role="group" aria-label="Размер">' + p.variants.map(function (x, i) {
        return '<button type="button" class="variant" data-id="' + esc(p.id) + '" data-i="' + i + '" aria-pressed="' + (i === sel) + '">' + esc(x.label) + '</button>';
      }).join('') + '</div>';
    var out = p.inStock === false;
    return '<article class="card" data-id="' + esc(p.id) + '">' +
      '<div class="card__photo">' +
        (p.badge ? '<span class="badge">' + esc(p.badge) + '</span>' : '') +
        '<img src="' + esc(img) + '" alt="' + esc(p.title) + '" width="800" height="800" loading="lazy" decoding="async">' +
      '</div>' +
      '<div class="card__body">' +
        '<h2 class="card__title">' + esc(p.title) + '</h2>' +
        variants +
        '<div class="card__bottom">' +
          '<div class="price">' + priceHtml(v.price) + '</div>' +
          '<a class="btn ' + (out ? 'btn--ghost' : 'btn--order') + '" href="' + esc(orderLink(p, v)) + '" target="_blank" rel="noopener">' +
            (out ? 'Узнать о наличии' : 'Заказать') + '</a>' +
        '</div>' +
      '</div>' +
    '</article>';
  }

  function render() {
    $('#grid').innerHTML = products.length ? products.map(cardHtml).join('') : '<p class="empty">Скоро здесь появятся товары.</p>';
  }

  function updateCard(p) {
    var card = $('.card[data-id="' + p.id + '"]');
    if (!card) return;
    var v = variantOf(p);
    $('.price', card).innerHTML = priceHtml(v.price);
    $('.btn', card).setAttribute('href', orderLink(p, v));
    var btns = card.querySelectorAll('.variant');
    for (var i = 0; i < btns.length; i++) btns[i].setAttribute('aria-pressed', String(i === (selected[p.id] || 0)));
  }

  function find(id) { for (var i = 0; i < products.length; i++) if (products[i].id === id) return products[i]; return null; }

  /* ---------- запуск ---------- */

  function showWarning() {
    var num = cleanNumber(config.whatsappNumber);
    var msg = '';
    if (!num) msg = 'Укажите номер WhatsApp в <code>config.json</code> (whatsappNumber, формат 77XXXXXXXXX)';
    else if (!numberOk(num)) msg = 'Номер WhatsApp в <code>config.json</code> указан неверно: нужно 11 цифр, начиная с 7';
    if (msg) { $('#config-warning').innerHTML = msg; $('#config-warning').hidden = false; }
  }

  function start() {
    loadJSON('config.json', function (err, cfg) {
      if (err) { $('#grid').innerHTML = '<p class="empty">Каталог не загрузился. Обновите страницу.</p>'; return; }
      config = cfg || {};
      showWarning();
      $('.js-days').textContent = config.deliveryDays || '4–5';
      $('#prices-date').textContent = dateLong(config.pricesUpdatedAt);

      loadJSON('products.json', function (err2, list) {
        if (err2) { $('#grid').innerHTML = '<p class="empty">Каталог не загрузился. Обновите страницу.</p>'; return; }
        products = (list || []).filter(function (p) { return p && p.id && p.title && p.variants && p.variants.length; });
        render();
      });
    });

    document.addEventListener('click', function (e) {
      var el = e.target;
      while (el && el.nodeType === 1 && !(el.classList && el.classList.contains('variant'))) el = el.parentNode;
      if (!el || el.nodeType !== 1) return;
      var p = find(el.getAttribute('data-id'));
      if (!p) return;
      selected[p.id] = Number(el.getAttribute('data-i'));
      updateCard(p);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
