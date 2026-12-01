import { randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { pool, tx } from './db.js';
import { sendPasswordResetEmail } from './mailer.js';

const SCRYPT_PREFIX = 'scrypt';
const KEY_LENGTH = 64;
const RESET_CODE_TTL_MINUTES = 10;
const MAX_RESET_ATTEMPTS = 5;

export async function ensurePasswordResetTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_codes (
      reset_id    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id     BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      email       VARCHAR(255) NOT NULL,
      code_hash   VARCHAR(255) NOT NULL,
      attempts    INT NOT NULL DEFAULT 0,
      expires_at  TIMESTAMP NOT NULL,
      used_at     TIMESTAMP,
      created_at  TIMESTAMP NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_password_reset_codes_email_created
      ON password_reset_codes(email, created_at DESC)
  `);
}

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derivedKey = scryptSync(password, salt, KEY_LENGTH).toString('hex');
  return `${SCRYPT_PREFIX}$${salt}$${derivedKey}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string' || !storedHash) {
    return false;
  }

  if (storedHash.startsWith(`${SCRYPT_PREFIX}$`)) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const [, salt, keyHex] = parts;
    try {
      const keyBuffer = Buffer.from(keyHex, 'hex');
      const derivedBuffer = scryptSync(password, salt, KEY_LENGTH);
      if (keyBuffer.length !== derivedBuffer.length) return false;
      return timingSafeEqual(keyBuffer, derivedBuffer);
    } catch {
      return false;
    }
  }

  // Legacy plaintext fallback for pre-existing test rows
  const a = Buffer.from(password, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const HEALTH_FLAGS = [
  'HEART_CONDITION',
  'HYPERTENSION',
  'ASTHMA',
  'PREGNANCY',
  'JOINT_PAIN',
  'BACK_PAIN',
];

export const registerSchema = z
  .object({
    email: z.string().trim().toLowerCase().email('유효한 이메일 주소를 입력해주세요.').max(255),
    password: z.string().min(6, '비밀번호는 최소 6자 이상이어야 합니다.').max(128),
    nickname: z.string().trim().min(2, '닉네임은 최소 2자 이상이어야 합니다.').max(50).optional(),
    username: z.string().trim().min(2, '닉네임은 최소 2자 이상이어야 합니다.').max(50).optional(),
    quitStartDate: z
      .string()
      .refine((val) => !Number.isNaN(Date.parse(val)), '유효한 날짜 형식이 아닙니다.')
      .optional(),
    dailyCigaretteCount: z.coerce.number().int().min(0).max(200).default(0),
    packPrice: z.coerce.number().int().min(0).max(1_000_000).default(4500),
    fitnessLevel: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED']).default('BEGINNER'),
    healthFlags: z.array(z.enum(HEALTH_FLAGS)).default([]),
  })
  .refine((data) => Boolean(data.nickname || data.username), {
    message: 'nickname 또는 username이 필요합니다.',
    path: ['nickname'],
  });

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('유효한 이메일 주소를 입력해주세요.'),
  password: z.string().min(1, '비밀번호를 입력해주세요.'),
});

export const requestPasswordResetSchema = z.object({
  email: z.string().trim().toLowerCase().email('유효한 이메일 주소를 입력해주세요.').max(255),
});

export const verifyPasswordResetSchema = z.object({
  email: z.string().trim().toLowerCase().email('유효한 이메일 주소를 입력해주세요.').max(255),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, '6자리 숫자 인증 코드를 입력해주세요.'),
});

export const confirmPasswordResetSchema = z.object({
  email: z.string().trim().toLowerCase().email('유효한 이메일 주소를 입력해주세요.').max(255),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, '6자리 숫자 인증 코드를 입력해주세요.'),
  newPassword: z.string().min(6, '비밀번호는 최소 6자 이상이어야 합니다.').max(128),
});

const defaultDeps = {
  db: { query: (sql, params) => pool.query(sql, params), tx },
  mailer: { sendPasswordResetEmail },
  now: () => new Date(),
  generateCode: () => String(randomInt(100000, 1_000_000)),
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

export async function registerUser(rawInput, deps = defaultDeps) {
  const input = registerSchema.parse(rawInput);
  const nickname = (input.nickname ?? input.username).trim();
  const quitStartDate = input.quitStartDate ? new Date(input.quitStartDate) : new Date();
  const passwordHash = hashPassword(input.password);

  return deps.db.tx(async (c) => {
    const existingEmail = await c.query('SELECT 1 FROM users WHERE email = $1', [input.email]);
    if (existingEmail.rowCount > 0) {
      throw httpError(409, '이미 사용 중인 이메일입니다.');
    }

    const existingNickname = await c.query('SELECT 1 FROM users WHERE nickname = $1', [nickname]);
    if (existingNickname.rowCount > 0) {
      throw httpError(409, '이미 사용 중인 닉네임입니다.');
    }

    const {
      rows: [user],
    } = await c.query(
      `INSERT INTO users (email, password_hash, nickname, last_access_at)
       VALUES ($1, $2, $3, NOW())
       RETURNING user_id, email, nickname, created_at`,
      [input.email, passwordHash, nickname],
    );

    await c.query(
      `INSERT INTO user_profiles
         (user_id, quit_start_date, daily_cigarette_count, pack_price, fitness_level, health_flags)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        user.user_id,
        quitStartDate,
        input.dailyCigaretteCount,
        input.packPrice,
        input.fitnessLevel,
        input.healthFlags,
      ],
    );

    await c.query(
      `INSERT INTO user_ranks (user_id)
       VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING`,
      [user.user_id],
    );

    const userId = Number(user.user_id);
    return {
      success: true,
      message: '회원가입 성공!',
      data: {
        user_id: userId,
        userId,
        nickname: user.nickname,
        username: user.nickname,
        email: user.email,
        fitness_level: input.fitnessLevel,
        quit_start_date: quitStartDate.toISOString(),
      },
    };
  });
}

export async function loginUser(rawInput, deps = defaultDeps) {
  const input = loginSchema.parse(rawInput);

  const {
    rows: [user],
  } = await deps.db.query(
    `SELECT u.user_id, u.email, u.password_hash, u.nickname,
            p.fitness_level, p.quit_start_date,
            COALESCE(r.total_points, 0)::int AS total_points
     FROM users u
     LEFT JOIN user_profiles p ON p.user_id = u.user_id
     LEFT JOIN user_ranks r ON r.user_id = u.user_id
     WHERE u.email = $1`,
    [input.email],
  );

  if (!user) {
    throw httpError(401, '존재하지 않는 이메일이거나 비밀번호가 일치하지 않습니다.');
  }

  if (!verifyPassword(input.password, user.password_hash)) {
    throw httpError(401, '존재하지 않는 이메일이거나 비밀번호가 일치하지 않습니다.');
  }

  await deps.db.tx(async (c) => {
    await c.query('UPDATE users SET last_access_at = NOW() WHERE user_id = $1', [user.user_id]);
    await c.query(
      `INSERT INTO user_profiles (user_id, quit_start_date, daily_cigarette_count, pack_price)
       VALUES ($1, NOW(), 0, 4500)
       ON CONFLICT (user_id) DO NOTHING`,
      [user.user_id],
    );
    await c.query(
      `INSERT INTO user_ranks (user_id)
       VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING`,
      [user.user_id],
    );
  });

  const userId = Number(user.user_id);
  return {
    success: true,
    message: '로그인 성공!',
    data: {
      user_id: userId,
      userId,
      nickname: user.nickname,
      username: user.nickname,
      email: user.email,
      fitness_level: user.fitness_level ?? 'BEGINNER',
      total_points: user.total_points ?? 0,
    },
  };
}

function mergeDeps(deps) {
  return {
    ...defaultDeps,
    ...deps,
    mailer: deps?.mailer ?? defaultDeps.mailer,
    now: deps?.now ?? defaultDeps.now,
    generateCode: deps?.generateCode ?? defaultDeps.generateCode,
  };
}

async function validateActiveResetCode(email, code, d) {
  const {
    rows: [record],
  } = await d.db.query(
    `SELECT reset_id, user_id, email, code_hash, attempts, expires_at, used_at
     FROM password_reset_codes
     WHERE email = $1 AND used_at IS NULL
     ORDER BY created_at DESC, reset_id DESC
     LIMIT 1`,
    [email],
  );

  if (!record) {
    throw httpError(400, '유효한 인증 요청이 없습니다. 인증 코드를 먼저 요청해 주세요.');
  }

  const now = d.now();
  if (new Date(record.expires_at).getTime() < now.getTime()) {
    throw httpError(400, '인증 코드가 만료되었습니다. 인증 코드를 다시 요청해 주세요.');
  }

  const attempts = Number(record.attempts ?? 0);
  if (attempts >= MAX_RESET_ATTEMPTS) {
    throw httpError(429, '인증 시도 횟수를 초과했습니다. 인증 코드를 다시 요청해 주세요.');
  }

  if (!verifyPassword(code, record.code_hash)) {
    const nextAttempts = attempts + 1;
    await d.db.query(
      'UPDATE password_reset_codes SET attempts = attempts + 1 WHERE reset_id = $1',
      [record.reset_id],
    );
    if (nextAttempts >= MAX_RESET_ATTEMPTS) {
      throw httpError(429, '인증 시도 횟수를 초과했습니다. 인증 코드를 다시 요청해 주세요.');
    }
    const remaining = MAX_RESET_ATTEMPTS - nextAttempts;
    throw httpError(400, `인증 코드가 일치하지 않습니다. (남은 시도 ${remaining}회)`);
  }

  return record;
}

export async function requestPasswordReset(rawInput, deps = defaultDeps) {
  const d = mergeDeps(deps);
  const input = requestPasswordResetSchema.parse(rawInput);

  const {
    rows: [user],
  } = await d.db.query('SELECT user_id, email, nickname FROM users WHERE email = $1', [
    input.email,
  ]);

  if (!user) {
    throw httpError(404, '가입된 이메일을 찾을 수 없습니다.');
  }

  const code = d.generateCode();
  const codeHash = hashPassword(code);
  const expiresAt = new Date(d.now().getTime() + RESET_CODE_TTL_MINUTES * 60 * 1000);

  await d.db.tx(async (c) => {
    await c.query(
      'UPDATE password_reset_codes SET used_at = NOW() WHERE email = $1 AND used_at IS NULL',
      [user.email],
    );
    await c.query(
      `INSERT INTO password_reset_codes (user_id, email, code_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [user.user_id, user.email, codeHash, expiresAt],
    );
  });

  let delivery;
  try {
    delivery = await d.mailer.sendPasswordResetEmail({
      to: user.email,
      nickname: user.nickname,
      code,
      expiresInMinutes: RESET_CODE_TTL_MINUTES,
    });
  } catch (err) {
    console.error('[PasswordReset] 이메일 발송 실패:', err);
    throw httpError(502, '인증 이메일 발송에 실패했습니다. 잠시 후 다시 시도해 주세요.');
  }

  return {
    success: true,
    message: '인증 코드가 이메일로 발송되었습니다.',
    data: {
      email: user.email,
      expiresInSeconds: RESET_CODE_TTL_MINUTES * 60,
      deliveryMode: delivery?.deliveryMode ?? 'smtp',
      ...(delivery?.devCode ? { devCode: delivery.devCode } : {}),
    },
  };
}

export async function verifyPasswordResetCode(rawInput, deps = defaultDeps) {
  const d = mergeDeps(deps);
  const input = verifyPasswordResetSchema.parse(rawInput);

  await validateActiveResetCode(input.email, input.code, d);

  return {
    success: true,
    message: '이메일 인증이 완료되었습니다.',
    data: {
      email: input.email,
      verified: true,
    },
  };
}

export async function confirmPasswordReset(rawInput, deps = defaultDeps) {
  const d = mergeDeps(deps);
  const input = confirmPasswordResetSchema.parse(rawInput);

  const record = await validateActiveResetCode(input.email, input.code, d);
  const newPasswordHash = hashPassword(input.newPassword);

  await d.db.tx(async (c) => {
    const consumed = await c.query(
      `UPDATE password_reset_codes
       SET used_at = NOW()
       WHERE reset_id = $1 AND used_at IS NULL
       RETURNING reset_id`,
      [record.reset_id],
    );
    if (consumed.rowCount === 0) {
      throw httpError(400, '이미 사용된 인증 코드입니다. 인증 코드를 다시 요청해 주세요.');
    }
    await c.query('UPDATE users SET password_hash = $1 WHERE user_id = $2', [
      newPasswordHash,
      record.user_id,
    ]);
  });

  return {
    success: true,
    message: '비밀번호가 성공적으로 변경되었습니다. 새 비밀번호로 로그인해 주세요.',
    data: {
      email: input.email,
    },
  };
}

