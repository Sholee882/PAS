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

-- name: management_pl  (관리손익: 관리센터 × 계정, ?2 ~ ?3)
SELECT COALESCE(l.cc, '') AS cc, c.name AS cc_name, c.type AS cc_type, a.cls, a.code, a.name,
       SUM(CASE WHEN a.cls = 'R' THEN (CASE l.dc WHEN 'C' THEN l.amount ELSE -l.amount END)
                ELSE (CASE l.dc WHEN 'D' THEN l.amount ELSE -l.amount END) END) AS amount
FROM journal_lines l
JOIN accounts a ON a.user_id = l.user_id AND a.code = l.account
LEFT JOIN cost_centers c ON c.user_id = l.user_id AND c.code = l.cc
WHERE l.user_id = ?1 AND l.entry_date BETWEEN ?2 AND ?3 AND a.cls IN ('R','X')
GROUP BY l.cc, c.name, c.type, a.cls, a.code, a.name
ORDER BY c.type DESC, l.cc, a.cls, a.code;

-- name: ledger  (총계정원장, ?4 = 계정코드, ?2 ~ ?3) — 전기이월은 ?2 이전 합계로 별도 조회
SELECT l.entry_date, e.entry_no, l.line_no, l.dc, l.amount, l.party, l.cc,
       COALESCE(NULLIF(l.descr,''), e.memo) AS descr,
       (SELECT group_concat(DISTINCT o.account) FROM journal_lines o
         WHERE o.entry_id = l.entry_id AND o.dc <> l.dc) AS counter_accounts
FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
WHERE l.user_id = ?1 AND l.account = ?4 AND l.entry_date BETWEEN ?2 AND ?3
ORDER BY l.entry_date, e.entry_no, l.line_no;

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
