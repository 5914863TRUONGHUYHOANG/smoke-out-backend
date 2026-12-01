import { z } from 'zod';
import { pool, tx } from './db.js';
import { POLICY, kstDate, smokeFreeDays, nextMilestone } from './points/policy.js';
import { streakStartOf } from './points/service.js';

const HEALTH_FLAGS = [
  'HEART_CONDITION',
  'HYPERTENSION',
  'ASTHMA',
  'PREGNANCY',
  'JOINT_PAIN',
  'BACK_PAIN',
];

const httpError = (status, message) => Object.assign(new Error(message), { status });

export async function ensureUserSettingsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id           BIGINT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
      exercise_reminder BOOLEAN NOT NULL DEFAULT TRUE,
      quit_reminder     BOOLEAN NOT NULL DEFAULT TRUE,
      ranking_alert     BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at        TIMESTAMP NOT NULL DEFAULT now()
    )
  `);
}

export const updateProfileSchema = z.object({
  nickname: z.string().trim().min(2, '닉네임은 최소 2자 이상이어야 합니다.').max(50).optional(),
  email: z.string().trim().toLowerCase().email('유효한 이메일 주소를 입력해주세요.').max(255).optional(),
  dailyCigaretteCount: z.coerce.number().int().min(0).max(200).optional(),
  packPrice: z.coerce.number().int().min(0).max(1_000_000).optional(),
  quitStartDate: z
    .string()
    .refine((val) => !Number.isNaN(Date.parse(val)), '유효한 날짜 형식이 아닙니다.')
    .optional(),
  fitnessLevel: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED']).optional(),
  healthFlags: z.array(z.enum(HEALTH_FLAGS)).optional(),
});

export const notificationSettingsSchema = z.object({
  exerciseReminder: z.boolean(),
  quitReminder: z.boolean(),
  rankingAlert: z.boolean(),
});

export async function getUserSummary(userId, now = new Date()) {
  return tx(async (c) => {
    const { rows: [user] } = await c.query(
      'SELECT user_id, email, nickname, created_at FROM users WHERE user_id = $1',
      [userId],
    );
    if (!user) throw httpError(404, '사용자를 찾을 수 없습니다.');

    // Ensure related rows exist for legacy/seeded accounts
    await c.query(
      `INSERT INTO user_profiles (user_id, quit_start_date, daily_cigarette_count, pack_price)
       VALUES ($1, NOW(), 20, 4500)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
    await c.query(
      `INSERT INTO user_ranks (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
    await c.query(
      `INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );

    const { rows: [profile] } = await c.query(
      `SELECT quit_start_date, daily_cigarette_count, pack_price, fitness_level, health_flags
       FROM user_profiles WHERE user_id = $1`,
      [userId],
    );

    const streakStart = await streakStartOf(c, userId);
    const days = smokeFreeDays(streakStart, now);
    const dailyCigs = Number(profile.daily_cigarette_count ?? 0);
    const packPrice = Number(profile.pack_price ?? 4500);
    const cigarettesAvoided = days * dailyCigs;
    const savedMoney = Math.floor((cigarettesAvoided / 20) * packPrice);

    const todayKst = kstDate(now);
    const { rows: [todayHealth] } = await c.query(
      `SELECT COALESCE(SUM(steps), 0)::int AS steps,
              COALESCE(SUM(calories), 0)::int AS calories
       FROM health_records
       WHERE user_id = $1
         AND ((started_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Seoul')::date = $2::date`,
      [userId, todayKst],
    );

    const { rows: [exStats] } = await c.query(
      `SELECT COUNT(*)::int AS total_count,
              COALESCE(SUM(duration_completed), 0)::int AS total_minutes,
              COALESCE(SUM(CASE
                WHEN ((completed_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Seoul')::date = $2::date
                THEN duration_completed ELSE 0 END), 0)::int AS today_minutes
       FROM exercise_logs
       WHERE user_id = $1
         AND verification_status <> 'REJECTED'`,
      [userId, todayKst],
    );

    const { rows: [rankRow] } = await c.query(
      `WITH scores AS (
         SELECT u.user_id,
                COALESCE(r.total_points, 0)::int AS total_points,
                COALESCE(r.weekly_points, 0)::int AS weekly_points,
                COALESCE(r.monthly_points, 0)::int AS monthly_points
         FROM users u
         LEFT JOIN user_ranks r ON r.user_id = u.user_id
       ),
       ranked AS (
         SELECT user_id, total_points, weekly_points, monthly_points,
                RANK() OVER (ORDER BY total_points DESC)::int AS current_rank,
                RANK() OVER (ORDER BY weekly_points DESC)::int AS weekly_rank
         FROM scores
       )
       SELECT total_points, weekly_points, monthly_points, current_rank, weekly_rank
       FROM ranked
       WHERE user_id = $1`,
      [userId],
    );

    const { rows: [aiToday] } = await c.query(
      `SELECT COALESCE(SUM(points), 0)::int AS earned
       FROM point_logs
       WHERE user_id = $1 AND point_type = $2 AND earned_on = $3`,
      [userId, POLICY.aiExercise.type, todayKst],
    );

    const { rows: [settings] } = await c.query(
      `SELECT exercise_reminder, quit_reminder, ranking_alert
       FROM user_settings WHERE user_id = $1`,
      [userId],
    );

    return {
      user: {
        userId: Number(user.user_id),
        email: user.email,
        nickname: user.nickname,
        fitnessLevel: profile.fitness_level ?? 'BEGINNER',
        healthFlags: profile.health_flags ?? [],
        quitStartDate: new Date(profile.quit_start_date).toISOString(),
        dailyCigaretteCount: dailyCigs,
        packPrice,
      },
      smoking: {
        smokeFreeDays: days,
        cigarettesAvoided,
        savedMoney,
        streakStartDate: new Date(streakStart).toISOString(),
      },
      activity: {
        todaySteps: todayHealth?.steps ?? 0,
        todayCalories: todayHealth?.calories ?? 0,
        todayExerciseMinutes: exStats?.today_minutes ?? 0,
        totalExerciseCount: exStats?.total_count ?? 0,
        totalExerciseMinutes: exStats?.total_minutes ?? 0,
      },
      points: {
        totalPoints: rankRow?.total_points ?? 0,
        weeklyPoints: rankRow?.weekly_points ?? 0,
        monthlyPoints: rankRow?.monthly_points ?? 0,
        currentRank: rankRow?.current_rank ?? 1,
        weeklyRank: rankRow?.weekly_rank ?? 1,
        aiExerciseEarnedToday: aiToday?.earned ?? 0,
        aiExerciseDailyCap: POLICY.aiExercise.dailyCap,
        nextMilestone: nextMilestone(days),
      },
      notifications: {
        exerciseReminder: settings?.exercise_reminder ?? true,
        quitReminder: settings?.quit_reminder ?? true,
        rankingAlert: settings?.ranking_alert ?? false,
      },
    };
  });
}

export async function updateUserProfile(userId, rawInput) {
  const input = updateProfileSchema.parse(rawInput);

  return tx(async (c) => {
    if (input.email) {
      const dup = await c.query(
        'SELECT 1 FROM users WHERE email = $1 AND user_id <> $2',
        [input.email, userId],
      );
      if (dup.rowCount > 0) throw httpError(409, '이미 사용 중인 이메일입니다.');
    }
    if (input.nickname) {
      const dup = await c.query(
        'SELECT 1 FROM users WHERE nickname = $1 AND user_id <> $2',
        [input.nickname, userId],
      );
      if (dup.rowCount > 0) throw httpError(409, '이미 사용 중인 닉네임입니다.');
    }

    if (input.email !== undefined || input.nickname !== undefined) {
      await c.query(
        `UPDATE users
         SET email = COALESCE($2, email),
             nickname = COALESCE($3, nickname)
         WHERE user_id = $1`,
        [userId, input.email ?? null, input.nickname ?? null],
      );
    }

    await c.query(
      `INSERT INTO user_profiles (user_id, quit_start_date, daily_cigarette_count, pack_price)
       VALUES ($1, NOW(), 20, 4500)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );

    if (
      input.dailyCigaretteCount !== undefined ||
      input.packPrice !== undefined ||
      input.quitStartDate !== undefined ||
      input.fitnessLevel !== undefined ||
      input.healthFlags !== undefined
    ) {
      await c.query(
        `UPDATE user_profiles
         SET daily_cigarette_count = COALESCE($2, daily_cigarette_count),
             pack_price = COALESCE($3, pack_price),
             quit_start_date = COALESCE($4, quit_start_date),
             fitness_level = COALESCE($5, fitness_level),
             health_flags = COALESCE($6, health_flags)
         WHERE user_id = $1`,
        [
          userId,
          input.dailyCigaretteCount ?? null,
          input.packPrice ?? null,
          input.quitStartDate ? new Date(input.quitStartDate) : null,
          input.fitnessLevel ?? null,
          input.healthFlags ?? null,
        ],
      );
    }

    const { rows: [row] } = await c.query(
      `SELECT u.user_id, u.email, u.nickname,
              p.quit_start_date, p.daily_cigarette_count, p.pack_price,
              p.fitness_level, p.health_flags
       FROM users u
       JOIN user_profiles p ON p.user_id = u.user_id
       WHERE u.user_id = $1`,
      [userId],
    );
    if (!row) throw httpError(404, '사용자를 찾을 수 없습니다.');

    return {
      userId: Number(row.user_id),
      email: row.email,
      nickname: row.nickname,
      quitStartDate: new Date(row.quit_start_date).toISOString(),
      dailyCigaretteCount: Number(row.daily_cigarette_count),
      packPrice: Number(row.pack_price),
      fitnessLevel: row.fitness_level,
      healthFlags: row.health_flags ?? [],
    };
  });
}

export async function getNotificationSettings(userId) {
  await pool.query(
    `INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
    [userId],
  );
  const { rows: [row] } = await pool.query(
    `SELECT exercise_reminder, quit_reminder, ranking_alert
     FROM user_settings WHERE user_id = $1`,
    [userId],
  );
  return {
    exerciseReminder: row?.exercise_reminder ?? true,
    quitReminder: row?.quit_reminder ?? true,
    rankingAlert: row?.ranking_alert ?? false,
  };
}

export async function updateNotificationSettings(userId, rawInput) {
  const input = notificationSettingsSchema.parse(rawInput);
  await pool.query(
    `INSERT INTO user_settings (user_id, exercise_reminder, quit_reminder, ranking_alert, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET exercise_reminder = EXCLUDED.exercise_reminder,
           quit_reminder = EXCLUDED.quit_reminder,
           ranking_alert = EXCLUDED.ranking_alert,
           updated_at = NOW()`,
    [userId, input.exerciseReminder, input.quitReminder, input.rankingAlert],
  );
  return input;
}
