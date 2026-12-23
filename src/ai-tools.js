// AI매니저가 장부를 볼 때 쓰는 읽기 전용 도구
//
//   · 계산은 모두 SQL과 이 파일이 하고, 모델에는 계산이 끝난 숫자만 준다.
//   · 기준은 앱 화면과 같다: 수익·비용은 분개 합계, 잔액은 그날까지의 누계, 예산은 예산 화면(배정 포함, 프로젝트 비용 포함).
//   · 도구마다 { out, view }를 돌려준다. out은 모델이 읽는 자료, view는 화면이 답 아래에 그대로 보여 주는 표다.
//   · 모든 쿼리는 세션의 user_id로만 조회한다.

const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + 'T00:00:00Z').toJSON()?.slice(0, 10) === d;
const isYm = (m) => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
export const monthEnd = (ym) => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).toISOString().slice(0, 10);
const parent = (c) => (/^\d{4}$/.test(c) && c.slice(2) !== '00' ? c.slice(0, 2) + '00' : '');
const tagUp = (t) => (t.includes('/') ? t.slice(0, t.lastIndexOf('/')) : '');
const md = (d) => `${+d.slice(5, 7)}/${+d.slice(8)}`;
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);

/* ---------------- 도구 설명 ---------------- */

const S = (description, x) => ({ type: 'string', description, ...x });
const FILTER = {
  from: S('시작일 YYYY-MM-DD'), to: S('종료일 YYYY-MM-DD'),
  account: S('계정 코드. 묶음 코드를 쓰면 세부 계정까지 모두 포함'), center: S('관리센터 코드. 하위 센터와 배정된 비용중심점까지 포함. 미지정은 "-"'),
  pay: S('결제에 쓴 카드·통장·현금의 계정 코드'), project: S('프로젝트 태그. 하위 태그 포함'), query: S('거래처나 적요에 들어간 글자'),
};
const fn = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const FIND = fn('find_entries', '조건에 맞는 전표를 최근 것부터 찾는다. 거래 하나하나를 볼 때 쓴다. 합계가 필요하면 summarize를 쓴다.',
  { ...FILTER, min: { type: 'number', description: '최소 금액(원)' }, max: { type: 'number', description: '최대 금액(원)' }, sort: S('정렬', { enum: ['recent', 'largest'] }), limit: { type: 'number', description: '건수, 최대 20' } });
const USAGE = fn('account_usage', '계정 하나에 최근 기록된 거래처와 관리센터를 본다. 그 계정을 어떤 용도로 쓰는지 확인할 때 쓴다.', { account: S('계정 코드') }, ['account']);
export const DRAFT_TOOLS = [FIND, USAGE];
export const TOOLS = [
  fn('summarize', '기간의 수입, 지출, 손익 합계를 구한다. "얼마 썼어", "어디에 많이 썼어", "지난달과 비교" 같은 질문에 쓴다. 비교할 때는 compare_from, compare_to를 함께 넣으면 차이까지 계산해 준다.',
    { ...FILTER, group_by: S('묶는 기준. 합계만 필요하면 none', { enum: ['none', 'account', 'center', 'vendor', 'month', 'project'] }), show: S('볼 값', { enum: ['expense', 'income', 'both'] }), compare_from: S('비교 기간 시작일'), compare_to: S('비교 기간 종료일') }, ['from', 'to']),
  fn('balances', '자산과 부채의 잔액을 본다: 통장·현금, 카드 미지급금, 미수금(거래처별), 순자산. date를 비우면 이번 달 말까지 입력된 전표 기준(대시보드와 같음).',
    { date: S('기준일 YYYY-MM-DD'), account: S('한 계정만 볼 때 계정 코드') }),
  fn('budget_status', '관리센터별 예산, 사용액, 남은 금액을 본다.',
    { month: S('YYYY-MM'), basis: S('month는 그 달, year는 1월부터 그 달까지 누계와 연 예산', { enum: ['month', 'year'] }), center: S('한 센터만 볼 때 관리센터 코드') }, ['month']),
  fn('project_status', '프로젝트(#태그)별 총예산, 지금까지 쓴 금액, 남은 금액, 일정을 본다.', { project: S('한 프로젝트만 볼 때 태그') }),
  FIND, USAGE,
];

/* ---------------- 사전 정보 ---------------- */

// 도구와 프롬프트가 함께 쓰는 목록. 요청마다 한 번 읽는다.
export async function loadBook(env, uid, today) {
  const q = (sql) => env.DB.prepare(sql).bind(uid);
  const [a, c, s, t, r] = await env.DB.batch([
    q(`SELECT code, name, cls, is_pay, is_party, closed_on FROM accounts WHERE user_id = ? ORDER BY code`),
    q(`SELECT code, name, type, closed_on FROM cost_centers WHERE user_id = ? ORDER BY code`),
    q(`SELECT cc, owner FROM cc_assign WHERE user_id = ?`),
    q(`SELECT tag, MAX(d) AS d FROM (SELECT j.value AS tag, e.entry_date AS d FROM journal_entries e, json_each(e.tags) j WHERE e.user_id = ?1
       UNION ALL SELECT tag, '' FROM tag_budgets WHERE user_id = ?1 UNION ALL SELECT tag, '' FROM tag_plans WHERE user_id = ?1) GROUP BY tag ORDER BY d DESC LIMIT 40`),
    q(`SELECT MIN(entry_date) AS a, MAX(entry_date) AS b FROM journal_entries WHERE user_id = ?`),
  ]);
  const B = { today, accs: a.results, ccs: c.results, tags: t.results.map((x) => x.tag), first: r.results[0]?.a || '', last: r.results[0]?.b || '' };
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
  const w = ['l.user_id = ?'], b = [uid], label = [];
  const any = (col, list) => { w.push(`${col} IN (SELECT value FROM json_each(?))`); b.push(JSON.stringify(list)); };
  for (const k of ['from', 'to']) if (g[k]) {
    if (!isDate(g[k])) throw new Bad(`${k}은 YYYY-MM-DD로 쓰세요.`);
    w.push(`l.entry_date ${k === 'from' ? '>=' : '<='} ?`); b.push(g[k]);
  }
  if (g.from && g.to && g.from > g.to) throw new Bad('from이 to보다 늦어요.');
  if (g.account) { const a = pick(B.acc, g.account, '계정'); any('l.account', under(B, a.code)); label.push(a.name); }
  if (g.center === '-') { w.push(`l.cc IS NULL`); label.push('관리센터 미지정'); } else if (g.center) {
    const c = pick(B.cc, g.center, '관리센터'); any('l.cc', B.ccs.filter((x) => B.inCenter(x.code, c.code)).map((x) => x.code)); label.push(c.name);
  }
  if (g.pay) {
    const a = pick(B.acc, g.pay, '결제수단');
    w.push(`EXISTS (SELECT 1 FROM journal_lines p WHERE p.entry_id = e.id AND p.account IN (SELECT value FROM json_each(?)))`); b.push(JSON.stringify(under(B, a.code))); label.push(a.name);
  }
  const t = text(g.project, 30).replace(/^#/, '');
  if (t) { w.push(`EXISTS (SELECT 1 FROM json_each(e.tags) j WHERE j.value = ? OR substr(j.value, 1, ?) = ?)`); b.push(t, t.length + 1, t + '/'); label.push('#' + t); }
  const q = text(g.query, 30);
  if (q) { const k = '%' + q.replace(/[\\%_]/g, '\\$&') + '%'; w.push(`(${VENDOR} LIKE ? ESCAPE '\\' OR e.memo LIKE ? ESCAPE '\\' OR l.descr LIKE ? ESCAPE '\\')`); b.push(k, k, k); label.push(`‘${q}’`); }
  return { sql: w.join(' AND '), b, label: label.join(' · ') };
}
const span = (g) => (g.from && g.to ? (g.from.slice(0, 7) === g.to.slice(0, 7) && g.from.endsWith('-01') && g.to === monthEnd(g.to.slice(0, 7)) ? `${+g.from.slice(0, 4)}년 ${+g.from.slice(5, 7)}월` : `${g.from} ~ ${g.to}`) : g.from ? `${g.from}부터` : g.to ? `${g.to}까지` : '전체 기간');
const cap = (...p) => p.filter(Boolean).join(' · ');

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
  const total = results[0]?.n || 0;
  return {
    out: { period: span(g), total_count: total, shown: results.length, entries: results.map(({ n: _, cc, ...r }) => ({ ...r, center: B.cc.get(cc)?.name || '' })) },
    view: { t: '전표', s: cap(span(g), f.label, total > results.length ? `${total}건 중 ${results.length}건` : `${total}건`),
      r: results.map((r) => [r.vendor, r.amount, cap(r.date.slice(0, 4) === B.today.slice(0, 4) ? md(r.date) : r.date, r.accounts?.replaceAll(',', ', '))]) },
  };
}

async function accountUsage(env, uid, B, g) {
  const a = pick(B.acc, g.account, '계정');
  const { results } = await env.DB.prepare(`SELECT party, cc, COUNT(*) AS n, MAX(entry_date) AS last FROM journal_lines
    WHERE user_id = ? AND account = ? GROUP BY party, cc ORDER BY last DESC LIMIT 12`).bind(uid, a.code).all();
  return { out: { account: a.name, usage: results.map((r) => ({ vendor: r.party, center: r.cc || '', count: r.n, last: r.last })) } };
}

const SUMS = `SUM(CASE WHEN a.cls = 'R' THEN ${SIGN} ELSE 0 END) AS income, SUM(CASE WHEN a.cls = 'X' THEN ${SIGN} ELSE 0 END) AS expense, COUNT(DISTINCT e.id) AS count`;
async function summarize(env, uid, B, g) {
  if (!g.from || !g.to) throw new Bad('from과 to가 필요해요.');
  const f = where(B, uid, g), show = ['income', 'both'].includes(g.show) ? g.show : 'expense', by = ['account', 'center', 'vendor', 'month', 'project'].includes(g.group_by) ? g.group_by : 'none';
  const cls = show === 'both' ? `a.cls IN ('R','X')` : `a.cls = '${show === 'income' ? 'R' : 'X'}'`;
  const total = (x) => env.DB.prepare(`SELECT ${SUMS} ${FROM} WHERE ${x.sql} AND ${cls}`).bind(...x.b);
  const jobs = [total(f)];
  if (by !== 'none') {
    const key = { account: 'l.account', center: `COALESCE(l.cc, '')`, vendor: VENDOR, month: 'substr(l.entry_date, 1, 7)', project: 'j.value' }[by];
    const src = by === 'project' ? FROM + ' JOIN json_each(e.tags) j' : FROM;
    jobs.push(env.DB.prepare(`SELECT ${key} AS k, ${SUMS} ${src} WHERE ${f.sql} AND ${cls} GROUP BY k ORDER BY ${by === 'month' ? 'k' : show === 'income' ? 'income DESC' : 'expense DESC, income DESC'} LIMIT ${by === 'month' ? 36 : 20}`).bind(...f.b));
  }
  const cmp = g.compare_from && g.compare_to ? { ...g, from: g.compare_from, to: g.compare_to } : null;
  if (cmp) jobs.push(total(where(B, uid, cmp)));
  const res = await env.DB.batch(jobs), num = (r) => ({ income: r?.income || 0, expense: r?.expense || 0, count: r?.count || 0 });
  const slim = (r) => (show === 'both' ? { income: r.income, expense: r.expense, net: r.income - r.expense, count: r.count } : { [show]: r[show], count: r.count });
  const val = (r) => (show === 'both' ? r.income - r.expense : r[show]);
  const T = num(res[0].results[0]), name = (k) => (by === 'account' ? B.acc.get(k)?.name || k : by === 'center' ? B.cc.get(k)?.name || '미지정' : by === 'project' ? '#' + k : by === 'month' ? `${+k.slice(0, 4)}년 ${+k.slice(5)}월` : k);
  const rows = by === 'none' ? [] : res[1].results.map((r) => ({ name: name(r.k), ...num(r) }));
  const P = cmp && num(res.at(-1).results[0]), W = { expense: '지출', income: '수입', both: '손익' }[show];
  const r = show === 'both' && by === 'none' ? [['수입', T.income, ''], ['지출', T.expense, ''], ['손익', T.income - T.expense, `${T.count}건`]] : [...rows.slice(0, 12).map((x) => [x.name, val(x), show === 'both' ? `수입 ${x.income.toLocaleString('ko-KR')} · 지출 ${x.expense.toLocaleString('ko-KR')}` : `${x.count}건`]), ['합계', val(T), `${T.count}건`]];
  if (P) r.push([span(cmp), val(P), `${P.count}건`], ['차이', val(T) - val(P), pct(val(T) - val(P), Math.abs(val(P))) == null ? '' : `${pct(val(T) - val(P), Math.abs(val(P)))}%`]);
  return {
    out: { period: span(g), total: slim(T), ...(by === 'none' ? {} : { by, rows: rows.map((x) => ({ name: x.name, ...slim(x) })) }),
      ...(by === 'project' ? { note: '태그가 여러 개인 전표는 태그마다 들어가서 합계와 다를 수 있음' } : {}),
      ...(P ? { compare: { period: span(cmp), total: slim(P), difference: val(T) - val(P), change_percent: pct(val(T) - val(P), Math.abs(val(P))) } } : {}) },
    view: { t: W, s: cap(span(g), f.label, rows.length > 12 ? '상위 12개' : ''), r },
  };
}

async function balances(env, uid, B, g) {
  const date = g.date || monthEnd(B.today.slice(0, 7));
  if (!isDate(date)) throw new Bad('date는 YYYY-MM-DD로 쓰세요.');
  const one = g.account ? pick(B.acc, g.account, '계정') : null;
  const [r, p] = await env.DB.batch([
    env.DB.prepare(`SELECT l.account AS code, SUM(${SIGN}) AS v FROM journal_lines l JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
      WHERE l.user_id = ? AND l.entry_date <= ? AND a.cls IN ('A','L') GROUP BY l.account`).bind(uid, date),
    env.DB.prepare(`SELECT COALESCE(NULLIF(l.party, ''), '(거래처 없음)') AS party, l.account AS code, SUM(${SIGN}) AS v FROM journal_lines l JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
      WHERE l.user_id = ? AND l.entry_date <= ? AND a.is_party = 1 AND a.is_pay = 0 AND a.cls IN ('A','L') GROUP BY party, l.account HAVING v <> 0 ORDER BY ABS(v) DESC LIMIT 30`).bind(uid, date),
  ]);
  const rows = r.results.map((x) => ({ ...x, a: B.acc.get(x.code) })).filter((x) => x.a);
  const sum = (ok) => rows.reduce((s, x) => s + (ok(x.a) ? x.v : 0), 0), only = one && new Set(under(B, one.code));
  const asof = g.date ? `${date}까지` : `${+date.slice(5, 7)}월 말까지 입력된 전표`;
  const line = (x) => ({ code: x.code, name: x.a.name, type: x.a.cls === 'A' ? '자산' : '부채', balance: x.v });
  const parties = p.results.filter((x) => !only || only.has(x.code)).map((x) => ({ party: x.party, account: B.acc.get(x.code)?.name, balance: x.v }));
  if (one) {
    if (!'AL'.includes(one.cls)) throw new Bad('잔액은 자산과 부채 계정만 볼 수 있어요. 수익과 비용은 summarize를 쓰세요.');
    const l = rows.filter((x) => only.has(x.code)), t = l.reduce((s, x) => s + x.v, 0);
    return { out: { as_of: asof, account: one.name, balance: t, details: l.map(line), parties },
      view: { t: one.name + ' 잔액', s: asof, r: [...(parties.length ? parties.slice(0, 12).map((x) => [x.party, x.balance, '']) : l.length > 1 ? l.map((x) => [x.a.name, x.v, '']) : []), ['합계', t, '']] } };
  }
  const T = { assets: sum((a) => a.cls === 'A'), liabilities: sum((a) => a.cls === 'L'), cash_and_bank: sum((a) => a.cls === 'A' && a.is_pay), card_payable: sum((a) => a.cls === 'L' && a.is_pay), receivables: sum((a) => a.cls === 'A' && a.is_party && !a.is_pay) };
  T.net_worth = T.assets - T.liabilities;
  const nz = rows.filter((x) => x.v);
  return { out: { as_of: asof, ...T, accounts: nz.map(line), parties },
    view: { t: '잔액', s: asof, r: [...nz.slice(0, 14).map((x) => [x.a.name, x.a.cls === 'L' ? -x.v : x.v, x.a.cls === 'L' ? '부채' : '']), ['순자산', T.net_worth, '자산 − 부채']] } };
}

async function budgetStatus(env, uid, B, g) {
  const ym = isYm(g.month) ? g.month : B.today.slice(0, 7), y = g.basis === 'year', from = y ? ym.slice(0, 4) + '-01-01' : ym + '-01', to = monthEnd(ym);
  const one = g.center ? pick(B.cc, g.center, '관리센터') : null;
  const [b, x] = await env.DB.batch([
    env.DB.prepare(`SELECT cc, amount, per FROM cc_budgets WHERE user_id = ?`).bind(uid),
    env.DB.prepare(`SELECT COALESCE(l.cc, '') AS cc, SUM(${SIGN}) AS v, SUM(CASE WHEN e.tags <> '[]' THEN ${SIGN} ELSE 0 END) AS pj ${FROM}
      WHERE l.user_id = ? AND l.entry_date BETWEEN ? AND ? AND a.cls = 'X' GROUP BY 1`).bind(uid, from, to),
  ]);
  const own = new Map(b.results.map((r) => [r.cc, r.per === 'y' ? (y ? r.amount : r.amount / 12) : y ? r.amount * 12 : r.amount]));
  const at = (ok) => {
    let bud = 0, used = 0, pj = 0;
    for (const [k, v] of own) if (ok(k)) bud += v;
    for (const r of x.results) if (ok(r.cc)) { used += r.v; pj += r.pj; }
    bud = Math.round(bud);
    return { budget: bud || null, used, remaining: bud ? bud - used : null, used_percent: pct(used, bud), project_part: pj };
  };
  const rows = B.ccs.filter((c) => !one || B.inCenter(c.code, one.code)).map((c) => ({ code: c.code, name: c.name, parent: B.cc.get(parent(c.code))?.name || '', ...at((k) => !!k && B.inCenter(k, c.code)) })).filter((r) => r.budget || r.used);
  const T = one ? at((k) => !!k && B.inCenter(k, one.code)) : at(() => true), none = one ? 0 : x.results.find((r) => r.cc === '')?.v || 0;
  const label = y ? `${ym.slice(0, 4)}년 1~${+ym.slice(5)}월 누계 · 연 예산` : `${+ym.slice(0, 4)}년 ${+ym.slice(5)}월`;
  const note = (r) => (r.budget ? `${r.used.toLocaleString('ko-KR')} / ${r.budget.toLocaleString('ko-KR')} · ${r.used_percent}%` : `사용 ${r.used.toLocaleString('ko-KR')} · 예산 없음`);
  return {
    out: { period: label, note: '상위 센터 금액에는 하위와 배정된 센터가 들어 있으니 서로 더하지 마세요. 사용액은 프로젝트 비용 포함. 예산이 null이면 정한 예산이 없는 것', total: T, unassigned_used: none, centers: rows },
    view: { t: '예산 · 남은 금액', s: label, r: [...rows.filter((r) => !one || r.code !== one.code).slice(0, 14).map((r) => [r.name, r.budget ? r.remaining : null, note(r)]), ...(none ? [['관리센터 미지정', null, `사용 ${none.toLocaleString('ko-KR')} · 예산 없음`]] : []), [one ? one.name : '전체', T.budget ? T.remaining : null, note(T)]] },
  };
}

async function projectStatus(env, uid, B, g) {
  const only = text(g.project, 30).replace(/^#/, '');
  const [b, p, e] = await env.DB.batch([
    env.DB.prepare(`SELECT tag, amount FROM tag_budgets WHERE user_id = ?`).bind(uid),
    env.DB.prepare(`SELECT tag, start_date, end_date FROM tag_plans WHERE user_id = ?`).bind(uid),
    env.DB.prepare(`SELECT e.tags, SUM(CASE WHEN a.cls = 'X' THEN ${SIGN} ELSE 0 END) AS x, MIN(e.entry_date) AS a, MAX(e.entry_date) AS b, COUNT(DISTINCT e.id) AS n ${FROM}
      WHERE l.user_id = ? AND e.tags <> '[]' GROUP BY e.tags`).bind(uid),
  ]);
  const N = new Map(), node = (t) => { if (!N.has(t)) { N.set(t, { budget: 0, used: 0, count: 0, from: '', to: '' }); if (tagUp(t)) node(tagUp(t)); } return N.get(t); };
  const ups = (t) => { const r = []; for (let k = t; k; k = tagUp(k)) r.push(k); return r; };
  for (const r of b.results) { node(r.tag); for (const k of ups(r.tag)) N.get(k).budget += r.amount; }
  for (const r of p.results) { node(r.tag); for (const k of ups(r.tag)) { const o = N.get(k); if (!o.from || r.start_date < o.from) o.from = r.start_date; if (r.end_date > o.to) o.to = r.end_date; } }
  // 한 전표는 같은 프로젝트에 한 번만 더한다
  for (const r of e.results) { const s = new Set(JSON.parse(r.tags).flatMap((t) => { node(t); return ups(t); })); for (const k of s) { const o = N.get(k); o.used += r.x; o.count += r.n; if (r.b > (o.last || '')) o.last = r.b; } }
  if (only && !N.has(only)) throw new Bad(`프로젝트 #${only}이(가) 없어요. 목록의 태그를 쓰세요.`);
  const rows = [...N].filter(([t]) => !only || t === only || t.startsWith(only + '/')).map(([tag, o]) => ({ tag, budget: o.budget || null, used: o.used, remaining: o.budget ? o.budget - o.used : null, used_percent: pct(o.used, o.budget), count: o.count, plan: o.from ? `${o.from} ~ ${o.to}` : '', last_entry: o.last || '' }))
    .sort((u, v) => (v.last_entry || v.plan).localeCompare(u.last_entry || u.plan)).slice(0, 20);
  return { out: { note: '상위 태그 금액에는 하위 태그가 들어 있으니 서로 더하지 마세요. 전체 기간 기준', projects: rows },
    view: { t: '프로젝트 · 남은 금액', s: '전체 기간', r: rows.slice(0, 12).map((r) => ['#' + r.tag, r.remaining, r.budget ? `${r.used.toLocaleString('ko-KR')} / ${r.budget.toLocaleString('ko-KR')} · ${r.used_percent}%` : `사용 ${r.used.toLocaleString('ko-KR')} · 예산 없음`]) } };
}

const RUN = { find_entries: findEntries, account_usage: accountUsage, summarize, balances, budget_status: budgetStatus, project_status: projectStatus };
export async function runTool(env, uid, B, name, args) {
  const f = Object.hasOwn(RUN, name) && RUN[name];
  if (!f) return { out: { error: '없는 도구예요.' } };
  try { return await f(env, uid, B, args || {}); } catch (e) {
    if (e instanceof Bad) return { out: { error: e.message } };   // 모델이 조건을 고쳐 다시 부를 수 있게 알려 준다
    throw e;
  }
}
