# 개인 재무 ERP · Cloudflare 저장소 설계

## 결론

| 용도 | 서비스 | 이유 |
|---|---|---|
| 회계 데이터 (전표·계정·센터·예산) | **D1** (SQLite) | 복식부기는 관계형 데이터다. 시산표·관리손익을 SQL 집계로 처리하고, 전표 헤더와 행을 한 트랜잭션으로 저장해야 한다. |
| 정기 백업, 영수증 이미지 | **R2** | 객체 저장소. 야간 백업 파일과 첨부를 보관한다. |
| 화면 + API | **Workers** (정적 파일 + API 한 프로젝트) | 지금의 `index.html`을 그대로 정적 파일로 두고 `/api/*`만 Worker가 처리한다. |
| 로그인 | **Cloudflare Access** | 코드 없이 이메일 OTP·Google 로그인을 앞단에 둔다. Worker는 Access가 넘겨 준 JWT에서 사용자를 식별한다. |
| 정기 작업 | **Cron Triggers** | 매일 D1 → R2 백업, 대차 점검. |

**KV는 쓰지 않는다.** 쓰기가 전 세계로 퍼지기까지 지연되는 최종 일관성 저장소라서, 방금 저장한 전표가 바로 안 보이거나 잔액이 어긋날 수 있다. 트랜잭션과 집계 쿼리도 없다.
**Durable Objects**는 실시간 동시 편집이 필요할 때만 검토한다. 개인 장부에는 D1이면 충분하다.

## 데이터 모델

파일: [`db/schema.sql`](../db/schema.sql), 기본 데이터 [`db/seed.sql`](../db/seed.sql), 보고서 쿼리 [`db/queries.sql`](../db/queries.sql)

```
users ─┬─ accounts (계정과목)        PK (user_id, code)
       ├─ cost_centers (관리센터)    PK (user_id, code)
       ├─ journal_entries (전표 헤더) PK id, UNIQUE (user_id, entry_no)
       │    └─ journal_lines (전표 행) PK (entry_id, line_no)
       │          FK → accounts, cost_centers
       ├─ budgets (월 예산)          PK (user_id, account)
       ├─ period_locks (마감일)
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
9. **감사 추적과 마감**: 전표를 만들거나 고치거나 지울 때마다 `audit_log`에 변경 전후 JSON을 남긴다. `period_locks.locked_through` 이전 일자의 전표는 API가 거부한다. 마감 후 정정은 정정 전표로 한다.
10. **집계 테이블은 두지 않는다**: 개인 규모(연 수천 행)에서는 시산표 같은 집계를 매번 SQL로 계산해도 충분히 빠르다. 느려지면 월별 계정 잔액 스냅샷 테이블을 추가한다.

## API (Worker)

| 메서드 · 경로 | 내용 |
|---|---|
| `GET /api/bootstrap` | 계정, 센터, 예산, 마감일을 한 번에 받는다. 첫 로그인이면 `seed.sql`을 실행한다. |
| `GET /api/entries?from&to` | 기간의 전표 헤더와 행 |
| `PUT /api/entries/:id` | 전표 생성·수정. 대차 검사, 마감 검사, `version` 검사를 거치고 `audit_log`를 기록한다. |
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

- `claude.use('db')` 대신 `fetch('/api/…')`를 쓰는 어댑터로 바꾼다. 화면 상태(`S.je`, `S.coa`, `S.cc`)는 그대로 둔다.
- 실시간 구독 대신 다음 시점에 다시 불러온다: 저장 직후, 다른 기기에서 돌아와 창에 포커스가 갈 때, 월을 바꿀 때.
- 보고서는 지금처럼 브라우저가 집계해도 되고, 데이터가 많아지면 `/api/reports/*`로 옮긴다.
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

- Cloudflare Access로 사이트 전체를 보호한다. Worker는 `Cf-Access-Jwt-Assertion` 헤더의 JWT 서명을 검증한 뒤 `sub`(또는 email)로 `users.auth_sub`를 찾는다. 헤더 값을 검증 없이 믿지 않는다.
- 모든 쿼리는 `prepare().bind()`로만 만든다. 문자열을 이어 붙이지 않는다.
- 금융 데이터이므로 Worker 로그에 전표 내용을 남기지 않는다.

## 용량과 비용 (예상)

개인 1명이 하루 10건, 행 3개씩 입력하면 연 약 11,000행, 수 MB 수준이다. D1, Workers, R2 모두 무료 등급 한도 안에서 운영될 가능성이 높다. 한도와 가격은 바뀌므로 배포 전에 Cloudflare 요금 페이지에서 다시 확인한다.

## 검증 기록

`schema.sql`, `seed.sql`, `queries.sql`을 로컬 SQLite 3.53으로 실행해 확인했다. D1은 SQLite 기반이다.

- 기본 계정 38개와 관리센터 10개 생성
- 예시 전표 5건(기초잔액, 급여, 1/n 정산, 정산 입금, 카드대금)으로 시산표, 손익계산서, 관리손익, 원장, 거래처 잔액, 일별 현금흐름, 다음 전표번호 쿼리 결과 확인
- 없는 계정코드, 잘못된 차대 값, 중복 전표번호는 제약조건으로 거부됨

D1 위에서 직접 실행해 보지는 않았다.
