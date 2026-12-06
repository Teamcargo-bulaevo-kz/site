// Cloudflare: отдаём файлы сайта, а запросы помощника пересылаем в Google Gemini.
// Так браузеру не нужно ходить в Google напрямую (меньше проблем с сетью и CORS).
// Ключ присылает сама админка, здесь он нигде не хранится.
const GEMINI = 'https://generativelanguage.googleapis.com/';
const PREFIX = '/api/gemini/';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith(PREFIX)) {
      const path = url.pathname.slice(PREFIX.length);
      if (!/^v1beta\/models(\/[\w.-]+:generateContent)?$/.test(path)) return json({ error: { message: 'Неверный адрес' } }, 400);
      if (request.method !== 'GET' && request.method !== 'POST') return json({ error: { message: 'Метод не поддерживается' } }, 405);
      try {
        const r = await fetch(GEMINI + path + url.search, {
          method: request.method,
          headers: { 'content-type': 'application/json' },
          body: request.method === 'POST' ? await request.text() : undefined
        });
        return new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' } });
      } catch (e) {
        return json({ error: { message: 'Cloudflare не смог связаться с Google: ' + e.message } }, 502);
      }
    }
    return env.ASSETS.fetch(request);
  }
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
