-- 037_platform_profiles.sql (ADR-006 Phase 6, D-P6-6, OD-1)
-- Sign-in is the platform's only. Knowledge accepts platform access tokens and keeps no credentials or sessions:
--   * the local JWT denylist and session-activity tables go;
--   * user_account.password_hash goes;
--   * user_account becomes a profile keyed by the platform username (token preferred_username), created or updated
--     from the first verified request (D-P1-8).
-- Idempotent: safe on a fresh database and when run twice.

DROP TABLE IF EXISTS auth_token_denylist;
DROP TABLE IF EXISTS auth_session_activity;

ALTER TABLE user_account DROP COLUMN IF EXISTS password_hash;

ALTER TABLE user_account ADD COLUMN IF NOT EXISTS platform_username TEXT;

-- Existing users keep their history: the platform import (policing-apps scripts/adr006-p6/import-kb-users.mjs) treats
-- user_account.username as the platform username, so link each existing row to it.
UPDATE user_account SET platform_username = username WHERE platform_username IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_account_platform_username ON user_account (platform_username);

-- Profiles come from the token, which need not carry an email.
ALTER TABLE user_account ALTER COLUMN email DROP NOT NULL;
