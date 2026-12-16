// 브라우저 패스키(WebAuthn) 도우미: 서버가 준 JSON 옵션 ↔ 브라우저 API 변환, /auth API 호출

const toBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)).buffer;
const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const supported = () => !!(window.PublicKeyCredential && navigator.credentials?.create);

export async function api(path, body, method = 'POST') {
  const r = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || '요청을 처리하지 못했어요.'), { status: r.status, data });
  return data;
}

async function createCredential(o) {
  const publicKey = {
    ...o,
    challenge: toBuf(o.challenge),
    user: { ...o.user, id: toBuf(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: toBuf(c.id) })),
  };
  const c = await navigator.credentials.create({ publicKey });
  return {
    id: c.id,
    rawId: toB64u(c.rawId),
    type: c.type,
    authenticatorAttachment: c.authenticatorAttachment || undefined,
    clientExtensionResults: c.getClientExtensionResults(),
    response: {
      clientDataJSON: toB64u(c.response.clientDataJSON),
      attestationObject: toB64u(c.response.attestationObject),
      transports: c.response.getTransports ? c.response.getTransports() : [],
    },
  };
}

async function getCredential(o) {
  const publicKey = {
    ...o,
    challenge: toBuf(o.challenge),
    allowCredentials: (o.allowCredentials || []).map((c) => ({ ...c, id: toBuf(c.id) })),
  };
  const c = await navigator.credentials.get({ publicKey });
  return {
    id: c.id,
    rawId: toB64u(c.rawId),
    type: c.type,
    authenticatorAttachment: c.authenticatorAttachment || undefined,
    clientExtensionResults: c.getClientExtensionResults(),
    response: {
      clientDataJSON: toB64u(c.response.clientDataJSON),
      authenticatorData: toB64u(c.response.authenticatorData),
      signature: toB64u(c.response.signature),
      userHandle: c.response.userHandle ? toB64u(c.response.userHandle) : undefined,
    },
  };
}

// 패스키 등록: optionsPath에서 옵션을 받아 만들고 verifyPath로 보낸다
export async function register(optionsPath, verifyPath, optionsBody = {}, verifyBody = {}) {
  const options = await api(optionsPath, optionsBody);
  const response = await createCredential(options);
  return api(verifyPath, { ...verifyBody, response });
}

// 패스키 인증 (로그인·재확인)
export async function authenticate(optionsPath, verifyPath) {
  const options = await api(optionsPath, {});
  const response = await getCredential(options);
  return api(verifyPath, { response });
}

// 브라우저 오류를 사람이 읽을 말로
export function explain(e) {
  if (e?.name === 'NotAllowedError') return '패스키 확인이 취소됐거나 시간이 지났어요. 다시 시도해 주세요.';
  if (e?.name === 'InvalidStateError') return '이 기기에는 이미 이 계정의 패스키가 있어요.';
  if (e?.name === 'SecurityError') return '이 주소에서는 패스키를 쓸 수 없어요. HTTPS 주소로 접속해 주세요.';
  if (e?.name === 'NotSupportedError') return '이 브라우저나 기기는 패스키를 지원하지 않아요.';
  return e?.message || '문제가 생겼어요. 다시 시도해 주세요.';
}
