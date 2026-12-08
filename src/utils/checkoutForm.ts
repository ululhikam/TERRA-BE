import { AppError } from './response.js'

export interface CheckoutCustomField {
  id: string
  key: string
  label: string
  type: 'text' | 'select' | 'number' | 'checkbox'
  required: boolean
  placeholder?: string
  options?: string[]
}

export interface CheckoutFormConfig {
  institution_mode: 'required' | 'optional' | 'hidden'
  institution_label: string
  member_id_mode: 'required' | 'optional' | 'hidden'
  member_id_label: string
  custom_fields: CheckoutCustomField[]
}

export const DEFAULT_CHECKOUT_FORM_CONFIG: CheckoutFormConfig = {
  institution_mode: 'optional',
  institution_label: 'Instansi / Fakultas',
  member_id_mode: 'optional',
  member_id_label: 'NIM / ID Anggota',
  custom_fields: []
}

function normalizeFieldMode(value: unknown, fallback: 'required' | 'optional' | 'hidden' = 'optional') {
  if (value === 'required' || value === 'optional' || value === 'hidden') return value
  return fallback
}

export function normalizeCheckoutFormConfig(raw: any): CheckoutFormConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_CHECKOUT_FORM_CONFIG, custom_fields: [] }
  }
  const rawFields = Array.isArray(raw.custom_fields) ? raw.custom_fields : []
  const seenKeys = new Set<string>()
  const custom_fields: CheckoutCustomField[] = []
  for (let i = 0; i < rawFields.length && custom_fields.length < 15; i++) {
    const f = rawFields[i]
    if (!f || typeof f !== 'object') continue
    const label = String(f.label || '').trim().slice(0, 120)
    const rawKey = String(f.key || f.id || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64)
    if (!label || !rawKey || seenKeys.has(rawKey)) continue
    seenKeys.add(rawKey)
    const type = ['text', 'select', 'number', 'checkbox'].includes(f.type) ? f.type : 'text'
    const options = Array.isArray(f.options)
      ? f.options
          .map((opt: any) => String(opt || '').trim())
          .filter(Boolean)
          .slice(0, 30)
      : []
    custom_fields.push({
      id: String(f.id || rawKey).slice(0, 64),
      key: rawKey,
      label,
      type,
      required: Boolean(f.required),
      placeholder: String(f.placeholder || '').trim().slice(0, 160),
      options
    })
  }
  return {
    institution_mode: normalizeFieldMode(raw.institution_mode, 'optional'),
    institution_label: String(raw.institution_label || DEFAULT_CHECKOUT_FORM_CONFIG.institution_label).trim().slice(0, 120) || DEFAULT_CHECKOUT_FORM_CONFIG.institution_label,
    member_id_mode: normalizeFieldMode(raw.member_id_mode, 'optional'),
    member_id_label: String(raw.member_id_label || DEFAULT_CHECKOUT_FORM_CONFIG.member_id_label).trim().slice(0, 120) || DEFAULT_CHECKOUT_FORM_CONFIG.member_id_label,
    custom_fields
  }
}

export function normalizePhoneForUniqueness(phone: unknown): string {
  const digits = String(phone || '').replace(/\D+/g, '')
  if (!digits) return ''
  if (digits.startsWith('62')) return `0${digits.slice(2)}`
  return digits
}

export function validateOrderAttendees(
  rawConfig: any,
  quantity: number,
  primaryAttendee: any,
  attendees: any[] | null
) {
  const config = normalizeCheckoutFormConfig(rawConfig)
  const list = Array.isArray(attendees) && attendees.length > 0 ? attendees : primaryAttendee ? [primaryAttendee] : []

  if (Array.isArray(attendees) && attendees.length !== quantity) {
    throw new AppError(
      `Data peserta wajib diisi untuk seluruh ${quantity} tiket.`,
      400,
      'INVALID_ATTENDEE_COUNT'
    )
  }

  const seenEmails = new Map<string, number>()
  const seenPhones = new Map<string, number>()
  const seenMemberIds = new Map<string, number>()

  for (let i = 0; i < list.length; i++) {
    const item = list[i] || {}
    const ticketNum = i + 1
    const regData = item.registration_data && typeof item.registration_data === 'object' ? item.registration_data : {}

    const emailKey = String(item.email || '').trim().toLowerCase()
    const phoneKey = normalizePhoneForUniqueness(item.phone)
    const institutionVal = String(regData.institution ?? item.institution ?? '').trim()
    const memberIdVal = String(regData.member_id ?? item.member_id ?? '').trim()
    const memberIdKey = memberIdVal.toLowerCase()

    // 1. Cross-ticket uniqueness check within the same order
    if (list.length > 1) {
      if (emailKey) {
        if (seenEmails.has(emailKey)) {
          throw new AppError(
            `Tiket #${ticketNum}: Email tidak boleh sama dengan Tiket #${seenEmails.get(emailKey)}.`,
            400,
            'DUPLICATE_ATTENDEE_IDENTITY'
          )
        }
        seenEmails.set(emailKey, ticketNum)
      }
      if (phoneKey) {
        if (seenPhones.has(phoneKey)) {
          throw new AppError(
            `Tiket #${ticketNum}: Nomor WhatsApp/Telepon tidak boleh sama dengan Tiket #${seenPhones.get(phoneKey)}.`,
            400,
            'DUPLICATE_ATTENDEE_IDENTITY'
          )
        }
        seenPhones.set(phoneKey, ticketNum)
      }
      if (memberIdKey) {
        if (seenMemberIds.has(memberIdKey)) {
          throw new AppError(
            `Tiket #${ticketNum}: ${config.member_id_label} tidak boleh sama dengan Tiket #${seenMemberIds.get(memberIdKey)}.`,
            400,
            'DUPLICATE_ATTENDEE_IDENTITY'
          )
        }
        seenMemberIds.set(memberIdKey, ticketNum)
      }
    }

    // 2. Event checkout form config enforcement
    if (config.institution_mode === 'required' && !institutionVal) {
      throw new AppError(
        `Tiket #${ticketNum}: ${config.institution_label} wajib diisi.`,
        400,
        'CHECKOUT_FIELD_REQUIRED'
      )
    }
    if (config.member_id_mode === 'required' && !memberIdVal) {
      throw new AppError(
        `Tiket #${ticketNum}: ${config.member_id_label} wajib diisi.`,
        400,
        'CHECKOUT_FIELD_REQUIRED'
      )
    }

    for (const field of config.custom_fields) {
      const val = regData[field.key]
      if (field.type === 'checkbox') {
        if (field.required && val !== true) {
          throw new AppError(
            `Tiket #${ticketNum}: ${field.label} wajib dicentang.`,
            400,
            'CHECKOUT_FIELD_REQUIRED'
          )
        }
        continue
      }

      const strVal = val === undefined || val === null ? '' : String(val).trim()
      if (field.required && !strVal) {
        throw new AppError(
          `Tiket #${ticketNum}: ${field.label} wajib diisi.`,
          400,
          'CHECKOUT_FIELD_REQUIRED'
        )
      }
      if (strVal) {
        if (field.type === 'number' && !Number.isFinite(Number(strVal))) {
          throw new AppError(
            `Tiket #${ticketNum}: ${field.label} harus berupa angka yang valid.`,
            400,
            'INVALID_CHECKOUT_FIELD'
          )
        }
        if (field.type === 'select' && field.options && field.options.length > 0 && !field.options.includes(strVal)) {
          throw new AppError(
            `Tiket #${ticketNum}: Pilihan untuk ${field.label} tidak valid.`,
            400,
            'INVALID_CHECKOUT_FIELD'
          )
        }
      }
    }
  }
}
