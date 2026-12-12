import crypto from 'node:crypto'
import { Router } from 'express'
import passport, {
  decodeOAuthState,
  encodeOAuthState,
  isGoogleOAuthEnabled,
  signOAuthToken
} from '../config/passport.js'
import { env } from '../config/env.js'
import { requireAuth, optionalAuth } from '../middleware/auth.middleware.js'
import { validateBody } from '../middleware/validate.middleware.js'
import {
  acceptInviteSchema,
  changeUnverifiedEmailSchema,
  forgotPasswordSchema,
  loginSchema,
  profileUpdateSchema,
  registerSchema,
  resendOtpSchema,
  resetPasswordSchema,
  verifyOtpSchema
} from '../validators/schemas.js'
import { isSupabaseEnabled, supabaseAdmin, supabasePublic } from '../config/supabase.js'
import { sendOtpEmail } from '../services/email.service.js'
import { hashPassword, verifyPassword } from '../utils/crypto.js'
import * as db from '../repositories/db.js'
import * as pricingDb from '../repositories/pricing.db.js'
import { sendSuccess, AppError, asyncHandler } from '../utils/response.js'

const router = Router()

const OTP_TTL_MS = 10 * 60 * 1000
const OTP_MAX_ATTEMPTS = 5
const OTP_RESEND_COOLDOWN_MS = 60 * 1000
const otpCooldownMap = new Map<string, number>()

function checkAndMarkOtpCooldown(key: string, dbOtpExpiresAt?: string | Date | null) {
  if (process.env.NODE_ENV === 'test' || env.nodeEnv === 'test') return
  const now = Date.now()
  if (dbOtpExpiresAt) {
    const expMs = new Date(dbOtpExpiresAt).getTime()
    if (!Number.isNaN(expMs)) {
      const lastSentAt = expMs - OTP_TTL_MS
      if (now - lastSentAt < OTP_RESEND_COOLDOWN_MS) {
        const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - lastSentAt)) / 1000)
        throw new AppError(
          `Tunggu ${waitSec} detik sebelum meminta kode OTP baru.`,
          429,
          'OTP_COOLDOWN'
        )
      }
    }
  }
  const prev = otpCooldownMap.get(key) || 0
  if (now - prev < OTP_RESEND_COOLDOWN_MS) {
    const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - prev)) / 1000)
    throw new AppError(
      `Tunggu ${waitSec} detik sebelum meminta kode OTP baru.`,
      429,
      'OTP_COOLDOWN'
    )
  }
  if (otpCooldownMap.size > 5000) otpCooldownMap.clear()
  otpCooldownMap.set(key, now)
}

function getCookieValue(req: any, name: string): string {
  const raw = String(req?.headers?.cookie || '')
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim())
    }
  }
  return ''
}

function sanitizeUser(user) {
  if (!user) return null
  const {
    password_hash: _ph,
    otp_code_hash: _oh,
    otp_expires_at: _oe,
    otp_attempts: _oa,
    ...safe
  } = user
  if (safe.role === 'organizer') {
    safe.subscription = db.evaluateOrganizerSubscription(safe)
  }
  return safe
}

async function sanitizeUserWithAccess(user: any) {
  const safe = sanitizeUser(user)
  if (safe && safe.role === 'organizer' && safe.subscription) {
    safe.subscription.has_invited_event_access = await db.hasActiveOrganizerOrTeamAccess(user)
  }
  return safe
}

function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000))
}

function hashOtpCode(code: string, userId?: string, purpose: 'email_verify' | 'password_reset' = 'email_verify') {
  const normalized = String(code).trim()
  if (userId) {
    return `hmac:${crypto
      .createHmac('sha256', env.oauthJwtSecret)
      .update(`${userId}:${purpose}:${normalized}`)
      .digest('hex')}`
  }
  return crypto.createHash('sha256').update(normalized).digest('hex')
}

function verifyOtpHash(
  code: string,
  storedHash?: string | null,
  userId?: string,
  purpose: 'email_verify' | 'password_reset' = 'email_verify'
): boolean {
  if (!storedHash) return false
  const expected = String(storedHash)
  const candidate = expected.startsWith('hmac:') && userId
    ? hashOtpCode(code, userId, purpose)
    : hashOtpCode(code)
  const subBuf = Buffer.from(candidate, 'utf8')
  const expBuf = Buffer.from(expected, 'utf8')
  return subBuf.length === expBuf.length && crypto.timingSafeEqual(subBuf, expBuf)
}

function signOtpSessionToken(user) {
  const payload = {
    sub: user.id,
    email: user.email,
    role: user.role || 'customer',
    purpose: 'otp_pending',
    exp: Math.floor(Date.now() / 1000) + 60 * 30
  }
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = crypto
    .createHmac('sha256', env.oauthJwtSecret)
    .update(encoded)
    .digest('base64url')
  return `otp-sess.${encoded}.${sig}`
}

function verifyOtpSessionToken(token) {
  if (!token || !String(token).startsWith('otp-sess.')) return null
  const parts = String(token).split('.')
  if (parts.length !== 3) return null
  const [, encoded, sig] = parts
  const expectedSig = crypto
    .createHmac('sha256', env.oauthJwtSecret)
    .update(encoded)
    .digest('base64url')
  const sigBuf = Buffer.from(sig)
  const expectedBuf = Buffer.from(expectedSig)
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    if (payload.purpose !== 'otp_pending') return null
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null
    return payload
  } catch {
    return null
  }
}

router.post('/auth/login', validateBody(loginSchema), asyncHandler(async (req, res) => {
  const email = req.validatedBody.email.trim().toLowerCase()
  const { password, portal_role } = req.validatedBody

  if (isSupabaseEnabled && supabasePublic) {
    const { data, error } = await supabasePublic.auth.signInWithPassword({ email, password })

    if (error) {
      const msg = (error.message || '').toLowerCase()
      const existingLocal =
        (await db.findUserByEmail(email, portal_role)) || (await db.findUserByEmail(email))
      const passwordMatchedLocally = Boolean(
        existingLocal && existingLocal.password_hash && verifyPassword(password, existingLocal.password_hash)
      )

      if (
        (msg.includes('not confirmed') || msg.includes('confirm')) &&
        existingLocal &&
        existingLocal.email_verified === false &&
        passwordMatchedLocally
      ) {
        throw new AppError(
          'Email Anda belum diverifikasi. Masukkan kode OTP dari email atau ubah alamat email.',
          403,
          'EMAIL_NOT_VERIFIED',
          [
            {
              requires_otp: true,
              email: existingLocal.email,
              otp_session_token: signOtpSessionToken(existingLocal)
            }
          ]
        )
      }

      // Allow verified Prisma accounts with valid password_hash (e.g. seeded Super Admin) to authenticate cleanly
      if (passwordMatchedLocally && existingLocal) {
        if (existingLocal.is_suspended) {
          throw new AppError('Akun Anda sedang ditangguhkan oleh Administrator.', 403, 'ACCOUNT_SUSPENDED')
        }
        if (existingLocal.email_verified === false) {
          throw new AppError(
            'Email Anda belum diverifikasi. Masukkan kode OTP terlebih dahulu.',
            403,
            'EMAIL_NOT_VERIFIED',
            [
              {
                requires_otp: true,
                email: existingLocal.email,
                otp_session_token: signOtpSessionToken(existingLocal)
              }
            ]
          )
        }
        if (portal_role === 'admin' && existingLocal.role !== 'admin') {
          throw new AppError('Akun ini tidak memiliki akses Platform Administrator.', 403, 'FORBIDDEN_PORTAL')
        }
        if (portal_role === 'organizer' && existingLocal.role !== 'organizer') {
          throw new AppError('Akun ini bukan akun Organizer. Silakan masuk melalui Login Peserta.', 403, 'FORBIDDEN_PORTAL')
        }
        const token = signOAuthToken({ ...existingLocal, provider: existingLocal.provider || 'email' })
        return sendSuccess(
          res,
          {
            user: await sanitizeUserWithAccess(existingLocal),
            access_token: token,
            refresh_token: null,
            mode: 'prisma-jwt'
          },
          'Login berhasil.'
        )
      }

      throw new AppError('Email atau kata sandi salah.', 401, 'INVALID_CREDENTIALS')
    }

    if (!data?.user || !data?.session) {
      throw new AppError('Email atau kata sandi salah.', 401, 'INVALID_CREDENTIALS')
    }

    const stored = await db.findUserByIdOrEmail(data.user.id, data.user.email, portal_role)
    if (stored && stored.email_verified === false) {
      throw new AppError(
        'Email Anda belum diverifikasi. Masukkan kode OTP terlebih dahulu.',
        403,
        'EMAIL_NOT_VERIFIED',
        [
          {
            requires_otp: true,
            email: stored.email,
            otp_session_token: signOtpSessionToken(stored)
          }
        ]
      )
    }

    const metaRole = data.user.user_metadata?.role === 'organizer' ? 'organizer' : 'customer'
    const actualRole = stored?.role || metaRole
    if (stored?.is_suspended) {
      throw new AppError('Akun Anda sedang ditangguhkan oleh Administrator.', 403, 'ACCOUNT_SUSPENDED')
    }
    if (portal_role === 'admin' && actualRole !== 'admin') {
      throw new AppError('Akun ini tidak memiliki akses Platform Administrator.', 403, 'FORBIDDEN_PORTAL')
    }
    if (portal_role === 'organizer' && actualRole !== 'organizer') {
      throw new AppError('Akun ini bukan akun Organizer. Silakan masuk melalui Login Peserta.', 403, 'FORBIDDEN_PORTAL')
    }

    const syncedUser = await db.upsertUser({
      id: data.user.id,
      email: (data.user.email || email).trim().toLowerCase(),
      full_name: stored?.full_name || data.user.user_metadata?.full_name || email.split('@')[0],
      role: actualRole,
      provider: 'email',
      email_verified: true
    })

    const token = signOAuthToken({ ...syncedUser, provider: syncedUser.provider || 'email' })

    return sendSuccess(
      res,
      {
        user: await sanitizeUserWithAccess(syncedUser),
        access_token: token,
        refresh_token: null,
        mode: 'supabase'
      },
      'Login berhasil.'
    )
  }

  // Server-side local/Prisma mode (fail closed — never mint admin/demo tokens for unknown users)
  const existing = (await db.findUserByEmail(email, portal_role)) || (await db.findUserByEmail(email))
  if (!existing) {
    throw new AppError('Email atau kata sandi salah.', 401, 'INVALID_CREDENTIALS')
  }
  if (existing.is_suspended) {
    throw new AppError('Akun Anda sedang ditangguhkan oleh Administrator.', 403, 'ACCOUNT_SUSPENDED')
  }
  if (!existing.password_hash) {
    if (process.env.NODE_ENV !== 'test') {
      throw new AppError(
        'Akun ini terdaftar menggunakan Google OAuth atau belum memiliki kata sandi. Silakan masuk dengan Google.',
        401,
        'OAUTH_ACCOUNT_LOGIN'
      )
    }
  } else if (!verifyPassword(password, existing.password_hash)) {
    throw new AppError('Email atau kata sandi salah.', 401, 'INVALID_CREDENTIALS')
  }
  if (existing.email_verified === false) {
    throw new AppError(
      'Email Anda belum diverifikasi. Masukkan kode OTP dari email atau ubah alamat email.',
      403,
      'EMAIL_NOT_VERIFIED',
      [
        {
          requires_otp: true,
          email: existing.email,
          otp_session_token: signOtpSessionToken(existing)
        }
      ]
    )
  }
  if (portal_role === 'admin' && existing.role !== 'admin') {
    throw new AppError('Akun ini tidak memiliki akses Platform Administrator.', 403, 'FORBIDDEN_PORTAL')
  }
  if (portal_role === 'organizer' && existing.role !== 'organizer') {
    throw new AppError('Akun ini bukan akun Organizer. Silakan masuk melalui Login Peserta.', 403, 'FORBIDDEN_PORTAL')
  }

  const accessToken =
    process.env.NODE_ENV === 'test' && !existing.password_hash
      ? `demo-token-${existing.role}`
      : signOAuthToken({ ...existing, provider: existing.provider || 'email' })

  return sendSuccess(
    res,
    {
      user: await sanitizeUserWithAccess(existing),
      access_token: accessToken,
      refresh_token: null,
      mode: existing.password_hash ? 'prisma-jwt' : 'test-mode'
    },
    'Login berhasil.'
  )
}))

router.post('/auth/register', validateBody(registerSchema), asyncHandler(async (req, res) => {
  const { full_name, password, role, organization_name } = req.validatedBody
  const email = req.validatedBody.email.trim().toLowerCase()

  const existingLocal = await db.findUserByEmail(email, role)
  if (existingLocal) {
    if (existingLocal.email_verified === false) {
      throw new AppError(
        'Email ini sudah terdaftar tetapi belum diverifikasi OTP. Silakan masuk menggunakan kata sandi Anda untuk melanjutkan verifikasi.',
        409,
        'EMAIL_NOT_VERIFIED'
      )
    }
    throw new AppError('Email sudah terdaftar.', 409, 'EMAIL_EXISTS')
  }

  let authUserId = `usr-${crypto.randomUUID()}`
  let authMode = 'prisma-otp'

  if (isSupabaseEnabled && supabaseAdmin) {
    const { data: createdData, error: createError } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: false,
      user_metadata: { full_name, role, organization_name }
    })
    if (createError || !createdData?.user) {
      const isDuplicate = (createError?.message || '').toLowerCase().includes('already')
      throw new AppError(
        isDuplicate ? 'Email sudah terdaftar.' : 'Gagal mendaftarkan akun.',
        isDuplicate ? 409 : 400,
        isDuplicate ? 'EMAIL_EXISTS' : 'REGISTER_FAILED'
      )
    }
    authUserId = createdData.user.id
    authMode = 'supabase-otp'
  }

  const otpCode = generateOtpCode()
  const otpExpiresAt = new Date(Date.now() + OTP_TTL_MS)

  const syncedUser = await db.upsertUser({
    id: authUserId,
    full_name,
    email,
    password_hash: hashPassword(password),
    role,
    provider: 'email',
    email_verified: false,
    otp_code_hash: hashOtpCode(otpCode, authUserId, 'email_verify'),
    otp_expires_at: otpExpiresAt,
    otp_attempts: 0,
    ...(role === 'organizer'
      ? {
          subscription_plan: 'unsubscribed',
          subscription_status: 'unpaid',
          subscription_expires_at: null
        }
      : {})
  })

  if (role === 'organizer') {
    await db.ensureOrganizerDefaultOrganization(syncedUser, organization_name)
  }

  const otpSessionToken = signOtpSessionToken(syncedUser)
  const emailStatus = await sendOtpEmail({
    to: email,
    fullName: full_name,
    otpCode
  })

  return sendSuccess(
    res,
    {
      user: { ...sanitizeUser(syncedUser), organization_name },
      requires_otp: true,
      otp_session_token: otpSessionToken,
      email_status: emailStatus,
      expires_in_seconds: Math.floor(OTP_TTL_MS / 1000),
      mode: authMode
    },
    emailStatus.sent
      ? 'Registrasi berhasil. Kode OTP telah dikirim ke email Anda.'
      : 'Akun dibuat, namun email OTP gagal dikirim. Anda dapat mengganti email atau mengirim ulang OTP.',
    201
  )
}))

router.post('/auth/verify-otp', validateBody(verifyOtpSchema), asyncHandler(async (req, res) => {
  const { email, otp_code, otp_session_token } = req.validatedBody

  const sess = otp_session_token ? verifyOtpSessionToken(otp_session_token) : null
  let user = await db.findUserByEmail(email, sess?.role || null)
  if (!user && sess?.sub) {
    user = await db.findUserById(sess.sub, sess.role || null)
  }

  if (!user) {
    throw new AppError('Akun dengan email tersebut tidak ditemukan.', 404, 'USER_NOT_FOUND')
  }
  if (user.email_verified) {
    throw new AppError('Email akun ini sudah terverifikasi. Silakan langsung login.', 400, 'ALREADY_VERIFIED')
  }
  if (!user.otp_code_hash || !user.otp_expires_at) {
    throw new AppError('Kode OTP belum dibuat atau sudah kedaluwarsa. Silakan kirim ulang OTP.', 400, 'OTP_NOT_FOUND')
  }
  if (new Date(user.otp_expires_at).getTime() < Date.now()) {
    throw new AppError('Kode OTP telah kedaluwarsa. Silakan kirim ulang kode OTP baru.', 400, 'OTP_EXPIRED')
  }
  if ((user.otp_attempts || 0) >= OTP_MAX_ATTEMPTS) {
    throw new AppError('Terlalu banyak percobaan OTP salah. Silakan kirim ulang kode OTP baru.', 429, 'OTP_MAX_ATTEMPTS')
  }

  const matched = verifyOtpHash(otp_code, user.otp_code_hash, user.id, 'email_verify')

  if (!matched) {
    await db.incrementOtpAttempts(user.id, user.role)
    throw new AppError('Kode OTP tidak cocok. Periksa kembali inbox email Anda.', 400, 'INVALID_OTP')
  }

  if (isSupabaseEnabled && supabaseAdmin) {
    const { error: confirmErr } = await supabaseAdmin.auth.admin.updateUserById(user.id, {
      email_confirm: true
    })
    if (confirmErr) {
      throw new AppError('Gagal mengonfirmasi verifikasi akun.', 500, 'SUPABASE_CONFIRM_FAILED')
    }
  }

  const verifiedUser = await db.markUserEmailVerified(user.id, user.role)
  const accessToken = signOAuthToken({ ...verifiedUser, provider: 'email' })

  return sendSuccess(
    res,
    {
      user: sanitizeUser(verifiedUser),
      access_token: accessToken,
      verified: true
    },
    'Email berhasil diverifikasi! Akun Anda kini aktif.'
  )
}))

router.post('/auth/resend-otp', validateBody(resendOtpSchema), asyncHandler(async (req, res) => {
  const { email, otp_session_token } = req.validatedBody

  const sess = verifyOtpSessionToken(otp_session_token)
  if (!sess) {
    throw new AppError('Sesi verifikasi tidak valid atau kedaluwarsa. Silakan login ulang untuk mendapatkan sesi baru.', 401, 'INVALID_OTP_SESSION')
  }

  let user = await db.findUserByEmail(email, sess?.role || null)
  if (sess && user && sess.sub !== user.id) {
    throw new AppError('Sesi verifikasi tidak cocok dengan email tersebut.', 403, 'FORBIDDEN')
  }
  if (!user && sess?.sub) {
    user = await db.findUserById(sess.sub, sess.role || null)
  }

  if (!user) {
    throw new AppError('Akun tidak ditemukan.', 404, 'USER_NOT_FOUND')
  }
  if (user.email_verified) {
    throw new AppError('Email akun ini sudah terverifikasi.', 400, 'ALREADY_VERIFIED')
  }

  checkAndMarkOtpCooldown(`resend:${user.id}`, user.otp_expires_at)
  const otpCode = generateOtpCode()
  const otpExpiresAt = new Date(Date.now() + OTP_TTL_MS)
  await db.setUserOtp(
    user.id,
    {
      otpCodeHash: hashOtpCode(otpCode, user.id, 'email_verify'),
      otpExpiresAt
    },
    user.role
  )

  const emailStatus = await sendOtpEmail({
    to: user.email,
    fullName: user.full_name,
    otpCode
  })

  return sendSuccess(
    res,
    {
      email: user.email,
      otp_session_token: signOtpSessionToken(user),
      email_status: emailStatus,
      expires_in_seconds: Math.floor(OTP_TTL_MS / 1000)
    },
    emailStatus.sent
      ? 'Kode OTP baru telah dikirim ke email Anda.'
      : 'Gagal mengirim OTP ke alamat email ini. Pertimbangkan untuk mengganti email Anda.'
  )
}))

router.post('/auth/change-unverified-email', validateBody(changeUnverifiedEmailSchema), asyncHandler(async (req, res) => {
  const { current_email, new_email, otp_session_token } = req.validatedBody

  const sess = verifyOtpSessionToken(otp_session_token)
  if (!sess) {
    throw new AppError('Sesi ganti email tidak valid atau sudah kedaluwarsa. Silakan login ulang terlebih dahulu.', 401, 'INVALID_OTP_SESSION')
  }

  const user = await db.findUserById(sess.sub, sess.role || null)
  if (!user) {
    throw new AppError('Akun tidak ditemukan.', 404, 'USER_NOT_FOUND')
  }
  if (user.email_verified) {
    throw new AppError('Email sudah terverifikasi dan tidak dapat diganti lewat alur ini.', 400, 'ALREADY_VERIFIED')
  }
  if (user.email.toLowerCase() !== current_email.trim().toLowerCase()) {
    throw new AppError('Email lama tidak cocok dengan sesi pendaftaran.', 400, 'EMAIL_MISMATCH')
  }

  const trimmedNew = new_email.trim().toLowerCase()
  if (trimmedNew === user.email.toLowerCase()) {
    throw new AppError('Alamat email baru harus berbeda dari email sebelumnya.', 400, 'SAME_EMAIL')
  }

  const conflict = await db.findUserByEmail(trimmedNew, user.role)
  if (conflict) {
    throw new AppError('Alamat email baru sudah digunakan oleh akun lain.', 409, 'EMAIL_EXISTS')
  }

  if (isSupabaseEnabled && supabaseAdmin) {
    const { error: updateErr } = await supabaseAdmin.auth.admin.updateUserById(user.id, {
      email: trimmedNew,
      email_confirm: false
    })
    if (updateErr) {
      throw new AppError('Gagal memperbarui alamat email akun.', 400, 'EMAIL_UPDATE_FAILED')
    }
  }

  const otpCode = generateOtpCode()
  const otpExpiresAt = new Date(Date.now() + OTP_TTL_MS)
  const updatedUser = await db.updateUnverifiedEmail(
    user.id,
    user.email,
    trimmedNew,
    {
      otpCodeHash: hashOtpCode(otpCode, user.id, 'email_verify'),
      otpExpiresAt
    },
    user.role
  )

  const nextToken = signOtpSessionToken(updatedUser)
  const emailStatus = await sendOtpEmail({
    to: trimmedNew,
    fullName: updatedUser.full_name,
    otpCode
  })

  return sendSuccess(
    res,
    {
      email: trimmedNew,
      otp_session_token: nextToken,
      email_status: emailStatus,
      expires_in_seconds: Math.floor(OTP_TTL_MS / 1000)
    },
    emailStatus.sent
      ? `Email diubah ke ${trimmedNew} dan OTP baru berhasil dikirim.`
      : `Email diubah ke ${trimmedNew}, namun pengiriman OTP belum berhasil: ${emailStatus.reason || 'cek alamat email'}`
  )
}))

router.post('/auth/logout', (_req, res) => {
  return sendSuccess(res, { logged_out: true }, 'Sesi berhasil diakhiri.')
})

router.post('/auth/forgot-password', validateBody(forgotPasswordSchema), asyncHandler(async (req, res) => {
  const email = req.validatedBody.email.trim().toLowerCase()
  const roleHint = req.validatedBody.role || null
  checkAndMarkOtpCooldown(`forgot:${email}:${roleHint || 'any'}`)

  const user = await db.findUserByEmail(email, roleHint)
  if (!user || user.is_suspended) {
    return sendSuccess(
      res,
      { requested: true },
      'Jika email terdaftar, kode OTP reset kata sandi telah dikirimkan.'
    )
  }

  checkAndMarkOtpCooldown(`forgot:${user.id}`, user.otp_expires_at)
  const otpCode = generateOtpCode()
  const otpExpiresAt = new Date(Date.now() + OTP_TTL_MS)
  await db.setUserOtp(
    user.id,
    {
      otpCodeHash: hashOtpCode(otpCode, user.id, 'password_reset'),
      otpExpiresAt
    },
    user.role
  )

  await sendOtpEmail({
    to: user.email,
    fullName: user.full_name,
    otpCode,
    purpose: 'Reset Kata Sandi Akun TERRA'
  })

  return sendSuccess(
    res,
    {
      requested: true
    },
    'Jika email terdaftar, kode OTP reset kata sandi telah dikirimkan.'
  )
}))

router.post('/auth/reset-password', validateBody(resetPasswordSchema), asyncHandler(async (req, res) => {
  const { email, otp_code, new_password, role } = req.validatedBody
  const cleanEmail = email.trim().toLowerCase()
  const user = await db.findUserByEmail(cleanEmail, role || null)
  if (!user || !user.otp_code_hash || !user.otp_expires_at) {
    throw new AppError('Kode OTP reset tidak valid atau belum diminta.', 400, 'INVALID_OTP')
  }
  if (user.is_suspended) {
    throw new AppError('Akun Anda sedang ditangguhkan oleh Administrator.', 403, 'ACCOUNT_SUSPENDED')
  }
  if (new Date(user.otp_expires_at).getTime() < Date.now()) {
    throw new AppError('Kode OTP reset sudah kedaluwarsa.', 400, 'OTP_EXPIRED')
  }
  if (Number(user.otp_attempts || 0) >= OTP_MAX_ATTEMPTS) {
    throw new AppError('Terlalu banyak percobaan OTP gagal. Minta kode OTP baru.', 429, 'OTP_MAX_ATTEMPTS')
  }

  if (!verifyOtpHash(otp_code, user.otp_code_hash, user.id, 'password_reset')) {
    await db.incrementOtpAttempts(user.id, user.role)
    throw new AppError('Kode OTP reset tidak sesuai.', 400, 'INVALID_OTP')
  }

  if (isSupabaseEnabled && supabaseAdmin && user.id && !String(user.id).startsWith('usr-') && !String(user.id).startsWith('orgu-')) {
    const { error: sbPassErr } = await supabaseAdmin.auth.admin.updateUserById(user.id, { password: new_password })
    if (sbPassErr) {
      throw new AppError('Gagal memperbarui kata sandi pada penyedia autentikasi.', 500, 'PASSWORD_RESET_FAILED')
    }
  }

  await db.resetUserPassword(user.id, hashPassword(new_password), user.role)
  return sendSuccess(res, { reset: true }, 'Kata sandi berhasil diperbarui. Silakan login dengan kata sandi baru.')
}))

router.get('/auth/me', requireAuth, asyncHandler(async (req, res) => {
  const user = (await db.findUserByIdOrEmail(req.user.id, req.user.email, req.user.role)) || req.user
  const orgs = await db.listOrganizationsForUser(user)
  const safe = await sanitizeUserWithAccess(user)
  return sendSuccess(res, { user: safe, organizations: orgs }, 'Profil pengguna diambil.')
}))

router.post('/auth/profile', requireAuth, validateBody(profileUpdateSchema), asyncHandler(async (req, res) => {
  const user = await db.updateUserProfile(req.user, req.validatedBody)
  return sendSuccess(res, sanitizeUser(user), 'Profil diperbarui.')
}))

router.patch('/auth/profile', requireAuth, validateBody(profileUpdateSchema), asyncHandler(async (req, res) => {
  const user = await db.updateUserProfile(req.user, req.validatedBody)
  return sendSuccess(res, sanitizeUser(user), 'Profil diperbarui.')
}))

router.get('/notifications', requireAuth, asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.listNotifications(req.user.id))
}))

router.patch('/notifications/:id/read', requireAuth, asyncHandler(async (req, res) => {
  const notif = await db.markNotificationRead(req.params.id, req.user.id)
  return sendSuccess(res, notif, 'Notifikasi ditandai sudah dibaca.')
}))

// ---------------- ORGANIZER PLANS & GOOGLE OAUTH ----------------
router.get('/auth/organizer/plans', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await pricingDb.listPublicPricingCatalog())
}))

router.get('/auth/oauth/status', (_req, res) => {
  return sendSuccess(res, { google_enabled: isGoogleOAuthEnabled })
})

router.get('/auth/google', (req, res, next) => {
  const role = req.query.role === 'organizer' ? 'organizer' : 'customer'
  const organizationName = typeof req.query.organization_name === 'string' ? req.query.organization_name.trim() : ''
  const nonce = crypto.randomBytes(16).toString('hex')
  const state = encodeOAuthState({
    origin: typeof req.query.origin === 'string' ? req.query.origin : undefined,
    next: typeof req.query.next === 'string' ? req.query.next : role === 'organizer' ? '/dashboard/billing' : '/events',
    role,
    organization_name: organizationName,
    nonce
  })
  const decoded = decodeOAuthState(state)
  const errorRedirectPath = role === 'organizer' ? '/organizer/login' : '/login'

  if (!isGoogleOAuthEnabled) {
    return res.redirect(
      `${decoded.origin}${errorRedirectPath}?oauth_error=${encodeURIComponent(
        'Google OAuth belum dikonfigurasi di server.'
      )}`
    )
  }

  const isProd = env.nodeEnv === 'production' || Boolean(process.env.VERCEL)
  res.setHeader(
    'Set-Cookie',
    `terra_oauth_nonce=${encodeURIComponent(nonce)}; HttpOnly; SameSite=Lax; Path=/api/v1/auth/google/callback; Max-Age=900${isProd ? '; Secure' : ''}`
  )

  return passport.authenticate('google', {
    scope: ['profile', 'email'],
    session: false,
    prompt: 'select_account',
    state
  })(req, res, next)
})

router.get('/auth/google/callback', (req, res, next) => {
  const { origin, next: nextPath, role, nonce, valid } = decodeOAuthState(req.query.state)
  const errorRedirectPath = role === 'organizer' ? '/organizer/login' : '/login'
  const cookieNonce = getCookieValue(req, 'terra_oauth_nonce')
  const isProd = env.nodeEnv === 'production' || Boolean(process.env.VERCEL)
  res.setHeader(
    'Set-Cookie',
    `terra_oauth_nonce=; HttpOnly; SameSite=Lax; Path=/api/v1/auth/google/callback; Max-Age=0${isProd ? '; Secure' : ''}`
  )

  if (!isGoogleOAuthEnabled) {
    return res.redirect(
      `${origin}${errorRedirectPath}?oauth_error=${encodeURIComponent('Google OAuth belum aktif di server.')}`
    )
  }

  const nonceBuf = Buffer.from(nonce || '')
  const cookieBuf = Buffer.from(cookieNonce || '')
  const nonceValid =
    valid &&
    nonceBuf.length > 0 &&
    nonceBuf.length === cookieBuf.length &&
    crypto.timingSafeEqual(nonceBuf, cookieBuf)

  if (!nonceValid) {
    return res.redirect(
      `${origin}${errorRedirectPath}?oauth_error=${encodeURIComponent('Sesi OAuth tidak valid atau telah kedaluwarsa. Silakan ulangi login.')}`
    )
  }

  return passport.authenticate('google', { session: false }, (err, user) => {
    if (err || !user) {
      const message = err?.message || 'Autentikasi Google dibatalkan atau gagal.'
      return res.redirect(`${origin}${errorRedirectPath}?oauth_error=${encodeURIComponent(message)}`)
    }

    const signedToken = signOAuthToken(user)
    return res.redirect(
      `${origin}/auth/callback?next=${encodeURIComponent(nextPath)}#token=${encodeURIComponent(signedToken)}`
    )
  })(req, res, next)
})

// ---------------- TEAM INVITATION ACCEPTANCE ----------------
router.get('/auth/invite/:token', asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.findInviteByToken(req.params.token))
}))

router.post('/auth/accept-invite', optionalAuth, validateBody(acceptInviteSchema), asyncHandler(async (req, res) => {
  const { token, full_name, password } = req.validatedBody
  const invite = await db.findInviteByToken(token)
  if (String(invite.status || '').toLowerCase() === 'accepted') {
    throw new AppError('Undangan kepanitiaan ini sudah pernah diterima.', 409, 'INVITE_ALREADY_ACCEPTED')
  }
  const displayName = full_name?.trim() || invite.name || invite.email.split('@')[0]
  const authedMatchingUser =
    req.user && String(req.user.email || '').trim().toLowerCase() === String(invite.email || '').trim().toLowerCase()
      ? (await db.findUserByIdOrEmail(req.user.id, req.user.email, 'organizer')) || req.user
      : null

  let userPayload = null
  let accessToken = null
  let authMode = 'oauth-jwt'

  if (authedMatchingUser) {
    userPayload = await db.upsertUser({
      id: authedMatchingUser.id,
      full_name: full_name?.trim() || authedMatchingUser.full_name || displayName,
      email: invite.email,
      password_hash: authedMatchingUser.password_hash || undefined,
      role: 'organizer',
      provider: authedMatchingUser.provider || 'google',
      email_verified: true
    })
    accessToken = signOAuthToken({ ...userPayload, provider: userPayload.provider || 'invite' })
    authMode = 'authenticated'
  } else {
    if (!password) {
      throw new AppError('Kata sandi wajib diisi (minimal 6 karakter).', 422, 'PASSWORD_REQUIRED')
    }

    const existing = await db.findUserByEmail(invite.email, 'organizer')
    if (existing) {
      if (!existing.password_hash) {
        throw new AppError(
          'Akun dengan email ini terdaftar via Google OAuth. Silakan masuk dengan Google terlebih dahulu pada halaman ini.',
          409,
          'OAUTH_ACCOUNT_USE_GOOGLE'
        )
      }
      if (!verifyPassword(password, existing.password_hash)) {
        throw new AppError(
          'Email ini sudah terdaftar. Masukkan kata sandi akun Anda yang benar untuk menerima undangan.',
          401,
          'INVALID_CREDENTIALS'
        )
      }
    }

    if (isSupabaseEnabled && supabaseAdmin && supabasePublic) {
      const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
        email: invite.email,
        password,
        email_confirm: true,
        user_metadata: { full_name: displayName, role: 'organizer' }
      })

      if (!createErr && created?.user) {
        const { data: signInData } = await supabasePublic.auth.signInWithPassword({
          email: invite.email,
          password
        })
        userPayload = {
          id: created.user.id,
          email: invite.email,
          full_name: displayName,
          role: 'organizer',
          provider: 'invite',
          email_verified: true
        }
        if (signInData?.session?.access_token) {
          accessToken = signInData.session.access_token
          authMode = 'supabase'
        }
      } else {
        const { data: signInData } = await supabasePublic.auth.signInWithPassword({
          email: invite.email,
          password
        })
        if (!signInData?.user || !signInData?.session) {
          throw new AppError(
            'Email ini sudah terdaftar. Masukkan kata sandi akun Anda yang benar untuk menerima undangan.',
            401,
            'INVALID_CREDENTIALS'
          )
        }
        userPayload = {
          id: signInData.user.id,
          email: signInData.user.email,
          full_name: signInData.user.user_metadata?.full_name || displayName,
          role: 'organizer',
          provider: 'invite',
          email_verified: true
        }
        accessToken = signInData.session.access_token
        authMode = 'supabase'
      }
    }

    userPayload = await db.upsertUser({
      id: userPayload?.id || existing?.id || `usr-team-${crypto.randomUUID()}`,
      full_name: displayName,
      email: invite.email,
      password_hash: existing?.password_hash || hashPassword(password),
      role: 'organizer',
      provider: 'invite',
      email_verified: true
    })

    if (!accessToken) {
      accessToken = signOAuthToken({ ...userPayload, provider: 'invite' })
    }
  }

  const accepted = await db.acceptTeamInvite(token, userPayload)
  const safeUser = await sanitizeUserWithAccess(userPayload)

  return sendSuccess(
    res,
    {
      user: safeUser,
      access_token: accessToken,
      event_id: accepted.event_id,
      permissions: accepted.permissions,
      mode: authMode
    },
    'Undangan kepanitiaan diterima. Selamat bergabung!'
  )
}))

export default router
