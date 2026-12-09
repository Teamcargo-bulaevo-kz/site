/*
 * Каталог-маркетплейс: главная, каталог, категория, поиск, товар, избранное, корзина.
 * Заказ оформляется сообщением в WhatsApp. Без фреймворков и сборки.
 * Код на ES5 (var, function), чтобы работал на старых Android и в браузере WhatsApp.
 * Данные: config.json и products.json. Избранное и корзина хранятся в браузере (localStorage).
 */
(function () {
  'use strict';

  var config = {};
  var products = [];
  var sectionsList = [];         // [{name, prefix, icon, count}]
  var selected = {};             // id товара -> индекс варианта
  var fav = load('fav', []);     // [id]
  var cart = load('cart', []);   // [{code, qty}]
  var sortMode = 'popular';
  var lastKey = '';
  var scrollPos = {};
  var stack = [];               // история переходов внутри сайта (для кнопки «назад»)
  var currentHash = '';
  var NBSP = ' ';

  /* ================= утилиты ================= */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function load(key, def) {
    try { var v = JSON.parse(localStorage.getItem('zb_' + key)); return v || def; } catch (e) { return def; }
  }
  function save(key, val) { try { localStorage.setItem('zb_' + key, JSON.stringify(val)); } catch (e) { /* приватный режим */ } }

  function groupNum(n, sep) { return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, sep); }
  function priceHtml(n) { return groupNum(n, NBSP) + NBSP + '₸'; }
  function priceText(n) { return groupNum(n, ' ') + ' ₸'; }

  var MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  function parseDate(iso) { var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? { y: m[1], m: m[2], d: m[3] } : null; }
  function dateLong(iso) { var p = parseDate(iso); return p ? parseInt(p.d, 10) + ' ' + MONTHS[parseInt(p.m, 10) - 1] + ' ' + p.y : (iso || ''); }
  function dateShort(iso) { var p = parseDate(iso); return p ? p.d + '.' + p.m + '.' + p.y : (iso || ''); }

  function norm(s) { return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim(); }

  function cleanNumber(raw) {
    var d = String(raw || '').replace(/\D/g, '');
    if (d.length === 11 && d.charAt(0) === '8') d = '7' + d.slice(1);
    return d;
  }
  function waUrl(text) {
    return 'https://wa.me/' + cleanNumber(config.whatsappNumber) + (text ? '?text=' + encodeURIComponent(text) : '');
  }

  function loadJSON(url, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url + '?v=' + Date.now(), true);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if ((xhr.status >= 200 && xhr.status < 300) || (xhr.status === 0 && xhr.responseText)) {
        try { cb(null, JSON.parse(xhr.responseText)); } catch (e) { cb(new Error('Ошибка в файле ' + url)); }
      } else { cb(new Error('Не удалось загрузить ' + url)); }
    };
    xhr.send();
  }

  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 1800);
  }

  var ICON = {
    chev: '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.6 4.6 10 3.2l8.8 8.8-8.8 8.8-1.4-1.4L16 12z"/></svg>',
    heart: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.3 10.9 19.3C6 14.9 3 12.1 3 8.6A4.6 4.6 0 0 1 7.6 4 5.1 5.1 0 0 1 12 6.4 5.1 5.1 0 0 1 16.4 4 4.6 4.6 0 0 1 21 8.6c0 3.5-3 6.3-7.9 10.7z"/></svg>',
    wa: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm4.5 12.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.8 11.9 11.9 0 0 0 4.6 4c1.7.7 2.3.8 3.2.7a2.7 2.7 0 0 0 1.8-1.3 2.2 2.2 0 0 0 .2-1.3c-.1-.1-.2-.2-.5-.3z"/></svg>'
  };

  /* ================= данные ================= */

  function findProduct(id) { for (var i = 0; i < products.length; i++) if (products[i].id === id) return products[i]; return null; }
  function findByCode(code) {
    for (var i = 0; i < products.length; i++) {
      var vs = products[i].variants;
      for (var j = 0; j < vs.length; j++) if (vs[j].code === code) return { p: products[i], v: vs[j], i: j };
    }
    return null;
  }
  function variantOf(p) { return p.variants[selected[p.id] || 0] || p.variants[0]; }
  function minPrice(p) { var m = Infinity; p.variants.forEach(function (v) { if (v.price < m) m = v.price; }); return m; }
  function hasRange(p) { var a = p.variants[0].price; for (var i = 1; i < p.variants.length; i++) if (p.variants[i].price !== a) return true; return false; }
  function priceDate(p) { return p.priceDate || config.pricesUpdatedAt; }
  function variantName(p, v) { return p.title + (p.variants.length > 1 ? ', ' + v.label : ''); }
  function sectionInfo(name) { for (var i = 0; i < sectionsList.length; i++) if (sectionsList[i].name === name) return sectionsList[i]; return null; }
  function sectionHref(name) { return '#/c/' + encodeURIComponent(name); }
  // Скрытые блоки включаются в config.json → show: {info, badges, favorites}
  function F(name) { return !!(config.show && config.show[name] === true); }
  function badgeHtml(p) { return F('badges') && p.badge ? '<span class="badge">' + esc(p.badge) + '</span>' : ''; }

  function isFav(id) { return fav.indexOf(id) !== -1; }

  function buildSections() {
    var cfg = config.sections || [];
    var map = {};
    var order = [];
    cfg.forEach(function (s) { map[s.name] = { name: s.name, icon: s.icon || '🛍️', count: 0 }; order.push(s.name); });
    products.forEach(function (p) {
      if (!map[p.section]) { map[p.section] = { name: p.section, icon: '🛍️', count: 0 }; order.push(p.section); }
      map[p.section].count++;
    });
    // раздел без товаров не показываем
    sectionsList = order.map(function (n) { return map[n]; }).filter(function (s) { return s.count > 0; });
  }

  function popular(list) {
    // сначала с меткой («Хит», «Выгодно»), затем в порядке файла
    return list.slice().sort(function (a, b) {
      var ab = a.badge ? 0 : 1, bb = b.badge ? 0 : 1;
      if (ab !== bb) return ab - bb;
      return products.indexOf(a) - products.indexOf(b);
    });
  }
  function sorted(list) {
    if (sortMode === 'cheap') return list.slice().sort(function (a, b) { return minPrice(a) - minPrice(b); });
    if (sortMode === 'expensive') return list.slice().sort(function (a, b) { return minPrice(b) - minPrice(a); });
    return popular(list);
  }

  /* ================= сообщения в WhatsApp ================= */

  function orderText(p, v) {
    return (p.inStock === false ? 'Здравствуйте! Подскажите, есть ли в наличии:' : 'Здравствуйте! Хочу заказать:') + '\n' +
      'Товар: ' + variantName(p, v) + '\n' +
      'Код: ' + v.code + '\n' +
      'Цена: ' + priceText(v.price) + ' (на ' + dateShort(priceDate(p)) + ')';
  }

  function cartLines() {
    var out = [];
    cart.forEach(function (it) { var f = findByCode(it.code); if (f) out.push({ p: f.p, v: f.v, qty: it.qty }); });
    return out;
  }
  function cartTotal(lines) { var s = 0; lines.forEach(function (l) { s += l.v.price * l.qty; }); return s; }
  function cartQty(lines) { var s = 0; lines.forEach(function (l) { s += l.qty; }); return s; }

  function cartText(lines) {
    var dates = [];
    var txt = 'Здравствуйте! Хочу заказать:\n';
    lines.forEach(function (l, i) {
      txt += (i + 1) + ') ' + variantName(l.p, l.v) + '\n   Код: ' + l.v.code + ', ' + l.qty + ' шт × ' + priceText(l.v.price) + '\n';
      var d = dateShort(priceDate(l.p)); if (dates.indexOf(d) === -1) dates.push(d);
    });
    txt += 'Итого: ' + priceText(cartTotal(lines)) + ' (цены на ' + dates.join(', ') + ')';
    return txt;
  }

  /* ================= корзина и избранное ================= */

  function addToCart(code) {
    for (var i = 0; i < cart.length; i++) if (cart[i].code === code) { cart[i].qty++; save('cart', cart); updateBadges(); return; }
    cart.push({ code: code, qty: 1 });
    save('cart', cart); updateBadges();
  }
  function setQty(code, qty) {
    cart = cart.filter(function (it) { if (it.code === code) it.qty = qty; return it.qty > 0; });
    save('cart', cart); updateBadges();
  }
  function toggleFav(id) {
    var i = fav.indexOf(id);
    if (i === -1) fav.push(id); else fav.splice(i, 1);
    save('fav', fav);
    $all('.fav-btn[data-id="' + id + '"]').forEach(function (b) { b.setAttribute('aria-pressed', String(i === -1)); });
    toast(i === -1 ? 'Добавлено в избранное' : 'Убрано из избранного');
  }
  function updateBadges() {
    // убираем из корзины то, чего больше нет в каталоге
    cart = cart.filter(function (it) { return !!findByCode(it.code); });
    var n = cartQty(cartLines());
    var b = $('#cart-count');
    b.textContent = n; b.hidden = n < 1;
  }

  /* ================= куски разметки ================= */

  function favBtn(p) {
    if (!F('favorites')) return '';
    return '<button type="button" class="fav-btn" data-action="fav" data-id="' + esc(p.id) + '" aria-pressed="' + isFav(p.id) + '" aria-label="В избранное">' + ICON.heart + '</button>';
  }

  function cardHtml(p) {
    var img = (p.images && p.images[0]) || 'favicon.svg';
    return '<div class="pcard">' +
      '<a class="pcard__img" href="#/p/' + encodeURIComponent(p.id) + '">' +
        badgeHtml(p) +
        '<img src="' + esc(img) + '" alt="' + esc(p.title) + '" width="800" height="800" loading="lazy" decoding="async">' +
      '</a>' + favBtn(p) +
      '<a class="pcard__body" href="#/p/' + encodeURIComponent(p.id) + '">' +
        '<span class="pcard__price">' + (hasRange(p) ? '<small>от</small>' : '') + priceHtml(minPrice(p)) + '</span>' +
        '<span class="pcard__title">' + esc(p.title) + '</span>' +
        (p.inStock === false ? '<span class="pcard__out">Нет в наличии</span>'
          : (F('info') ? '<span class="pcard__meta">Доставка ' + esc(config.deliveryDays || '4–5') + ' дн.</span>' : '')) +
      '</a>' +
    '</div>';
  }

  function gridHtml(list) { return '<div class="grid">' + list.map(cardHtml).join('') + '</div>'; }

  function emptyHtml(icon, text, btnText, href) {
    return '<div class="empty"><div class="empty__icon">' + icon + '</div><div>' + text + '</div>' +
      (btnText ? '<a class="btn btn--primary" href="' + esc(href) + '"' + (/^https?:/.test(href) ? ' target="_blank" rel="noopener"' : '') + '>' + btnText + '</a>' : '') + '</div>';
  }

  function sortBar() {
    var modes = [['popular', 'Популярные'], ['cheap', 'Сначала дешёвые'], ['expensive', 'Сначала дорогие']];
    return '<div class="toolbar" role="group" aria-label="Сортировка">' + modes.map(function (m) {
      return '<button type="button" class="pill" data-action="sort" data-mode="' + m[0] + '" aria-pressed="' + (sortMode === m[0]) + '">' + m[1] + '</button>';
    }).join('') + '</div>';
  }

  function infoTexts() {
    var days = esc(config.deliveryDays || '4–5');
    var free = priceHtml(config.freeDeliveryFrom || 5000);
    var list = [
      ['🚚 Доставка', 'Срок: ' + days + ' дней после оплаты (обычно 3–4 дня плюс день запаса). Заказы привозятся в Булаево, о приезде сообщу в WhatsApp.'],
      ['💳 Оплата', 'Перевод на Kaspi Gold' + (config.kaspiRecipient ? ', получатель: ' + esc(config.kaspiRecipient) : '') + ' (вы видите имя получателя при переводе). Цена фиксируется на момент оплаты, так как цены и акции у поставщика меняются. Переводите только по реквизитам, которые я написал лично в WhatsApp.'],
      ['↩️ Возврат', 'В течение 14 дней после получения, если товар не использовали и сохранён товарный вид. Брак: до 30 дней. Не выбрасывайте упаковку и этикетки. Деньги возвращаю после того, как их вернёт магазин. Некоторые категории товаров по закону вернуть нельзя.'],
      ['🧾 Минимальная сумма', 'Бесплатная доставка до меня действует от ' + free + ' в заказе, поэтому недорогие товары лучше добавлять к основному заказу.']
    ];
    if (config.about) list.push(['👋 О продавце', esc(config.about)]);
    return list;
  }

  /* ================= страницы ================= */

  function viewHome() {
    var banners = config.banners && config.banners.length ? config.banners : [];
    var html = '<div class="wrap">';
    if (banners.length) {
      html += '<div class="banners">' + banners.map(function (b, i) {
        var tag = b.link ? 'a' : 'div';
        return '<' + tag + ' class="banner banner--' + ((i % 4) + 1) + '"' + (b.link ? ' href="' + esc(b.link) + '"' : '') + '>' +
          (b.emoji ? '<span class="banner__emoji" aria-hidden="true">' + esc(b.emoji) + '</span>' : '') +
          '<div class="banner__title">' + esc(b.title) + '</div>' +
          (b.text ? '<div class="banner__text">' + esc(b.text) + '</div>' : '') + '</' + tag + '>';
      }).join('') + '</div>';
    }
    html += '<section class="section"><div class="section__head"><h2 class="section__title">Категории</h2><a class="section__link" href="#/catalog">Все</a></div>' +
      '<div class="cats">' + sectionsList.map(function (s) {
        return '<a class="cat" href="' + sectionHref(s.name) + '"><span class="cat__icon" aria-hidden="true">' + esc(s.icon) + '</span><span class="cat__name">' + esc(s.name) + '</span></a>';
      }).join('') + '</div></section>';

    sectionsList.forEach(function (s) {
      var list = popular(products.filter(function (p) { return p.section === s.name; }));
      html += '<section class="section"><div class="section__head"><h2 class="section__title">' + esc(s.name) + '</h2>' +
        '<a class="section__link" href="' + sectionHref(s.name) + '">Все ' + s.count + '</a></div>' + gridHtml(list.slice(0, 10)) + '</section>';
    });

    if (F('info')) html += '<section class="section"><div class="section__head"><h2 class="section__title">Информация</h2></div><div class="faq">' +
      infoTexts().map(function (t) { return '<details><summary>' + t[0] + '</summary><p>' + t[1] + '</p></details>'; }).join('') +
      '</div></section>';
    html += '<p class="footer-note">Цены обновлены ' + esc(dateLong(config.pricesUpdatedAt)) + '</p>';
    return { html: html + '</div>', search: true };
  }

  function viewCatalog() {
    var html = '<div class="wrap"><div class="cat-list" style="margin-top:14px">' +
      sectionsList.map(function (s) {
        return '<a class="cat-row" href="' + sectionHref(s.name) + '"><span class="cat__icon" aria-hidden="true">' + esc(s.icon) + '</span>' +
          '<span class="cat-row__name">' + esc(s.name) + '</span><span class="cat-row__count">' + s.count + '</span>' + ICON.chev + '</a>';
      }).join('') + '</div></div>';
    return { html: html, title: 'Каталог', search: true, tab: 'catalog' };
  }

  function viewCategory(name) {
    var s = sectionInfo(name);
    if (!s) return viewNotFound();
    var list = sorted(products.filter(function (p) { return p.section === name; }));
    return {
      html: '<div class="wrap"><p class="page-sub">' + list.length + ' ' + plural(list.length, 'товар', 'товара', 'товаров') + '</p>' +
        sortBar() + gridHtml(list) + '</div>',
      title: name, search: true, tab: 'catalog'
    };
  }

  function viewSearch(q) {
    var words = norm(q).split(' ').filter(Boolean);
    var list = products.filter(function (p) {
      var hay = norm(p.title + ' ' + p.id + ' ' + p.section);
      for (var i = 0; i < words.length; i++) if (hay.indexOf(words[i]) === -1) return false;
      return true;
    });
    var html = '<div class="wrap">';
    if (!list.length) {
      html += emptyHtml('🔍', 'Ничего не нашлось. Напишите, что ищете, — подберём и закажем.', 'Спросить в WhatsApp', waUrl('Здравствуйте! Ищу товар: ' + q));
    } else {
      html += '<p class="page-sub">Найдено: ' + list.length + '</p>' + sortBar() + gridHtml(sorted(list));
    }
    return { html: html + '</div>', title: 'Поиск', search: true };
  }

  function viewProduct(id) {
    var p = findProduct(id);
    if (!p) return viewNotFound();
    var v = variantOf(p);
    var sel = selected[p.id] || 0;
    var imgs = (p.images && p.images.length ? p.images : ['favicon.svg']).slice(0, 5);
    var html = '<div class="wrap product">' +
      '<div class="gallery">' + badgeHtml(p) + favBtn(p) +
        '<div class="gallery__track" id="gallery-track">' + imgs.map(function (src, i) {
          return '<img src="' + esc(src) + '" alt="' + esc(p.title) + (imgs.length > 1 ? ', фото ' + (i + 1) : '') + '" width="800" height="800"' + (i ? ' loading="lazy"' : '') + '>';
        }).join('') + '</div>' +
        (imgs.length > 1 ? '<div class="gallery__dots" id="gallery-dots">' + imgs.map(function (_, i) { return '<span' + (i ? '' : ' class="on"') + '></span>'; }).join('') + '</div>' : '') +
      '</div>' +
      '<div class="product__head">' +
        '<h1 class="product__title">' + esc(p.title) + '</h1>' +
        '<div class="product__code">Код: <span id="p-code">' + esc(v.code) + '</span></div>' +
        '<div class="product__price" id="p-price">' + priceHtml(v.price) + '</div>' +
        '<div class="product__pricedate">Цена на ' + esc(dateLong(priceDate(p))) + '</div>' +
      '</div>';

    if (p.variants.length > 1) {
      html += '<div class="block"><h2 class="block__title">' + esc(p.variantTitle || 'Размер') + '</h2><div class="variants">' +
        p.variants.map(function (x, i) {
          return '<button type="button" class="variant" data-action="variant" data-id="' + esc(p.id) + '" data-i="' + i + '" aria-pressed="' + (i === sel) + '">' +
            esc(x.label) + '<small>' + priceHtml(x.price) + '</small></button>';
        }).join('') + '</div></div>';
    }

    var free = Number(config.freeDeliveryFrom) || 0;
    if (F('info')) html += '<div class="block info-rows">' +
      '<div class="info-row"><span class="info-row__icon">🚚</span><div><b>Доставка в Булаево</b><span>' + esc(config.deliveryDays || '4–5') + ' дней после оплаты, о приезде сообщу в WhatsApp</span></div></div>' +
      '<div class="info-row"><span class="info-row__icon">💳</span><div><b>Оплата переводом</b><span>Реквизиты только лично в WhatsApp. На сайте карту вводить не нужно</span></div></div>' +
      '<div class="info-row"><span class="info-row__icon">↩️</span><div><b>Возврат 14 дней</b><span>Если товар не использован, сохранены упаковка и этикетки</span></div></div>' +
      '<p class="hint" id="p-hint"' + (free && v.price < free ? '' : ' hidden') + '>Дешевле ' + priceHtml(free) + ': добавьте к ёлке или другому заказу, так доставка будет бесплатной</p>' +
    '</div>';

    var specs = p.specs || {};
    var specRows = Object.keys(specs).map(function (k) { return '<tr><td>' + esc(k) + '</td><td>' + esc(specs[k]) + '</td></tr>'; }).join('');
    html += '<div class="tabs" role="tablist">' +
        '<button type="button" role="tab" data-action="tab" data-tab="desc" aria-selected="true">Описание</button>' +
        '<button type="button" role="tab" data-action="tab" data-tab="specs" aria-selected="false">Характеристики</button>' +
        (F('info') ? '<button type="button" role="tab" data-action="tab" data-tab="terms" aria-selected="false">Доставка и оплата</button>' : '') +
      '</div>' +
      '<div class="tabpanel" data-panel="desc"><p>' + (p.description ? esc(p.description) : '<span style="color:var(--muted)">Описание скоро появится. Задайте вопрос в WhatsApp.</span>') + '</p></div>' +
      '<div class="tabpanel" data-panel="specs" hidden><table class="specs">' +
        (specRows || '<tr><td>Код товара</td><td>' + esc(p.id) + '</td></tr>' +
          (p.variants.length > 1 ? '<tr><td>' + esc(p.variantTitle || 'Размер') + '</td><td>' + p.variants.map(function (x) { return esc(x.label); }).join(', ') + '</td></tr>' : '')) +
      '</table></div>' +
      (F('info') ? '<div class="tabpanel" data-panel="terms" hidden>' + infoTexts().slice(0, 4).map(function (t) { return '<p><b>' + t[0] + '.</b> ' + t[1] + '</p>'; }).join('') + '</div>' : '');

    var similar = popular(products.filter(function (x) { return x.section === p.section && x.id !== p.id; })).slice(0, 6);
    if (similar.length) {
      html += '<section class="section"><div class="section__head"><h2 class="section__title">Похожие товары</h2></div>' + gridHtml(similar) + '</section>';
    }
    html += '</div>';

    var out = p.inStock === false;
    var actions = out
      ? '<a class="btn btn--primary btn--block" id="p-order" href="' + esc(waUrl(orderText(p, v))) + '" target="_blank" rel="noopener">' + ICON.wa + 'Узнать о наличии</a>'
      : '<button type="button" class="btn btn--secondary" data-action="add" data-id="' + esc(p.id) + '">В корзину</button>' +
        '<a class="btn btn--primary" id="p-order" href="' + esc(waUrl(orderText(p, v))) + '" target="_blank" rel="noopener">' + ICON.wa + 'Заказать</a>';
    return { html: html, title: p.section, search: false, actions: actions, product: p };
  }

  function updateProductVariant(p) {
    var v = variantOf(p);
    var free = Number(config.freeDeliveryFrom) || 0;
    $('#p-price').innerHTML = priceHtml(v.price);
    $('#p-code').textContent = v.code;
    if ($('#p-hint')) $('#p-hint').hidden = !(free && v.price < free);
    $('#p-order').setAttribute('href', waUrl(orderText(p, v)));
    $all('.variant[data-id="' + p.id + '"]').forEach(function (b) { b.setAttribute('aria-pressed', String(Number(b.getAttribute('data-i')) === (selected[p.id] || 0))); });
  }

  function viewFav() {
    var list = fav.map(findProduct).filter(Boolean);
    var html = '<div class="wrap">' +
      (list.length ? gridHtml(list) : emptyHtml('♡', 'Здесь будут товары, которые вы отметили сердечком.', 'Перейти в каталог', '#/catalog')) + '</div>';
    return { html: html, title: 'Избранное', search: false, tab: 'fav' };
  }

  function viewCart() {
    var lines = cartLines();
    if (!lines.length) {
      return { html: '<div class="wrap">' + emptyHtml('🛒', 'В корзине пока пусто.', 'Перейти в каталог', '#/catalog') + '</div>', title: 'Корзина', search: false, tab: 'cart' };
    }
    var total = cartTotal(lines);
    var free = Number(config.freeDeliveryFrom) || 0;
    var html = '<div class="wrap">' + lines.map(function (l) {
      var img = (l.p.images && l.p.images[0]) || 'favicon.svg';
      return '<div class="cart-item">' +
        '<a class="cart-item__img" href="#/p/' + encodeURIComponent(l.p.id) + '"><img src="' + esc(img) + '" alt="' + esc(l.p.title) + '" width="84" height="84" loading="lazy"></a>' +
        '<div class="cart-item__body">' +
          '<a class="cart-item__title" href="#/p/' + encodeURIComponent(l.p.id) + '">' + esc(l.p.title) + '</a>' +
          '<span class="cart-item__variant">' + (l.p.variants.length > 1 ? esc(l.v.label) + ' · ' : '') + 'код ' + esc(l.v.code) + '</span>' +
          '<span class="cart-item__price">' + priceHtml(l.v.price * l.qty) + '</span>' +
          '<div class="cart-item__row"><div class="qty">' +
            '<button type="button" data-action="qty" data-code="' + esc(l.v.code) + '" data-d="-1" aria-label="Меньше">−</button>' +
            '<span>' + l.qty + '</span>' +
            '<button type="button" data-action="qty" data-code="' + esc(l.v.code) + '" data-d="1" aria-label="Больше">+</button></div>' +
            '<button type="button" class="link-btn" data-action="remove" data-code="' + esc(l.v.code) + '">Удалить</button></div>' +
        '</div></div>';
    }).join('');
    html += '<div class="summary">' +
      '<div class="summary__row"><span>Товары, ' + cartQty(lines) + ' шт</span><span>' + priceHtml(total) + '</span></div>' +
      (F('info') ? '<div class="summary__row"><span>Доставка до Булаево</span><span>' + (free && total < free ? 'уточним в чате' : 'бесплатно') + '</span></div>' : '') +
      '<div class="summary__total"><span>Итого</span><span>' + priceHtml(total) + '</span></div>' +
      '<a class="btn btn--primary btn--block" href="' + esc(waUrl(cartText(lines))) + '" target="_blank" rel="noopener">' + ICON.wa + 'Оформить в WhatsApp</a>' +
      (F('info') && free && total < free ? '<p class="summary__note" style="color:var(--gold)">Добавьте товаров ещё на ' + priceHtml(free - total) + ', и доставка будет бесплатной.</p>' : '') +
      '<p class="summary__note">Откроется WhatsApp с готовым списком товаров. Отправьте его, и я подтвержу заказ.</p>' +
      '<button type="button" class="link-btn" data-action="clear">Очистить корзину</button>' +
      '</div></div>';
    return { html: html, title: 'Корзина', search: false, tab: 'cart' };
  }

  /* ================= заказ из Китая ================= */

  // цена товара (₸) → НДС → услуга по ступеням → итог, округление вверх до 100 ₸.
  // Ступень: fixed — фикс. сумма, pct — процент (от всей суммы или только сверх over), deal — договорная.
  function chinaFee(base) {
    var tier = null;
    ((config.china || {}).fees || []).forEach(function (f) { if (base >= f.from) tier = f; });
    if (!tier || tier.deal) return null;
    return (Number(tier.fixed) || 0) + (tier.pct ? (base - (Number(tier.over) || 0)) * tier.pct / 100 : 0);
  }
  function chinaDealFrom() { var d = ((config.china || {}).fees || []).filter(function (f) { return f.deal; })[0]; return d ? d.from : 0; }
  function chinaFeeLabel(f) {
    if (f.deal) return 'договоримся';
    if (f.fixed && f.pct) return money(f.fixed) + ' + ' + f.pct + '% сверх ' + money(f.over || 0);
    return f.pct ? f.pct + '%' : money(f.fixed || 0);
  }
  function chinaQuote(goods) {
    var c = config.china || {}, up = function (n) { return Math.ceil(n / 100) * 100; };
    var vat = goods * (Number(c.vat) || 0) / 100, base = goods + vat;
    if (base < (Number(c.minOrder) || 0)) return { base: base, vat: vat, small: true };
    var fee = chinaFee(base);
    if (fee == null) return { base: base, vat: vat, deal: true };
    fee = up(fee);
    return { base: base, vat: vat, fee: fee, total: up(base + fee) };
  }
  function money(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₸'; }

  function viewChina() {
    var c = config.china, fees = c.fees || [];
    var feeRows = fees.map(function (f, i) {
      var next = fees[i + 1];
      return '<div class="cn-fee"><span>' + (next ? (f.from ? 'от ' + money(f.from) + ' ' : '') + 'до ' + money(next.from) : 'от ' + money(f.from)) + '</span><b>' + chinaFeeLabel(f) + '</b></div>';
    }).join('');
    var html = '<div class="wrap cn">' +
      '<div class="banner banner--4 cn-hero"><span class="banner__emoji" aria-hidden="true">📦</span><div class="banner__title">Закажу из Китая</div>' +
        '<div class="banner__text">Дешевле, чем в магазинах. Оформлю, оплачу и привезу в Булаево — вам не нужны карта, адрес и китайские приложения.</div></div>' +
      '<section class="section"><h2 class="section__title">Что заказываю</h2><div class="cn-chips">' +
        (c.categories || []).map(function (t) { return '<span class="cn-chip">' + esc(t) + '</span>'; }).join('') + '</div>' +
        (c.not ? '<p class="cn-note">' + esc(c.not) + '</p>' : '') + '</section>' +
      '<section class="section"><h2 class="section__title">Как это работает</h2><div class="info-rows cn-card">' +
        [['🔗', 'Пришлите ссылку или фото', 'Или просто опишите, что нужно: деталь, модель, размер.'],
         ['🔎', 'Подберу лучший вариант', 'Проверю продавца и отзывы, назову итоговую цену в тенге.'],
         ['🧾', 'Оформлю и оплачу сам', 'Адрес, оплата, отслеживание — всё на мне.'],
         ['🚚', 'Привезу в Булаево', 'Срок обычно ' + esc(c.days || '2–4 недели') + '. Если что-то не так — разбираюсь с продавцом я.']].map(function (r) {
          return '<div class="info-row"><span class="info-row__icon">' + r[0] + '</span><div><b>' + r[1] + '</b><span>' + r[2] + '</span></div></div>';
        }).join('') + '</div></section>' +
      '<section class="section"><h2 class="section__title">Сколько стоит</h2><div class="cn-card">' +
        '<p class="cn-note" style="margin-top:0">Цена товара + НДС ' + (c.vat || 0) + '% (берёт таможня/площадка) + моя услуга. Доставка из Китая бесплатная. Услуга считается от суммы с НДС:' +
        (c.minOrder ? ' Заказ от ' + money(c.minOrder) + '.' : '') + '</p>' + feeRows +
        '<label class="cn-field"><span>Цена товара на сайте, ₸</span><input id="cn-price" type="number" inputmode="numeric" placeholder="Например, 7000"></label>' +
        '<div class="cn-out" id="cn-out">Впишите цену — посчитаю итог</div></div></section>' +
      ((c.guarantees || []).length ? '<section class="section"><h2 class="section__title">Оплата и гарантии</h2><div class="info-rows cn-card">' +
        c.guarantees.map(function (t, i) { return '<div class="info-row"><span class="info-row__icon">' + ['💳', '📸', '📍', '↩️', '✅'][i % 5] + '</span><div><span class="cn-g">' + esc(t) + '</span></div></div>'; }).join('') + '</div></section>' : '') +
      '<section class="section"><h2 class="section__title">Оставить заявку</h2><div class="cn-card">' +
        '<label class="cn-field"><span>Что нужно (ссылка или описание)</span><textarea id="cn-what" rows="3" placeholder="Например: ремкомплект суппорта для Лада Приора или ссылка"></textarea></label>' +
        '<label class="cn-field"><span>Количество</span><input id="cn-qty" type="number" inputmode="numeric" value="1" min="1"></label>' +
        '<button class="btn btn--primary btn--block" type="button" data-action="china-send">' + ICON.wa + 'Отправить в WhatsApp</button>' +
        '<p class="cn-note">Фото можно прислать следом в чате.</p></div></section>' +
      '</div>';
    return { html: html, title: 'Заказ из Китая', search: false };
  }
  function chinaCalc() {
    var v = parseFloat(($('#cn-price') || {}).value), out = $('#cn-out');
    if (!out) return;
    if (!(v > 0)) { out.innerHTML = 'Впишите цену — посчитаю итог'; return; }
    var q = chinaQuote(v);
    if (q.small) { out.innerHTML = 'С НДС ' + money(q.base) + '. Заказ от ' + money(config.china.minOrder) + ' — добавьте ещё что-нибудь или напишите мне.'; return; }
    if (q.deal) { out.innerHTML = 'С НДС ' + money(q.base) + '. Для заказов от ' + money(chinaDealFrom()) + ' условия обсудим — напишите мне.'; return; }
    out.innerHTML = 'Товар ' + money(v) + ' + НДС ' + money(q.vat) + ' + услуга ' + money(q.fee) + '<b>Итого: ' + money(q.total) + '</b>';
  }

  function viewNotFound() {
    return { html: '<div class="wrap">' + emptyHtml('🤷', 'Такой страницы или товара нет. Возможно, товар убрали из каталога.', 'На главную', '#/') + '</div>', title: 'Не найдено', search: false };
  }

  function plural(n, one, few, many) {
    var a = n % 10, b = n % 100;
    if (a === 1 && b !== 11) return one;
    if (a >= 2 && a <= 4 && (b < 10 || b >= 20)) return few;
    return many;
  }

  /* ================= роутер ================= */

  function route() {
    scrollPos[currentHash] = window.pageYOffset || 0;
    var hash = location.hash || '#/';
    currentHash = hash;
    var parts = hash.replace(/^#\/?/, '').split('/');
    var seg = parts[0];
    var arg = parts.slice(1).join('/');
    try { arg = decodeURIComponent(arg); } catch (e) { /* оставляем как есть */ }

    // сортировка своя для каждой страницы: при переходе сбрасываем
    var key = seg + '/' + arg;
    if (key !== lastKey) sortMode = 'popular';
    lastKey = key;

    var v;
    if (seg === '') v = viewHome();
    else if (seg === 'catalog') v = viewCatalog();
    else if (seg === 'c') v = viewCategory(arg);
    else if (seg === 'search') v = viewSearch(arg);
    else if (seg === 'p') v = viewProduct(arg);
    else if (seg === 'fav' && F('favorites')) v = viewFav();
    else if (seg === 'cart') v = viewCart();
    else if (seg === 'china' && config.china && config.china.enabled) v = viewChina();
    else v = viewNotFound();

    $('#view').innerHTML = v.html;
    $('#toast').hidden = true;

    var isHome = seg === '';
    $('#logo').hidden = !isHome;
    $('#back-btn').hidden = isHome;
    $('#page-title').hidden = isHome;
    $('#page-title').textContent = v.title || '';
    $('#search-row').hidden = !v.search;
    if (seg !== 'search') { $('#search').value = ''; $('#search-clear').hidden = true; }
    else { $('#search').value = arg; $('#search-clear').hidden = !arg; }

    var tab = v.tab || (isHome ? 'home' : '');
    $all('.tab').forEach(function (t) { t.className = 'tab' + (t.getAttribute('data-tab') === tab ? ' is-active' : ''); });

    var bar = $('#actionbar');
    if (v.actions) { bar.innerHTML = v.actions; bar.hidden = false; document.body.className = 'has-actionbar'; }
    else { bar.hidden = true; bar.innerHTML = ''; document.body.className = ''; }

    document.title = (v.title ? v.title + ' · ' : '') + (config.shopName || 'Заказы с доставкой · Булаево');

    if (v.product) {
      var track = $('#gallery-track'), dots = $('#gallery-dots');
      if (track && dots) track.addEventListener('scroll', function () {
        var i = Math.round(track.scrollLeft / (track.clientWidth || 1));
        $all('span', dots).forEach(function (d, k) { d.className = k === i ? 'on' : ''; });
      });
    }
    window.scrollTo(0, scrollPos[hash] || 0);
  }

  function go(hash, replace) {
    if (replace && history.replaceState) { history.replaceState(null, '', hash); stack[stack.length ? stack.length - 1 : 0] = hash; route(); }
    else location.hash = hash;
  }

  /* ================= события ================= */

  function bind() {
    window.addEventListener('hashchange', function () {
      var h = location.hash || '#/';
      if (stack.length > 1 && stack[stack.length - 2] === h) stack.pop(); else stack.push(h);
      route();
    });

    $('#back-btn').addEventListener('click', function () {
      if (stack.length > 1) history.back(); else go('#/', true);
    });

    var input = $('#search'), clear = $('#search-clear'), t = null;
    function doSearch(replace) {
      var q = input.value.trim();
      clear.hidden = !input.value;
      if (!q) { if (/^#\/search/.test(location.hash)) go('#/', true); return; }
      go('#/search/' + encodeURIComponent(q), replace);
    }
    input.addEventListener('input', function () {
      clearTimeout(t);
      t = setTimeout(function () { doSearch(/^#\/search/.test(location.hash)); }, 250);
    });
    $('#search-form').addEventListener('submit', function (e) { e.preventDefault(); clearTimeout(t); doSearch(/^#\/search/.test(location.hash)); input.blur(); });
    clear.addEventListener('click', function () { input.value = ''; doSearch(true); input.focus(); });

    document.addEventListener('input', function (e) { if (e.target.id === 'cn-price') chinaCalc(); });
    document.addEventListener('click', function (e) {
      var el = e.target;
      while (el && el.nodeType === 1 && !el.getAttribute('data-action')) el = el.parentNode;
      if (!el || el.nodeType !== 1) return;
      var a = el.getAttribute('data-action');
      var id = el.getAttribute('data-id');
      var p;
      if (a === 'fav') { e.preventDefault(); toggleFav(id); }
      else if (a === 'variant') { p = findProduct(id); selected[id] = Number(el.getAttribute('data-i')); updateProductVariant(p); }
      else if (a === 'add') { p = findProduct(id); addToCart(variantOf(p).code); toast('Добавлено в корзину'); }
      else if (a === 'sort') { sortMode = el.getAttribute('data-mode'); route(); }
      else if (a === 'china-send') {
        var what = ($('#cn-what').value || '').trim(), qty = parseInt($('#cn-qty').value, 10) || 1;
        if (!what) { toast('Напишите, что нужно, или вставьте ссылку'); $('#cn-what').focus(); return; }
        if (!OWNER) hit({ e: 'order', id: 'Китай' });
        window.open(waUrl('Здравствуйте! Хочу заказать из Китая:\n' + what + '\nКоличество: ' + qty), '_blank');
      }
      else if (a === 'tab') {
        var name = el.getAttribute('data-tab');
        $all('.tabs button').forEach(function (b) { b.setAttribute('aria-selected', String(b === el)); });
        $all('.tabpanel').forEach(function (pn) { pn.hidden = pn.getAttribute('data-panel') !== name; });
      }
      else if (a === 'qty') {
        var code = el.getAttribute('data-code');
        cart.forEach(function (it) { if (it.code === code) setQty(code, it.qty + Number(el.getAttribute('data-d'))); });
        route();
      }
      else if (a === 'remove') { setQty(el.getAttribute('data-code'), 0); route(); }
      else if (a === 'clear') { cart = []; save('cart', cart); updateBadges(); route(); }
    });
  }

  /* ================= запуск ================= */

  function showWarning() {
    var num = cleanNumber(config.whatsappNumber);
    var msg = '';
    if (!num) msg = 'Укажите номер WhatsApp в <code>config.json</code> (whatsappNumber, формат 77XXXXXXXXX)';
    else if (!/^7\d{10}$/.test(num)) msg = 'Номер WhatsApp в <code>config.json</code> указан неверно: нужно 11 цифр, начиная с 7';
    if (msg) { $('#config-warning').innerHTML = msg; $('#config-warning').hidden = false; }
  }

  function fatal() { $('#view').innerHTML = '<div class="wrap">' + emptyHtml('⚠️', 'Каталог не загрузился. Обновите страницу.') + '</div>'; }

  function start() {
    loadJSON('config.json', function (err, cfg) {
      if (err) return fatal();
      config = cfg || {};
      showWarning();
      if (F('favorites')) {
        var t = document.createElement('a');
        t.className = 'tab'; t.href = '#/fav'; t.setAttribute('data-tab', 'fav');
        t.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.4 10.6 20C5.4 15.4 2 12.3 2 8.5A5.4 5.4 0 0 1 7.5 3 6 6 0 0 1 12 5.1 6 6 0 0 1 16.5 3 5.4 5.4 0 0 1 22 8.5c0 3.8-3.4 6.9-8.6 11.5z"/></svg><span>Избранное</span>';
        $('#tabbar').insertBefore(t, $('.tab[data-tab="cart"]'));
      }
      $all('.js-wa-general').forEach(function (a) { a.setAttribute('href', waUrl('Здравствуйте! Пишу с сайта.')); });
      loadJSON('products.json', function (err2, list) {
        if (err2) return fatal();
        products = (list || []).filter(function (p) { return p && p.id && p.title && p.variants && p.variants.length; });
        buildSections();
        updateBadges();
        save('cart', cart);
        stack.push(location.hash || '#/');
        bind();
        route();
      });
    });
  }

  /* ---------- счётчик посетителей (без личных данных; владельца не считаем) ---------- */
  var HIT_URL = /zakazy\.bulaevo\.workers\.dev$/.test(location.hostname) ? '/api/hit' : 'https://zakazy.bulaevo.workers.dev/api/hit';
  function isOwner() {
    try {
      if (/[?&]me=1\b/.test(location.search)) localStorage.setItem('zk_own', '1');
      if (/[?&]me=0\b/.test(location.search)) localStorage.removeItem('zk_own');
      return localStorage.getItem('zk_own') === '1';
    } catch (e) { return false; }
  }
  var OWNER = isOwner();
  function hit(data) {
    if (/^(localhost|127\.)/.test(location.hostname)) return;
    data.p = location.pathname + location.hash;
    data.r = document.referrer || '';
    var body = JSON.stringify(data);
    try { if (navigator.sendBeacon && navigator.sendBeacon(HIT_URL, body)) return; } catch (e) { /* дальше */ }
    try { fetch(HIT_URL, { method: 'POST', body: body, mode: 'no-cors', keepalive: true }); } catch (e) { /* не важно */ }
  }
  if (OWNER) hit({ e: 'own' });
  else {
    hit({ e: 'view' });
    window.addEventListener('hashchange', function () { if (/^#\/p\//.test(location.hash)) hit({ e: 'view' }); });
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[href^="https://wa.me/"]');
      if (!a) return;
      var m = location.hash.match(/^#\/p\/([^/?#]+)/);
      hit({ e: 'order', id: a.id === 'p-order' && m ? decodeURIComponent(m[1]) : (/^#\/cart/.test(location.hash) ? 'корзина' : 'вопрос') });
    }, true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
