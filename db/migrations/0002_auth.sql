-- 로그인·인증 (패스키 = WebAuthn)
-- 비밀번호는 저장하지 않는다. 패스키는 공개키만, 세션 토큰·복구 코드는 SHA-256 해시만 저장한다.

-- users.auth_sub = 패스키 사용자 핸들(무작위 32바이트, base64url). 이름은 화면 표시용.
ALTER TABLE users ADD COLUMN name TEXT NOT NULL DEFAULT '';

-- 등록된 패스키 (사용자당 여러 개: 휴대폰, 노트북, 보안키 …)
CREATE TABLE passkeys (
  id           TEXT PRIMARY KEY,                -- credential ID (base64url)
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key   BLOB NOT NULL,                   -- COSE 공개키
  counter      INTEGER NOT NULL DEFAULT 0,      -- 서명 카운터 (복제 탐지)
  transports   TEXT NOT NULL DEFAULT '[]',      -- JSON 배열
  device_type  TEXT NOT NULL DEFAULT 'singleDevice',  -- 'singleDevice' | 'multiDevice'(동기화 패스키)
  backed_up    INTEGER NOT NULL DEFAULT 0,
  name         TEXT NOT NULL DEFAULT '',        -- 사용자가 붙인 이름 (예: 아이폰)
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX ix_passkeys_user ON passkeys(user_id);

-- 로그인 세션. 쿠키에는 무작위 토큰, DB에는 그 SHA-256 해시만 둔다.
CREATE TABLE sessions (
  id_hash      TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  via          TEXT NOT NULL CHECK (via IN ('setup','passkey','recovery')),
  created_at   INTEGER NOT NULL,
  auth_at      INTEGER NOT NULL,               -- 마지막으로 패스키를 확인한 시각 (민감한 작업 전 재확인)
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  user_agent   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX ix_sessions_user ON sessions(user_id);
CREATE INDEX ix_sessions_exp  ON sessions(expires_at);

-- 패스키 등록·인증용 일회성 챌린지 (5분)
CREATE TABLE auth_challenges (
  id          TEXT PRIMARY KEY,
  challenge   TEXT NOT NULL,
  purpose     TEXT NOT NULL CHECK (purpose IN ('setup','login','add','reauth')),
  user_id     TEXT,                            -- add·reauth: 로그인한 사용자
  user_handle TEXT,                            -- setup: 새로 만들 사용자 핸들
  name        TEXT,                            -- setup: 표시 이름
  expires_at  INTEGER NOT NULL
);

-- 복구 코드 (패스키를 모두 잃었을 때). 한 번 쓰면 used_at이 채워진다.
CREATE TABLE recovery_codes (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_at    INTEGER,
  PRIMARY KEY (user_id, code_hash)
);
CREATE INDEX ix_recovery_hash ON recovery_codes(code_hash);

-- 인증 실패 기록 (IP별 시도 제한)
CREATE TABLE auth_failures (
  ip  TEXT NOT NULL,
  at  INTEGER NOT NULL
);
CREATE INDEX ix_auth_failures ON auth_failures(ip, at);

-- 인증 이력 (보안 화면의 "최근 로그인 기록")
CREATE TABLE auth_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event      TEXT NOT NULL CHECK (event IN ('setup','login','recovery','logout','logout_all','reauth',
                                            'passkey_add','passkey_delete','passkey_rename','codes_regen')),
  ip         TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  at         INTEGER NOT NULL
);
CREATE INDEX ix_auth_events_user ON auth_events(user_id, at);
