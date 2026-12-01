-- 사용자 알림 설정 테이블 (재실행 가능)
BEGIN;

CREATE TABLE IF NOT EXISTS user_settings (
    user_id           BIGINT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    exercise_reminder BOOLEAN NOT NULL DEFAULT TRUE,
    quit_reminder     BOOLEAN NOT NULL DEFAULT TRUE,
    ranking_alert     BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at        TIMESTAMP NOT NULL DEFAULT now()
);

COMMIT;
