// 장부 데이터 API (D1)
//
// 앱 화면이 쓰는 형태 그대로 주고받는다.
//   전표   {id, date, no, kind, memo, lines:[{acc, dc, amt, party, desc, cc}], f, ts, rev, tags:[프로젝트 태그]}
//   계정   {code, name, cls, pay, party, closed, closedOn, created, note, dcc, sys}
//   센터   {code, name, type, closed, closedOn, created, note, sys}
//   마감   {period, lines, entries, d, c, at}
//   설정   {budgets: {계정코드: 월 금액}, ccBudgets: {관리센터코드: 금액}, ccPer: {관리센터코드: 'y'},
//           tagBudgets: {태그: 총액}, tagPlans: {태그: [시작일, 종료일]}, ccAssign: {비용중심점: 책임중심점 | '-'}}
//
// 원칙
//   · 모든 쿼리는 세션의 user_id로만 조회·기록한다.
//   · 장부 규칙(대차 일치, 마감 잠금, 역분개 연결)은 앱과 별도로 여기서 다시 검사하고, D1 트리거가 한 번 더 막는다.
//   · 여러 행을 쓰는 작업은 D1 batch(한 트랜잭션)로 한 번에 실행한다.
//   · 전표 목록 JSON은 D1(SQLite)이 만들고 Worker는 이어 붙이기만 한다. 무료 플랜의 요청당 CPU 10ms를 넘지 않게 하기 위해서다.
//   · 금액·거래처·적요는 로그에 남기지 않는다.

import { aiCleanup, handleAi } from './ai.js';
import { json } from './util.js';

const DAY = 24 * 3600e3;
const SYNC_MAX_AGE = 60 * DAY;      // 이보다 오래 동기화하지 않은 기기는 전체를 다시 받는다
const TOMBSTONE_KEEP = 90 * DAY;    // 삭제 기록 보관 기간 (SYNC_MAX_AGE보다 길어야 한다)
const CURSOR_MARGIN = 10e3;         // 동기화 기준 시각 여유 (처리 중이던 쓰기를 놓치지 않도록)
const MAX_BODY = 1_500_000;
const MAX_AMT = 1e13;               // 10조 원
const MAX_LINES = 200;
const IMPORT_MAX = 300;             // 가져오기 한 번에 받는 전표 수

const CODE = /^[0-9A-Za-z_-]{1,12}$/;
// 계정·관리센터 코드: 네 자리 숫자 XYZZ. 첫째 자리 = 분류(계정 1 자산 2 부채 3 자본 4 수익 5 비용 / 센터 1 책임중심점 2 비용중심점),
// XY00 = 계정·센터, XYZZ(ZZ = 01~99) = XY00의 세부. 세부를 만들려면 XY00이 먼저 있어야 한다.
const CODE4 = /^[1-9][0-9]{3}$/;
const FIRST = { A: '1', L: '2', Q: '3', R: '4', X: '5', P: '1', C: '2' };
const parentOf = (c) => (CODE4.test(c) && c.slice(2) !== '00' ? c.slice(0, 2) + '00' : '');
const kidsGlob = (c) => c.slice(0, 2) + '[0-9][0-9]';  // 자신(XY00)은 쿼리에서 뺀다
const ID = /^[0-9A-Za-z_-]{1,40}$/;
const NO = /^[0-9A-Za-z_-]{1,20}$/;
const YM = /^\d{4}-(0[1-9]|1[0-2])$/;
// 프로젝트 태그: '#' 없이 1~30자, 공백·'#'·쉼표 없이. 전표 하나에 10개까지.
// '여행/오사카'처럼 '/'로 계층을 만든다(빈 칸 없이). 한 전표에는 같은 프로젝트(첫 마디)의 태그를 하나만 단다.
const TAG = /^(?=.{1,30}$)[^\s#,/]+(?:\/[^\s#,/]+)*$/u;
const tagRoot = (t) => t.split('/')[0];
const MAX_TAGS = 10;
const KINDS = new Set(['exp', 'inc', 'xfer', 'split', 'settle', 'manual', 'open', 'val', 'rev']);

class ApiError extends Error {
  constructor(status, message, code = 'invalid') { super(message); this.status = status; this.code = code; }
}
const bad = (m) => new ApiError(400, m, 'invalid');
const conflict = (m, code = 'conflict') => new ApiError(409, m, code);
const LOCKED = (lock) => conflict(`${ymLabel(lock)}까지 마감됐어요. 그 이전 날짜로는 전표를 추가·수정·삭제할 수 없어요.`, 'locked');

const ymLabel = (ym) => (ym ? `${ym.slice(0, 4)}년 ${Number(ym.slice(5))}월` : '');
const addM = (ym, k) => {
  let [y, m] = ym.split('-').map(Number);
  m += k; y += Math.floor((m - 1) / 12); m = ((m - 1) % 12 + 12) % 12 + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
};
const validDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
  && !Number.isNaN(Date.parse(d + 'T00:00:00Z')) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;
// 세계 어느 시간대에서든 이미 시작된 달까지만 마감할 수 있다 (UTC+14 기준)
const latestStartedMonth = () => new Date(Date.now() + 14 * 3600e3).toISOString().slice(0, 7);

function text(v, max, label) {
  const s = String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (s.length > max) throw bad(`${label}은(는) ${max}자까지 적을 수 있어요.`);
  return s;
}
const bool = (v) => (v ? 1 : 0);
const str = (v) => (v == null ? '' : String(v));
const amount = (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_AMT ? n : 0;
};

/* ---------------- SQL ---------------- */

// 전표 한 건을 앱 형태 JSON 문자열로 만든다. journal_entries 별칭은 e.
// (서브쿼리 결과는 JSON 표시가 사라지므로 json()으로 다시 감싼다)
const ENTRY_JSON = `json_object(
  'id', e.id, 'date', e.entry_date, 'no', e.entry_no, 'kind', e.kind, 'memo', e.memo,
  'ts', e.created_at, 'rev', e.reverses_id, 'f', json(e.input_json), 'tags', json(e.tags),
  'lines', json((SELECT json_group_array(json_object(
      'acc', l.account, 'dc', l.dc, 'amt', l.amount, 'party', l.party, 'desc', l.descr, 'cc', COALESCE(l.cc, '')))
    FROM (SELECT * FROM journal_lines WHERE entry_id = e.id ORDER BY line_no) l)))`;

// ?1 user_id, ?2 now, ?3 [전표] JSON
const INSERT_ENTRIES = `INSERT INTO journal_entries
  (id, user_id, entry_date, entry_no, kind, memo, reverses_id, input_json, tags, created_at, updated_at)
  SELECT json_extract(value, '$.id'), ?1, json_extract(value, '$.date'), json_extract(value, '$.no'),
         json_extract(value, '$.kind'), json_extract(value, '$.memo'), json_extract(value, '$.rev'),
         json_extract(value, '$.f'), json(json_extract(value, '$.tags')), json_extract(value, '$.ts'), ?2
  FROM json_each(?3)`;

// ?1 user_id, ?2 [전표] JSON — 각 전표의 lines를 행 번호 순서대로 넣는다
const INSERT_LINES = `INSERT INTO journal_lines
  (entry_id, line_no, user_id, entry_date, account, dc, amount, cc, party, descr)
  SELECT json_extract(e.value, '$.id'), l.key + 1, ?1, json_extract(e.value, '$.date'),
         json_extract(l.value, '$.acc'), json_extract(l.value, '$.dc'), json_extract(l.value, '$.amt'),
         NULLIF(json_extract(l.value, '$.cc'), ''), json_extract(l.value, '$.party'), json_extract(l.value, '$.desc')
  FROM json_each(?2) e, json_each(e.value, '$.lines') l`;

// ?1 user_id, ?2 now, ?3 [계정] JSON (DB 열 이름). 기존 계정의 분류(cls)·생성일·고정 여부는 바꾸지 않는다.
const UPSERT_ACCOUNTS = `INSERT INTO accounts
  (user_id, code, name, cls, is_pay, is_party, default_cc, closed, closed_on, created_on, is_system, note, icon, updated_at)
  SELECT ?1, json_extract(value, '$.code'), json_extract(value, '$.name'), json_extract(value, '$.cls'),
         json_extract(value, '$.is_pay'), json_extract(value, '$.is_party'), json_extract(value, '$.default_cc'),
         json_extract(value, '$.closed'), json_extract(value, '$.closed_on'), json_extract(value, '$.created_on'),
         json_extract(value, '$.is_system'), json_extract(value, '$.note'), json_extract(value, '$.icon'), ?2
  FROM json_each(?3) WHERE true
  ON CONFLICT (user_id, code) DO UPDATE SET
    name = excluded.name, is_pay = excluded.is_pay, is_party = excluded.is_party, default_cc = excluded.default_cc,
    closed = excluded.closed, closed_on = excluded.closed_on, note = excluded.note, icon = excluded.icon, updated_at = excluded.updated_at`;

const UPSERT_CCS = `INSERT INTO cost_centers (user_id, code, name, type, closed, closed_on, created_on, note, updated_at)
  SELECT ?1, json_extract(value, '$.code'), json_extract(value, '$.name'), json_extract(value, '$.type'),
         json_extract(value, '$.closed'), json_extract(value, '$.closed_on'), json_extract(value, '$.created_on'),
         json_extract(value, '$.note'), ?2
  FROM json_each(?3) WHERE true
  ON CONFLICT (user_id, code) DO UPDATE SET
    name = excluded.name, closed = excluded.closed, closed_on = excluded.closed_on, note = excluded.note, updated_at = excluded.updated_at`;

const ACCOUNT_COLS = `code, name, cls, is_pay, is_party, default_cc, is_system, closed_on, created_on, note, icon`;
const CC_COLS = `code, name, type, is_system, closed_on, created_on, note`;
const CLOSE_COLS = `period, line_count, entry_count, debit_total, credit_total, closed_at`;

const span = (r) => ({ closed: !!r.closed_on, closedOn: r.closed_on || '', created: r.created_on || '' });
const accountOut = (r) => ({
  code: r.code, name: r.name, cls: r.cls, pay: !!r.is_pay, party: !!r.is_party, ...span(r), note: r.note,
  sys: !!r.is_system, icon: r.icon || '', ...(r.cls === 'R' || r.cls === 'X' ? { dcc: r.default_cc || '' } : {}),
});
const ccOut = (r) => ({ code: r.code, name: r.name, type: r.type, ...span(r), note: r.note, sys: !!r.is_system });
const closeOut = (r) => ({
  period: r.period, lines: r.line_count, entries: r.entry_count, d: r.debit_total, c: r.credit_total, at: r.closed_at,
});
const kv = (rows) => Object.fromEntries(rows.map((r) => [r.k, r.amount]));
// 설정 = 예산과 프로젝트 일정. bootstrap·changes가 같은 쿼리를 쓴다.
//  ccBudgets {센터: 금액} + ccPer {센터: 'y'} (연 예산인 센터만. 나머지는 월 예산)
//  tagPlans {태그: [시작일, 종료일]}
//  ccAssign {비용중심점: 책임중심점} — '-'는 상위 배정을 따르지 않는 하위 센터(배정 안 함)
//  dash [타일…] — 대시보드 배치. null이면 기본 배치
//  budgets(계정별 예산)는 화면에서 더 쓰지 않지만 지난 백업과 맞추려고 그대로 주고받는다.
const settingsQ = (env, uid) => [
  env.DB.prepare(`SELECT account AS k, amount FROM budgets WHERE user_id = ?`).bind(uid),
  env.DB.prepare(`SELECT cc AS k, amount, per FROM cc_budgets WHERE user_id = ?`).bind(uid),
  env.DB.prepare(`SELECT tag AS k, amount FROM tag_budgets WHERE user_id = ?`).bind(uid),
  env.DB.prepare(`SELECT tag, start_date, end_date FROM tag_plans WHERE user_id = ?`).bind(uid),
  env.DB.prepare(`SELECT cc, owner FROM cc_assign WHERE user_id = ?`).bind(uid),
  env.DB.prepare(`SELECT layout FROM dashboards WHERE user_id = ?`).bind(uid),
];
const settingsOut = (b, cb, tb, tp, ca, da) => ({
  budgets: kv(b.results),
  ccBudgets: kv(cb.results),
  ccPer: Object.fromEntries(cb.results.filter((r) => r.per === 'y').map((r) => [r.k, 'y'])),
  tagBudgets: kv(tb.results),
  tagPlans: Object.fromEntries(tp.results.map((r) => [r.tag, [r.start_date, r.end_date]])),
  ccAssign: Object.fromEntries(ca.results.map((r) => [r.cc, r.owner || '-'])),
  dash: da.results[0] ? JSON.parse(da.results[0].layout) : null,
});

function audit(env, uid, entity, id, action, after, t) {
  return env.DB.prepare(
    `INSERT INTO audit_log (user_id, entity, entity_id, action, after_json, at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(uid, entity, id, action, after == null ? null : JSON.stringify(after), t);
}
function tombstone(env, uid, entity, key, t) {
  return env.DB.prepare(
    `INSERT INTO deleted_rows (user_id, entity, key, at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, entity, key) DO UPDATE SET at = excluded.at`,
  ).bind(uid, entity, key, t);
}
const untomb = (env, uid, entity, key) =>
  env.DB.prepare(`DELETE FROM deleted_rows WHERE user_id = ? AND entity = ? AND key = ?`).bind(uid, entity, key);

const lockOf = async (env, uid) =>
  (await env.DB.prepare(`SELECT MAX(period) AS p FROM period_closes WHERE user_id = ?`).bind(uid).first())?.p || '';

// D1 오류 문구를 사용자 안내로 바꾼다. 원문(금액 등 포함 가능)은 기록하지 않는다.
function dbError(e, lock) {
  const m = String((e && e.message) || '');
  if (m.includes('period_closed')) return LOCKED(lock || '');
  if (m.includes('close_not_contiguous')) return conflict('마감은 첫 달부터 한 달씩 순서대로 할 수 있어요.');
  if (m.includes('reopen_latest_first')) return conflict('마감 취소는 가장 최근에 마감한 달부터 할 수 있어요.');
  if (m.includes('UNIQUE') && m.includes('entry_no')) return conflict('같은 전표번호가 이미 있어요. 다시 저장해 주세요.');
  if (m.includes('CHECK') && m.includes('debit_total')) return conflict('차변과 대변 합계가 달라 마감할 수 없어요.');
  if (m.includes('FOREIGN KEY')) return conflict('없는 계정·관리센터나 원전표를 가리키고 있거나, 다른 데이터가 쓰고 있어요.');
  return null;
}

/* ---------------- 검증 ---------------- */

function normEntry(b, id) {
  if (!ID.test(String(id || ''))) throw bad('전표 ID가 올바르지 않아요.');
  if (!b || typeof b !== 'object') throw bad('전표 내용이 없어요.');
  const date = b.date;
  if (!validDate(date)) throw bad('날짜가 올바르지 않아요.');
  const kind = String(b.kind || '');
  if (!KINDS.has(kind)) throw bad('전표 유형이 올바르지 않아요.');
  const no = b.no == null || b.no === '' ? '' : String(b.no);
  if (no && !NO.test(no)) throw bad('전표번호가 올바르지 않아요.');
  const rev = b.rev == null || b.rev === '' ? null : String(b.rev);
  if ((kind === 'rev') !== !!rev) throw bad('역분개 전표는 원전표를 하나 가리켜야 해요.');
  if (rev && (!ID.test(rev) || rev === id)) throw bad('원전표 ID가 올바르지 않아요.');
  if (!Array.isArray(b.lines) || b.lines.length < 2 || b.lines.length > MAX_LINES) throw bad(`전표는 2줄 이상 ${MAX_LINES}줄 이하여야 해요.`);
  let d = 0, c = 0;
  const lines = b.lines.map((l) => {
    if (!l || typeof l !== 'object') throw bad('전표 행이 올바르지 않아요.');
    const acc = String(l.acc || ''), dc = l.dc, amt = amount(l.amt), cc = l.cc == null ? '' : String(l.cc);
    if (!CODE.test(acc)) throw bad('계정코드가 올바르지 않아요.');
    if (dc !== 'D' && dc !== 'C') throw bad('차대 구분은 D 또는 C여야 해요.');
    if (!amt) throw bad('금액은 1원 이상의 정수여야 해요.');
    if (cc && !CODE.test(cc)) throw bad('관리센터 코드가 올바르지 않아요.');
    if (dc === 'D') d += amt; else c += amt;
    return { acc, dc, amt, party: text(l.party, 100, '거래처'), desc: text(l.desc, 200, '적요'), cc };
  });
  if (d !== c) throw bad('차변과 대변 합계가 달라요.');
  let f = null;
  if (b.f != null) {
    if (typeof b.f !== 'object' || Array.isArray(b.f)) throw bad('간편 입력 원본이 올바르지 않아요.');
    f = JSON.stringify(b.f);
    if (f.length > 8000) throw bad('간편 입력 원본이 너무 길어요.');
  }
  const ts = Number.isSafeInteger(b.ts) && b.ts > 0 ? b.ts : Date.now();
  return { id, date, no, kind, memo: text(b.memo, 200, '메모'), lines, f, ts, rev, tags: normTags(b.tags) };
}
function normTags(v) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw bad('태그가 올바르지 않아요.');
  const out = [];
  for (const x of v) {
    const t = String(x ?? '').trim().replace(/^#/, '');
    if (!TAG.test(t)) throw bad('태그는 공백·#·쉼표 없이 30자까지 적을 수 있어요. 계층은 여행/오사카처럼 / 로 나눠요.');
    if (out.includes(t)) continue;
    const dup = out.find((o) => tagRoot(o) === tagRoot(t));
    if (dup) throw bad(`같은 프로젝트의 태그는 전표 하나에 하나만 달 수 있어요: #${dup}, #${t}`);
    out.push(t);
  }
  if (out.length > MAX_TAGS) throw bad(`태그는 전표 하나에 ${MAX_TAGS}개까지 달 수 있어요.`);
  return out;
}
const entryOut = (e) => ({ ...e, f: e.f == null ? null : JSON.parse(e.f) });

// 앱이 직접 쓰는 고정 계정: 현금(기본 결제수단)·미수금(정산)·기초순자산(기초잔액의 상대 계정)
const CASH = '1100', RECV = '1500', FIXED = new Set([CASH, RECV, '3100']);
// 세계 어느 시간대에서든 이미 시작된 날까지 (UTC+14 기준)
const latestDay = () => new Date(Date.now() + 14 * 3600e3).toISOString().slice(0, 10);
const todayKr = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
// 생성일과 사용 중지일. 날짜 없이 closed만 온 것(예전 화면·백업)은 오늘 중지한 것으로 본다
function normSpan(b) {
  const closed_on = b.closedOn ? String(b.closedOn) : b.closed ? todayKr() : null;
  if (closed_on && (!validDate(closed_on) || closed_on > latestDay())) throw bad('사용 중지일은 오늘까지의 날짜로 골라 주세요.');
  const created_on = b.created ? String(b.created) : todayKr();
  if (!validDate(created_on)) throw bad('생성일이 올바르지 않아요.');
  return { closed: bool(closed_on), closed_on, created_on };
}

function normAccount(b, code, prevCls) {
  if (!CODE.test(String(code || ''))) throw bad('계정코드는 네 자리 숫자로 적어 주세요.');
  const cls = prevCls || String(b.cls || '');
  if (!'ALQRX'.includes(cls) || cls.length !== 1) throw bad('계정 분류가 올바르지 않아요.');
  if (!prevCls && !CODE4.test(code)) throw bad('계정코드는 네 자리 숫자로 적어 주세요.');
  if (!prevCls && code[0] !== FIRST[cls]) throw bad(`이 분류의 계정코드는 ${FIRST[cls]}로 시작해요.`);
  const name = text(b.name, 30, '계정과목명').trim();
  if (!name) throw bad('계정과목명을 적어 주세요.');
  const bl = cls === 'A' || cls === 'L', rx = cls === 'R' || cls === 'X';
  const dcc = rx && b.dcc ? String(b.dcc) : '';
  if (dcc && !CODE.test(dcc)) throw bad('기본 관리센터 코드가 올바르지 않아요.');
  const icon = b.icon == null ? '' : String(b.icon);
  if (!/^[a-z0-9-]{0,24}$/.test(icon)) throw bad('아이콘 이름이 올바르지 않아요.');
  return {
    code, name, cls, is_pay: bool(bl && (b.pay || code === CASH)), is_party: bool(bl && (b.party || code === RECV)), default_cc: dcc || null,
    is_system: bool(FIXED.has(code)), ...normSpan(b), note: text(b.note, 80, '메모'), icon,
  };
}

function normCc(b, code, prevType) {
  if (!CODE.test(String(code || ''))) throw bad('센터코드는 네 자리 숫자로 적어 주세요.');
  const type = prevType || String(b.type || '');
  if (type !== 'C' && type !== 'P') throw bad('관리센터 유형이 올바르지 않아요.');
  if (!prevType && !CODE4.test(code)) throw bad('센터코드는 네 자리 숫자로 적어 주세요.');
  if (!prevType && code[0] !== FIRST[type]) throw bad(`${type === 'P' ? '책임중심점' : '비용중심점'} 코드는 ${FIRST[type]}로 시작해요.`);
  const name = text(b.name, 30, '센터명').trim();
  if (!name) throw bad('센터명을 적어 주세요.');
  return { code, name, type, ...normSpan(b), note: text(b.note, 80, '메모') };
}

// 새로 만드는 세부 코드(XYZZ)의 상위(XY00)가 있는지 확인한다. extra = 같은 요청으로 함께 만드는 코드
async function checkParents(env, uid, table, codes, extra = new Set()) {
  const need = [...new Set(codes.map(parentOf).filter((p) => p && !extra.has(p)))];
  if (!need.length) return;
  const r = await env.DB.prepare(`SELECT value AS code FROM json_each(?2) WHERE value NOT IN (SELECT code FROM ${table} WHERE user_id = ?1)`)
    .bind(uid, JSON.stringify(need)).all();
  if (r.results.length) throw bad(`상위 코드 ${r.results[0].code}이(가) 먼저 있어야 해요.`);
}

// 전표들이 가리키는 계정·관리센터가 모두 있는지 확인한다
async function checkRefs(env, uid, entries) {
  const accs = new Set(), ccs = new Set();
  for (const e of entries) for (const l of e.lines) { accs.add(l.acc); if (l.cc) ccs.add(l.cc); }
  const [a, c] = await env.DB.batch([
    env.DB.prepare(`SELECT value AS code FROM json_each(?2) WHERE value NOT IN (SELECT code FROM accounts WHERE user_id = ?1)`)
      .bind(uid, JSON.stringify([...accs])),
    env.DB.prepare(`SELECT value AS code FROM json_each(?2) WHERE value NOT IN (SELECT code FROM cost_centers WHERE user_id = ?1)`)
      .bind(uid, JSON.stringify([...ccs])),
  ]);
  if (a.results.length) throw bad(`없는 계정코드예요: ${a.results.map((r) => r.code).slice(0, 5).join(', ')}`);
  if (c.results.length) throw bad(`없는 관리센터 코드예요: ${c.results.map((r) => r.code).slice(0, 5).join(', ')}`);
}

// 사용 중지일보다 뒤 날짜의 전표에는 쓸 수 없다 (중지일 당일까지는 된다. 역분개는 부르지 않는다)
async function checkOpen(env, uid, e) {
  const q = (table) => env.DB.prepare(
    `SELECT name, closed_on FROM ${table} WHERE user_id = ?1 AND closed_on < ?2 AND code IN (SELECT value FROM json_each(?3)) LIMIT 1`);
  const [a, c] = await env.DB.batch([
    q('accounts').bind(uid, e.date, JSON.stringify(e.lines.map((l) => l.acc))),
    q('cost_centers').bind(uid, e.date, JSON.stringify(e.lines.map((l) => l.cc).filter(Boolean))),
  ]);
  const x = a.results[0] || c.results[0];
  if (x) throw bad(`${x.name}은(는) ${x.closed_on}에 사용 중지됐어요. 날짜를 확인하거나 다른 항목을 골라 주세요.`);
}

// 사용 중지·다시 사용을 할 수 있는지 확인한다. prev = 저장된 행(없으면 새 항목), x = 저장할 행
async function checkSpan(env, uid, table, prev, x) {
  const acc = table === 'accounts', what = acc ? '계정' : '센터', kids = acc ? '세부계정' : '세부 센터', up = parentOf(x.code);
  if (!x.closed_on) {
    if (!up || (prev && !prev.closed_on)) return;
    const p = await env.DB.prepare(`SELECT closed_on FROM ${table} WHERE user_id = ? AND code = ?`).bind(uid, up).first();
    if (p?.closed_on) throw conflict(`상위 ${what} ${up}이(가) 사용 중지 상태예요. 상위부터 다시 사용해 주세요.`);
    return;
  }
  if (acc && FIXED.has(x.code)) throw conflict('현금·미수금·기초순자산은 사용 중지할 수 없어요.');
  if (prev && prev.closed_on === x.closed_on) return;
  const [kidR, lastR, balR] = await env.DB.batch([
    env.DB.prepare(`SELECT 1 AS x FROM ${table} WHERE user_id = ? AND code GLOB ? AND code <> ? AND closed_on IS NULL LIMIT 1`).bind(uid, kidsGlob(x.code), x.code),
    env.DB.prepare(`SELECT MAX(l.entry_date) AS d FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
                    WHERE l.user_id = ?1 AND l.${acc ? 'account' : 'cc'} = ?2 AND e.kind <> 'rev'`).bind(uid, x.code),
    env.DB.prepare(`SELECT COALESCE(SUM(CASE dc WHEN 'D' THEN amount ELSE -amount END), 0) AS v FROM journal_lines WHERE user_id = ? AND account = ?`)
      .bind(uid, acc && 'ALQ'.includes(x.cls) ? x.code : ''),
  ]);
  if (x.code.slice(2) === '00' && kidR.results.length) throw conflict(`사용 중인 ${kids}이(가) 있어요. ${kids}부터 사용 중지해 주세요.`);
  if (balR.results[0].v) throw conflict('잔액이 남아 있어요. 잔액을 0원으로 만든 뒤 사용 중지해 주세요.');
  const d = lastR.results[0].d;
  if (d && d > x.closed_on) throw conflict(`${d}에 쓴 전표가 있어요. 사용 중지일을 그날이나 그 뒤로 골라 주세요.`);
}

async function nextNo(env, uid, date, taken) {
  const p = date.replace(/-/g, '');
  const r = await env.DB.prepare(
    `SELECT COALESCE(MAX(CAST(substr(entry_no, 10) AS INTEGER)), 0) AS m FROM journal_entries WHERE user_id = ? AND entry_no LIKE ?`,
  ).bind(uid, p + '-%').first();
  let n = (r?.m || 0) + 1;
  while (taken && taken.has(`${p}-${String(n).padStart(3, '0')}`)) n++;
  return `${p}-${String(n).padStart(3, '0')}`;
}

/* ---------------- 읽기 ---------------- */

async function bootstrap(env, uid) {
  const t = Date.now();
  const [a, c, cl, m, b, cb, tb, tp, ca, da] = await env.DB.batch([
    env.DB.prepare(`SELECT ${ACCOUNT_COLS} FROM accounts WHERE user_id = ?`).bind(uid),
    env.DB.prepare(`SELECT ${CC_COLS} FROM cost_centers WHERE user_id = ?`).bind(uid),
    env.DB.prepare(`SELECT ${CLOSE_COLS} FROM period_closes WHERE user_id = ? ORDER BY period`).bind(uid),
    env.DB.prepare(`SELECT substr(entry_date, 1, 7) AS ym, COUNT(*) AS n FROM journal_entries WHERE user_id = ? GROUP BY ym ORDER BY ym`).bind(uid),
    ...settingsQ(env, uid),
  ]);
  return json({
    cursor: t - CURSOR_MARGIN,
    coa: a.results.map(accountOut),
    cc: c.results.map(ccOut),
    close: cl.results.map(closeOut),
    settings: settingsOut(b, cb, tb, tp, ca, da),
    months: m.results.map((r) => [r.ym, r.n]),
  });
}

// 전표 JSON은 SQLite가 만든 문자열을 그대로 잇는다
const rawJson = (s) => new Response(s, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

async function entries(env, uid, url) {
  const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
  if (!YM.test(from) || !YM.test(to) || from > to) throw bad('기간이 올바르지 않아요.');
  const r = await env.DB.prepare(
    `SELECT ${ENTRY_JSON} AS j FROM journal_entries e
     WHERE e.user_id = ?1 AND e.entry_date BETWEEN ?2 || '-01' AND ?3 || '-31' ORDER BY e.entry_date, e.entry_no`,
  ).bind(uid, from, to).all();
  return rawJson('{"entries":[' + r.results.map((x) => x.j).join(',') + ']}');
}

async function changes(env, uid, url) {
  const t = Date.now();
  const since = Number(url.searchParams.get('since'));
  if (!Number.isSafeInteger(since) || since <= 0 || t - since > SYNC_MAX_AGE) return json({ reload: true });
  const [e, a, c, del, cl, b, cb, tb, tp, ca, da] = await env.DB.batch([
    env.DB.prepare(`SELECT ${ENTRY_JSON} AS j FROM journal_entries e WHERE e.user_id = ?1 AND e.updated_at > ?2`).bind(uid, since),
    env.DB.prepare(`SELECT ${ACCOUNT_COLS} FROM accounts WHERE user_id = ? AND updated_at > ?`).bind(uid, since),
    env.DB.prepare(`SELECT ${CC_COLS} FROM cost_centers WHERE user_id = ? AND updated_at > ?`).bind(uid, since),
    env.DB.prepare(`SELECT entity, key FROM deleted_rows WHERE user_id = ? AND at > ?`).bind(uid, since),
    env.DB.prepare(`SELECT ${CLOSE_COLS} FROM period_closes WHERE user_id = ? ORDER BY period`).bind(uid),
    ...settingsQ(env, uid),
  ]);
  const deleted = { je: [], coa: [], cc: [] };
  for (const r of del.results) deleted[r.entity]?.push(r.key);
  const rest = {
    cursor: t - CURSOR_MARGIN, deleted,
    coa: a.results.map(accountOut), cc: c.results.map(ccOut), close: cl.results.map(closeOut),
    settings: settingsOut(b, cb, tb, tp, ca, da),
  };
  return rawJson('{"entries":[' + e.results.map((x) => x.j).join(',') + '],' + JSON.stringify(rest).slice(1));
}

/* ---------------- 전표 ---------------- */

async function putEntry(env, uid, id, body) {
  const e = normEntry(body, id);
  const DB = env.DB;
  const [prevR, lockR, dupR, origR, revByR] = await DB.batch([
    DB.prepare(`SELECT user_id, entry_date, created_at FROM journal_entries WHERE id = ?`).bind(id),
    DB.prepare(`SELECT MAX(period) AS p FROM period_closes WHERE user_id = ?`).bind(uid),
    DB.prepare(`SELECT id FROM journal_entries WHERE user_id = ? AND entry_no = ? AND id <> ?`).bind(uid, e.no, id),
    DB.prepare(`SELECT entry_date, kind,
                  (SELECT r.id FROM journal_entries r WHERE r.reverses_id = o.id AND r.id <> ?3 LIMIT 1) AS other
                FROM journal_entries o WHERE o.id = ?1 AND o.user_id = ?2`).bind(e.rev || '', uid, id),
    DB.prepare(`SELECT id FROM journal_entries WHERE reverses_id = ? LIMIT 1`).bind(id),
  ]);
  const prev = prevR.results[0], lock = lockR.results[0]?.p || '';
  if (prev && prev.user_id !== uid) throw new ApiError(404, '전표를 찾을 수 없어요.', 'not_found');
  if (lock && (e.date.slice(0, 7) <= lock || (prev && prev.entry_date.slice(0, 7) <= lock))) throw LOCKED(lock);
  if (prev && revByR.results.length) throw conflict('역분개된 전표는 고칠 수 없어요. 역분개 전표를 먼저 지워 주세요.', 'reversed');
  if (e.rev) {
    const o = origR.results[0];
    if (!o) throw bad('역분개할 원전표가 없어요.');
    if (o.kind === 'rev') throw bad('역분개 전표는 다시 역분개할 수 없어요.');
    if (o.other) throw conflict('이미 역분개된 전표예요.', 'reversed');
    if (e.date < o.entry_date) throw bad('역분개 날짜는 원전표 날짜보다 빠를 수 없어요.');
  }
  await checkRefs(env, uid, [e]);
  if (e.kind !== 'rev') await checkOpen(env, uid, e);
  if (!e.no || dupR.results.length) e.no = await nextNo(env, uid, e.date);
  if (prev) e.ts = prev.created_at;

  const t = Date.now();
  const stmts = [];
  if (prev) {
    stmts.push(DB.prepare(
      `INSERT INTO audit_log (user_id, entity, entity_id, action, before_json, after_json, at)
       SELECT ?1, 'entry', ?2, 'update', ${ENTRY_JSON}, ?3, ?4 FROM journal_entries e WHERE e.id = ?2`,
    ).bind(uid, id, JSON.stringify(entryOut(e)), t));
    stmts.push(DB.prepare(`DELETE FROM journal_lines WHERE entry_id = ? AND user_id = ?`).bind(id, uid));
    stmts.push(DB.prepare(
      `UPDATE journal_entries SET entry_date = ?3, entry_no = ?4, kind = ?5, memo = ?6, reverses_id = ?7, input_json = ?8,
         tags = ?10, version = version + 1, updated_at = ?9 WHERE id = ?1 AND user_id = ?2`,
    ).bind(id, uid, e.date, e.no, e.kind, e.memo, e.rev, e.f, t, JSON.stringify(e.tags)));
  } else {
    stmts.push(DB.prepare(INSERT_ENTRIES).bind(uid, t, JSON.stringify([e])));
    stmts.push(audit(env, uid, 'entry', id, 'create', entryOut(e), t));
  }
  stmts.push(DB.prepare(INSERT_LINES).bind(uid, JSON.stringify([e])));
  stmts.push(untomb(env, uid, 'je', id));
  try { await DB.batch(stmts); } catch (x) { throw dbError(x, lock) || x; }
  return json({ entry: entryOut(e) });
}

async function deleteEntry(env, uid, id) {
  if (!ID.test(id)) throw bad('전표 ID가 올바르지 않아요.');
  const DB = env.DB;
  const [prevR, lockR, revByR] = await DB.batch([
    DB.prepare(`SELECT entry_date FROM journal_entries WHERE id = ? AND user_id = ?`).bind(id, uid),
    DB.prepare(`SELECT MAX(period) AS p FROM period_closes WHERE user_id = ?`).bind(uid),
    DB.prepare(`SELECT id FROM journal_entries WHERE reverses_id = ? LIMIT 1`).bind(id),
  ]);
  const prev = prevR.results[0], lock = lockR.results[0]?.p || '';
  if (!prev) return json({ ok: true, deleted: false });
  if (lock && prev.entry_date.slice(0, 7) <= lock) throw LOCKED(lock);
  if (revByR.results.length) throw conflict('역분개 전표가 연결돼 있어요. 역분개 전표를 먼저 지워 주세요.', 'reversed');
  const t = Date.now();
  try {
    await DB.batch([
      DB.prepare(
        `INSERT INTO audit_log (user_id, entity, entity_id, action, before_json, at)
         SELECT ?1, 'entry', ?2, 'delete', ${ENTRY_JSON}, ?3 FROM journal_entries e WHERE e.id = ?2 AND e.user_id = ?1`,
      ).bind(uid, id, t),
      DB.prepare(`DELETE FROM journal_entries WHERE id = ? AND user_id = ?`).bind(id, uid),
      tombstone(env, uid, 'je', id, t),
    ]);
  } catch (x) { throw dbError(x, lock) || x; }
  return json({ ok: true, deleted: true });
}

/* ---------------- 계정·관리센터·설정 ---------------- */

async function putAccount(env, uid, code, body) {
  const prev = await env.DB.prepare(`SELECT cls, closed_on, created_on FROM accounts WHERE user_id = ? AND code = ?`).bind(uid, code).first();
  const a = normAccount(body || {}, code, prev?.cls);
  if (!prev) await checkParents(env, uid, 'accounts', [code]);
  await checkSpan(env, uid, 'accounts', prev, a);
  if (prev?.created_on) a.created_on = prev.created_on;
  const t = Date.now();
  await env.DB.batch([
    env.DB.prepare(UPSERT_ACCOUNTS).bind(uid, t, JSON.stringify([a])),
    audit(env, uid, 'account', code, prev ? 'update' : 'create', a, t),
    untomb(env, uid, 'coa', code),
  ]);
  const r = await env.DB.prepare(`SELECT ${ACCOUNT_COLS} FROM accounts WHERE user_id = ? AND code = ?`).bind(uid, code).first();
  return json({ account: accountOut(r) });
}

async function deleteAccount(env, uid, code) {
  const [aR, useR, kidR] = await env.DB.batch([
    env.DB.prepare(`SELECT code FROM accounts WHERE user_id = ? AND code = ?`).bind(uid, code),
    env.DB.prepare(`SELECT 1 AS x FROM journal_lines WHERE user_id = ? AND account = ? LIMIT 1`).bind(uid, code),
    env.DB.prepare(`SELECT 1 AS x FROM accounts WHERE user_id = ? AND code GLOB ? AND code <> ? LIMIT 1`).bind(uid, kidsGlob(code), code),
  ]);
  const a = aR.results[0];
  if (a && code.slice(2) === '00' && kidR.results.length) throw conflict('세부계정이 있는 계정은 삭제할 수 없어요.');
  if (!a) return json({ ok: true, deleted: false });
  if (FIXED.has(code)) throw conflict('현금·미수금·기초순자산은 삭제할 수 없어요.');
  if (useR.results.length) throw conflict('전표에 쓰인 계정은 삭제할 수 없어요. 사용 중지를 켜 주세요.');
  const t = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM budgets WHERE user_id = ? AND account = ?`).bind(uid, code),
      env.DB.prepare(`DELETE FROM accounts WHERE user_id = ? AND code = ?`).bind(uid, code),
      tombstone(env, uid, 'coa', code, t),
      audit(env, uid, 'account', code, 'delete', null, t),
    ]);
  } catch (x) { throw dbError(x) || x; }
  return json({ ok: true, deleted: true });
}

async function putCc(env, uid, code, body) {
  const prev = await env.DB.prepare(`SELECT type, closed_on, created_on FROM cost_centers WHERE user_id = ? AND code = ?`).bind(uid, code).first();
  const c = normCc(body || {}, code, prev?.type);
  if (!prev) await checkParents(env, uid, 'cost_centers', [code]);
  await checkSpan(env, uid, 'cost_centers', prev, c);
  if (prev?.created_on) c.created_on = prev.created_on;
  const t = Date.now();
  await env.DB.batch([
    env.DB.prepare(UPSERT_CCS).bind(uid, t, JSON.stringify([c])),
    audit(env, uid, 'cost_center', code, prev ? 'update' : 'create', c, t),
    untomb(env, uid, 'cc', code),
  ]);
  const r = await env.DB.prepare(`SELECT ${CC_COLS} FROM cost_centers WHERE user_id = ? AND code = ?`).bind(uid, code).first();
  return json({ cc: ccOut(r) });
}

async function deleteCc(env, uid, code) {
  const [cR, useR, kidR] = await env.DB.batch([
    env.DB.prepare(`SELECT code FROM cost_centers WHERE user_id = ? AND code = ?`).bind(uid, code),
    env.DB.prepare(`SELECT 1 AS x FROM journal_lines WHERE user_id = ? AND cc = ? LIMIT 1`).bind(uid, code),
    env.DB.prepare(`SELECT 1 AS x FROM cost_centers WHERE user_id = ? AND code GLOB ? AND code <> ? LIMIT 1`).bind(uid, kidsGlob(code), code),
  ]);
  const c = cR.results[0];
  if (c && code.slice(2) === '00' && kidR.results.length) throw conflict('세부 센터가 있는 센터는 삭제할 수 없어요.');
  if (!c) return json({ ok: true, deleted: false });
  if (useR.results.length) throw conflict('전표에 쓰인 센터는 삭제할 수 없어요. 사용 중지를 켜 주세요.');
  const t = Date.now();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM cc_budgets WHERE user_id = ? AND cc = ?`).bind(uid, code),
    env.DB.prepare(`DELETE FROM cc_assign WHERE user_id = ?1 AND (cc = ?2 OR owner = ?2)`).bind(uid, code),
    env.DB.prepare(`DELETE FROM cost_centers WHERE user_id = ? AND code = ?`).bind(uid, code),
    tombstone(env, uid, 'cc', code, t),
    audit(env, uid, 'cost_center', code, 'delete', null, t),
  ]);
  return json({ ok: true, deleted: true });
}

// 예산 맵 하나: {키: 금액}. 0·빈 값은 지운다.
function normBudgetMap(b, keyRe, label) {
  const src = b && typeof b === 'object' && !Array.isArray(b) ? b : {};
  const out = {};
  const keys = Object.keys(src);
  if (keys.length > 500) throw bad('예산 항목이 너무 많아요.');
  for (const k of keys) {
    if (!keyRe.test(k)) throw bad(`예산의 ${label}이(가) 올바르지 않아요.`);
    const v = Number(src[k]);
    if (!v) continue;
    if (!amount(v)) throw bad('예산 금액은 1원 이상의 정수여야 해요.');
    out[k] = v;
  }
  return out;
}

// 연 예산 표시: {센터: 'y'}. ccBudgets에 있는 센터만 남긴다.
function normPer(v, budgets) {
  const src = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const out = {};
  for (const [k, x] of Object.entries(src)) {
    if (x !== 'y' && x !== 'm') throw bad('예산 단위는 월(m) 또는 연(y)이어야 해요.');
    if (x === 'y' && k in budgets) out[k] = 'y';
  }
  return out;
}
// 프로젝트 일정: {태그: [시작일, 종료일]}
function normPlans(v) {
  const src = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const keys = Object.keys(src);
  if (keys.length > 500) throw bad('프로젝트 일정이 너무 많아요.');
  const out = {};
  for (const k of keys) {
    if (!TAG.test(k)) throw bad('일정의 태그가 올바르지 않아요.');
    const p = src[k];
    if (p == null) continue;
    if (!Array.isArray(p) || p.length !== 2 || !validDate(p[0]) || !validDate(p[1])) throw bad('프로젝트 일정은 [시작일, 종료일]이어야 해요.');
    if (p[0] > p[1]) throw bad('프로젝트 종료일이 시작일보다 빨라요.');
    out[k] = [p[0], p[1]];
  }
  return out;
}

// 비용중심점 배정: {비용중심점: 책임중심점 | '-'}. 하위 센터(XYZZ)는 값이 없으면 상위의 배정을 따르고,
// '-'는 상위가 배정돼 있어도 배정하지 않는다는 뜻이다. 결과가 같은 값(상위와 같은 배정, 뜻 없는 '-')은 지운다.
// types = {센터코드: 'C' | 'P'}
function normAssign(v, types) {
  const src = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const keys = Object.keys(src);
  if (keys.length > 500) throw bad('배정 항목이 너무 많아요.');
  const m = {};
  for (const k of keys) {
    const o = src[k];
    if (o == null || o === '') continue;
    if (!CODE.test(k) || types[k] !== 'C') throw bad('배정할 센터는 비용중심점이어야 해요.');
    if (o !== '-' && (typeof o !== 'string' || types[o] !== 'P')) throw bad('배정받는 센터는 책임중심점이어야 해요.');
    m[k] = o;
  }
  const up = (k) => { const p = parentOf(k); return p && m[p] && m[p] !== '-' ? m[p] : ''; };
  const out = {};
  for (const k of Object.keys(m).sort()) {
    const o = m[k], p = parentOf(k) && types[parentOf(k)] === 'C' ? up(k) : '';
    if (o === '-' ? p : o !== p) out[k] = o;
  }
  return out;
}

// 대시보드 배치: 타일 배열을 검사하고 아는 항목만 남긴다. 유형별 규칙(크기·기준)은 화면이 다듬는다. 빈 배열도 배치다
const TILE_ITEM = {
  num: /^(nw|cash|rev|exp|net|rate|rcv|card|est|[ac][1-9]\d{3})$/,
  trend: /^(rx|nw|cash|rev|exp|net|rate|rcv|card|est|[ac][1-9]\d{3})$/,
  comp: /^(exp|rev|ast)$/,
  bud: /^(all|list|c[1-9]\d{3})$/,
  list: /^(tx|todo|rcv|[ac][1-9]\d{3})$/,
};
const TILE_OPT = { by: ['acc', 'cc', 'ven', 'pay'], tone: ['hero'], cmp: ['none'], per: ['d'], shape: ['line'] };
function normDash(v) {
  if (v === null) return null;
  if (!Array.isArray(v)) throw bad('대시보드 배치가 올바르지 않아요.');
  if (v.length > 40) throw bad('대시보드 타일은 40개까지 둘 수 있어요.');
  return v.map((t) => {
    const re = t && typeof t === 'object' && Object.hasOwn(TILE_ITEM, t.type) ? TILE_ITEM[t.type] : null;
    const tag = re && (t.type === 'bud' || t.type === 'list') && typeof t.item === 'string' && t.item[0] === 't' && TAG.test(t.item.slice(1));
    if (!re || typeof t.item !== 'string' || !(re.test(t.item) || tag) || !['s', 'h', 'b', 'w'].includes(t.size)) throw bad('대시보드 타일이 올바르지 않아요.');
    const o = { type: t.type, item: t.item, size: t.size };
    for (const [k, ok] of Object.entries(TILE_OPT)) {
      if (t[k] === undefined) continue;
      if (!ok.includes(t[k])) throw bad('대시보드 타일이 올바르지 않아요.');
      o[k] = t[k];
    }
    return o;
  });
}

// 보낸 맵만 통째로 바꾼다 (빠진 맵은 그대로 둔다). ccPer는 ccBudgets와 함께 보낸다.
const BUDGET_TABLES = [
  ['budgets', 'budgets', 'account', CODE, '계정코드'],
  ['ccBudgets', 'cc_budgets', 'cc', CODE, '관리센터코드'],
  ['tagBudgets', 'tag_budgets', 'tag', TAG, '태그'],
];
async function putSettings(env, uid, body) {
  const t = Date.now();
  const stmts = [], changed = {};
  for (const [key, table, col, re, label] of BUDGET_TABLES) {
    if (!body || body[key] === undefined) continue;
    const m = normBudgetMap(body[key], re, label);
    changed[key] = m;
    stmts.push(env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(uid));
    if (key === 'ccBudgets') {
      const per = normPer(body.ccPer, m);
      changed.ccPer = per;
      stmts.push(env.DB.prepare(`INSERT INTO cc_budgets (user_id, cc, amount, per)
        SELECT ?1, key, value, COALESCE(json_extract(?3, '$.' || json_quote(key)), 'm') FROM json_each(?2)`)
        .bind(uid, JSON.stringify(m), JSON.stringify(per)));
    } else {
      stmts.push(env.DB.prepare(`INSERT INTO ${table} (user_id, ${col}, amount) SELECT ?1, key, value FROM json_each(?2)`)
        .bind(uid, JSON.stringify(m)));
    }
  }
  if (body && body.ccAssign !== undefined) {
    const r = await env.DB.prepare(`SELECT code, type FROM cost_centers WHERE user_id = ?`).bind(uid).all();
    const a = normAssign(body.ccAssign, Object.fromEntries(r.results.map((x) => [x.code, x.type])));
    changed.ccAssign = a;
    stmts.push(
      env.DB.prepare(`DELETE FROM cc_assign WHERE user_id = ?`).bind(uid),
      env.DB.prepare(`INSERT INTO cc_assign (user_id, cc, owner) SELECT ?1, key, NULLIF(value, '-') FROM json_each(?2)`)
        .bind(uid, JSON.stringify(a)),
    );
  }
  if (body && body.tagPlans !== undefined) {
    const p = normPlans(body.tagPlans);
    changed.tagPlans = p;
    stmts.push(
      env.DB.prepare(`DELETE FROM tag_plans WHERE user_id = ?`).bind(uid),
      env.DB.prepare(`INSERT INTO tag_plans (user_id, tag, start_date, end_date)
        SELECT ?1, key, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?2)`).bind(uid, JSON.stringify(p)),
    );
  }
  if (body && body.dash !== undefined) {
    const d = normDash(body.dash);
    changed.dash = d;
    stmts.push(d
      ? env.DB.prepare(`INSERT INTO dashboards (user_id, layout, updated_at) VALUES (?1, ?2, ?3)
          ON CONFLICT (user_id) DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at`).bind(uid, JSON.stringify(d), t)
      : env.DB.prepare(`DELETE FROM dashboards WHERE user_id = ?`).bind(uid));
  }
  if (stmts.length) {
    stmts.push(audit(env, uid, 'budget', '*', 'update', changed, t));
    try { await env.DB.batch(stmts); } catch (x) { throw dbError(x) || x; }
  }
  const [b, cb, tb, tp, ca, da] = await env.DB.batch(settingsQ(env, uid));
  return json({ settings: settingsOut(b, cb, tb, tp, ca, da) });
}

/* ---------------- 월마감 ---------------- */

async function closePeriod(env, uid, ym) {
  if (!YM.test(ym)) throw bad('마감할 달이 올바르지 않아요.');
  const DB = env.DB;
  const [lockR, firstR] = await DB.batch([
    DB.prepare(`SELECT MAX(period) AS p FROM period_closes WHERE user_id = ?`).bind(uid),
    DB.prepare(`SELECT MIN(entry_date) AS d FROM journal_entries WHERE user_id = ?`).bind(uid),
  ]);
  const lock = lockR.results[0]?.p || '', first = (firstR.results[0]?.d || '').slice(0, 7);
  const cur = latestStartedMonth();
  const next = lock ? addM(lock, 1) : first && first < cur ? first : cur;
  if (ym !== next) throw conflict(`다음 마감 대상은 ${ymLabel(next)}이에요. 마감은 첫 달부터 한 달씩 순서대로 할 수 있어요.`);
  if (ym > cur) throw conflict(`${ymLabel(ym)}은 아직 시작되지 않았어요.`);
  const t = Date.now();
  const range = `entry_date BETWEEN ?2 || '-01' AND ?2 || '-31'`;
  try {
    await DB.batch([
      DB.prepare(
        `INSERT INTO period_closes (user_id, period, line_count, entry_count, debit_total, credit_total, closed_at)
         SELECT ?1, ?2, COUNT(*), (SELECT COUNT(*) FROM journal_entries WHERE user_id = ?1 AND ${range}),
                COALESCE(SUM(CASE dc WHEN 'D' THEN amount END), 0), COALESCE(SUM(CASE dc WHEN 'C' THEN amount END), 0), ?3
         FROM journal_lines WHERE user_id = ?1 AND ${range}`,
      ).bind(uid, ym, t),
      DB.prepare(
        `INSERT INTO period_balances (user_id, period, account, cc, party, debit, credit, cum_debit, cum_credit)
         SELECT ?1, ?2, account, cc, party, SUM(d), SUM(c), SUM(cd), SUM(cr)
         FROM (
           SELECT account, cc, party, 0 AS d, 0 AS c, cum_debit AS cd, cum_credit AS cr
           FROM period_balances WHERE user_id = ?1 AND period = strftime('%Y-%m', ?2 || '-01', '-1 month')
           UNION ALL
           SELECT l.account, COALESCE(l.cc, ''), CASE WHEN a.is_party = 1 THEN l.party ELSE '' END,
                  CASE l.dc WHEN 'D' THEN l.amount ELSE 0 END, CASE l.dc WHEN 'C' THEN l.amount ELSE 0 END,
                  CASE l.dc WHEN 'D' THEN l.amount ELSE 0 END, CASE l.dc WHEN 'C' THEN l.amount ELSE 0 END
           FROM journal_lines l JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
           WHERE l.user_id = ?1 AND l.${range}
         )
         GROUP BY account, cc, party`,
      ).bind(uid, ym),
      audit(env, uid, 'period', ym, 'close', null, t),
    ]);
  } catch (x) { throw dbError(x, lock) || x; }
  const r = await DB.prepare(`SELECT ${CLOSE_COLS} FROM period_closes WHERE user_id = ? AND period = ?`).bind(uid, ym).first();
  return json({ close: closeOut(r) });
}

async function reopenPeriod(env, uid, ym) {
  if (!YM.test(ym)) throw bad('마감 취소할 달이 올바르지 않아요.');
  const t = Date.now();
  let res;
  try {
    res = await env.DB.batch([
      env.DB.prepare(`DELETE FROM period_closes WHERE user_id = ? AND period = ?`).bind(uid, ym),
      audit(env, uid, 'period', ym, 'reopen', null, t),
    ]);
  } catch (x) { throw dbError(x) || x; }
  if (!res[0].meta.changes) throw new ApiError(404, `${ymLabel(ym)}은 마감되지 않았어요.`, 'not_found');
  return json({ ok: true });
}

/* ---------------- 가져오기 (JSON 백업 복원·이전) ---------------- */
// 앱이 나눠 보낸다: ① 계정·관리센터 ② 전표 IMPORT_MAX건씩 (역분개 전표는 원전표 뒤에) ③ 설정 ④ 월마감 순서대로
// 이미 있는 전표 ID는 건너뛰고, 전표번호가 겹치면 새 번호를 붙인다.

async function importData(env, uid, body) {
  const DB = env.DB;
  const t = Date.now();
  const coa = Array.isArray(body.coa) ? body.coa : [], cc = Array.isArray(body.cc) ? body.cc : [];
  const list = Array.isArray(body.entries) ? body.entries : [];
  if (coa.length > 1000 || cc.length > 1000) throw bad('계정이나 관리센터가 너무 많아요.');
  if (list.length > IMPORT_MAX) throw bad(`전표는 한 번에 ${IMPORT_MAX}건까지 보낼 수 있어요.`);

  let accounts = 0, centers = 0;
  if (coa.length || cc.length) {
    const [pa, pc] = await DB.batch([
      DB.prepare(`SELECT code, cls FROM accounts WHERE user_id = ?`).bind(uid),
      DB.prepare(`SELECT code, type FROM cost_centers WHERE user_id = ?`).bind(uid),
    ]);
    const cls = new Map(pa.results.map((r) => [r.code, r.cls])), typ = new Map(pc.results.map((r) => [r.code, r.type]));
    const A = coa.map((a) => normAccount(a || {}, str(a && a.code), cls.get(str(a && a.code))));
    for (const a of A) if (FIXED.has(a.code)) { a.closed = 0; a.closed_on = null; }
    const C = cc.map((c) => normCc(c || {}, str(c && c.code), typ.get(str(c && c.code))));
    await checkParents(env, uid, 'accounts', A.filter((a) => !cls.has(a.code)).map((a) => a.code), new Set(A.map((a) => a.code)));
    await checkParents(env, uid, 'cost_centers', C.filter((c) => !typ.has(c.code)).map((c) => c.code), new Set(C.map((c) => c.code)));
    await DB.batch([
      DB.prepare(UPSERT_CCS).bind(uid, t, JSON.stringify(C)),
      DB.prepare(UPSERT_ACCOUNTS).bind(uid, t, JSON.stringify(A)),
    ]);
    accounts = A.length; centers = C.length;
  }

  let added = 0, skipped = 0, renumbered = 0;
  if (list.length) {
    const seen = new Set();
    let es = list.map((e) => normEntry(e, str(e && e.id))).filter((e) => !seen.has(e.id) && seen.add(e.id));
    const [exR, lockR, noR] = await DB.batch([
      DB.prepare(`SELECT id FROM journal_entries WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(es.map((e) => e.id))),
      DB.prepare(`SELECT MAX(period) AS p FROM period_closes WHERE user_id = ?`).bind(uid),
      DB.prepare(`SELECT entry_no FROM journal_entries WHERE user_id = ?1 AND entry_no IN (SELECT value FROM json_each(?2))`)
        .bind(uid, JSON.stringify(es.map((e) => e.no).filter(Boolean))),
    ]);
    const exists = new Set(exR.results.map((r) => r.id)), lock = lockR.results[0]?.p || '';
    skipped = es.filter((e) => exists.has(e.id)).length;
    es = es.filter((e) => !exists.has(e.id));
    const lockedOnes = es.filter((e) => lock && e.date.slice(0, 7) <= lock);
    if (lockedOnes.length) throw LOCKED(lock);
    if (es.length) {
      await checkRefs(env, uid, es);
      // 번호가 없거나 겹치는 전표는 그 날짜의 마지막 번호 다음 번호를 붙인다 (쿼리 한 번으로 날짜별 최대 번호를 읽는다)
      const taken = new Set(noR.results.map((r) => r.entry_no)), kept = new Set(), need = [];
      for (const e of es) { if (!e.no || taken.has(e.no) || kept.has(e.no)) need.push(e); else kept.add(e.no); }
      if (need.length) {
        const pre = [...new Set(need.map((e) => e.date.replace(/-/g, '')))];
        const mx = await DB.prepare(
          `SELECT substr(entry_no, 1, 8) AS p, MAX(CAST(substr(entry_no, 10) AS INTEGER)) AS m FROM journal_entries
           WHERE user_id = ?1 AND substr(entry_no, 1, 9) IN (SELECT value || '-' FROM json_each(?2)) GROUP BY p`,
        ).bind(uid, JSON.stringify(pre)).all();
        const last = new Map(mx.results.map((r) => [r.p, r.m || 0]));
        const used = new Set([...taken, ...kept]);
        for (const e of need) {
          const p = e.date.replace(/-/g, '');
          let n = last.get(p) || 0, no;
          do { n++; no = `${p}-${String(n).padStart(3, '0')}`; } while (used.has(no));
          last.set(p, n); used.add(no); e.no = no; renumbered++;
        }
      }
      const payload = JSON.stringify(es);
      try {
        await DB.batch([
          DB.prepare(INSERT_ENTRIES).bind(uid, t, payload),
          DB.prepare(INSERT_LINES).bind(uid, payload),
          DB.prepare(`DELETE FROM deleted_rows WHERE user_id = ?1 AND entity = 'je' AND key IN (SELECT json_extract(value, '$.id') FROM json_each(?2))`)
            .bind(uid, payload),
          audit(env, uid, 'entry', 'import', 'create', { count: es.length }, t),
        ]);
      } catch (x) { throw dbError(x, lock) || x; }
      added = es.length;
    }
  }
  return json({ accounts, centers, added, skipped, renumbered });
}

/* ---------------- 라우터 ---------------- */

export async function handleApi(req, env, s, url) {
  const uid = s.user_id, method = req.method, path = url.pathname;
  try {
    if (method !== 'GET') {
      const origin = env.ORIGIN || url.origin;
      if (req.headers.get('origin') !== origin) return json({ error: '허용되지 않은 출처예요.' }, 403);
      if (!(req.headers.get('content-type') || '').startsWith('application/json')) return json({ error: 'JSON 요청만 받아요.' }, 415);
    }
    let body = {};
    if (method === 'PUT' || method === 'POST') {
      const raw = await req.text();
      if (raw.length > MAX_BODY) return json({ error: '한 번에 보내는 데이터가 너무 커요.' }, 413);
      try { body = raw ? JSON.parse(raw) : {}; } catch { throw bad('JSON 형식이 올바르지 않아요.'); }
      if (!body || typeof body !== 'object') throw bad('JSON 형식이 올바르지 않아요.');
    }
    if (path.startsWith('/api/ai/')) return await handleAi(env, uid, method, path, body);
    const m = path.match(/^\/api\/(entries|accounts|cost-centers|closes)\/([^/]+)$/);
    let key = '';
    if (m) { try { key = decodeURIComponent(m[2]); } catch { throw bad('주소가 올바르지 않아요.'); } }

    if (method === 'GET') {
      if (path === '/api/me') return json({ name: s.user_name });
      if (path === '/api/bootstrap') return await bootstrap(env, uid);
      if (path === '/api/entries') return await entries(env, uid, url);
      if (path === '/api/changes') return await changes(env, uid, url);
    }
    if (method === 'PUT' && path === '/api/settings') return await putSettings(env, uid, body);
    if (method === 'POST' && path === '/api/import') return await importData(env, uid, body);
    if (m) {
      const [, kind] = m;
      if (kind === 'entries' && method === 'PUT') return await putEntry(env, uid, key, body);
      if (kind === 'entries' && method === 'DELETE') return await deleteEntry(env, uid, key);
      if (kind === 'accounts' && method === 'PUT') return await putAccount(env, uid, key, body);
      if (kind === 'accounts' && method === 'DELETE') return await deleteAccount(env, uid, key);
      if (kind === 'cost-centers' && method === 'PUT') return await putCc(env, uid, key, body);
      if (kind === 'cost-centers' && method === 'DELETE') return await deleteCc(env, uid, key);
      if (kind === 'closes' && method === 'POST') return await closePeriod(env, uid, key);
      if (kind === 'closes' && method === 'DELETE') return await reopenPeriod(env, uid, key);
    }
    return json({ error: '없는 API예요.', code: 'not_found' }, 404);
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message, code: e.code }, e.status);
    throw e;
  }
}

export async function apiCleanup(env) {
  await env.DB.prepare(`DELETE FROM deleted_rows WHERE at < ?`).bind(Date.now() - TOMBSTONE_KEEP).run();
  await aiCleanup(env);
}
