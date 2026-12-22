-- 보고서 쿼리. 공통 바인딩: ?1 = user_id, ?2 = 시작일, ?3 = 종료일 ('YYYY-MM-DD')
-- 잔액 부호: 자산·비용(A,X)은 차변 − 대변, 부채·자본·수익(L,Q,R)은 대변 − 차변

-- name: trial_balance  (합계잔액시산표, ?3 시점 누적)
SELECT a.cls, a.code, a.name,
       SUM(CASE l.dc WHEN 'D' THEN l.amount ELSE 0 END) AS debit_total,
       SUM(CASE l.dc WHEN 'C' THEN l.amount ELSE 0 END) AS credit_total,
       SUM(CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END) AS debit_balance  -- 음수면 대변 잔액
FROM journal_lines l
JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
WHERE l.user_id = ?1 AND l.entry_date <= ?3
GROUP BY a.cls, a.code, a.name
ORDER BY instr('ALQRX', a.cls), a.code;

-- name: balance_by_class  (재무상태표·순자산, ?3 시점)
SELECT a.cls,
       SUM(CASE WHEN a.cls IN ('A','X') THEN (CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END)
                ELSE (CASE l.dc WHEN 'C' THEN l.amount ELSE -l.amount END) END) AS balance
FROM journal_lines l
JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
WHERE l.user_id = ?1 AND l.entry_date <= ?3
GROUP BY a.cls;

-- name: income_statement  (손익계산서, ?2 ~ ?3)
SELECT a.cls, a.code, a.name,
       SUM(CASE WHEN a.cls = 'R' THEN (CASE l.dc WHEN 'C' THEN l.amount ELSE -l.amount END)
                ELSE (CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END) END) AS amount
FROM journal_lines l
JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
WHERE l.user_id = ?1 AND l.entry_date BETWEEN ?2 AND ?3 AND a.cls IN ('R','X')
GROUP BY a.cls, a.code, a.name
ORDER BY a.cls, a.code;

-- name: management_pl  (관리센터 × 계정 손익, ?2 ~ ?3. 배정은 보지 않는다. 배정을 넣은 책임중심점별 합계는 responsibility_pl)
SELECT COALESCE(l.cc, '') AS cc, c.name AS cc_name, c.type AS cc_type, a.cls, a.code, a.name,
       SUM(CASE WHEN a.cls = 'R' THEN (CASE l.dc WHEN 'C' THEN l.amount ELSE -l.amount END)
                ELSE (CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END) END) AS amount
FROM journal_lines l
JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
LEFT JOIN cost_centers c ON c.user_id = l.user_id AND c.code = l.cc
WHERE l.user_id = ?1 AND l.entry_date BETWEEN ?2 AND ?3 AND a.cls IN ('R','X')
GROUP BY l.cc, c.name, c.type, a.cls, a.code, a.name
ORDER BY c.type DESC, l.cc, a.cls, a.code;

-- name: responsibility_pl  (성과평가 손익 다리, ?2 ~ ?3. 앱의 예산 및 평가 → 성과평가와 같은 계산)
--   비용중심점은 자기 배정(cc_assign)을 따르고, 자기 행이 없으면 상위(XY00)의 배정을 따른다. owner가 NULL인 행은 '배정 안 함'.
--   section 'P' = 책임중심점(최상위 단위: 하위 책임중심점과 배정받은 비용중심점 포함), 'C' = 배정 안 한 비용중심점, '-' = 관리센터 미지정.
--   상위가 배정됐는데 자기만 배정 안 한 하위는 따로 한 줄(center = 하위 코드)이 된다. 모든 행의 profit 합계 = 손익계산서 당기순이익.
WITH pl AS (
  SELECT COALESCE(l.cc, '') AS cc,
         SUM(CASE WHEN a.cls = 'R' THEN (CASE l.dc WHEN 'C' THEN l.amount ELSE -l.amount END) ELSE 0 END) AS revenue,
         SUM(CASE WHEN a.cls = 'X' THEN (CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END) ELSE 0 END) AS expense
  FROM journal_lines l
  JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
  WHERE l.user_id = ?1 AND l.entry_date BETWEEN ?2 AND ?3 AND a.cls IN ('R','X')
  GROUP BY COALESCE(l.cc, '')
), node AS (
  SELECT pl.*, c.type,
         CASE WHEN length(pl.cc) = 4 AND pl.cc NOT LIKE '__00' THEN substr(pl.cc, 1, 2) || '00' ELSE '' END AS par
  FROM pl LEFT JOIN cost_centers c ON c.user_id = ?1 AND c.code = pl.cc
), eff AS (
  SELECT n.*, up.owner AS par_owner,
         CASE WHEN n.cc = '' THEN NULL WHEN n.type = 'P' THEN n.cc WHEN own.cc IS NOT NULL THEN own.owner ELSE up.owner END AS p
  FROM node n
  LEFT JOIN cc_assign own ON own.user_id = ?1 AND own.cc = n.cc
  LEFT JOIN cc_assign up  ON up.user_id = ?1 AND up.cc = n.par
)
SELECT CASE WHEN p IS NOT NULL THEN 'P' WHEN cc = '' THEN '-' ELSE 'C' END AS section,
       CASE WHEN p IS NOT NULL THEN (CASE WHEN length(p) = 4 AND p NOT LIKE '__00' THEN substr(p, 1, 2) || '00' ELSE p END)
            WHEN cc = '' THEN ''
            WHEN par <> '' AND par_owner IS NULL THEN par
            ELSE cc END AS center,
       SUM(revenue) AS revenue, SUM(expense) AS expense, SUM(revenue - expense) AS profit
FROM eff
GROUP BY 1, 2
ORDER BY instr('PC-', section), center;

-- name: ledger  (총계정원장, ?2 ~ ?3, ?4 = 계정코드, ?5 = 관리센터코드)
--   ?4 '' = 모든 계정, ?5 '' = 모든 관리센터, ?5 '-' = 관리센터 미지정(수익·비용 행)
--   둘 다 주면 두 조건을 모두 만족하는 행(교집합). 묶음 코드(XY00)는 세부(XY01~XY99)까지 포함한다.
--   당월은 ?2 = 그달 1일, 연 누계는 ?2 = 그해 1월 1일. 전기이월은 아래 ledger_opening으로 따로 구한다.
SELECT l.entry_date, e.entry_no, l.line_no, l.account, l.dc, l.amount, l.party, l.cc,
       COALESCE(NULLIF(l.descr,''), e.memo) AS descr,
       (SELECT group_concat(DISTINCT o.account) FROM journal_lines o
         WHERE o.entry_id = l.entry_id AND o.dc <> l.dc) AS counter_accounts
FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
WHERE l.user_id = ?1 AND l.entry_date BETWEEN ?2 AND ?3
  AND (?4 = '' OR l.account = ?4 OR (substr(?4, 3, 2) = '00' AND l.account GLOB substr(?4, 1, 2) || '[0-9][0-9]'))
  AND (?5 = ''
       OR (?5 = '-' AND COALESCE(l.cc, '') = '' AND a.cls IN ('R','X'))
       OR l.cc = ?5 OR (substr(?5, 3, 2) = '00' AND l.cc GLOB substr(?5, 1, 2) || '[0-9][0-9]'))
ORDER BY l.entry_date, e.entry_no, l.line_no;

-- name: ledger_opening  (총계정원장 전기이월, 같은 ?4·?5 조건으로 ?2 이전 합계. ?6 = 수익·비용이면 그해 1월 1일, 아니면 '')
SELECT COALESCE(SUM(CASE l.dc WHEN 'D' THEN l.amount ELSE 0 END), 0) AS debit,
       COALESCE(SUM(CASE l.dc WHEN 'C' THEN l.amount ELSE 0 END), 0) AS credit
FROM journal_lines l
JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
WHERE l.user_id = ?1 AND l.entry_date < ?2 AND l.entry_date >= ?6
  AND (l.account = ?4 OR (substr(?4, 3, 2) = '00' AND l.account GLOB substr(?4, 1, 2) || '[0-9][0-9]'))
  AND (?5 = ''
       OR (?5 = '-' AND COALESCE(l.cc, '') = '' AND a.cls IN ('R','X'))
       OR l.cc = ?5 OR (substr(?5, 3, 2) = '00' AND l.cc GLOB substr(?5, 1, 2) || '[0-9][0-9]'));

-- name: party_balances  (거래처별 미수금·미지급 잔액, 0이 아닌 것만)
SELECT l.account, a.name, l.party,
       SUM(CASE WHEN a.cls = 'A' THEN (CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END)
                ELSE (CASE l.dc WHEN 'C' THEN l.amount ELSE -l.amount END) END) AS balance
FROM journal_lines l
JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
WHERE l.user_id = ?1 AND a.is_party = 1
GROUP BY l.account, a.name, l.party
HAVING balance <> 0
ORDER BY balance DESC;

-- name: daily_cash_flow  (현금성자산 일별 유입·유출, 통장 간 이체와 기초잔액 제외)
WITH cash AS (
  SELECT l.entry_id, l.entry_date,
         SUM(CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END) AS net
  FROM journal_lines l
  JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account AND a.cls = 'A' AND a.is_pay = 1
  JOIN journal_entries e ON e.id = l.entry_id AND e.kind <> 'open'
  WHERE l.user_id = ?1 AND l.entry_date BETWEEN ?2 AND ?3
  GROUP BY l.entry_id, l.entry_date
  HAVING net <> 0
)
SELECT entry_date,
       SUM(CASE WHEN net > 0 THEN net ELSE 0 END)  AS inflow,
       SUM(CASE WHEN net < 0 THEN -net ELSE 0 END) AS outflow,
       COUNT(*) AS entries
FROM cash GROUP BY entry_date ORDER BY entry_date;

-- name: next_entry_no  (?4 = 'YYYYMMDD') — 같은 batch 안에서 INSERT와 함께 실행
SELECT ?4 || '-' || printf('%03d', COALESCE(MAX(CAST(substr(entry_no, 10) AS INTEGER)), 0) + 1) AS next_no
FROM journal_entries WHERE user_id = ?1 AND entry_no LIKE ?4 || '-%';

-- ───────────────────────── 월마감 ─────────────────────────
-- 마감 잔액(period_balances)을 쓰는 쿼리. 마감한 달은 스냅샷 몇백 행만 읽고,
-- 분개(journal_lines)는 마지막 마감 이후 기간만 읽는다. 바인딩: ?1 = user_id

-- name: close_period  (?2 = 'YYYY-MM', ?3 = 현재 시각) — 아래 close_period_balances와 같은 batch로 이 순서대로 실행
-- 트리거가 직전 달 마감 여부를, CHECK가 그 달 대차 일치를 검사한다. 실패하면 batch 전체가 취소된다.
INSERT INTO period_closes (user_id, period, line_count, entry_count, debit_total, credit_total, closed_at)
SELECT ?1, ?2, COUNT(*),
       (SELECT COUNT(*) FROM journal_entries WHERE user_id = ?1 AND entry_date BETWEEN ?2 || '-01' AND ?2 || '-31'),
       COALESCE(SUM(CASE dc WHEN 'D' THEN amount END), 0),
       COALESCE(SUM(CASE dc WHEN 'C' THEN amount END), 0), ?3
FROM journal_lines WHERE user_id = ?1 AND entry_date BETWEEN ?2 || '-01' AND ?2 || '-31';

-- name: close_period_balances  (?2 = 'YYYY-MM') — 직전 달 누계 + 당월 발생액
INSERT INTO period_balances (user_id, period, account, cc, party, debit, credit, cum_debit, cum_credit)
SELECT ?1, ?2, account, cc, party, SUM(d), SUM(c), SUM(cd), SUM(cr)
FROM (
  SELECT account, cc, party, 0 AS d, 0 AS c, cum_debit AS cd, cum_credit AS cr
  FROM period_balances
  WHERE user_id = ?1 AND period = strftime('%Y-%m', ?2 || '-01', '-1 month')
  UNION ALL
  SELECT l.account, COALESCE(l.cc, ''), CASE WHEN a.is_party = 1 THEN l.party ELSE '' END,
         CASE l.dc WHEN 'D' THEN l.amount ELSE 0 END, CASE l.dc WHEN 'C' THEN l.amount ELSE 0 END,
         CASE l.dc WHEN 'D' THEN l.amount ELSE 0 END, CASE l.dc WHEN 'C' THEN l.amount ELSE 0 END
  FROM journal_lines l
  JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
  WHERE l.user_id = ?1 AND l.entry_date BETWEEN ?2 || '-01' AND ?2 || '-31'
)
GROUP BY account, cc, party;

-- name: reopen_period  (?2 = 'YYYY-MM', 가장 늦은 마감월만 가능) — 스냅샷은 CASCADE로 함께 지워진다
DELETE FROM period_closes WHERE user_id = ?1 AND period = ?2;

-- name: open_entries  (앱 시작 시 받는 전표: 마지막 마감 이후 전체)
SELECT e.* FROM journal_entries e
WHERE e.user_id = ?1
  AND e.entry_date > COALESCE((SELECT MAX(period) FROM period_closes WHERE user_id = ?1), '') || '-31'
ORDER BY e.entry_date, e.entry_no;

-- name: trial_balance_snap  (?3 시점 합계잔액시산표 = 직전 마감 누계 + 이후 분개)
WITH p AS (SELECT MAX(period) AS period FROM period_closes WHERE user_id = ?1 AND period < substr(?3, 1, 7)),
src AS (
  SELECT b.account, b.cum_debit AS d, b.cum_credit AS c
  FROM period_balances b JOIN p ON b.period = p.period WHERE b.user_id = ?1
  UNION ALL
  SELECT l.account, CASE l.dc WHEN 'D' THEN l.amount ELSE 0 END, CASE l.dc WHEN 'C' THEN l.amount ELSE 0 END
  FROM journal_lines l
  WHERE l.user_id = ?1 AND l.entry_date <= ?3   -- 하한은 상수 서브쿼리로 둬야 인덱스 범위 검색이 된다
    AND l.entry_date > COALESCE((SELECT MAX(period) FROM period_closes WHERE user_id = ?1 AND period < substr(?3, 1, 7)), '') || '-31'
)
SELECT a.cls, a.code, a.name, SUM(d) AS debit_total, SUM(c) AS credit_total, SUM(d) - SUM(c) AS debit_balance
FROM src JOIN accounts a ON a.user_id = ?1 AND a.code = src.account
GROUP BY a.cls, a.code, a.name
ORDER BY instr('ALQRX', a.cls), a.code;

-- name: pl_by_month  (?2 ~ ?3 = 'YYYY-MM' 기간의 월 × 관리센터 × 수익·비용 계정 발생액)
-- 손익계산서(월·누계), 성과평가, 대시보드 12개월 추이를 모두 이 결과에서 합산한다.
SELECT period, cc, cls, code, SUM(amount) AS amount FROM (
  SELECT b.period, b.cc, a.cls, a.code,
         CASE a.cls WHEN 'R' THEN b.credit - b.debit ELSE b.debit - b.credit END AS amount
  FROM period_balances b JOIN accounts a ON a.user_id = b.user_id AND a.code = b.account
  WHERE b.user_id = ?1 AND b.period BETWEEN ?2 AND ?3 AND a.cls IN ('R','X')
  UNION ALL
  SELECT substr(l.entry_date, 1, 7), COALESCE(l.cc, ''), a.cls, a.code,
         CASE a.cls WHEN 'R' THEN (CASE l.dc WHEN 'C' THEN l.amount ELSE -l.amount END)
                    ELSE (CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END) END
  FROM journal_lines l JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
  WHERE l.user_id = ?1 AND l.entry_date <= ?3 || '-31'
    AND l.entry_date >= MAX(?2 || '-01', COALESCE((SELECT MAX(period) FROM period_closes WHERE user_id = ?1), '') || '-32')
    AND a.cls IN ('R','X')
)
GROUP BY period, cc, cls, code
HAVING amount <> 0
ORDER BY period, cc, cls, code;

-- name: net_worth_by_month  (?2 ~ ?3 = 'YYYY-MM', 마감한 달의 월말 자산·부채. 미마감 달은 trial_balance_snap으로 계산)
SELECT b.period, a.cls, SUM(CASE a.cls WHEN 'A' THEN b.cum_debit - b.cum_credit ELSE b.cum_credit - b.cum_debit END) AS balance
FROM period_balances b JOIN accounts a ON a.user_id = b.user_id AND a.code = b.account
WHERE b.user_id = ?1 AND b.period BETWEEN ?2 AND ?3 AND a.cls IN ('A','L')
GROUP BY b.period, a.cls ORDER BY b.period, a.cls;

-- name: party_balances_snap  (거래처별 미수금·미지급 잔액 = 마지막 마감 잔액 + 이후 분개)
WITH lc AS (SELECT MAX(period) AS period FROM period_closes WHERE user_id = ?1),
src AS (
  SELECT b.account, b.party, b.cum_debit - b.cum_credit AS v
  FROM period_balances b JOIN lc ON b.period = lc.period WHERE b.user_id = ?1
  UNION ALL
  SELECT l.account, l.party, CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END
  FROM journal_lines l
  WHERE l.user_id = ?1
    AND l.entry_date > COALESCE((SELECT MAX(period) FROM period_closes WHERE user_id = ?1), '') || '-31'
)
SELECT src.account, a.name, src.party,
       SUM(CASE a.cls WHEN 'A' THEN v ELSE -v END) AS balance
FROM src JOIN accounts a ON a.user_id = ?1 AND a.code = src.account AND a.is_party = 1
GROUP BY src.account, a.name, src.party
HAVING balance <> 0
ORDER BY balance DESC;

-- name: project_summary  (프로젝트 태그별 기간·전표 수·수익·비용. 태그 하나씩만 — 하위까지 합치려면 project_rollup)
WITH t AS (
  SELECT e.id, e.entry_date, j.value AS tag
  FROM journal_entries e, json_each(e.tags) j
  WHERE e.user_id = ?1
)
SELECT t.tag, MIN(t.entry_date) AS first_date, MAX(t.entry_date) AS last_date, COUNT(DISTINCT t.id) AS entries,
       SUM(CASE WHEN a.cls = 'R' THEN CASE l.dc WHEN 'C' THEN l.amount ELSE -l.amount END ELSE 0 END) AS revenue,
       SUM(CASE WHEN a.cls = 'X' THEN CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END ELSE 0 END) AS expense,
       (SELECT amount FROM tag_budgets b WHERE b.user_id = ?1 AND b.tag = t.tag) AS budget
FROM t
JOIN journal_lines l ON l.entry_id = t.id
LEFT JOIN accounts a ON a.user_id = ?1 AND a.code = l.account
GROUP BY t.tag
ORDER BY last_date DESC;

-- name: cc_budget_tree  (?2 ~ ?3 = 기간, ?4 = 개월 수(당월 1, 연 누계 12). 앱의 예산 및 평가 → 예산과 같은 계산. 배정은 보지 않고 코드 계층으로 묶으므로, 배정으로 다른 곳에 옮긴 하위 센터가 있으면 앱의 상위 금액과 그만큼 다르다.
--   센터마다 자기 몫의 예산·실적을 두고, 상위 센터(XY00) = 세부 센터 + 미분류(상위에 바로 기록한 몫).
--   예산은 기간에 맞춰 바꾼다: 월 예산 × 개월 수, 연 예산 ÷ 12 × 개월 수)
WITH own AS (
  SELECT c.code,
         CASE WHEN c.code LIKE '__00' THEN c.code ELSE substr(c.code, 1, 2) || '00' END AS top,
         COALESCE((SELECT CASE b.per WHEN 'y' THEN b.amount / 12.0 ELSE b.amount END * ?4
                   FROM cc_budgets b WHERE b.user_id = ?1 AND b.cc = c.code), 0) AS budget,
         COALESCE((SELECT SUM(CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END)
                   FROM journal_lines l
                   JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account AND a.cls = 'X'
                   WHERE l.user_id = ?1 AND l.cc = c.code AND l.entry_date BETWEEN ?2 AND ?3), 0) AS actual
  FROM cost_centers c
  WHERE c.user_id = ?1
)
SELECT top,
       ROUND(SUM(budget)) AS budget,
       SUM(actual) AS actual,
       ROUND(SUM(CASE WHEN code = top THEN budget ELSE 0 END)) AS unclassified_budget,
       SUM(CASE WHEN code = top THEN actual ELSE 0 END) AS unclassified_actual
FROM own
GROUP BY top
HAVING SUM(budget) <> 0 OR SUM(actual) <> 0
ORDER BY top;

-- name: project_rollup  (?2 = 태그. 하위 프로젝트(?2/…)까지 합친 비용과 총예산. 총예산 = 자기(미분류) + 하위 예산)
SELECT ?2 AS tag,
       (SELECT COUNT(DISTINCT e.id) FROM journal_entries e, json_each(e.tags) j
         WHERE e.user_id = ?1 AND (j.value = ?2 OR substr(j.value, 1, length(?2) + 1) = ?2 || '/')) AS entries,
       (SELECT SUM(CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END)
          FROM journal_lines l
          JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account AND a.cls = 'X'
         WHERE l.entry_id IN (SELECT e.id FROM journal_entries e, json_each(e.tags) j
                               WHERE e.user_id = ?1 AND (j.value = ?2 OR substr(j.value, 1, length(?2) + 1) = ?2 || '/'))) AS expense,
       (SELECT SUM(amount) FROM tag_budgets WHERE user_id = ?1 AND (tag = ?2 OR substr(tag, 1, length(?2) + 1) = ?2 || '/')) AS budget,
       (SELECT start_date || ' ~ ' || end_date FROM tag_plans WHERE user_id = ?1 AND tag = ?2) AS plan;

-- name: project_by_account  (?2 = 태그. 프로젝트 비용을 계정별로)
SELECT l.account, a.name, SUM(CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END) AS expense
FROM journal_entries e, json_each(e.tags) j
JOIN journal_lines l ON l.entry_id = e.id
JOIN accounts a ON a.user_id = e.user_id AND a.code = l.account AND a.cls = 'X'
WHERE e.user_id = ?1 AND j.value = ?2
GROUP BY l.account, a.name
HAVING expense <> 0
ORDER BY expense DESC;
