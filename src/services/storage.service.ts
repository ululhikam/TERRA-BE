import crypto from 'node:crypto'
import path from 'node:path'
import multer from 'multer'
import { env } from '../config/env.js'
import { isSupabaseEnabled, supabaseAdmin } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import { AppError } from '../utils/response.js'

const ensuredBuckets = new Set<string>()

const IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif'
])

const DOC_MIME_TYPES = new Set([
  ...IMAGE_MIME_TYPES,
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'
])

export const uploadSingleFile = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 4 * 1024 * 1024 // 4MB max (safe within Vercel Serverless request limits)
  }
})

export function getStorageConfigStatus() {
  return {
    configured: Boolean(isSupabaseEnabled && supabaseAdmin),
    media_bucket: env.supabaseMediaBucket,
    documents_bucket: env.supabaseDocsBucket
  }
}

export async function ensureStorageBucket(bucketName: string, isPublic = true): Promise<boolean> {
  if (!isSupabaseEnabled || !supabaseAdmin) return false
  if (ensuredBuckets.has(bucketName)) return true

  const { data: buckets, error: listErr } = await supabaseAdmin.storage.listBuckets()
  if (listErr) {
    throw new AppError(`Gagal memeriksa Supabase Storage bucket: ${listErr.message}`, 500, 'STORAGE_ERROR')
  }

  const existing = (buckets || []).find((b) => b.name === bucketName)
  if (!existing) {
    const { error: createErr } = await supabaseAdmin.storage.createBucket(bucketName, {
      public: isPublic,
      fileSizeLimit: 10 * 1024 * 1024
    })
    if (createErr && !createErr.message?.toLowerCase().includes('already')) {
      throw new AppError(`Gagal membuat bucket ${bucketName}: ${createErr.message}`, 500, 'STORAGE_ERROR')
    }
  } else if (Boolean(existing.public) !== Boolean(isPublic)) {
    logger.warn('Storage bucket visibility mismatch', {
      bucketName,
      expectedPublic: isPublic,
      actualPublic: Boolean(existing.public)
    })
  }

  ensuredBuckets.add(bucketName)
  return true
}

const MIME_EXT_MAP: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx'
}

function assertBufferMatchesMime(buffer: Buffer, mimeType: string) {
  const mime = String(mimeType || '').toLowerCase()
  const hex4 = buffer.subarray(0, 4).toString('hex')
  if (mime === 'image/png' && !hex4.startsWith('89504e47')) {
    throw new AppError('Konten file tidak cocok dengan format PNG.', 415, 'INVALID_FILE_SIGNATURE')
  }
  if ((mime === 'image/jpeg' || mime === 'image/jpg') && !hex4.startsWith('ffd8ff')) {
    throw new AppError('Konten file tidak cocok dengan format JPEG.', 415, 'INVALID_FILE_SIGNATURE')
  }
  if (mime === 'image/gif' && !['47494638'].includes(hex4)) {
    throw new AppError('Konten file tidak cocok dengan format GIF.', 415, 'INVALID_FILE_SIGNATURE')
  }
  if (mime === 'image/webp') {
    const riff = buffer.subarray(0, 4).toString('ascii')
    const webp = buffer.subarray(8, 12).toString('ascii')
    if (riff !== 'RIFF' || webp !== 'WEBP') {
      throw new AppError('Konten file tidak cocok dengan format WEBP.', 415, 'INVALID_FILE_SIGNATURE')
    }
  }
  if (mime === 'application/pdf' && buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new AppError('Konten file tidak cocok dengan format PDF.', 415, 'INVALID_FILE_SIGNATURE')
  }
  if (
    (mime.includes('officedocument') || mime.includes('openxmlformats')) &&
    !hex4.startsWith('504b0304')
  ) {
    throw new AppError('Konten dokumen Office tidak valid.', 415, 'INVALID_FILE_SIGNATURE')
  }
  if (
    ['application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint'].includes(mime) &&
    buffer.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1'
  ) {
    throw new AppError('Konten dokumen Office legacy tidak valid.', 415, 'INVALID_FILE_SIGNATURE')
  }
}

function sanitizeFileName(originalName = 'file', mimeType = ''): string {
  const verifiedExt = MIME_EXT_MAP[String(mimeType || '').toLowerCase()]
  const rawExt = path.extname(originalName).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.bin'
  const ext = verifiedExt || rawExt
  const base =
    path
      .basename(originalName, path.extname(originalName))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'asset'
  const rand = crypto.randomBytes(4).toString('hex')
  return `${Date.now()}-${rand}-${base}${ext}`
}

function sanitizeFolder(folder = 'general'): string {
  return (
    String(folder)
      .toLowerCase()
      .replace(/[^a-z0-9/_-]+/g, '')
      .replace(/^\/+|\/+$/g, '') || 'general'
  )
}

export async function uploadBufferToStorage({
  buffer,
  originalName,
  mimeType,
  folder = 'general',
  bucketType = 'media',
  ownerId = 'shared'
}: {
  buffer: Buffer
  originalName: string
  mimeType: string
  folder?: string
  bucketType?: 'media' | 'documents' | string
  ownerId?: string
}) {
  if (!buffer || !buffer.length) {
    throw new AppError('File tidak ditemukan atau kosong.', 400, 'FILE_REQUIRED')
  }

  const isDocs = bucketType === 'documents'
  const normalizedMime = String(mimeType || '').toLowerCase()
  const allowedMimes = isDocs ? DOC_MIME_TYPES : IMAGE_MIME_TYPES
  if (!allowedMimes.has(normalizedMime)) {
    throw new AppError(
      isDocs
        ? 'Format dokumen tidak didukung. Gunakan PDF, Office (DOCX/XLSX/PPTX), CSV, TXT, atau gambar.'
        : 'Format gambar tidak didukung. Gunakan JPG, PNG, WEBP, atau GIF.',
      415,
      'UNSUPPORTED_MEDIA_TYPE'
    )
  }

  assertBufferMatchesMime(buffer, normalizedMime)

  const bucketName = isDocs ? env.supabaseDocsBucket : env.supabaseMediaBucket
  const cleanFolder = sanitizeFolder(folder)
  const cleanOwner = sanitizeFolder(ownerId)
  const fileName = sanitizeFileName(originalName, normalizedMime)
  const objectPath = `${cleanFolder}/${cleanOwner}/${fileName}`

  if (!isSupabaseEnabled || !supabaseAdmin) {
    return {
      bucket: bucketName,
      path: objectPath,
      public_url: isDocs ? null : `https://storage.supabase.co/object/public/${bucketName}/${objectPath}`,
      signed_url: isDocs ? `https://storage.supabase.co/signed/${objectPath}?token=mock` : null,
      file_name: originalName,
      mime_type: mimeType,
      size: buffer.length,
      storage: 'mock-fallback'
    }
  }

  await ensureStorageBucket(bucketName, !isDocs)

  const { error: uploadErr } = await supabaseAdmin.storage
    .from(bucketName)
    .upload(objectPath, buffer, {
      contentType: mimeType,
      cacheControl: '3600',
      upsert: false
    })

  if (uploadErr) {
    throw new AppError(`Gagal mengunggah file ke Supabase Storage: ${uploadErr.message}`, 500, 'STORAGE_UPLOAD_FAILED')
  }

  let publicUrl: string | null = null
  let signedUrl: string | null = null
  if (!isDocs) {
    const { data: pubData } = supabaseAdmin.storage.from(bucketName).getPublicUrl(objectPath)
    publicUrl = pubData?.publicUrl || null
  } else {
    const { data: signData } = await supabaseAdmin.storage
      .from(bucketName)
      .createSignedUrl(objectPath, 300, { download: originalName })
    signedUrl = signData?.signedUrl || null
  }

  return {
    bucket: bucketName,
    path: objectPath,
    public_url: publicUrl,
    signed_url: signedUrl,
    file_name: originalName,
    mime_type: mimeType,
    size: buffer.length,
    storage: 'supabase'
  }
}

export async function createSignedDocumentUrl(
  filePath: string,
  {
    bucket = env.supabaseDocsBucket,
    expiresIn = 300,
    downloadName
  }: { bucket?: string; expiresIn?: number; downloadName?: string } = {}
): Promise<string> {
  if (!isSupabaseEnabled || !supabaseAdmin) {
    return `https://storage.supabase.co/signed/${filePath}?token=mock`
  }

  await ensureStorageBucket(bucket, false)
  const { data, error } = await supabaseAdmin.storage
    .from(bucket)
    .createSignedUrl(filePath, expiresIn, downloadName ? { download: downloadName } : undefined)

  if (error || !data?.signedUrl) {
    throw new AppError(
      error?.message || 'File belum tersedia di Supabase Storage bucket.',
      404,
      'STORAGE_OBJECT_NOT_FOUND'
    )
  }
  return data.signedUrl
}

export async function deleteStorageObject(filePath: string, bucket = env.supabaseMediaBucket): Promise<void> {
  if (!filePath || !isSupabaseEnabled || !supabaseAdmin) return
  await supabaseAdmin.storage.from(bucket).remove([filePath]).catch((err) => {
    logger.warn('Failed removing storage object', { bucket, filePath, error: err?.message })
  })
}
