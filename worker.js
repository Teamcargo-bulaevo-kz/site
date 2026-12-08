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
