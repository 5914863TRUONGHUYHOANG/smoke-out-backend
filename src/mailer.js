import nodemailer from 'nodemailer';

let cachedTransporter = null;

function isSmtpConfigured() {
  return Boolean(
    process.env.SMTP_URL ||
      (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
  );
}

function getTransporter() {
  if (cachedTransporter) return cachedTransporter;

  if (process.env.SMTP_URL) {
    cachedTransporter = nodemailer.createTransport(process.env.SMTP_URL);
    return cachedTransporter;
  }

  const port = Number(process.env.SMTP_PORT || 587);
  const secure =
    process.env.SMTP_SECURE !== undefined
      ? process.env.SMTP_SECURE === 'true'
      : port === 465;

  cachedTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });

  return cachedTransporter;
}

export async function sendPasswordResetEmail({
  to,
  nickname,
  code,
  expiresInMinutes = 10,
}) {
  if (!isSmtpConfigured()) {
    console.log(
      `[PasswordReset] SMTP 미설정 - 콘솔로 인증 코드 출력 | to=${to} | code=${code} | expires=${expiresInMinutes}분`,
    );
    return {
      deliveryMode: 'dev_console',
      ...(process.env.NODE_ENV !== 'production' ? { devCode: code } : {}),
    };
  }

  const from =
    process.env.SMTP_FROM ||
    process.env.SMTP_USER ||
    'Smoke Out <no-reply@smokeout.local>';

  const displayName = nickname || '회원';
  const subject = '[Smoke Out] 비밀번호 재설정 인증 코드 안내';
  const text = [
    `안녕하세요, ${displayName}님.`,
    '',
    'Smoke Out 비밀번호 재설정을 위한 인증 코드입니다.',
    `인증 코드: ${code}`,
    '',
    `이 코드는 발송 시점으로부터 ${expiresInMinutes}분 동안 유효합니다.`,
    '본인이 요청하지 않으셨다면 이 메일을 무시해 주세요.',
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 28px; background: #F5F9E9; border-radius: 16px; color: #315C29;">
      <h2 style="margin: 0 0 12px; font-size: 22px; color: #315C29;">Smoke Out 🍃</h2>
      <p style="margin: 0 0 16px; font-size: 14px; color: #555A4E; line-height: 1.6;">
        안녕하세요, <strong>${displayName}</strong>님.<br/>
        비밀번호 재설정을 위해 아래 6자리 인증 코드를 입력해 주세요.
      </p>
      <div style="background: #FFFFFF; border: 1.5px solid #D2DDBD; border-radius: 12px; padding: 20px; text-align: center; margin: 20px 0;">
        <div style="font-size: 12px; color: #77796D; margin-bottom: 6px;">인증 코드</div>
        <div style="font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #315C29;">${code}</div>
      </div>
      <p style="margin: 0; font-size: 12px; color: #77796D; line-height: 1.5;">
        • 인증 코드는 <strong>${expiresInMinutes}분</strong> 동안 유효합니다.<br/>
        • 본인이 요청하지 않으셨다면 이 메일을 무시해 주세요.
      </p>
    </div>
  `;

  const transporter = getTransporter();
  await transporter.sendMail({
    from,
    to,
    subject,
    text,
    html,
  });

  return { deliveryMode: 'smtp' };
}
