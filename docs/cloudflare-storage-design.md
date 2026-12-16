# 개인 재무 ERP · Cloudflare 저장소 설계

## 결론

| 용도 | 서비스 | 이유 |
|---|---|---|
| 회계 데이터 (전표·계정·센터·예산) | **D1** (SQLite) | 복식부기는 관계형 데이터다. 시산표·관리손익을 SQL 집계로 처리하고, 전표 헤더와 행을 한 트랜잭션으로 저장해야 한다. |
| 정기 백업, 영수증 이미지 | **R2** | 객체 저장소. 야간 백업 파일과 첨부를 보관한다. |
| 화면 + API | **Workers** (정적 파일 + API 한 프로젝트) | 지금의 `index.html`을 그대로 정적 파일로 두고 `/api/*`만 Worker가 처리한다. |
| 로그인 | **패스키(WebAuthn) + Worker 세션** | 앱 디자인의 로그인 화면에서 지문·얼굴·화면 잠금으로 로그인한다. 비밀번호를 저장하지 않고, 서명 검증이 가벼워 무료 등급 CPU 10ms 안에 들어온다. 자세한 내용은 [`deploy.md`](deploy.md). |
| 정기 작업 | **Cron Triggers** | 매일 D1 → R2 백업, 대차 점검. |

**KV는 쓰지 않는다.** 쓰기가 전 세계로 퍼지기까지 지연되는 최종 일관성 저장소라서, 방금 저장한 전표가 바로 안 보이거나 잔액이 어긋날 수 있다. 트랜잭션과 집계 쿼리도 없다.
**Durable Objects**는 실시간 동시 편집이 필요할 때만 검토한다. 개인 장부에는 D1이면 충분하다.

## 데이터 모델

파일: [`db/migrations/0001_initial.sql`](../db/migrations/0001_initial.sql), 로그인 [`0002_auth.sql`](../db/migrations/0002_auth.sql), 기본 데이터 [`db/seed.sql`](../db/seed.sql), 보고서 쿼리 [`db/queries.sql`](../db/queries.sql)

```
users ─┬─ accounts (계정과목)        PK (user_id, code)
       ├─ cost_centers (관리센터)    PK (user_id, code)
       ├─ journal_entries (전표 헤더) PK id, UNIQUE (user_id, entry_no)
       │    └─ journal_lines (전표 행) PK (entry_id, line_no)
       │          FK → accounts, cost_centers
       ├─ budgets (월 예산)          PK (user_id, account)
       ├─ period_closes (월마감 이력)   PK (user_id, period)
       │    └─ period_balances (마감 잔액) PK (user_id, period, account, cc, party)
       └─ audit_log (변경 이력)
```

지금의 JSON 문서와 대응 관계:

| 현재 (아티팩트 DB) | D1 |
|---|---|
| `je/{id}` 문서 | `journal_entries` 1행 |
| 문서 안 `lines[]` 배열 | `journal_lines` 여러 행 (`line_no` = 배열 순서) |
| `lines[].acc / dc / amt / cc / party / desc` | `account / dc / amount / cc / party / descr` |
| `f` (간편 입력 원본) | `input_json` (JSON 문자열) |
| `coa/{code}` (수정·추가분만) | `accounts` (기본 계정까지 모두 행으로) |
| 코드에 박힌 기본 계정·센터 | 가입할 때 `seed.sql`로 사용자별 생성 |
| `cc/{code}` | `cost_centers` |
| `meta/settings.budgets` | `budgets` |
| `close/{YYYY-MM}` 문서 (마감월, 행 수, 차변·대변 합계, 계정별 당월 발생액) | `period_closes` 1행. `period_balances`는 옮길 때 `close_period_balances`를 첫 달부터 다시 실행해 만든다. |
| `je.kind='rev'`, `je.rev` (원 전표 id) | `kind='rev'`, `reverses_id` |

### 설계 결정

1. **사용자별 행 분리(`user_id`)**: 지금처럼 각자 자기 장부만 보도록 모든 테이블에 `user_id`를 둔다. Worker는 요청마다 인증된 사용자 ID로만 조회한다. 혼자 쓰더라도 가족 계정을 추가할 수 있다.
2. **금액은 원 단위 `INTEGER`**: 부동소수 오차가 없다. 외화가 필요해지면 `currency`와 `fx_rate` 열을 추가한다.
3. **날짜는 `'YYYY-MM-DD'` 텍스트**: 문자열 비교가 날짜 순서와 같아서 `BETWEEN`과 인덱스가 그대로 동작한다.
4. **`journal_lines.entry_date` 중복 저장**: 보고서가 전표 헤더와 조인하지 않고 행 테이블 인덱스만으로 집계한다. 헤더 날짜를 바꾸면 API가 행도 함께 바꾼다.
5. **대차 일치는 API에서 강제한다**: SQLite에는 "트랜잭션 끝에서 검사" 제약이 없다. 그래서 Worker가 저장 전에 차변 합계 = 대변 합계, 2행 이상인지를 검사한다. 헤더와 행은 `batch()` 하나로 저장해 전부 성공하거나 전부 실패하게 한다. `v_unbalanced` 뷰는 항상 0행이어야 하며, 야간 Cron이 점검한다.
6. **계정·센터는 코드로 참조하고 외래키를 건다**: 없는 계정코드나 센터코드로는 저장되지 않는다. 쓰인 계정은 지울 수 없고 `closed`로 숨긴다.
7. **낙관적 동시성 제어(`version`)**: 지금의 "마지막 저장이 이김" 방식을 바꾼다. 휴대폰과 PC에서 같은 전표를 고치면, 늦게 저장한 쪽은 `409`를 받고 다시 불러온다.
   `UPDATE … SET version = version + 1 WHERE id = ? AND version = ?`
8. **전표번호**: `(user_id, entry_no)`에 UNIQUE를 걸고, 번호 계산(`next_entry_no`)과 INSERT를 같은 batch에서 실행한다. 충돌하면 재시도한다.
9. **감사 추적**: 전표를 만들거나 고치거나 지울 때, 그리고 마감·마감 취소 때마다 `audit_log`에 변경 전후 JSON을 남긴다.
10. **정정은 전진적으로, 집계는 월마감 잔액으로**: 아래 [월마감](#월마감) 참고. 마감한 달의 분개는 바뀌지 않으므로 그 달의 잔액을 한 번 저장해 두고, 보고서는 "마감 잔액 + 미마감 기간 분개"만 읽는다.

## 월마감

분개의 취소·수정은 항상 새 전표(역분개 또는 정정 분개)로 한다. 그래서 마감한 달은 다시 바뀌지 않고, 그 달의 잔액을 저장해 두어도 원장과 어긋나지 않는다.

### 테이블

| 테이블 | 내용 |
|---|---|
| `period_closes` | 마감한 달(`'YYYY-MM'`), 그 달 분개 행 수, 차변·대변 합계, 마감 시각. 가장 늦은 달의 말일까지가 잠금 구간이다. |
| `period_balances` | 마감한 달마다 계정 × 관리센터 × 거래처 단위로 **당월 발생액**(`debit`, `credit`)과 **월말 누계**(`cum_debit`, `cum_credit`). 잔액 = 누계 차변 − 누계 대변. 거래처는 거래처 관리 계정(`is_party=1`, 미수금 등)에만 남기고 나머지는 `''`로 묶는다. 지출처까지 남기면 행이 불어나기 때문이다. |
| `journal_entries.reverses_id`, `kind='rev'` | 역분개 전표가 어느 전표를 취소하는지 연결한다. |

### 규칙 (DB가 강제)

| 규칙 | 방법 |
|---|---|
| 마감은 첫 달부터 빈틈없이 한 달씩 | `tr_close_contiguous` 트리거. 첫 마감은 그 이전 분개가 없어야 한다. |
| 대차가 맞지 않는 달은 마감 불가 | `period_closes`의 `CHECK (debit_total = credit_total)` |
| 마감한 달의 전표·분개는 생성·수정·삭제 불가 | `journal_entries`·`journal_lines`의 INSERT/UPDATE/DELETE 트리거 6개 (`period_closed` 오류). 미마감 전표의 날짜를 마감월로 옮기는 것도 막는다. API 검사와 이중 방어다. |
| 마감 취소는 가장 늦은 달부터 | `tr_reopen_latest` 트리거. 스냅샷은 `ON DELETE CASCADE`로 함께 지워진다. |

정정 흐름: 마감한 달의 전표가 틀렸으면 **오늘 날짜(미마감 기간)에** 역분개(`kind='rev'`, 차대를 뒤집은 분개)와 올바른 분개를 새로 넣는다. 마감 취소는 "마감을 너무 일찍 했다" 같은 예외 상황에만 쓰고, `audit_log`에 남긴다.

### 마감 실행

`queries.sql`의 `close_period` → `close_period_balances`를 **같은 batch**로 실행한다. 직전 달 누계에 당월 발생액을 더해 새 스냅샷을 만든다. 하나라도 실패하면(연속성, 대차 불일치) 전부 취소된다.

```js
await env.DB.batch([
  env.DB.prepare(Q.close_period).bind(uid, '2026-11', Date.now()),
  env.DB.prepare(Q.close_period_balances).bind(uid, '2026-11'),
  env.DB.prepare(`INSERT INTO audit_log (user_id,entity,entity_id,action,at) VALUES (?,?,?,?,?)`)
      .bind(uid, 'period', '2026-11', 'close', Date.now()),
]);
```

언제 마감할지는 사용자가 정한다. 예: 카드 명세서가 확정되고 미입력 거래가 없음을 확인한 뒤 "11월 마감" 버튼을 누른다. 자동 마감은 하지 않는다(늦게 생각난 거래를 넣을 수 없게 되므로).

### 마감 잔액을 쓰는 쿼리

| 쿼리 | 읽는 범위 |
|---|---|
| `open_entries` | 마지막 마감 이후 전표만 (앱 시작 시) |
| `trial_balance_snap` | 기준일 직전 마감월의 스냅샷 + 그 이후 분개 |
| `pl_by_month` | 마감월은 스냅샷 발생액, 미마감월은 분개. 손익계산서(월·연누계), 관리손익, 12개월 추이를 모두 여기서 합산한다. |
| `net_worth_by_month` | 마감월 월말 자산·부채 (순자산 추이) |
| `party_balances_snap` | 마지막 마감 잔액 + 이후 분개로 거래처별 미수금·미지급 잔액 |

D1 무료 등급은 "훑어본 행" 기준으로 하루 500만 행을 읽을 수 있다. 하한 날짜를 상수 서브쿼리로 둬야 `ix_jl_user_date` 인덱스 범위 검색이 되므로, 위 쿼리들은 그렇게 작성했다(실행 계획으로 확인).

예상 효과: 2년 치 분개 10,012행을 23개월 마감하면 스냅샷이 828행(한 달 36행)이다. 시산표 한 번에 읽는 행이 약 1만 행에서 "한 달 스냅샷 + 미마감 분개", 즉 수백 행으로 줄어든다. 10년이 지나도 같다.

## API (Worker)

| 메서드 · 경로 | 내용 |
|---|---|
| `GET /api/bootstrap` | 계정, 센터, 예산, 마감 이력, **마지막 마감월 스냅샷**, **미마감 전표**(`open_entries`)를 한 번에 받는다. 첫 로그인이면 `seed.sql`을 실행한다. |
| `GET /api/entries?from&to` | 기간의 전표 헤더와 행. 마감된 과거 기간 원장·분개장을 볼 때만 쓴다. |
| `GET /api/snapshots?from&to` | 기간의 월별 마감 잔액 (12개월 추이, 연누계) |
| `POST /api/periods/:ym/close` | 월마감. `close_period` + `close_period_balances` + `audit_log`를 한 batch로. |
| `DELETE /api/periods/:ym` | 마감 취소 (가장 늦은 달만) |
| `POST /api/entries/:id/reverse` | 역분개 전표 생성 (`kind='rev'`, `reverses_id`, 미마감 기간 날짜) |
| `PUT /api/entries/:id` | 전표 생성·수정. 대차 검사, 마감 검사(트리거와 이중), `version` 검사를 거치고 `audit_log`를 기록한다. |
| `DELETE /api/entries/:id?version=` | 삭제. 행은 CASCADE로 함께 지워진다. |
| `PUT /api/accounts/:code`, `PUT /api/cost-centers/:code`, `PUT /api/budgets` | 기준정보 |
| `GET /api/reports/{trial-balance,income-statement,management-pl,ledger,parties,cash-flow}` | `queries.sql`의 각 쿼리 |
| `GET /api/export.csv?from&to` | `v_raw` 뷰를 CSV로 내보낸다. |
| `POST /api/import` | CSV 또는 JSON 전표를 가져온다. 모두 검증한 뒤 batch로 저장한다. |

전표 저장 예:

```js
const stmts = [
  env.DB.prepare(`INSERT INTO journal_entries (id,user_id,entry_date,entry_no,kind,memo,input_json,created_at,updated_at)
                  VALUES (?,?,?,?,?,?,?,?,?)`).bind(id, uid, date, no, kind, memo, json, now, now),
  ...lines.map((l, i) => env.DB.prepare(`INSERT INTO journal_lines
      (entry_id,line_no,user_id,entry_date,account,dc,amount,cc,party,descr) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, i + 1, uid, date, l.acc, l.dc, l.amt, l.cc || null, l.party, l.desc)),
  env.DB.prepare(`INSERT INTO audit_log (user_id,entity,entity_id,action,after_json,at) VALUES (?,?,?,?,?,?)`)
      .bind(uid, 'entry', id, 'create', JSON.stringify(body), now),
];
await env.DB.batch(stmts);   // 하나의 트랜잭션: 하나라도 실패하면 전부 취소
```

수정할 때는 헤더 UPDATE(version 조건 포함), 기존 행 DELETE, 새 행 INSERT, `audit_log`를 같은 batch에 넣는다.

## 화면(index.html) 쪽 변경

저장소 접근이 `put()`, `del()`, `onSnapshot` 세 곳에 모여 있어서 바꿀 범위가 작다.

지금 앱에도 월마감과 역분개가 들어가 있다(회계 장부 → 월마감 탭, 전표 조회·수정 창의 역분개 버튼). 규칙은 D1 트리거와 같다: 마감은 한 달씩 순서대로, 마감월까지의 전표는 추가·수정·삭제 불가(`saveJe`와 각 입력 창에서 검사), 마감 취소는 가장 최근 달부터. 역분개된 원 전표와 역분개 전표는 수정 창 대신 조회 창으로 열리고, 역분개 전표를 지우면 원 전표가 다시 유효해진다. D1로 옮기면 같은 규칙을 서버가 한 번 더 강제한다.

- `claude.use('db')` 대신 `fetch('/api/…')`를 쓰는 어댑터로 바꾼다. 화면 상태(`S.je`, `S.coa`, `S.cc`)는 그대로 둔다.
- 실시간 구독 대신 다음 시점에 다시 불러온다: 저장 직후, 다른 기기에서 돌아와 창에 포커스가 갈 때, 월을 바꿀 때.
- 앱을 열 때 전체 전표 대신 **마감 잔액 + 미마감 전표**만 받는다. 연 단위 이상 마감을 유지하면 받는 양이 1년 치(약 2MB)를 넘지 않는다. 마감된 기간의 분개장·원장은 그 화면을 열 때 기간을 지정해 따로 받는다.
- 브라우저 집계는 지금처럼 하되, 계정 잔액은 "스냅샷 누계 + 미마감 분개"로 계산한다. 현재 `index.html`은 이미 월 × 계정 합계 캐시(`ix()`)로 집계하므로, 마감월 버킷을 스냅샷 값으로 채우는 방식으로 바꿀 수 있다.
- 기본 계정·센터 상수(`SYS`, `CCS`, `DCC`)는 서버의 `seed.sql`로 옮겨 한 곳에서만 관리한다.

## 이전(마이그레이션)

1. 지금 아티팩트에 **JSON 전체 내보내기**를 추가한다(전표, 수정한 계정·센터, 예산). 지금 있는 CSV 내보내기는 전표 행만 담고 있어서, 사용자가 만든 계정·센터 정의는 빠진다.
2. D1에 사용자를 만들고 `seed.sql`을 실행한다.
3. `POST /api/import`로 JSON을 넣는다. 처리 순서는 계정 → 센터 → 전표 순이고, `id`와 `entry_no`는 그대로 유지한다. 넣은 뒤 `v_unbalanced`와 시산표 합계가 원래 앱과 같은지 확인한다.

## 백업과 복구

- **D1 Time Travel**: 일정 기간 안의 임의 시점으로 데이터베이스를 되돌릴 수 있다. 보존 기간은 요금제마다 다르니 현재 문서를 확인한다.
- **야간 Cron → R2**: `v_raw`(CSV)와 테이블 전체(JSON)를 `backups/YYYY-MM-DD/`에 저장한다. 일정 기간이 지난 파일은 R2 수명주기 규칙으로 지운다.
- 같은 Cron에서 `v_unbalanced`가 0행인지, 시산표 차변 합계 = 대변 합계인지 점검한다.

## 보안

- 모든 요청이 Worker를 먼저 거친다(`run_worker_first`). 로그인 화면과 그 스크립트를 빼면 세션 쿠키가 없을 때 화면은 `/login`으로, API는 401로 막는다. 로그인 방식과 보안 설정은 [`deploy.md`](deploy.md)의 "로그인 설계"에 정리했다.
- 모든 쿼리는 `prepare().bind()`로만 만든다. 문자열을 이어 붙이지 않는다.
- 금융 데이터이므로 Worker 로그에 전표 내용을 남기지 않는다.

## 용량과 비용 (예상)

개인 1명이 하루 10건, 행 3개씩 입력하면 연 약 11,000행, 수 MB 수준이다. 무료 등급 한도(2026-12, cloudflare-docs 원본 기준)와 비교하면:

| 항목 | 무료 한도 | 예상 사용량 |
|---|---|---|
| 정적 파일 요청 | 무제한 | – |
| Worker 요청 | 10만/일, 요청당 CPU 10ms | 수백/일. 큰 JSON 직렬화는 CPU 10ms를 넘을 수 있어 응답 범위를 미마감 기간으로 줄인다. |
| D1 읽기 | 500만 행/일 (훑어본 행 기준) | 월마감을 쓰면 화면 하나에 수백 행 |
| D1 쓰기 | 10만 행/일 | 전표 1건에 인덱스·감사로그 포함 약 15~20행. 월마감 1회에 스냅샷 수십~수백 행 |
| D1 용량 | DB당 500MB | 연 약 5MB |
| D1 Time Travel | 7일 | – |
| R2 | 10GB, 쓰기 100만/월, 읽기 1,000만/월 | 백업과 영수증 |
| Cron | 계정당 5개, 실행당 CPU 10ms | 야간 백업은 전날 변경분만 저장하고, 전체 백업은 Worker 밖(`wrangler d1 export`)에서 |

한도와 가격은 바뀌므로 배포 전에 다시 확인한다.

## 브라우저 성능

모바일 저가형 기기(Chrome CPU 6배 감속)에서 10년 치(분개 11만 행)를 넣고 측정했다. 실기기 측정이 아니라 크기만 참고한다.

| | 개선 전 | 개선 후 |
|---|---|---|
| 대시보드 | 660ms | 380ms (대부분 첫 집계 캐시 생성과 화면 배치) |
| 현금흐름 | 840ms, 화면 요소 7.6만 개 | 90ms, 화면 요소 약 2,900개 |
| 분개장·원장·시산표·재무제표·관리손익 | 55~90ms | 45~75ms |

개선 내용(`index.html`): 전표가 바뀔 때만 월 × 계정 합계와 월별 전표 목록을 한 번 만들고(`ix()`), 기간 집계는 월 합계를 더한다. 월 단위 화면은 그 달 전표만 본다. 거래처별 내역은 펼칠 때 그린다.
남는 비용은 전체 전표를 받아 해석하는 시간(10년 치 23MB, 약 0.4초)과 메모리(약 80MB)인데, 이는 월마감 후 미마감 전표만 받으면 사라진다.

## 검증 기록

`0001_initial.sql`(당시 `schema.sql`), `seed.sql`, `queries.sql`을 로컬 SQLite 3.53으로 실행해 확인했다. D1은 SQLite 기반이다.

- 기본 계정 38개와 관리센터 10개 생성
- 예시 전표 5건(기초잔액, 급여, 1/n 정산, 정산 입금, 카드대금)으로 시산표, 손익계산서, 관리손익, 원장, 거래처 잔액, 일별 현금흐름, 다음 전표번호 쿼리 결과 확인
- 없는 계정코드, 잘못된 차대 값, 중복 전표번호는 제약조건으로 거부됨
- 월마감: 2년 치 가상 분개 10,012행을 23개월 순차 마감한 뒤 `trial_balance_snap`(6개 기준일), `pl_by_month`(월·연누계·관리손익), `net_worth_by_month`, `party_balances_snap` 결과가 스냅샷을 쓰지 않는 원래 쿼리와 모두 일치
- 마감월 전표의 생성·수정·삭제·마감월로 날짜 이동, 건너뛴 마감, 중간 달 마감 취소, 대차 불일치 달 마감이 모두 거부되고, 실패한 마감 batch는 전부 취소됨

D1 위에서 직접 실행해 보지는 않았다.
