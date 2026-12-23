// 공통 도우미: base64url, 해시, 쿠키, JSON 응답, 받은 값 다듬기

const enc = new TextEncoder();

export function b64uEncode(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export const randomToken = (bytes = 32) => b64uEncode(crypto.getRandomValues(new Uint8Array(bytes)));

export async function sha256hex(text) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 길이가 달라도 시간이 새지 않도록 두 값의 해시를 비교한다
export async function safeEqual(a, b) {
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest('SHA-256', enc.encode(String(v)))));
  return crypto.subtle.timingSafeEqual(x, y);
}

export function json(data, status = 200, headers) {
  const h = new Headers(headers);
  h.set('content-type', 'application/json; charset=utf-8');
  h.set('cache-control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers: h });
}

export function redirect(location, status = 302) {
  return new Response(null, { status, headers: { location, 'cache-control': 'no-store' } });
}

export function getCookie(req, name) {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// __Host- 접두어 쿠키: Secure, Path=/, Domain 없음이 브라우저에서 강제된다
// maxAgeSec를 주지 않으면 세션 쿠키: 브라우저(앱)를 닫으면 지워진다
export function setCookie(name, value, maxAgeSec) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict` + (maxAgeSec == null ? '' : `; Max-Age=${maxAgeSec}`);
}

export const clientIp = (req) => req.headers.get('cf-connecting-ip') || '';
export const userAgent = (req) => (req.headers.get('user-agent') || '').slice(0, 200);

export const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + 'T00:00:00Z').toJSON()?.slice(0, 10) === d;
// 모델이 돌려준 글: 제어 문자를 지우고 "없음" 같은 말은 빈 값으로 본다
export const str = (v, n = 60) => {
  const s = v == null ? '' : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return /^(null|none|없음|미상|알 수 없음|n\/a)$/i.test(s) ? '' : s.slice(0, n);
};
// 모델이 돌려준 금액: "12,000원" → 12000. 못 읽으면 0
export const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) && Math.abs(n) <= 1e13 ? Math.round(Math.abs(n)) : 0;
};
