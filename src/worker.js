// PAS Worker: 정적 화면 + 로그인 + 장부 API(src/api.js)
// 모든 요청이 먼저 이 Worker를 거친다(run_worker_first). 로그인 화면과 그 리소스만 세션 없이 열린다.

import { apiCleanup, handleApi } from './api.js';
import { cleanup, getSession, handleAuth, touchSession } from './auth.js';
import { json, redirect } from './util.js';

// 로그인 화면과 아이콘·manifest는 세션 없이 연다 (브라우저는 manifest·아이콘을 쿠키 없이 받는다)
const PUBLIC = new Set(['/login', '/login.js', '/webauthn.js', '/favicon.ico', '/icon-32.png', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/manifest.webmanifest']);

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    let res;
    try {
      if (path.startsWith('/auth/')) {
        res = await handleAuth(req, env, url);
      } else if (PUBLIC.has(path) || path === '/login.html' || /^\/fonts\/(p\/)?[\w-]+(\.[\w-]+)*\.(woff2|css|txt)$/.test(path)) {
        if (path === '/login' || path === '/login.html') {
          if (await getSession(req, env)) return secure(redirect('/'), url);
        }
        res = await asset(req, env, url);
      } else {
        const s = await getSession(req, env);
        if (!s) {
          res = path.startsWith('/api/') ? json({ error: '로그인이 필요해요.' }, 401) : redirect('/login');
        } else {
          ctx.waitUntil(touchSession(env, s));
          if (path.startsWith('/api/')) res = await handleApi(req, env, s, url);
          else {
            const a = await asset(req, env, url);
            res = new Response(a.body, a);
            res.headers.set('cache-control', 'private, no-store');   // 로그인한 화면은 어디에도 캐시하지 않는다
          }
        }
      }
    } catch (e) {
      // 금융 데이터가 로그에 남지 않도록 오류 종류만 기록한다
      console.error('unhandled', e && e.name, e && e.message && e.message.slice(0, 120));
      res = json({ error: '서버 오류가 났어요. 잠시 후 다시 시도해 주세요.' }, 500);
    }
    return secure(res, url);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(Promise.all([cleanup(env), apiCleanup(env)]));
  },
};

// HTML은 요청마다 nonce가 달라서 브라우저 캐시(304)를 쓰면 안 된다. 조건부 요청 헤더를 지우고 받는다.
function asset(req, env, url) {
  const p = url.pathname;
  if (p.includes('.') && !p.endsWith('.html')) return env.ASSETS.fetch(req);
  const r = new Request(req);
  r.headers.delete('if-none-match');
  r.headers.delete('if-modified-since');
  return env.ASSETS.fetch(r);
}

// 보안 헤더. HTML에는 요청마다 nonce를 만들어 <script>에 붙이고 그 스크립트만 실행되게 한다.
function secure(res, url) {
  const r = new Response(res.body, res);
  const h = r.headers;
  h.set('x-content-type-options', 'nosniff');
  h.set('referrer-policy', 'no-referrer');
  h.set('x-frame-options', 'DENY');
  h.set('cross-origin-opener-policy', 'same-origin');
  h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (url.protocol === 'https:') h.set('strict-transport-security', 'max-age=31536000');
  if (!h.has('cache-control')) h.set('cache-control', 'no-store');
  if (!(h.get('content-type') || '').includes('text/html')) return r;
  h.set('cache-control', 'no-store');
  h.delete('etag');

  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  h.set('content-security-policy', [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '));
  return new HTMLRewriter().on('script', { element: (el) => el.setAttribute('nonce', nonce) }).transform(r);
}
