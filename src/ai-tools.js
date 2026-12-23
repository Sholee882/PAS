// AI매니저가 장부에서 읽는 것: 이름 목록(loadBook)과, 처음 보는 거래처의 계정을 추천할 때 쓰는 읽기 전용 도구 2개
//
//   · 질문에 답하는 도구는 ai-tiles.js에 있다. 그쪽은 이름 목록만 쓰고 금액은 읽지 않는다.
//   · 모든 쿼리는 세션의 user_id로만 조회한다.

import { isDate } from './util.js';

export const monthEnd = (ym) => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).toISOString().slice(0, 10);
export const parent = (c) => (/^\d{4}$/.test(c) && c.slice(2) !== '00' ? c.slice(0, 2) + '00' : '');

/* ---------------- 도구 설명 ---------------- */

const S = (description, x) => ({ type: 'string', description, ...x });
const FILTER = {
  from: S('시작일 YYYY-MM-DD'), to: S('종료일 YYYY-MM-DD'),
  account: S('계정 코드. 묶음 코드를 쓰면 세부 계정까지 모두 포함'), center: S('관리센터 코드. 하위 센터와 배정된 비용중심점까지 포함. 미지정은 "-"'),
  pay: S('결제에 쓴 카드·통장·현금의 계정 코드'), project: S('프로젝트 태그. 하위 태그 포함'), query: S('거래처나 적요에 들어간 글자'),
};
const fn = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
export const DRAFT_TOOLS = [
  fn('find_entries', '조건에 맞는 전표를 최근 것부터 찾는다. 비슷한 과거 거래를 볼 때 쓴다.',
    { ...FILTER, min: { type: 'number', description: '최소 금액(원)' }, max: { type: 'number', description: '최대 금액(원)' }, sort: S('정렬', { enum: ['recent', 'largest'] }), limit: { type: 'number', description: '건수, 최대 20' } }),
  fn('account_usage', '계정 하나에 최근 기록된 거래처와 관리센터를 본다. 그 계정을 어떤 용도로 쓰는지 확인할 때 쓴다.', { account: S('계정 코드') }, ['account']),
];

/* ---------------- 사전 정보 ---------------- */

// 도구와 프롬프트가 함께 쓰는 이름 목록. 요청마다 한 번 읽는다.
export async function loadBook(env, uid, today) {
  const q = (sql) => env.DB.prepare(sql).bind(uid);
  const [a, c, s, t, r, b, g, v] = await env.DB.batch([
    q(`SELECT code, name, cls, is_pay, is_party, closed_on FROM accounts WHERE user_id = ? ORDER BY code`),
    q(`SELECT code, name, type, closed_on FROM cost_centers WHERE user_id = ? ORDER BY code`),
    q(`SELECT cc, owner FROM cc_assign WHERE user_id = ?`),
    q(`SELECT tag, MAX(d) AS d FROM (SELECT j.value AS tag, e.entry_date AS d FROM journal_entries e, json_each(e.tags) j WHERE e.user_id = ?1
       UNION ALL SELECT tag, '' FROM tag_budgets WHERE user_id = ?1 UNION ALL SELECT tag, '' FROM tag_plans WHERE user_id = ?1) GROUP BY tag ORDER BY d DESC LIMIT 40`),
    q(`SELECT MIN(entry_date) AS a, MAX(entry_date) AS b FROM journal_entries WHERE user_id = ?`),
    q(`SELECT cc, per FROM cc_budgets WHERE user_id = ? ORDER BY cc`),
    q(`SELECT tag FROM tag_budgets WHERE user_id = ? ORDER BY tag`),
    q(`SELECT name FROM (SELECT json_extract(input_json, '$.vendor') AS name, entry_date AS d FROM journal_entries WHERE user_id = ?1
       UNION ALL SELECT party, entry_date FROM journal_lines WHERE user_id = ?1) WHERE name <> '' GROUP BY name ORDER BY MAX(d) DESC LIMIT 400`),
  ]);
  const B = { today, accs: a.results, ccs: c.results, tags: t.results.map((x) => x.tag), first: r.results[0]?.a || '', last: r.results[0]?.b || '',
    budgets: b.results, tagBudgets: g.results.map((x) => x.tag), vendors: v.results.map((x) => x.name) };
  const kids = new Set(B.accs.map((x) => parent(x.code)));
  for (const x of B.accs) { x.group = kids.has(x.code); x.off = !!x.closed_on && x.closed_on <= today; }
  for (const x of B.ccs) x.off = !!x.closed_on && x.closed_on <= today;
  B.acc = new Map(B.accs.map((x) => [x.code, x])); B.cc = new Map(B.ccs.map((x) => [x.code, x]));
  // 관리센터 트리: 앱의 mPar와 같은 규칙. 비용중심점은 배정한 책임중심점 아래로 들어간다
  const as = new Map(s.results.map((x) => [x.cc, x.owner || '-']));
  const owner = (k) => {
    const ok = (v) => (v && v !== '-' && B.cc.get(v)?.type === 'P' ? v : '');
    return as.has(k) ? ok(as.get(k)) : ok(as.get(parent(k)));
  };
  const up = (k) => {
    const p = parent(k), pk = p && B.cc.has(p) ? p : '';
    if (B.cc.get(k)?.type === 'P') return pk;
    const o = owner(k);
    return pk && owner(pk) === o ? pk : o;
  };
  B.inCenter = (x, k) => { for (let p = x, i = 0; p && i < 6; p = up(p), i++) if (p === k) return true; return false; };
  return B;
}

export function bookText(B) {
  const list = (l) => l.map((x) => `${x.code} ${x.name}${x.group ? '(묶음)' : ''}${x.off ? '(사용 중지)' : ''}`).join(', ') || '없음';
  const cls = (c) => list(B.accs.filter((x) => x.cls === c));
  return `계정(코드 이름). XY00 아래 XYZZ는 그 세부 계정이고, 묶음은 세부 계정의 합계다:
자산: ${cls('A')}
부채: ${cls('L')}
자본: ${cls('Q')}
수익: ${cls('R')}
비용: ${cls('X')}
결제수단으로 쓰는 계정: ${list(B.accs.filter((x) => x.is_pay && !x.group && !x.off))}
관리센터:
책임중심점: ${list(B.ccs.filter((x) => x.type === 'P'))}
비용중심점: ${list(B.ccs.filter((x) => x.type === 'C'))}
프로젝트 태그: ${B.tags.map((t) => '#' + t).join(', ') || '없음'}
전표가 있는 기간: ${B.first ? `${B.first} ~ ${B.last}` : '전표 없음'}`;
}

/* ---------------- 조건 ---------------- */

class Bad extends Error {}
const SIGN = `(CASE WHEN (a.cls IN ('A','X')) = (l.dc = 'D') THEN l.amount ELSE -l.amount END)`;
const VENDOR = `COALESCE(NULLIF(json_extract(e.input_json, '$.vendor'), ''), NULLIF(l.party, ''), NULLIF(json_extract(e.input_json, '$.party'), ''), NULLIF(e.memo, ''), '(적요 없음)')`;
const FROM = `FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account`;

// 코드 대신 이름을 보내도 찾아 준다
const pick = (map, v, what) => {
  const s = String(v).trim(), hit = map.get(s) || map.get(s.split(' ')[0]) || [...map.values()].find((x) => x.name === s);
  if (!hit) throw new Bad(`${what} '${s.slice(0, 20)}'이(가) 없어요. 목록의 코드를 쓰세요.`);
  return hit;
};
const under = (B, code) => B.accs.filter((x) => x.code === code || parent(x.code) === code).map((x) => x.code);
const text = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

function where(B, uid, g) {
  const w = ['l.user_id = ?'], b = [uid];
  const any = (col, list) => { w.push(`${col} IN (SELECT value FROM json_each(?))`); b.push(JSON.stringify(list)); };
  for (const k of ['from', 'to']) if (g[k]) {
    if (!isDate(g[k])) throw new Bad(`${k}은 YYYY-MM-DD로 쓰세요.`);
    w.push(`l.entry_date ${k === 'from' ? '>=' : '<='} ?`); b.push(g[k]);
  }
  if (g.from && g.to && g.from > g.to) throw new Bad('from이 to보다 늦어요.');
  if (g.account) any('l.account', under(B, pick(B.acc, g.account, '계정').code));
  if (g.center === '-') w.push(`l.cc IS NULL`); else if (g.center) {
    const c = pick(B.cc, g.center, '관리센터'); any('l.cc', B.ccs.filter((x) => B.inCenter(x.code, c.code)).map((x) => x.code));
  }
  if (g.pay) {
    w.push(`EXISTS (SELECT 1 FROM journal_lines p WHERE p.entry_id = e.id AND p.account IN (SELECT value FROM json_each(?)))`); b.push(JSON.stringify(under(B, pick(B.acc, g.pay, '결제수단').code)));
  }
  const t = text(g.project, 30).replace(/^#/, '');
  if (t) { w.push(`EXISTS (SELECT 1 FROM json_each(e.tags) j WHERE j.value = ? OR substr(j.value, 1, ?) = ?)`); b.push(t, t.length + 1, t + '/'); }
  const q = text(g.query, 30);
  if (q) { const k = '%' + q.replace(/[\\%_]/g, '\\$&') + '%'; w.push(`(${VENDOR} LIKE ? ESCAPE '\\' OR e.memo LIKE ? ESCAPE '\\' OR l.descr LIKE ? ESCAPE '\\')`); b.push(k, k, k); }
  return { sql: w.join(' AND '), b };
}

/* ---------------- 도구 ---------------- */

async function findEntries(env, uid, B, g) {
  const f = where(B, uid, g), part = !!(g.account || g.center), n = Math.min(20, Math.max(1, Math.round(+g.limit) || 10));
  // 계정·센터를 고르면 그 분개만의 금액, 아니면 전표 금액(간편 입력 금액 또는 차변 합계)
  const { results } = await env.DB.prepare(`SELECT *, COUNT(*) OVER () AS n FROM (
      SELECT e.entry_date AS date, e.entry_no AS no, e.kind, ${VENDOR} AS vendor, e.memo, group_concat(DISTINCT CASE WHEN ${part ? '1' : `a.cls IN ('R','X')`} THEN a.name END) AS accounts, MAX(l.cc) AS cc,
        ${part ? `SUM(${SIGN})` : `COALESCE(json_extract(e.input_json, '$.amt'), SUM(CASE WHEN l.dc = 'D' THEN l.amount ELSE 0 END))`} AS amount
      ${FROM} WHERE ${f.sql} GROUP BY e.id)
    WHERE amount >= ? AND amount <= ? ORDER BY ${g.sort === 'largest' ? 'amount DESC, date DESC' : 'date DESC, no DESC'} LIMIT ?`)
    .bind(...f.b, Number.isFinite(+g.min) && g.min != null ? +g.min : -1e15, Number.isFinite(+g.max) && g.max != null ? +g.max : 1e15, n).all();
  return { total_count: results[0]?.n || 0, shown: results.length, entries: results.map(({ n: _, cc, ...r }) => ({ ...r, center: B.cc.get(cc)?.name || '' })) };
}

async function accountUsage(env, uid, B, g) {
  const a = pick(B.acc, g.account, '계정');
  const { results } = await env.DB.prepare(`SELECT party, cc, COUNT(*) AS n, MAX(entry_date) AS last FROM journal_lines
    WHERE user_id = ? AND account = ? GROUP BY party, cc ORDER BY last DESC LIMIT 12`).bind(uid, a.code).all();
  return { account: a.name, usage: results.map((r) => ({ vendor: r.party, center: r.cc || '', count: r.n, last: r.last })) };
}

const RUN = { find_entries: findEntries, account_usage: accountUsage };
export async function runTool(env, uid, B, name, args) {
  if (!Object.hasOwn(RUN, name)) return { error: '없는 도구예요.' };
  try { return await RUN[name](env, uid, B, args || {}); } catch (e) {
    if (e instanceof Bad) return { error: e.message };   // 모델이 조건을 고쳐 다시 부를 수 있게 알려 준다
    throw e;
  }
}
