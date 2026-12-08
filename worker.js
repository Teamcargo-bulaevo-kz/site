// Cloudflare: отдаём файлы сайта, а запросы помощника пересылаем в ИИ (Gemini, Groq, OpenRouter, Grok).
// Ключ присылает сама админка, здесь он нигде не хранится.
// Если модель думает долго, Cloudflare обрывает ожидание через 100 секунд (ошибка 524).
// Поэтому при заголовке x-keepalive отвечаем сразу и шлём пробелы, пока ждём, а в конце — {__status, __body}.
const GEMINI = 'https://generativelanguage.googleapis.com/';
const AI = {
  groq: 'https://api.groq.com/openai/v1/',
  openrouter: 'https://openrouter.ai/api/v1/',
  xai: 'https://api.x.ai/v1/'
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p === '/api/hit' || p === '/api/own' || p === '/api/stats') return stats(request, env, ctx, p);
    if (p.startsWith('/api/')) {
      if (request.method !== 'GET' && request.method !== 'POST') return json({ error: { message: 'Метод не поддерживается' } }, 405);
      const headers = { 'content-type': 'application/json' };
      let target;
      let m;
      if (p.startsWith('/api/gemini/')) {
        const path = p.slice('/api/gemini/'.length);
        if (!/^v1beta\/models(\/[\w.-]+:generateContent)?$/.test(path)) return json({ error: { message: 'Неверный адрес' } }, 400);
        target = GEMINI + path + url.search;
        const k = request.headers.get('x-goog-api-key');
        if (k) headers['x-goog-api-key'] = k;
      } else if ((m = p.match(/^\/api\/ai\/(groq|openrouter|xai)\/(chat\/completions|models)$/))) {
        target = AI[m[1]] + m[2];
        const auth = request.headers.get('authorization');
        if (auth) headers.authorization = auth;
        if (m[1] === 'openrouter') {
          headers['http-referer'] = request.headers.get('http-referer') || url.origin;
          headers['x-title'] = 'Zakazy admin';
        }
      } else {
        return json({ error: { message: 'Неверный адрес' } }, 404);
      }
      const init = { method: request.method, headers, body: request.method === 'POST' ? await request.text() : undefined };
      if (request.headers.get('x-keepalive')) return keepalive(target, init, ctx);
      try {
        const r = await fetch(target, init);
        return new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' } });
      } catch (e) {
        return json({ error: { message: 'Cloudflare не смог связаться с ИИ: ' + e.message } }, 502);
      }
    }
    return env.ASSETS.fetch(request);
  }
};

function keepalive(target, init, ctx) {
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const ping = () => w.write(enc.encode(' ')).catch(() => {});
  ping();
  const timer = setInterval(ping, 10000);
  const job = (async () => {
    let out;
    try {
      const r = await fetch(target, init);
      out = { __status: r.status, __body: await r.text() };
    } catch (e) {
      out = { __status: 502, __body: JSON.stringify({ error: { message: 'Cloudflare не смог связаться с ИИ: ' + e.message } }) };
    }
    clearInterval(timer);
    try { await w.write(enc.encode(JSON.stringify(out))); await w.close(); } catch (e) { /* браузер ушёл */ }
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(job);
  return new Response(readable, {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-keepalive': '1', 'access-control-expose-headers': 'x-keepalive' }
  });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

/* ---------------- счётчик посетителей ----------------
   Сайт шлёт /api/hit при открытии страниц и нажатии «Заказать». IP не храним — только его хэш,
   этого хватает, чтобы считать уникальных людей. Владельца (админку) не считаем: его браузер помечен,
   а его IP за этот день записывается в owners и тоже исключается. */
const REPO = 'Teamcargo-bulaevo-kz/site';
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|vkshare|curl|wget|python|headless|lighthouse|monitor/i;
const authCache = new Map();

function cors(req) {
  const o = req.headers.get('origin') || '';
  const ok = /^https:\/\/(teamcargo-bulaevo-kz\.github\.io|zakazy\.bulaevo\.workers\.dev)$/i.test(o) || /^http:\/\/localhost(:\d+)?$/.test(o);
  return {
    'access-control-allow-origin': ok ? o : '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'cache-control': 'no-store'
  };
}
function day(ts) { return new Date(ts + 5 * 3600 * 1000).toISOString().slice(0, 10); } // время Казахстана (UTC+5)
async function ipHash(req) {
  const ip = req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for') || '0';
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('zakazy:' + ip));
  return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function isAdmin(req) {
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer \S{20,}$/.test(auth)) return false;
  const c = authCache.get(auth);
  if (c && c > Date.now()) return true;
  const r = await fetch('https://api.github.com/repos/' + REPO, { headers: { authorization: auth, 'user-agent': 'zakazy-stats', accept: 'application/vnd.github+json' } });
  if (!r.ok) return false;
  const d = await r.json();
  if (!(d.permissions && d.permissions.push)) return false;
  authCache.set(auth, Date.now() + 10 * 60 * 1000);
  return true;
}

async function stats(req, env, ctx, p) {
  const h = cors(req);
  const out = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { ...h, 'content-type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (!env.DB) return out({ error: { message: 'База статистики не подключена' } }, 500);
  const now = Date.now(), today = day(now);

  if (p === '/api/hit') {
    if (req.method !== 'POST') return out({ error: { message: 'POST' } }, 405);
    const ua = req.headers.get('user-agent') || '';
    if (BOT.test(ua)) return new Response(null, { status: 204, headers: h });
    let b = {};
    try { b = JSON.parse((await req.text()).slice(0, 2000)); } catch (e) { /* пусто */ }
    const ip = await ipHash(req);
    if (b.e === 'own') {
      ctx.waitUntil(env.DB.prepare('INSERT OR IGNORE INTO owners (ip, day) VALUES (?, ?)').bind(ip, today).run());
      return new Response(null, { status: 204, headers: h });
    }
    const ev = b.e === 'order' ? 'order' : 'view';
    const path = String(b.p || '/').slice(0, 120);
    const m = path.match(/#\/p\/([^/?#]+)/);
    const prod = String(b.id || (m ? decodeURIComponent(m[1]) : '')).slice(0, 40) || null;
    let ref = '';
    try { ref = b.r ? new URL(b.r).hostname : ''; } catch (e) { /* нет */ }
    if (/zakazy\.bulaevo|github\.io/.test(ref)) ref = '';
    const dev = /iphone|ipad/i.test(ua) ? 'iPhone' : /android/i.test(ua) ? 'Android' : /mobile/i.test(ua) ? 'телефон' : 'компьютер';
    const cf = req.cf || {};
    ctx.waitUntil(env.DB.prepare('INSERT INTO hits (ts, day, ip, ev, path, prod, ref, country, city, dev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(now, today, ip, ev, path, prod, ref || null, cf.country || null, cf.city || null, dev).run());
    return new Response(null, { status: 204, headers: h });
  }

  if (!(await isAdmin(req))) return out({ error: { message: 'Нужен вход в админку' } }, 401);

  if (p === '/api/own') {
    await env.DB.prepare('INSERT OR IGNORE INTO owners (ip, day) VALUES (?, ?)').bind(await ipHash(req), today).run();
    return out({ ok: true });
  }

  // статистика без владельца: исключаем IP, с которых он заходил в тот же день
  const days = 30, from = day(now - (days - 1) * 86400000), d7 = day(now - 6 * 86400000), yest = day(now - 86400000);
  const real = 'FROM hits WHERE day >= ?1 AND NOT EXISTS (SELECT 1 FROM owners o WHERE o.ip = hits.ip AND o.day = hits.day)';
  const q = (sql, ...args) => env.DB.prepare(sql).bind(...args).all().then(r => r.results);
  const [byDay, tot7, tot30, refs, cities, prods, orders, devs, recent] = await Promise.all([
    q(`SELECT day, COUNT(DISTINCT ip) u, SUM(ev='view') v, SUM(ev='order') o ${real} GROUP BY day ORDER BY day DESC`, from),
    q(`SELECT COUNT(DISTINCT ip) u, SUM(ev='view') v, SUM(ev='order') o ${real}`, d7),
    q(`SELECT COUNT(DISTINCT ip) u, SUM(ev='view') v, SUM(ev='order') o ${real}`, from),
    q(`SELECT COALESCE(ref, 'напрямую / из мессенджера') k, COUNT(DISTINCT ip) n ${real} GROUP BY k ORDER BY n DESC LIMIT 8`, from),
    q(`SELECT COALESCE(city, country, '?') k, COUNT(DISTINCT ip) n ${real} GROUP BY k ORDER BY n DESC LIMIT 8`, from),
    q(`SELECT prod k, COUNT(DISTINCT ip) n ${real} AND ev='view' AND prod IS NOT NULL GROUP BY k ORDER BY n DESC LIMIT 10`, from),
    q(`SELECT prod k, COUNT(*) n ${real} AND ev='order' AND prod IS NOT NULL GROUP BY k ORDER BY n DESC LIMIT 10`, from),
    q(`SELECT dev k, COUNT(DISTINCT ip) n ${real} GROUP BY k ORDER BY n DESC`, from),
    q(`SELECT ts, ev, prod, city, dev, ref, substr(ip, 1, 4) who ${real} ORDER BY ts DESC LIMIT 25`, from)
  ]);
  const own = await q('SELECT COUNT(*) n FROM hits WHERE day = ?1 AND EXISTS (SELECT 1 FROM owners o WHERE o.ip = hits.ip AND o.day = hits.day)', today);
  return out({ today, yesterday: yest, days: byDay, d7: tot7[0], d30: tot30[0], refs, cities, prods, orders, devs, recent, ownToday: own[0].n });
}
