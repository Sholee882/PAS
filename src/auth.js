// 패스키(WebAuthn) 로그인·세션·복구 코드
//
// 흐름
//   최초 설정  : /auth/setup/options (설정 코드 확인) → 패스키 생성 → /auth/setup/verify → 사용자·기본 데이터·복구 코드 생성
//   로그인     : /auth/login/options → 패스키 서명 → /auth/login/verify → 세션 쿠키
//   복구       : /auth/recover (일회용 복구 코드) → 세션 → 새 패스키 등록 안내
//   민감한 작업: 패스키 추가·삭제, 복구 코드 재발급은 최근 10분 안에 패스키를 확인한 세션만 (/auth/reauth/*)

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import seedSql from '../db/seed.sql';
import { b64uDecode, clientIp, getCookie, json, randomToken, safeEqual, setCookie, sha256hex, userAgent } from './util.js';

const RP_NAME = 'PAS 개인 재무';
const SID = '__Host-pas_sid';        // 세션 쿠키
const CH = '__Host-pas_ch';          // 진행 중인 패스키 챌린지
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
// 로그인 상태를 유지하지 않는다. 쿠키는 창(앱)을 닫으면 지워지는 세션 쿠키이고,
// 서버도 앱이 열려 있는 동안 오는 확인 요청(4분마다)이 30분 끊기면 세션을 끝낸다.
// 브라우저가 "닫은 탭 복원"으로 세션 쿠키를 되살려도 30분이 지났으면 다시 패스키로 로그인해야 한다.
const SESSION_IDLE = 30 * MIN;       // 30분 동안 요청이 없으면 만료
const SESSION_MAX = 12 * HOUR;       // 창을 계속 열어 두어도 12시간마다 다시 로그인
const TOUCH_EVERY = 3 * MIN;         // 마지막 사용 시각 갱신 간격 (D1 쓰기 절약)
const REAUTH_WINDOW = 10 * MIN;
const CHALLENGE_TTL = 5 * MIN;
const FAIL_WINDOW = 15 * MIN, FAIL_MAX = 10;
const RECOVERY_COUNT = 10;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const seedStatements = seedSql
  .split(';')
  .map((s) => s.replace(/--[^\n]*/g, '').trim())
  .filter((s) => /^INSERT/i.test(s));

const rp = (req, env) => {
  const u = new URL(req.url);
  return { rpID: env.RP_ID || u.hostname, origin: env.ORIGIN || u.origin };
};
const now = () => Date.now();
const cleanName = (v, max = 40) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

/* ---------------- 세션 ---------------- */

export async function getSession(req, env) {
  const token = getCookie(req, SID);
  if (!token || token.length > 64) return null;
  const s = await env.DB.prepare(
    `SELECT s.*, u.name AS user_name, u.auth_sub FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`,
  ).bind(await sha256hex(token)).first();
  if (!s || s.expires_at < now()) return null;
  return s;
}

export async function touchSession(env, s) {
  const t = now();
  if (t - s.last_seen_at < TOUCH_EVERY) return;
  await env.DB.prepare(`UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?`)
    .bind(t, Math.min(s.created_at + SESSION_MAX, t + SESSION_IDLE), s.id_hash).run();
}

async function sessionStatements(env, req, userId, via) {
  const token = randomToken(32), t = now();
  const stmt = env.DB.prepare(
    `INSERT INTO sessions (id_hash, user_id, via, created_at, auth_at, last_seen_at, expires_at, user_agent) VALUES (?,?,?,?,?,?,?,?)`,
  ).bind(await sha256hex(token), userId, via, t, t, t, t + SESSION_IDLE, userAgent(req));
  return { stmt, cookie: setCookie(SID, token) };   // 세션 쿠키 (Max-Age 없음)
}

const clearCookie = (name) => setCookie(name, '', 0);
const event = (env, req, userId, ev) =>
  env.DB.prepare(`INSERT INTO auth_events (user_id, event, ip, user_agent, at) VALUES (?,?,?,?,?)`)
    .bind(userId, ev, clientIp(req), userAgent(req), now());

/* ---------------- 챌린지 (일회성, 5분) ---------------- */

async function putChallenge(env, o) {
  const id = randomToken(16);
  await env.DB.prepare(
    `INSERT INTO auth_challenges (id, challenge, purpose, user_id, user_handle, name, expires_at) VALUES (?,?,?,?,?,?,?)`,
  ).bind(id, o.challenge, o.purpose, o.user_id ?? null, o.user_handle ?? null, o.name ?? null, now() + CHALLENGE_TTL).run();
  return setCookie(CH, id, CHALLENGE_TTL / 1000);
}

async function takeChallenge(req, env, purpose) {
  const id = getCookie(req, CH);
  if (!id || id.length > 64) return null;
  const c = await env.DB.prepare(`DELETE FROM auth_challenges WHERE id = ? AND purpose = ? RETURNING *`).bind(id, purpose).first();
  return c && c.expires_at >= now() ? c : null;
}

/* ---------------- 시도 제한 ---------------- */

async function isLimited(env, req) {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM auth_failures WHERE ip = ? AND at > ?`)
    .bind(clientIp(req), now() - FAIL_WINDOW).first();
  return r.n >= FAIL_MAX;
}

async function failed(env, req, status, error, headers) {
  await env.DB.prepare(`INSERT INTO auth_failures (ip, at) VALUES (?, ?)`).bind(clientIp(req), now()).run();
  return json({ error }, status, headers);
}

const tooMany = () => json({ error: '시도가 너무 많아요. 15분 뒤에 다시 해 주세요.' }, 429);

/* ---------------- 복구 코드 ---------------- */

function newRecoveryCode() {
  const r = crypto.getRandomValues(new Uint8Array(12));
  const s = [...r].map((b) => CROCKFORD[b & 31]).join('');   // 60비트
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
const normCode = (v) => String(v || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');

async function recoveryStatements(env, userId) {
  const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode), t = now();
  const stmts = [env.DB.prepare(`DELETE FROM recovery_codes WHERE user_id = ?`).bind(userId)];
  for (const c of codes)
    stmts.push(env.DB.prepare(`INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?,?,?)`).bind(userId, await sha256hex(normCode(c)), t));
  return { codes, stmts };
}

/* ---------------- 패스키 ---------------- */

const credOf = (row) => ({
  id: row.id,
  publicKey: new Uint8Array(row.public_key),
  counter: row.counter,
  transports: JSON.parse(row.transports || '[]'),
});

const passkeyInsert = (env, userId, info, transports, name) =>
  env.DB.prepare(
    `INSERT INTO passkeys (id, user_id, public_key, counter, transports, device_type, backed_up, name, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(
    info.credential.id, userId, toBuffer(info.credential.publicKey), info.credential.counter,
    JSON.stringify(cleanTransports(transports || info.credential.transports)),
    info.credentialDeviceType, info.credentialBackedUp ? 1 : 0, cleanName(name) || defaultKeyName(transports), now(),
  );

const TRANSPORTS = ['usb', 'nfc', 'ble', 'hybrid', 'internal', 'smart-card', 'cable'];
const cleanTransports = (t) => (Array.isArray(t) ? t.filter((x) => TRANSPORTS.includes(x)) : []);
const toBuffer = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);   // D1 BLOB 바인딩용

function defaultKeyName(transports = []) {
  transports = cleanTransports(transports);
  if (transports.includes('hybrid')) return '휴대폰 패스키';
  if (transports.includes('usb') || transports.includes('nfc')) return '보안 키';
  return '이 기기 패스키';
}

async function verifyAssertion(req, env, ch, response) {
  const row = await env.DB.prepare(`SELECT p.*, u.auth_sub FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.id = ?`)
    .bind(String(response?.id || '')).first();
  if (!row) return null;
  if (ch.user_id && ch.user_id !== row.user_id) return null;                      // 재확인은 본인 패스키만
  if (response.response?.userHandle && response.response.userHandle !== row.auth_sub) return null;
  const { origin, rpID } = rp(req, env);
  const v = await verifyAuthenticationResponse({
    response, expectedChallenge: ch.challenge, expectedOrigin: origin, expectedRPID: rpID,
    credential: credOf(row), requireUserVerification: true,
  });
  if (!v.verified) return null;
  await env.DB.prepare(`UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?`).bind(v.authenticationInfo.newCounter, now(), row.id).run();
  return row;
}

/* ---------------- 라우터 ---------------- */

export async function handleAuth(req, env, url) {
  const { origin, rpID } = rp(req, env);
  const method = req.method, path = url.pathname;

  // 상태를 바꾸는 요청은 같은 출처의 JSON 요청만 받는다 (CSRF 방지, SameSite=Strict와 이중)
  if (method !== 'GET') {
    if (req.headers.get('origin') !== origin) return json({ error: '허용되지 않은 출처예요.' }, 403);
    if (!(req.headers.get('content-type') || '').startsWith('application/json')) return json({ error: 'JSON 요청만 받아요.' }, 415);
  }
  const body = method === 'GET' || method === 'DELETE' ? {} : await req.json().catch(() => ({}));
  const hasUser = async () => !!(await env.DB.prepare(`SELECT 1 AS x FROM users LIMIT 1`).first());

  /* ----- 로그인 전 ----- */

  if (method === 'GET' && path === '/auth/status') {
    const [u, s] = await Promise.all([hasUser(), getSession(req, env)]);
    return json({ setup: !u, setupEnabled: !!env.SETUP_TOKEN, loggedIn: !!s });
  }

  if (method === 'POST' && path === '/auth/setup/options') {
    if (await hasUser()) return json({ error: '이미 설정을 마쳤어요. 로그인해 주세요.' }, 403);
    if (!env.SETUP_TOKEN) return json({ error: '서버에 설정 코드(SETUP_TOKEN)가 없어요. 관리자 안내를 확인해 주세요.' }, 503);
    if (await isLimited(env, req)) return tooMany();
    if (!(await safeEqual(body.token || '', env.SETUP_TOKEN))) return failed(env, req, 401, '설정 코드가 맞지 않아요.');
    const name = cleanName(body.name, 30);
    if (!name) return json({ error: '이름을 적어 주세요.' }, 400);
    const userHandle = randomToken(32);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME, rpID, userName: name, userDisplayName: name, userID: b64uDecode(userHandle),
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    const cookie = await putChallenge(env, { challenge: options.challenge, purpose: 'setup', user_handle: userHandle, name });
    return json(options, 200, { 'set-cookie': cookie });
  }

  if (method === 'POST' && path === '/auth/setup/verify') {
    const ch = await takeChallenge(req, env, 'setup');
    if (!ch) return json({ error: '시간이 지났어요. 처음부터 다시 해 주세요.' }, 400);
    if (await hasUser()) return json({ error: '이미 설정을 마쳤어요.' }, 403);
    let v;
    try {
      v = await verifyRegistrationResponse({
        response: body.response, expectedChallenge: ch.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      });
    } catch { v = { verified: false }; }
    if (!v.verified) return failed(env, req, 400, '패스키를 확인하지 못했어요.');
    const userId = crypto.randomUUID(), t = now();
    const { codes, stmts: rec } = await recoveryStatements(env, userId);
    const sess = await sessionStatements(env, req, userId, 'setup');
    // 한 batch = 한 트랜잭션. 사용자가 이미 있으면 첫 INSERT가 0행이 되고, 이어지는 FK가 실패해 전부 취소된다.
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO users (id, auth_sub, name, created_at) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users)`)
        .bind(userId, ch.user_handle, ch.name, t),
      passkeyInsert(env, userId, v.registrationInfo, body.response?.response?.transports, body.keyName),
      ...seedStatements.map((s) => env.DB.prepare(s).bind(userId, t)),
      ...rec,
      sess.stmt,
      event(env, req, userId, 'setup'),
    ]);
    const h = new Headers();
    h.append('set-cookie', sess.cookie);
    h.append('set-cookie', clearCookie(CH));
    return json({ ok: true, recoveryCodes: codes }, 200, h);
  }

  if (method === 'POST' && path === '/auth/login/options') {
    if (await isLimited(env, req)) return tooMany();
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
    const cookie = await putChallenge(env, { challenge: options.challenge, purpose: 'login' });
    return json(options, 200, { 'set-cookie': cookie });
  }

  if (method === 'POST' && path === '/auth/login/verify') {
    if (await isLimited(env, req)) return tooMany();
    const ch = await takeChallenge(req, env, 'login');
    if (!ch) return json({ error: '시간이 지났어요. 다시 시도해 주세요.' }, 400);
    let row = null;
    try { row = await verifyAssertion(req, env, ch, body.response); } catch { row = null; }
    if (!row) return failed(env, req, 401, '등록된 패스키가 아니거나 확인에 실패했어요.');
    const sess = await sessionStatements(env, req, row.user_id, 'passkey');
    await env.DB.batch([sess.stmt, event(env, req, row.user_id, 'login')]);
    const h = new Headers();
    h.append('set-cookie', sess.cookie);
    h.append('set-cookie', clearCookie(CH));
    return json({ ok: true }, 200, h);
  }

  if (method === 'POST' && path === '/auth/recover') {
    if (await isLimited(env, req)) return tooMany();
    const code = normCode(body.code);
    if (code.length !== 12) return failed(env, req, 400, '복구 코드는 12자리예요.');
    const r = await env.DB.prepare(`UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL RETURNING user_id`)
      .bind(now(), await sha256hex(code)).first();
    if (!r) return failed(env, req, 401, '맞지 않거나 이미 사용한 복구 코드예요.');
    const sess = await sessionStatements(env, req, r.user_id, 'recovery');
    await env.DB.batch([sess.stmt, event(env, req, r.user_id, 'recovery')]);
    const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL`).bind(r.user_id).first();
    return json({ ok: true, remaining: left.n }, 200, { 'set-cookie': sess.cookie });
  }

  if (method === 'POST' && path === '/auth/logout') {
    const s = await getSession(req, env);
    if (s) await env.DB.batch([env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ?`).bind(s.id_hash), event(env, req, s.user_id, 'logout')]);
    return json({ ok: true }, 200, { 'set-cookie': clearCookie(SID) });
  }

  /* ----- 로그인 후 ----- */

  const s = await getSession(req, env);
  if (!s) return json({ error: '로그인이 필요해요.' }, 401);
  const recent = now() - s.auth_at < REAUTH_WINDOW;
  const needReauth = () => json({ error: '보안을 위해 패스키를 한 번 더 확인해 주세요.', reauth: true }, 403);

  if (method === 'GET' && path === '/auth/session') {
    const [keys, left, events, sessions] = await Promise.all([
      env.DB.prepare(`SELECT id, name, device_type, backed_up, transports, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at`).bind(s.user_id).all(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL`).bind(s.user_id).first(),
      env.DB.prepare(`SELECT event, ip, user_agent, at FROM auth_events WHERE user_id = ? ORDER BY at DESC LIMIT 10`).bind(s.user_id).all(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?`).bind(s.user_id, now()).first(),
    ]);
    return json({
      name: s.user_name, via: s.via, recent, sessionExpires: s.expires_at,
      passkeys: keys.results.map((k) => ({ ...k, transports: JSON.parse(k.transports || '[]') })),
      recoveryRemaining: left.n, otherSessions: sessions.n - 1, events: events.results,
    });
  }

  if (method === 'POST' && path === '/auth/reauth/options') {
    if (await isLimited(env, req)) return tooMany();
    const keys = await env.DB.prepare(`SELECT id, transports FROM passkeys WHERE user_id = ?`).bind(s.user_id).all();
    if (!keys.results.length) return json({ error: '등록된 패스키가 없어요. 새 패스키를 먼저 등록해 주세요.' }, 400);
    const options = await generateAuthenticationOptions({
      rpID, userVerification: 'required',
      allowCredentials: keys.results.map((k) => ({ id: k.id, transports: JSON.parse(k.transports || '[]') })),
    });
    const cookie = await putChallenge(env, { challenge: options.challenge, purpose: 'reauth', user_id: s.user_id });
    return json(options, 200, { 'set-cookie': cookie });
  }

  if (method === 'POST' && path === '/auth/reauth/verify') {
    if (await isLimited(env, req)) return tooMany();
    const ch = await takeChallenge(req, env, 'reauth');
    if (!ch || ch.user_id !== s.user_id) return json({ error: '시간이 지났어요. 다시 시도해 주세요.' }, 400);
    let row = null;
    try { row = await verifyAssertion(req, env, ch, body.response); } catch { row = null; }
    if (!row) return failed(env, req, 401, '패스키를 확인하지 못했어요.');
    await env.DB.batch([env.DB.prepare(`UPDATE sessions SET auth_at = ? WHERE id_hash = ?`).bind(now(), s.id_hash), event(env, req, s.user_id, 'reauth')]);
    return json({ ok: true }, 200, { 'set-cookie': clearCookie(CH) });
  }

  if (method === 'POST' && path === '/auth/passkeys/options') {
    if (!recent) return needReauth();
    const keys = await env.DB.prepare(`SELECT id, transports FROM passkeys WHERE user_id = ?`).bind(s.user_id).all();
    const options = await generateRegistrationOptions({
      rpName: RP_NAME, rpID, userName: s.user_name, userDisplayName: s.user_name, userID: b64uDecode(s.auth_sub),
      attestationType: 'none',
      excludeCredentials: keys.results.map((k) => ({ id: k.id, transports: JSON.parse(k.transports || '[]') })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    const cookie = await putChallenge(env, { challenge: options.challenge, purpose: 'add', user_id: s.user_id });
    return json(options, 200, { 'set-cookie': cookie });
  }

  if (method === 'POST' && path === '/auth/passkeys/verify') {
    if (!recent) return needReauth();
    const ch = await takeChallenge(req, env, 'add');
    if (!ch || ch.user_id !== s.user_id) return json({ error: '시간이 지났어요. 다시 시도해 주세요.' }, 400);
    let v;
    try {
      v = await verifyRegistrationResponse({
        response: body.response, expectedChallenge: ch.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      });
    } catch { v = { verified: false }; }
    if (!v.verified) return json({ error: '패스키를 확인하지 못했어요.' }, 400);
    try {
      await env.DB.batch([passkeyInsert(env, s.user_id, v.registrationInfo, body.response?.response?.transports, body.keyName), event(env, req, s.user_id, 'passkey_add')]);
    } catch { return json({ error: '이미 등록된 패스키예요.' }, 409); }
    return json({ ok: true }, 200, { 'set-cookie': clearCookie(CH) });
  }

  const pk = path.match(/^\/auth\/passkeys\/([A-Za-z0-9_-]{1,512})$/);
  if (pk && method === 'PATCH') {
    const name = cleanName(body.name);
    if (!name) return json({ error: '이름을 적어 주세요.' }, 400);
    const r = await env.DB.prepare(`UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?`).bind(name, pk[1], s.user_id).run();
    if (!r.meta.changes) return json({ error: '패스키를 찾지 못했어요.' }, 404);
    await event(env, req, s.user_id, 'passkey_rename').run();
    return json({ ok: true });
  }
  if (pk && method === 'DELETE') {
    if (!recent) return needReauth();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?`).bind(s.user_id).first();
    if (n.n <= 1) return json({ error: '마지막 패스키는 지울 수 없어요. 다른 패스키를 먼저 등록해 주세요.' }, 400);
    const r = await env.DB.prepare(`DELETE FROM passkeys WHERE id = ? AND user_id = ?`).bind(pk[1], s.user_id).run();
    if (!r.meta.changes) return json({ error: '패스키를 찾지 못했어요.' }, 404);
    await event(env, req, s.user_id, 'passkey_delete').run();
    return json({ ok: true });
  }

  if (method === 'POST' && path === '/auth/recovery-codes') {
    if (!recent) return needReauth();
    const { codes, stmts } = await recoveryStatements(env, s.user_id);
    await env.DB.batch([...stmts, event(env, req, s.user_id, 'codes_regen')]);
    return json({ ok: true, recoveryCodes: codes });
  }

  if (method === 'POST' && path === '/auth/logout-all') {
    await env.DB.batch([env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(s.user_id), event(env, req, s.user_id, 'logout_all')]);
    return json({ ok: true }, 200, { 'set-cookie': clearCookie(SID) });
  }

  return json({ error: 'not_found' }, 404);
}

// 매일 한 번: 만료된 세션·챌린지, 오래된 실패 기록, 1년 지난 인증 이력 정리
export async function cleanup(env) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(t),
    env.DB.prepare(`DELETE FROM auth_challenges WHERE expires_at < ?`).bind(t),
    env.DB.prepare(`DELETE FROM auth_failures WHERE at < ?`).bind(t - DAY),
    env.DB.prepare(`DELETE FROM auth_events WHERE at < ?`).bind(t - 365 * DAY),
  ]);
}
