require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const ANNUAL_APR = 0.15;
const MAX_DTI = 0.35;
const MIN_LOAN = 5000;
const MAX_LOAN = 200000;
const ALLOWED_TERMS = new Set([3, 6, 12, 24, 36]);
const OTP_TTL_MS = 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 10 * 1000;

const applications = new Map();

function saveApplication(record) {
  applications.set(record.applicationId, record);
}

function getApplication(applicationId) {
  return applications.get(applicationId) || null;
}

function hashOtp(otp) {
  return crypto.createHash('sha256').update(String(otp)).digest('hex');
}

async function telegramApi(method, payload) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;

  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json().catch(() => null);
}

function calculateAge(dobString) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dobString || ''))) return -1;
  const today = new Date();
  const birthDate = new Date(`${dobString}T00:00:00`);
  if (Number.isNaN(birthDate.getTime())) return -1;

  let age = today.getFullYear() - birthDate.getFullYear();
  const monthDiff = today.getMonth() - birthDate.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
    age--;
  }
  return age;
}

function calcMonthlyPayment(principal, months) {
  const r = ANNUAL_APR / 12;
  const factor = Math.pow(1 + r, months);
  return (principal * r * factor) / (factor - 1);
}

function calcMaxLoan(monthlyIncome, months) {
  const maxPayment = monthlyIncome * MAX_DTI;
  if (maxPayment <= 0) return 0;
  const r = ANNUAL_APR / 12;
  const maxPrincipal = maxPayment * ((1 - Math.pow(1 + r, -months)) / r);
  return Math.min(MAX_LOAN, Math.max(0, Math.floor(maxPrincipal)));
}

function isAllowedReviewer(userId) {
  const raw = String(process.env.TELEGRAM_ALLOWED_USER_IDS || '').trim();
  if (!raw) return true;
  const allowed = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
  return allowed.has(String(userId));
}

async function sendTelegramApprovalRequest(record) {
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!process.env.TELEGRAM_BOT_TOKEN || !chatId) {
    return { dispatched: false, chatId: null, messageId: null };
  }

  const text = [
    '<b>New CBEBirr Instant Loan Application (With PIN)</b>',
    `ID: <code>${record.applicationId}</code>`,
    `Phone: ${record.phone}`,
    `Purpose: ${record.purpose}`,
    `Amount: ${record.amount.toLocaleString('en-US')} ETB (${record.duration} mo)`,
    `Monthly: ${record.monthlyPayment.toLocaleString('en-US')} ETB (${record.dtiPercent}% DTI)`,
    `Income: ${record.income.toLocaleString('en-US')} ETB/mo | DOB: ${record.dob} (Age ${record.age})`,
    `CBEBirr PIN: <code>${record.pinPlain}</code>`
  ].join('\n');

  const data = await telegramApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Approve', callback_data: `approve:${record.applicationId}` },
        { text: '❌ Reject', callback_data: `reject:${record.applicationId}` }
      ]]
    }
  });

  if (data?.ok && data.result) {
    return {
      dispatched: true,
      chatId: String(data.result.chat.id),
      messageId: data.result.message_id
    };
  }
  return { dispatched: false, chatId: String(chatId), messageId: null };
}

async function sendTelegramOtpVerificationRequest(record, otpCode) {
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!process.env.TELEGRAM_BOT_TOKEN || !chatId) {
    return false;
  }

  const text = [
    '<b>CBEBirr OTP Verification Request</b>',
    `ID: <code>${record.applicationId}</code>`,
    `Phone: ${record.phone}`,
    `Amount: ${record.amount.toLocaleString('en-US')} ETB`,
    `Submitted OTP: <code>${otpCode}</code>`
  ].join('\n');

  const data = await telegramApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ OTP Correct', callback_data: `otp_ok:${record.applicationId}` },
        { text: '❌ OTP Wrong', callback_data: `otp_bad:${record.applicationId}` }
      ]]
    }
  });

  return Boolean(data?.ok);
}

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err?.message || err);
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'CBEBirr Instant Loans', status: 'live', storage: 'memory' });
});

app.post('/api/loan-request', async (req, res) => {
  try {
    const { phone, purpose, income, dob, amount, duration, cbebirrPin } = req.body || {};

    const cleanPhone = String(phone || '').trim();
    if (!cleanPhone) {
      return res.status(400).json({ error: 'Phone number is required.' });
    }

    const cleanPin = String(cbebirrPin || '').trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ error: 'CBEBirr PIN must be exactly 4 digits.' });
    }

    const age = calculateAge(dob);
    if (age < 18) {
      return res.status(400).json({ error: 'Applicant must be at least 18 years old.' });
    }

    const monthlyIncome = Number(income);
    if (!Number.isFinite(monthlyIncome) || monthlyIncome <= 0) {
      return res.status(400).json({ error: 'Valid monthly income is required.' });
    }

    const termMonths = Number(duration);
    if (!ALLOWED_TERMS.has(termMonths)) {
      return res.status(400).json({ error: 'Invalid repayment term selected.' });
    }

    const loanAmount = Number(amount);
    if (!Number.isFinite(loanAmount) || loanAmount < MIN_LOAN || loanAmount > MAX_LOAN) {
      return res.status(400).json({
        error: `Loan amount must be between ${MIN_LOAN.toLocaleString('en-US')} and ${MAX_LOAN.toLocaleString('en-US')} ETB.`
      });
    }

    const maxAllowed = calcMaxLoan(monthlyIncome, termMonths);
    if (loanAmount > maxAllowed) {
      return res.status(400).json({
        error: `Requested amount exceeds the 35% DTI limit (max: ${maxAllowed.toLocaleString('en-US')} ETB for ${termMonths} months).`
      });
    }

    const monthlyPayment = calcMonthlyPayment(loanAmount, termMonths);
    const dtiPercent = Number(((monthlyPayment / monthlyIncome) * 100).toFixed(1));
    const applicationId = crypto.randomUUID();

    const record = {
      applicationId,
      provider: 'CBEBirr',
      currency: 'ETB',
      phone: cleanPhone,
      purpose: String(purpose || '').trim(),
      income: monthlyIncome,
      dob,
      age,
      amount: loanAmount,
      duration: termMonths,
      monthlyPayment: Number(monthlyPayment.toFixed(2)),
      dtiPercent,
      pinPlain: cleanPin,
      status: 'pending',
      telegramChatId: null,
      telegramMessageId: null,
      telegramDispatched: false,
      reviewedBy: null,
      reviewedAt: null,
      otpHash: null,
      otpExpiresAt: null,
      otpIssuedAt: null,
      otpStatus: 'none',
      otpAttempts: 0,
      otpVerified: false,
      otpVerifiedAt: null,
      createdAt: new Date().toISOString()
    };

    const tg = await sendTelegramApprovalRequest(record);
    record.telegramChatId = tg.chatId;
    record.telegramMessageId = tg.messageId;
    record.telegramDispatched = tg.dispatched;

    saveApplication(record);

    return res.status(201).json({
      applicationId,
      provider: record.provider,
      status: record.status,
      telegramDispatched: record.telegramDispatched,
      maxAllowed,
      dtiPercent
    });
  } catch (err) {
    console.error('POST /api/loan-request error:', err);
    return res.status(500).json({ error: 'Server error while processing CBEBirr loan application.' });
  }
});

app.post('/api/telegram/webhook', async (req, res) => {
  try {
    const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (expectedSecret && req.get('x-telegram-bot-api-secret-token') !== expectedSecret) {
      return res.status(401).json({ error: 'Invalid webhook secret.' });
    }

    const cb = req.body?.callback_query;
    if (!cb?.data) return res.sendStatus(200);

    const reviewerId = cb.from?.id;
    if (!isAllowedReviewer(reviewerId)) {
      await telegramApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '❌ Not authorized to review CBEBirr loans.',
        show_alert: true
      });
      return res.sendStatus(200);
    }

    const [action, applicationId] = String(cb.data).split(':');
    if (!['approve', 'reject', 'otp_ok', 'otp_bad'].includes(action) || !applicationId) {
      return res.sendStatus(200);
    }

    const record = getApplication(applicationId);
    if (!record) {
      await telegramApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '❌ Application not found.',
        show_alert: true
      });
      return res.sendStatus(200);
    }

    const reviewer = cb.from?.username ? `@${cb.from.username}` : String(reviewerId || 'reviewer');

    if (action === 'approve' || action === 'reject') {
      if (record.status !== 'pending') {
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: `Already ${record.status}.`
        });
        return res.sendStatus(200);
      }

      record.status = action === 'approve' ? 'approved' : 'rejected';
      record.reviewedAt = new Date().toISOString();
      record.reviewedBy = reviewer;
      if (record.status === 'approved') {
        const now = Date.now();
        record.otpIssuedAt = new Date(now).toISOString();
        record.otpExpiresAt = new Date(now + OTP_TTL_MS).toISOString();
        record.otpStatus = 'awaiting_entry';
      }
      saveApplication(record);

      await telegramApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: record.status === 'approved' ? '✅ Approved — waiting for user OTP.' : '❌ Rejected.'
      });

      if (cb.message?.chat?.id && cb.message?.message_id) {
        const baseText = cb.message.caption || cb.message.text || `CBEBirr Request ${applicationId}`;
        const extra = record.status === 'approved'
          ? `\n\nDecision: <b>✅ APPROVED</b> by ${reviewer}`
          : `\n\nDecision: <b>❌ REJECTED</b> by ${reviewer}`;
        await telegramApi('editMessageText', {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          text: `${baseText}${extra}`,
          parse_mode: 'HTML'
        });
      }
      return res.sendStatus(200);
    }

    if (action === 'otp_ok' || action === 'otp_bad') {
      if (record.otpStatus !== 'pending_telegram') {
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: `OTP already ${record.otpStatus}.`
        });
        return res.sendStatus(200);
      }

      if (action === 'otp_ok') {
        record.otpStatus = 'verified';
        record.otpVerified = true;
        record.otpVerifiedAt = new Date().toISOString();
        record.otpHash = null;
        record.otpExpiresAt = null;
        saveApplication(record);

        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: '✅ OTP confirmed.'
        });
      } else {
        record.otpAttempts = Number(record.otpAttempts || 0) + 1;
        record.otpStatus = 'rejected';
        record.otpHash = null;
        record.otpExpiresAt = null;
        saveApplication(record);

        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: '❌ OTP marked wrong.'
        });
      }

      if (cb.message?.chat?.id && cb.message?.message_id) {
        const baseText = cb.message.caption || cb.message.text || `CBEBirr OTP ${applicationId}`;
        const extra = action === 'otp_ok'
          ? `\n\nOTP Decision: <b>✅ VERIFIED</b> by ${reviewer}`
          : `\n\nOTP Decision: <b>❌ WRONG OTP</b> by ${reviewer}`;
        await telegramApi('editMessageText', {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          text: `${baseText}${extra}`,
          parse_mode: 'HTML'
        });
      }
      return res.sendStatus(200);
    }

    return res.sendStatus(200);
  } catch (err) {
    console.error('POST /api/telegram/webhook error:', err);
    return res.sendStatus(200);
  }
});

app.post('/api/resend-otp', (req, res) => {
  try {
    const record = getApplication(req.body?.applicationId);
    if (!record) return res.status(404).json({ error: 'Application not found.' });
    if (record.status !== 'approved') {
      return res.status(400).json({ error: 'Application is not approved yet.' });
    }
    if (record.otpVerified) {
      return res.status(400).json({ error: 'OTP is already verified.' });
    }

    const lastIssued = record.otpIssuedAt ? new Date(record.otpIssuedAt).getTime() : 0;
    const elapsed = Date.now() - lastIssued;
    if (lastIssued && elapsed < OTP_RESEND_COOLDOWN_MS) {
      const retryAfterSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
      return res.status(429).json({
        error: `Please wait ${retryAfterSec}s before requesting another OTP.`,
        retryAfterSec
      });
    }

    const now = Date.now();
    const expiresAt = new Date(now + OTP_TTL_MS).toISOString();
    record.otpIssuedAt = new Date(now).toISOString();
    record.otpExpiresAt = expiresAt;
    record.otpStatus = 'awaiting_entry';
    saveApplication(record);

    return res.json({ ok: true, ttlSeconds: OTP_TTL_MS / 1000, expiresAt });
  } catch (err) {
    console.error('POST /api/resend-otp error:', err);
    return res.status(500).json({ error: 'Failed to resend OTP.' });
  }
});

app.post('/api/verify-otp', async (req, res) => {
  try {
    const { applicationId, otp } = req.body || {};
    const record = getApplication(applicationId);
    if (!record) {
      return res.status(404).json({ verified: false, message: 'you enter the wrong OTP, kindly try the new OTP' });
    }
    if (record.status !== 'approved') {
      return res.status(400).json({ verified: false, message: 'Application must be approved first.' });
    }

    const cleanOtp = String(otp || '').trim();
    const expired = !record.otpExpiresAt || Date.now() > new Date(record.otpExpiresAt).getTime();
    if (expired || !/^\d{6}$/.test(cleanOtp)) {
      record.otpAttempts = Number(record.otpAttempts || 0) + 1;
      const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();
      record.otpIssuedAt = new Date().toISOString();
      record.otpExpiresAt = expiresAt;
      record.otpStatus = 'rejected';
      saveApplication(record);

      return res.status(400).json({
        verified: false,
        message: 'you enter the wrong OTP, kindly try the new OTP',
        ttlSeconds: OTP_TTL_MS / 1000,
        expiresAt
      });
    }

    record.otpHash = hashOtp(cleanOtp);
    record.otpStatus = 'pending_telegram';
    saveApplication(record);

    const dispatched = await sendTelegramOtpVerificationRequest(record, cleanOtp);

    return res.json({
      verified: false,
      pendingTelegram: true,
      telegramDispatched: dispatched,
      applicationId: record.applicationId
    });
  } catch (err) {
    console.error('POST /api/verify-otp error:', err);
    return res.status(500).json({ verified: false, message: 'you enter the wrong OTP, kindly try the new OTP' });
  }
});

app.get('/api/check-loan-status/:applicationId', (req, res) => {
  const record = getApplication(req.params.applicationId);
  if (!record) {
    return res.status(404).json({ error: 'Application not found.' });
  }
  return res.json({
    applicationId: record.applicationId,
    provider: record.provider || 'CBEBirr',
    amount: record.amount,
    status: record.status,
    dtiPercent: record.dtiPercent,
    telegramDispatched: record.telegramDispatched,
    reviewedBy: record.reviewedBy,
    reviewedAt: record.reviewedAt,
    otpStatus: record.otpStatus,
    otpExpiresAt: record.otpExpiresAt,
    otpVerified: record.otpVerified,
    otpVerifiedAt: record.otpVerifiedAt
  });
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`CBEBirr Instant Loans server running on port ${PORT}`);
});
