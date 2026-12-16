# 배포와 로그인

Cloudflare Workers 무료 플랜에 올리는 방법과 로그인(패스키) 설계를 정리했다.

> **지금 상태**: 로그인은 완성됐지만 전표 API(D1 저장)는 아직이다. Cloudflare에 올린 앱은 로그인 뒤 열리지만, 입력한 장부는 서버에 저장되지 않고 새로고침하면 사라진다. 실제 장부는 전표 API를 붙인 뒤 옮긴다.

## 배포 순서

필요한 것: Node.js 20 이상, Cloudflare 계정.

1. 의존성을 설치하고 Cloudflare에 로그인한다.

   ```bash
   npm install
   ```

   ```bash
   npx wrangler login
   ```

2. D1 데이터베이스를 만든다. 출력에 나오는 `database_id`를 `wrangler.jsonc`의 `database_id` 자리에 넣는다.

   ```bash
   npx wrangler d1 create pas
   ```

3. 테이블을 만든다 (`db/migrations/`의 0001 장부, 0002 로그인).

   ```bash
   npm run db:migrate:remote
   ```

4. **설정 코드**를 정한다. 처음 접속한 사람이 장부 주인으로 등록되지 않도록, 최초 설정 화면은 이 코드를 아는 사람만 통과한다. 아래 명령을 실행하면 값을 물어본다. 길고 무작위한 값을 넣는다(예: 비밀번호 관리 앱에서 만든 30자 이상).

   ```bash
   npx wrangler secret put SETUP_TOKEN
   ```

5. 배포한다. 출력에 나오는 `https://pas.<내 서브도메인>.workers.dev` 주소가 앱 주소다.

   ```bash
   npm run deploy
   ```

6. 휴대폰으로 그 주소를 열어 **처음 설정**을 한다: 이름 + 설정 코드 → 패스키 만들기 → 복구 코드 10개 보관.
   첫 패스키는 휴대폰에 만드는 것을 권한다. iCloud 키체인·Google 비밀번호 관리자에 저장된 패스키는 같은 계정의 다른 기기와 동기화되고, PC에서는 "다른 기기 사용" → QR 코드를 휴대폰으로 찍어 로그인할 수 있다. PC에 로그인한 뒤 **계정과목·관리 → 보안 → 패스키 추가**로 PC 자체 패스키(Windows Hello, Touch ID)도 등록해 둔다.

7. 설정이 끝나면 최초 설정은 다시 열리지 않는다(사용자가 이미 있으면 서버가 거부). 원하면 설정 코드를 지운다.

   ```bash
   npx wrangler secret delete SETUP_TOKEN
   ```

### 주소(도메인)를 정하고 시작하기

패스키는 등록한 도메인에 묶인다. `workers.dev`에서 등록한 패스키는 나중에 내 도메인(예: `pas.example.com`)으로 옮기면 쓸 수 없다. 내 도메인을 쓸 계획이면 그 도메인을 연결한 뒤 최초 설정을 한다. 이미 등록했다면 새 도메인에서 복구 코드로 로그인한 뒤 새 패스키를 등록한다.

### 로컬에서 실행

```bash
cp .dev.vars.example .dev.vars
```

```bash
npm run db:migrate:local
```

```bash
npm run dev
```

`http://localhost:8787`로 연다. `127.0.0.1`은 패스키 도메인(RP ID)으로 쓸 수 없어서 로그인이 되지 않는다.

## 로그인 설계

### 왜 패스키인가

| 방식 | 무료 플랜에서의 문제 |
|---|---|
| 비밀번호 | 안전한 해시(PBKDF2 10만 회 등)는 요청당 CPU 10ms 한도를 넘기 쉽고, 비밀번호 재설정 메일 발송 수단도 따로 필요하다. |
| Cloudflare Access | 코드가 거의 필요 없지만 로그인 화면이 Cloudflare 기본 디자인이다. |
| **패스키** | 서버는 공개키 서명만 검증한다(가벼움). 비밀번호가 없어 유출·재사용·피싱 위험이 없다. |

### 흐름

| 단계 | 경로 | 내용 |
|---|---|---|
| 최초 설정 | `POST /auth/setup/options` → `/auth/setup/verify` | 설정 코드 확인(시간 일정 비교, 시도 제한) → 패스키 생성 → 사용자·기본 계정과목·관리센터·복구 코드·세션을 **한 batch**로 만든다. 사용자가 이미 있으면 첫 INSERT가 0행이 되고 이어지는 외래키가 실패해 전부 취소된다. |
| 로그인 | `/auth/login/options` → `/auth/login/verify` | 계정 이름을 묻지 않는 패스키 로그인(discoverable credential). 사용자 확인(지문·얼굴·PIN) 필수. 서명 카운터를 갱신한다. |
| 복구 | `POST /auth/recover` | 12자리 일회용 복구 코드(60비트). 대소문자·공백·하이픈과 O/0, I·L/1 혼동을 허용한다. 쓰면 바로 사용 처리된다. |
| 재확인 | `/auth/reauth/*` | 패스키 추가·삭제, 복구 코드 재발급은 최근 10분 안에 패스키를 확인한 세션만 할 수 있다. 앱이 자동으로 재확인을 요청한다. |
| 로그아웃 | `/auth/logout`, `/auth/logout-all` | 이 기기 / 모든 기기 세션 삭제 |
| 보안 화면 | `GET /auth/session` | 패스키 목록, 남은 복구 코드 수, 다른 기기 세션 수, 최근 인증 기록 10건 |

### 저장하는 것 (`db/migrations/0002_auth.sql`)

| 테이블 | 내용 |
|---|---|
| `passkeys` | 자격증명 ID, **공개키**, 서명 카운터, 동기화 여부, 이름. 생체 정보나 개인키는 서버에 오지 않는다. |
| `sessions` | 세션 토큰의 **SHA-256 해시**만. 7일 동안 쓰지 않으면 만료, 최대 30일. 마지막 사용 시각은 1시간에 한 번만 갱신한다(D1 쓰기 절약). |
| `recovery_codes` | 복구 코드의 SHA-256 해시, 사용 시각 |
| `auth_challenges` | 일회성 챌린지(5분). 쓰는 순간 `DELETE … RETURNING`으로 지운다. |
| `auth_failures` | IP별 실패 기록. 15분에 10번 실패하면 429 |
| `auth_events` | 설정·로그인·복구·패스키 변경 이력 (1년 보관) |

매일 03:23(KST) Cron이 만료된 세션·챌린지, 하루 지난 실패 기록, 1년 지난 이력을 지운다.

### 브라우저 보안

- 세션 쿠키 `__Host-pas_sid`: `HttpOnly; Secure; SameSite=Strict; Path=/`. 스크립트가 읽을 수 없고 다른 사이트에서 보낸 요청에는 실리지 않는다.
- 상태를 바꾸는 요청은 `Origin`이 내 주소와 같고 `Content-Type: application/json`일 때만 받는다(CSRF 이중 방어).
- 모든 HTML에 요청마다 새 nonce를 붙이는 CSP(`script-src 'nonce-…' 'strict-dynamic'`)를 건다. 그 nonce가 없는 스크립트는 실행되지 않는다. HTML은 nonce가 매번 달라서 캐시하지 않는다(`no-store`, ETag 제거).
- `X-Frame-Options: DENY`(다른 사이트에 끼워 넣기 금지), `Referrer-Policy: no-referrer`, HTTPS에서는 HSTS.
- Worker 로그에는 오류 종류만 남기고 요청 본문·전표 내용은 남기지 않는다.

남은 외부 요청은 Google Fonts(글꼴) 하나다. 접속 IP가 Google에 전달되는 것도 피하려면 글꼴 파일을 `public/`에 넣고 CSP의 `fonts.googleapis.com`, `fonts.gstatic.com`을 지운다.

### 무료 플랜 사용량

`run_worker_first`라서 정적 파일 요청도 Worker를 거쳐 하루 10만 요청 한도에 포함된다. 화면 한 번 열 때 요청 약 3~5개이므로 개인 사용에는 충분하다. 로그인 1회의 D1 쓰기는 10행 안팎이다.

## 검증 기록

로컬 `wrangler dev`(workerd)와 Chrome 가상 인증기(CDP WebAuthn)로 데스크톱·모바일 시나리오 30개 항목을 확인했다.

- 로그인 전 `/` → `/login`, API 401. 틀린 설정 코드 거부, 설정 후 재설정 거부, 기본 계정 38개 생성
- 복구 코드 10개 표시, 보관 확인 전 시작 불가. 세션 쿠키 속성, 앱 HTML의 CSP nonce·DENY·no-store
- 다른 출처 POST 403. 로그아웃 → 패스키 로그인
- 10분 지난 세션에서 패스키 추가 시 재확인 후 추가. 이름 변경, 삭제, 마지막 패스키 삭제 거부
- 모바일: 복구 코드 로그인(소문자·공백 입력), 사용한 코드 재사용 거부, 새 패스키 등록, 복구 코드 재발급 후 예전 코드 무효
- 모든 기기 로그아웃 시 다른 기기 세션도 만료. 반복 실패 시 429. CSP 위반·스크립트 오류 없음

실제 Cloudflare 환경과 실제 휴대폰(Face ID, 지문)에서는 아직 확인하지 않았다. 배포 뒤 대시보드의 Workers → pas → Metrics에서 요청당 CPU 시간이 10ms 안쪽인지 확인한다.
