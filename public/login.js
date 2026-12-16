import { api, authenticate, explain, register, supported } from '/webauthn.js';

const $ = (s) => document.querySelector(s);
const views = ['load', 'nosupport', 'login', 'recover', 'setup', 'nosetup', 'codes', 'recovered'];
function show(v) {
  for (const x of views) $('#v-' + x).hidden = x !== v;
  const f = $('#v-' + v).querySelector('input:not([type=checkbox])');
  if (f && v !== 'load') f.focus();
}
const busy = (btn, on, label) => { btn.disabled = on; if (label) btn.lastChild.textContent = on ? '확인하는 중…' : label; };

document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-go]');
  if (g) show(g.dataset.go);
});

// 로그인
$('#loginBtn').onclick = async () => {
  const b = $('#loginBtn'), err = $('#loginErr');
  err.textContent = '';
  busy(b, true, '패스키로 로그인');
  try {
    await authenticate('/auth/login/options', '/auth/login/verify');
    location.replace('/');
  } catch (e) { err.textContent = explain(e); }
  busy(b, false, '패스키로 로그인');
};

// 복구 코드
$('#v-recover').onsubmit = async (ev) => {
  ev.preventDefault();
  const b = $('#recBtn'), err = $('#recErr');
  err.textContent = '';
  b.disabled = true;
  try {
    const r = await api('/auth/recover', { code: $('#code').value });
    $('#recLeft').textContent = `남은 복구 코드는 ${r.remaining}개예요.${r.remaining <= 3 ? ' 보안 설정에서 새 복구 코드를 만들어 두세요.' : ''}`;
    show('recovered');
  } catch (e) { err.textContent = explain(e); }
  b.disabled = false;
};

// 최초 설정
let codes = [];
$('#v-setup').onsubmit = async (ev) => {
  ev.preventDefault();
  const b = $('#setupBtn'), err = $('#setupErr');
  err.textContent = '';
  b.disabled = true;
  try {
    const r = await register('/auth/setup/options', '/auth/setup/verify', { name: $('#name').value, token: $('#token').value });
    codes = r.recoveryCodes;
    $('#codes').replaceChildren(...codes.map((c) => Object.assign(document.createElement('li'), { textContent: c })));
    show('codes');
  } catch (e) { err.textContent = explain(e); }
  b.disabled = false;
};

$('#kept').onchange = (e) => { $('#startBtn').disabled = !e.target.checked; };
$('#startBtn').onclick = () => location.replace('/');
$('#copyCodes').onclick = async () => {
  try { await navigator.clipboard.writeText(codes.join('\n')); $('#copyCodes').textContent = '복사했어요'; }
  catch { $('#copyCodes').textContent = '복사가 막혀 있어요'; }
};
$('#saveCodes').onclick = () => {
  const text = `나의 재무 ERP 복구 코드 (${location.host})\n각 코드는 한 번만 쓸 수 있어요.\n\n${codes.join('\n')}\n`;
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: 'pas-recovery-codes.txt',
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// 시작
(async () => {
  try {
    const s = await api('/auth/status', null, 'GET');
    if (s.loggedIn) return location.replace('/');
    if (!supported()) return show(s.setup ? 'nosetup' : 'nosupport');
    if (s.setup) return show(s.setupEnabled ? 'setup' : 'nosetup');
    show('login');
  } catch {
    $('#v-load').innerHTML = '<h2>서버에 연결하지 못했어요</h2><p class="sub">잠시 후 새로고침해 주세요.</p>';
  }
})();
