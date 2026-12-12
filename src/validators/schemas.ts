import { z } from 'zod'

const optionalHttpUrlSchema = z
  .string()
  .trim()
  .max(2048, 'URL maksimal 2048 karakter.')
  .refine((v) => !v || /^https?:\/\//i.test(v), 'URL harus menggunakan protokol http:// atau https://')

const passwordFieldSchema = (minLen = 6, minMsg?: string) =>
  z
    .string()
    .min(minLen, minMsg)
    .max(128, 'Kata sandi maksimal 128 karakter.')
    .refine((v) => v.trim().length > 0, 'Kata sandi tidak boleh hanya berisi spasi.')

export const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128),
  portal_role: z.enum(['customer', 'organizer', 'admin']).default('customer')
})

export const registerSchema = z.object({
  full_name: z.string().min(2).max(120),
  email: z.string().email().max(254),
  password: passwordFieldSchema(6),
  role: z.enum(['customer', 'organizer']).default('customer'),
  organization_name: z.string().max(120).optional().default(''),
  plan: z.string().max(64).optional().default('unsubscribed')
})

export const profileUpdateSchema = z.object({
  full_name: z.string().min(2).max(120).optional(),
  username: z.string().min(3).max(60).optional(),
  phone: z.string().max(40).optional(),
  bio: z.string().max(1000).optional(),
  avatar_url: optionalHttpUrlSchema.optional().or(z.literal(''))
})

export const organizationCreateSchema = z.object({
  name: z.string().min(2).max(120),
  slug: z.string().min(2).max(120).optional(),
  description: z.string().max(2000).optional(),
  email: z.string().email().max(254),
  phone: z.string().max(40).optional(),
  website: optionalHttpUrlSchema.optional(),
  logo_url: optionalHttpUrlSchema.optional(),
  cover_url: optionalHttpUrlSchema.optional()
})

export const organizationMemberSchema = z.object({
  email: z.string().email(),
  role: z.enum(['Owner', 'Admin', 'Manager', 'Staff', 'Viewer']).default('Staff')
})

export const speakerItemSchema = z.object({
  id: z.string().nullish(),
  name: z.string().min(1),
  type: z.string().nullish().transform((v) => v || 'Pemateri'),
  role_title: z.string().nullish().transform((v) => v || ''),
  topic: z.string().nullish().transform((v) => v || ''),
  avatar_url: optionalHttpUrlSchema.nullish().transform((v) => v || '')
})

export const scheduleItemSchema = z.object({
  id: z.string().nullish(),
  event_id: z.string().nullish(),
  title: z.string().min(1),
  description: z.string().nullish().transform((v) => v || ''),
  date: z.string().nullish().transform((v) => v || ''),
  start_time: z.string().min(1),
  end_time: z.string().min(1),
  location: z.string().nullish().transform((v) => v || 'Main Stage'),
  pic: z.string().nullish().transform((v) => v || ''),
  track: z.string().nullish().transform((v) => v || ''),
  visibility: z.enum(['public', 'internal']).nullish().transform((v) => v || 'public')
})

export const checkoutCustomFieldSchema = z.object({
  id: z.string().trim().min(1).max(64),
  key: z.string().trim().min(1).max(64).regex(/^[a-z0-9_]+$/i, 'Key field hanya boleh huruf, angka, dan underscore.'),
  label: z.string().trim().min(1, 'Label field wajib diisi.').max(120),
  type: z.enum(['text', 'select', 'number', 'checkbox']).default('text'),
  required: z.boolean().default(false),
  placeholder: z.string().trim().max(160).optional().default(''),
  options: z.array(z.string().trim().min(1).max(120)).max(30).optional().default([])
})

export const checkoutFormConfigSchema = z.object({
  institution_mode: z.enum(['required', 'optional', 'hidden']).default('optional'),
  institution_label: z.string().trim().max(120).optional().default('Instansi / Fakultas'),
  member_id_mode: z.enum(['required', 'optional', 'hidden']).default('optional'),
  member_id_label: z.string().trim().max(120).optional().default('NIM / ID Anggota'),
  custom_fields: z.array(checkoutCustomFieldSchema).max(15).default([])
})

export const eventCreateSchema = z.object({
  organization_id: z.string().min(1),
  parent_event_id: z.string().nullable().optional(),
  title: z.string().min(3, 'Judul event minimal 3 karakter.'),
  slug: z.string().min(3, 'Slug event minimal 3 karakter.').nullish(),
  description: z.string().nullish(),
  category_id: z.string().nullish(),
  category: z.string().nullish(),
  poster_url: optionalHttpUrlSchema.nullish(),
  banner_url: optionalHttpUrlSchema.nullish(),
  gallery: z.array(optionalHttpUrlSchema).max(20).nullish(),
  location_type: z.enum(['online', 'offline', 'hybrid']).default('offline'),
  location_name: z.string().max(200).nullish(),
  address: z.string().max(500).nullish(),
  online_url: optionalHttpUrlSchema.nullish(),
  start_at: z.string().min(1),
  end_at: z.string().min(1),
  timezone: z.string().default('Asia/Jakarta'),
  capacity: z.coerce.number().int().min(0).default(100),
  visibility: z.enum(['public', 'private', 'unlisted']).default('public'),
  theme_color: z.string().nullish(),
  checkout_form_config: checkoutFormConfigSchema.optional()
})

export const eventUpdateSchema = eventCreateSchema
  .omit({ organization_id: true })
  .partial()
  .extend({
    status: z.enum(['Draft', 'Preparation', 'Published', 'Ongoing', 'Completed', 'Cancelled']).optional(),
    terms: z.string().optional(),
    contact_email: z.string().optional(),
    contact_phone: z.string().optional(),
    speakers: z.array(speakerItemSchema).optional(),
    schedules: z.array(scheduleItemSchema).optional(),
    faq: z.array(z.object({ q: z.string().min(1), a: z.string().min(1) })).optional()
  })

export const organizationUpdateSchema = organizationCreateSchema.partial()

export const organizationMemberUpdateSchema = z.object({
  role: z.enum(['Owner', 'Admin', 'Manager', 'Staff', 'Viewer'])
})

export const moduleConfigSchema = z.object({
  is_enabled: z.boolean(),
  configuration: z.record(z.any()).optional()
})

export const bulkModulesSchema = z.object({
  enabled_modules: z.array(z.string()).min(1)
})

export const scheduleSchema = z.object({
  title: z.string().min(2),
  description: z.string().optional(),
  date: z.string().min(1),
  start_time: z.string().min(1),
  end_time: z.string().min(1),
  location: z.string().optional(),
  pic: z.string().optional(),
  track: z.string().optional(),
  visibility: z.enum(['public', 'internal']).default('public')
})

export const taskSchema = z.object({
  title: z.string().min(2),
  description: z.string().optional(),
  parent_id: z.string().nullable().optional(),
  is_group: z.boolean().optional(),
  phase: z.string().default('Production'),
  assigned_to: z.string().optional(),
  priority: z
    .string()
    .transform((v) => {
      const low = v.toLowerCase()
      if (low === 'low') return 'Low'
      if (low === 'high') return 'High'
      return 'Medium'
    })
    .default('Medium'),
  status: z.enum(['To Do', 'In Progress', 'Review', 'Done', 'Cancelled']).default('To Do'),
  start_date: z.string().optional(),
  due_at: z.string().optional(),
  due_date: z.string().optional(),
  progress: z.coerce.number().int().min(0).max(100).default(0),
  labels: z.array(z.string()).optional(),
  checklists: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string().min(1),
        is_completed: z.boolean().default(false)
      })
    )
    .optional()
})

export const taskCommentSchema = z.object({
  content: z.string().trim().min(1, 'Isi komentar wajib diisi.').max(1000)
})

export const taskUpdateSchema = taskSchema.partial().extend({
  shift_days: z.coerce.number().int().min(-3650).max(3650).optional()
})

export const teamMemberSchema = z.object({
  name: z.string().min(2).optional(),
  email: z.string().email(),
  role: z.enum(['Owner', 'Admin', 'Manager', 'Staff', 'Viewer']).default('Staff'),
  department: z.string().default('Ticketing & Gate'),
  permissions: z
    .array(
      z.enum([
        'View Event',
        'Edit Event',
        'Manage Timeline',
        'Manage Team',
        'Manage Tickets',
        'View Participants',
        'Manage Check-in',
        'View Finance',
        'View Reports'
      ])
    )
    .optional()
})

export const ticketTypeSchema = z.object({
  name: z.string().min(2),
  description: z.string().optional(),
  category: z.string().optional(),
  price: z.coerce.number().finite().min(0).max(100000000).default(0),
  currency: z.string().default('IDR'),
  quantity: z.coerce.number().int().min(1),
  sale_start_at: z.string().optional(),
  sale_end_at: z.string().optional(),
  benefits: z.string().optional(),
  terms: z.string().optional(),
  min_per_order: z.coerce.number().int().min(1).default(1),
  max_per_order: z.coerce.number().int().min(1).max(5).default(5),
  status: z.enum(['Draft', 'Scheduled', 'On Sale', 'Sold Out', 'Sales Ended', 'Disabled']).default('On Sale')
})

const attendeeItemSchema = z.object({
  full_name: z.string().min(2),
  email: z.string().email(),
  phone: z.string().min(6),
  registration_data: z.record(z.any()).optional()
})

export const orderCreateSchema = z
  .object({
    event_id: z.string().min(1),
    ticket_type_id: z.string().min(1),
    quantity: z.coerce.number().int().min(1).max(5),
    registration_data: z.record(z.any()).optional(),
    attendee: attendeeItemSchema.optional(),
    attendees: z.array(attendeeItemSchema).optional(),
    full_name: z.string().min(2).optional(),
    email: z.string().email().optional(),
    phone: z.string().min(6).optional()
  })
  .superRefine((val, ctx) => {
    if (val.attendees !== undefined) {
      if (val.attendees.length !== val.quantity) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Data peserta wajib diisi untuk seluruh ${val.quantity} tiket.`
        })
      }
      return
    }
    const hasNested = Boolean(val.attendee?.full_name && val.attendee?.email && val.attendee?.phone)
    const hasFlat = Boolean(val.full_name && val.email && val.phone)
    if (!hasNested && !hasFlat) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Data peserta (nama lengkap, email, nomor telepon) wajib dilengkapi.'
      })
    }
  })
  .transform((val) => {
    const primaryAttendee =
      val.attendee ||
      val.attendees?.[0] || {
        full_name: val.full_name,
        email: val.email,
        phone: val.phone
      }
    return {
      event_id: val.event_id,
      ticket_type_id: val.ticket_type_id,
      quantity: val.quantity,
      registration_data: val.registration_data || primaryAttendee?.registration_data || {},
      attendee: primaryAttendee,
      attendees: val.attendees?.length ? val.attendees : null
    }
  })

export const checkinSchema = z.object({
  code: z.string().min(3),
  station: z.string().default('Gate A - Main Lobby'),
  event_id: z.string().optional(),
  mode: z.enum(['qr', 'manual']).optional().default('qr')
})

export const qrDownloadQuerySchema = z.object({
  token: z.string().optional()
})

export const ticketTypeUpdateSchema = ticketTypeSchema.partial()

export const participantCreateSchema = z.object({
  full_name: z.string().min(2),
  email: z.string().email(),
  phone: z.string().optional(),
  ticket_type: z.string().optional(),
  registration_status: z.enum(['Pending', 'Confirmed', 'Cancelled', 'Rejected']).default('Confirmed'),
  checked_in: z.boolean().optional(),
  registration_data: z.record(z.string(), z.any()).optional()
})

export const participantUpdateSchema = z.object({
  full_name: z.string().min(2).optional(),
  email: z.string().email().optional(),
  phone: z.string().nullable().optional(),
  ticket_type: z.string().optional(),
  registration_status: z.enum(['Pending', 'Confirmed', 'Cancelled', 'Rejected']).optional(),
  checked_in: z.boolean().optional(),
  registration_data: z.record(z.string(), z.any()).optional()
})

export const financeRecordSchema = z.object({
  category: z.string().min(1),
  description: z.string().min(2),
  amount: z.coerce.number().finite().min(0).max(100000000000),
  date: z.string().optional()
})

export const vendorSchema = z.object({
  name: z.string().min(2),
  category: z.string().min(2),
  contact: z.string().optional(),
  contact_name: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  address: z.string().optional(),
  notes: z.string().optional(),
  value: z.string().optional(),
  status: z.enum(['Pending', 'Confirmed', 'Completed', 'Cancelled']).default('Pending')
})

export const sponsorSchema = z.object({
  name: z.string().min(2),
  tier: z.string().min(2),
  logo_url: optionalHttpUrlSchema.optional(),
  contribution: z.string().optional(),
  pic: z.string().optional(),
  benefits: z.string().optional(),
  contact_details: z.string().optional(),
  status: z.enum(['Pending', 'Confirmed', 'Cancelled']).default('Pending')
})

export const surveyCreateSchema = z.object({
  title: z.string().min(2),
  description: z.string().optional().default(''),
  questions: z
    .array(
      z.object({
        id: z.string().optional(),
        question: z.string().min(1),
        question_type: z.enum(['text', 'rating', 'multiple_choice']).default('text'),
        options: z.array(z.string()).optional().default([])
      })
    )
    .optional()
    .default([])
})

export const moderationNoteSchema = z.object({
  notes: z.string().optional()
})

export const categorySchema = z.object({
  name: z.string().min(2),
  description: z.string().optional(),
  icon: z.string().optional(),
  image_url: optionalHttpUrlSchema.optional(),
  sort_order: z.coerce.number().int().min(0).optional(),
  is_active: z.boolean().optional()
})

export const adminUserStatusSchema = z.object({
  is_suspended: z.boolean()
})

export const verificationReviewSchema = z.object({
  status: z.enum(['verified', 'rejected', 'request_documents']),
  notes: z.string().optional().default('')
})

export const reportStatusSchema = z.object({
  status: z.enum(['open', 'in_review', 'resolved', 'dismissed'])
})

export const forgotPasswordSchema = z.object({
  email: z.string().email('Format email tidak valid'),
  role: z.enum(['customer', 'organizer', 'admin']).optional()
})

export const resetPasswordSchema = z.object({
  email: z.string().email('Format email tidak valid'),
  otp_code: z.string().trim().regex(/^\d{6}$/, 'Kode OTP reset harus 6 digit angka'),
  new_password: passwordFieldSchema(6, 'Kata sandi baru minimal 6 karakter'),
  role: z.enum(['customer', 'organizer', 'admin']).optional()
})

export const reportCreateSchema = z.object({
  reason: z.string().min(3),
  description: z.string().min(5)
})

export const acceptInviteSchema = z.object({
  token: z.string().min(8),
  full_name: z.string().min(2).optional(),
  password: passwordFieldSchema(6).optional()
})

export const oauthSessionSchema = z.object({
  access_token: z.string().min(10)
})

export const verifyOtpSchema = z.object({
  email: z.string().email('Format email tidak valid'),
  otp_code: z.string().trim().regex(/^\d{6}$/, 'Kode OTP harus terdiri dari 6 digit angka'),
  otp_session_token: z.string().optional()
})

export const resendOtpSchema = z.object({
  email: z.string().email('Format email tidak valid'),
  otp_session_token: z.string().optional()
})

export const changeUnverifiedEmailSchema = z.object({
  current_email: z.string().email('Format email lama tidak valid'),
  new_email: z.string().email('Format email baru tidak valid'),
  otp_session_token: z.string().min(10, 'Sesi verifikasi tidak valid')
})

export const companionPostCreateSchema = z.object({
  title: z.string().trim().min(3, 'Judul ajakan minimal 3 karakter').max(120),
  departure_city: z.string().trim().min(2, 'Kota/area asal wajib diisi').max(60),
  departure_point: z.string().trim().min(2, 'Titik kumpul wajib diisi').max(120),
  departure_time: z.string().trim().max(40).optional().default(''),
  transport_mode: z.string().trim().min(2).max(50).default('KRL / MRT / TransJakarta'),
  slots_available: z.coerce.number().int().min(1).max(20).default(3),
  contact_note: z.string().trim().max(120).optional().default(''),
  notes: z.string().trim().min(5, 'Catatan ajakan minimal 5 karakter').max(600)
})

export const companionPostUpdateSchema = z.object({
  status: z.enum(['open', 'full', 'closed']).optional(),
  slots_available: z.coerce.number().int().min(0).max(20).optional(),
  notes: z.string().trim().min(5).max(600).optional(),
  contact_note: z.string().trim().max(120).optional()
})

export const companionReplyCreateSchema = z.object({
  message: z.string().trim().min(2, 'Balasan minimal 2 karakter').max(400)
})

export const adminCreateOrganizerSchema = z.object({
  full_name: z.string().trim().min(2, 'Nama pelanggan / PIC minimal 2 karakter'),
  organization_name: z.string().trim().min(2, 'Nama organisasi minimal 2 karakter'),
  email: z.string().trim().email('Format email tidak valid'),
  phone: z.string().trim().min(6, 'Kontak / No. HP minimal 6 karakter').optional().default(''),
  password: passwordFieldSchema(6, 'Password minimal 6 karakter'),
  plan: z.enum(['pro_monthly', 'free_trial']).default('pro_monthly'),
  duration_days: z.coerce.number().int().min(1).max(3650).default(30)
})

export const adminUpdateSubscriptionSchema = z.object({
  plan: z.enum(['free_trial', 'pro_monthly', 'unpaid']).optional(),
  status: z.enum(['trialing', 'active', 'expired', 'unpaid']),
  duration_days: z.coerce.number().int().min(0).max(3650).optional()
})

export const billingPreviewSchema = z.object({
  plan_code: z.string().optional().default('monthly_50k'),
  bundle_id: z.string().nullable().optional(),
  event_id: z.string().nullable().optional(),
  promo_code: z.string().max(40).optional().default(''),
  use_early_access: z.boolean().optional().default(false),
  is_community: z.boolean().optional().default(false)
})

export const subscribeCheckoutSchema = z.object({
  organization_id: z.string().nullable().optional(),
  force_new: z.boolean().optional().default(false)
})

export const billingCheckoutSchema = billingPreviewSchema.extend({
  organization_id: z.string().optional().default(''),
  payment_method: z
    .enum(['payment_gateway', 'midtrans_snap'])
    .optional()
    .default('payment_gateway'),
  community_org_proof: z.string().max(240).optional().default(''),
  payment_notes: z.string().max(300).optional().default('')
})

export const billingVerifySchema = z.object({
  status: z.enum(['Paid', 'Rejected', 'Expired', 'Refunded']),
  admin_notes: z.string().max(300).optional().default('')
})

export const adminPlanUpdateSchema = z.object({
  name: z.string().min(2).optional(),
  tagline: z.string().optional(),
  description: z.string().optional(),
  price_idr: z.coerce.number().int().min(0).optional(),
  max_active_events: z.coerce.number().int().min(1).optional(),
  max_participants: z.coerce.number().int().min(1).optional(),
  max_team_members: z.coerce.number().int().min(1).optional(),
  max_storage_mb: z.coerce.number().int().min(1).optional(),
  allowed_modules: z.array(z.string()).optional(),
  features: z.array(z.string()).optional(),
  trial_days: z.coerce.number().int().min(0).max(90).optional(),
  early_access_price_idr: z.coerce.number().int().min(0).nullable().optional(),
  community_discount_pct: z.coerce.number().int().min(0).max(90).optional(),
  is_active: z.boolean().optional(),
  allow_downgrade: z.boolean().optional()
})

export const bundleUpsertSchema = z.object({
  code: z.string().trim().min(3),
  name: z.string().trim().min(3),
  plan_code: z.enum(['free', 'starter', 'pro', 'ultimate']).default('pro'),
  event_quota: z.coerce.number().int().min(2).max(100),
  bundle_price_idr: z.coerce.number().int().min(0),
  description: z.string().optional().default(''),
  is_active: z.boolean().optional().default(true)
})

export const promoUpsertSchema = z.object({
  code: z.string().trim().min(3).max(32),
  name: z.string().trim().min(3),
  promo_type: z.enum(['early_access', 'community', 'promo']).default('promo'),
  discount_type: z.enum(['percent', 'fixed']).default('percent'),
  discount_value: z.coerce.number().int().min(1),
  applies_to_plan: z.string().nullable().optional(),
  requires_verification: z.boolean().optional().default(false),
  max_redemptions: z.coerce.number().int().min(1).nullable().optional(),
  is_active: z.boolean().optional().default(true)
})

export const budgetSchema = z.object({
  amount: z.coerce.number().finite('Nominal budget harus valid.').min(0, 'Budget tidak boleh negatif.').max(1_000_000_000_000)
})

export const documentCreateSchema = z.object({
  file_name: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().max(80).optional(),
  description: z.string().trim().max(1000).optional(),
  visibility: z.enum(['internal', 'public']).default('internal')
})

export const surveyResponseSchema = z.object({
  answers: z.record(z.unknown()).default({})
})

export const orgVerificationSchema = z.object({
  documents: z.array(optionalHttpUrlSchema).max(10).optional().default([])
})

export const applyBundleSchema = z.object({
  bundle_credit_id: z.string().trim().min(1, 'Pilih paket bundle credit terlebih dahulu.')
})

export const downgradePlanSchema = z.object({
  plan_code: z.string().trim().min(1).max(64).optional().default('free')
})

export const clientErrorReportSchema = z.object({
  ticket_code: z
    .string()
    .trim()
    .regex(/^CLI-[A-Z0-9]{6}-[A-Z0-9]{6}$/)
    .optional(),
  severity: z.enum(['critical', 'error', 'warning']).optional().default('error'),
  error_code: z.string().trim().max(80).optional().default('FRONTEND_RUNTIME_ERROR'),
  message: z.string().trim().min(1, 'Pesan error wajib diisi.').max(1000),
  path: z.string().trim().min(1).max(500),
  http_method: z.string().trim().max(16).optional(),
  status_code: z.coerce.number().int().min(0).max(999).nullish(),
  stack: z.string().max(4000).nullish(),
  component: z.string().trim().max(200).nullish(),
  metadata: z.record(z.unknown()).optional().default({})
})

export const adminSystemLogUpdateSchema = z.object({
  status: z.enum(['open', 'investigating', 'resolved', 'ignored']),
  admin_notes: z.string().trim().max(2000).nullish()
})

export const adminSystemLogBulkUpdateSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1).max(100),
  status: z.enum(['open', 'investigating', 'resolved', 'ignored']),
  admin_notes: z.string().trim().max(2000).nullish()
})

export const adminPlatformFeeUpdateSchema = z.object({
  ticketing_admin_fee_percent: z.coerce
    .number({ invalid_type_error: 'Persentase biaya admin harus berupa angka.' })
    .finite('Persentase biaya admin harus valid.')
    .min(0, 'Persentase biaya admin minimal 0%.')
    .max(50, 'Persentase biaya admin maksimal 50%.')
})

export const adminUserCreateSchema = z.object({
  full_name: z.string().trim().min(2, 'Nama lengkap minimal 2 karakter.').max(120),
  email: z.string().trim().email('Format email tidak valid.').max(254),
  phone: z.string().trim().max(40).nullish(),
  password: passwordFieldSchema(6, 'Password minimal 6 karakter.'),
  role: z.enum(['customer', 'organizer', 'admin']).default('customer'),
  organization_name: z.string().trim().max(120).nullish(),
  plan: z.string().trim().max(64).optional().default('pro_monthly'),
  duration_days: z.coerce.number().int().min(1).max(3650).optional().default(30)
})

export const adminUserUpdateSchema = z.object({
  full_name: z.string().trim().min(2, 'Nama minimal 2 karakter.').max(120).optional(),
  email: z.string().trim().email('Format email tidak valid.').max(254).optional(),
  phone: z.string().trim().max(40).nullish(),
  password: z.string().max(128).optional().refine((v) => !v || (v.trim().length >= 6 && v.trim().length > 0), {
    message: 'Password baru minimal 6 karakter.'
  }),
  is_suspended: z.boolean().optional(),
  email_verified: z.boolean().optional(),
  plan: z.string().trim().max(64).optional(),
  subscription_status: z.enum(['active', 'trialing', 'expired', 'unpaid']).optional(),
  duration_days: z.coerce.number().int().min(0).max(3650).optional()
})

export const adminOrgCreateSchema = z.object({
  name: z.string().trim().min(2, 'Nama organisasi minimal 2 karakter.').max(120),
  slug: z.string().trim().min(2).max(120).nullish(),
  email: z.string().trim().email('Format email organisasi tidak valid.').max(254),
  phone: z.string().trim().max(40).nullish(),
  website: optionalHttpUrlSchema.nullish(),
  description: z.string().trim().max(2000).nullish(),
  logo_url: optionalHttpUrlSchema.nullish(),
  verification_status: z.enum(['verified', 'pending', 'unverified', 'rejected']).default('verified'),
  owner_organizer_id: z.string().trim().nullish()
})

export const adminOrgUpdateSchema = adminOrgCreateSchema.partial()

export const adminEventCreateSchema = eventCreateSchema.extend({
  status: z.enum(['Draft', 'Preparation', 'Published', 'Ongoing', 'Completed', 'Cancelled']).optional(),
  publication_status: z
    .enum(['Unpublished', 'Pending Review', 'Approved', 'Published', 'Revision Requested', 'Rejected', 'Suspended'])
    .optional(),
  is_featured: z.boolean().optional()
})

export const adminEventUpdateSchema = eventUpdateSchema.extend({
  publication_status: z
    .enum(['Unpublished', 'Pending Review', 'Approved', 'Published', 'Revision Requested', 'Rejected', 'Suspended'])
    .optional(),
  is_featured: z.boolean().optional()
})

export const adminPlanCreateSchema = z.object({
  code: z.string().trim().min(2, 'Kode paket minimal 2 karakter.').max(64),
  name: z.string().trim().min(2, 'Nama paket minimal 2 karakter.').max(120),
  tagline: z.string().trim().max(200).nullish(),
  description: z.string().trim().max(1000).nullish(),
  price_idr: z.coerce.number().finite().min(0, 'Harga tidak boleh negatif.').max(100000000),
  max_active_events: z.coerce.number().int().min(1).optional().default(1),
  max_participants: z.coerce.number().int().min(1).optional().default(100),
  max_team_members: z.coerce.number().int().min(1).optional().default(3),
  max_storage_mb: z.coerce.number().int().min(10).optional().default(100),
  trial_days: z.coerce.number().int().min(0).max(90).optional().default(0),
  community_discount_pct: z.coerce.number().int().min(0).max(90).optional().default(0),
  is_active: z.boolean().optional().default(true)
})

export const adminBillingCreateSchema = z.object({
  organization_id: z.string().trim().min(1, 'Organisasi wajib dipilih.'),
  organizer_id: z.string().trim().nullish(),
  plan_code: z.string().trim().max(64).optional().default('monthly_50k'),
  plan_name: z.string().trim().max(120).optional().default('TERRA Studio Subscribe'),
  final_amount_idr: z.coerce.number().finite().min(0, 'Nominal tidak boleh negatif.').max(100000000),
  status: z.enum(['Pending', 'Waiting Verification', 'Paid', 'Rejected']).default('Paid'),
  admin_notes: z.string().trim().max(1000).nullish()
})

export const adminReportCreateSchema = z.object({
  event_id: z.string().trim().min(1, 'Event wajib dipilih.'),
  reason: z.string().trim().min(2, 'Alasan laporan minimal 2 karakter.').max(200),
  description: z.string().trim().max(2000).nullish(),
  status: z.enum(['open', 'in_review', 'resolved', 'dismissed']).default('open')
})

export const adminReportUpdateSchema = z.object({
  status: z.enum(['open', 'in_review', 'resolved', 'dismissed']).optional(),
  reason: z.string().trim().min(2).max(200).optional(),
  description: z.string().trim().max(2000).nullish()
})

export const adminOrderCreateSchema = z.object({
  event_id: z.string().trim().min(1, 'Event wajib dipilih.'),
  ticket_type_id: z.string().trim().min(1, 'Jenis tiket wajib dipilih.'),
  quantity: z.coerce.number().int().min(1).max(20).default(1),
  attendee: z.object({
    full_name: z.string().trim().min(2, 'Nama peserta minimal 2 karakter.'),
    email: z.string().trim().email('Format email peserta tidak valid.'),
    phone: z.string().trim().min(6, 'Nomor HP peserta minimal 6 karakter.')
  }),
  mark_paid: z.boolean().optional().default(true)
})

export const adminOrderUpdateSchema = z.object({
  action: z.enum(['mark_paid', 'cancel', 'refund', 'update_notes']).default('update_notes'),
  payment_notes: z.string().trim().max(1000).nullish()
})

export const adminSystemLogCreateSchema = z.object({
  severity: z.enum(['critical', 'error', 'warning']).default('error'),
  source: z.enum(['backend', 'frontend']).default('backend'),
  path: z.string().trim().min(1, 'Path / endpoint wajib diisi.').max(500),
  http_method: z.string().trim().max(16).optional().default('MANUAL'),
  status_code: z.coerce.number().int().min(0).max(999).nullish(),
  error_code: z.string().trim().min(2, 'Error code wajib diisi.').max(80),
  message: z.string().trim().min(2, 'Pesan error wajib diisi.').max(1000),
  user_email: z.string().trim().max(254).nullish(),
  user_name: z.string().trim().max(120).nullish(),
  user_role: z.string().trim().max(32).optional().default('customer'),
  admin_notes: z.string().trim().max(2000).nullish()
})

export const eventsListQuerySchema = z.object({
  organization_id: z.string().trim().max(120).optional(),
  status: z.string().trim().max(64).optional()
})

export const marketplaceEventsQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  category: z.string().trim().max(100).optional(),
  format: z.string().trim().max(32).optional(),
  price_type: z.enum(['free', 'paid', '']).optional(),
  location: z.string().trim().max(100).optional(),
  organizer: z.string().trim().max(120).optional(),
  date_from: z.string().trim().max(32).optional(),
  date_to: z.string().trim().max(32).optional(),
  sort: z.enum(['upcoming', 'popular', 'most_registered', 'newest', 'relevance']).optional(),
  page: z.coerce.number().int().min(1).max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional()
})

export const marketplaceSearchQuerySchema = z.object({
  q: z.string().trim().max(100).optional().default('')
})
