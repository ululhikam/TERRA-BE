import { Router } from 'express'
import { requireAuth } from '../middleware/auth.middleware.js'
import {
  deleteStorageObject,
  getStorageConfigStatus,
  uploadBufferToStorage,
  uploadSingleFile
} from '../services/storage.service.js'
import { env } from '../config/env.js'
import { sendSuccess, AppError, asyncHandler } from '../utils/response.js'

const router = Router()

router.get('/media/status', (_req, res) => {
  const status = getStorageConfigStatus()
  if (env.nodeEnv === 'production') {
    return sendSuccess(res, { configured: status.configured })
  }
  return sendSuccess(res, status)
})

router.post(
  '/media/upload',
  requireAuth,
  uploadSingleFile.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new AppError('Pilih file terlebih dahulu (field: file).', 400, 'FILE_REQUIRED')
    }

    const requestedBucketType =
      (req.body?.bucket_type || req.query?.bucket_type) === 'documents' ? 'documents' : 'media'
    if (requestedBucketType === 'documents' && req.user?.role === 'customer') {
      throw new AppError('Customer tidak diizinkan mengunggah ke bucket dokumen internal.', 403, 'FORBIDDEN_BUCKET')
    }

    const rawFolder = String(req.body?.folder || req.query?.folder || 'general').trim()
    if (rawFolder.includes('..') || rawFolder.includes('\\') || rawFolder.startsWith('/')) {
      throw new AppError('Path folder tidak valid.', 400, 'INVALID_FOLDER')
    }
    const ALLOWED_MEDIA_FOLDER_PREFIXES = new Set([
      'events',
      'organizations',
      'profiles',
      'general',
      'posters',
      'banners',
      'gallery',
      'speakers',
      'avatars',
      'organizers'
    ])
    const topPrefix = rawFolder.split('/').filter(Boolean)[0]?.toLowerCase() || 'general'
    if (req.user?.role !== 'admin' && !ALLOWED_MEDIA_FOLDER_PREFIXES.has(topPrefix)) {
      throw new AppError('Prefix folder media tidak diizinkan.', 400, 'INVALID_FOLDER')
    }
    const allowedFolder =
      req.user?.role === 'customer' ? `profiles/${req.user.id}` : rawFolder || 'general'

    const uploaded = await uploadBufferToStorage({
      buffer: req.file.buffer,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      folder: allowedFolder,
      bucketType: requestedBucketType,
      ownerId: req.user?.id || 'shared'
    })

    return sendSuccess(res, uploaded, 'File berhasil diunggah ke Supabase Storage.', 201)
  })
)

router.delete(
  '/media',
  requireAuth,
  asyncHandler(async (req, res) => {
    const filePath = String(req.body?.path || req.query?.path || '').trim()
    const bucket = String(req.body?.bucket || req.query?.bucket || env.supabaseMediaBucket).trim()
    if (!filePath) {
      throw new AppError('Parameter path wajib diisi.', 400, 'PATH_REQUIRED')
    }
    if (filePath.includes('..') || filePath.includes('\\') || filePath.startsWith('/')) {
      throw new AppError('Path file tidak valid.', 400, 'INVALID_PATH')
    }
    const allowedBuckets = [env.supabaseMediaBucket, env.supabaseDocsBucket]
    if (!allowedBuckets.includes(bucket)) {
      throw new AppError('Bucket storage tidak diizinkan.', 403, 'FORBIDDEN_BUCKET')
    }
    if (req.user?.role !== 'admin') {
      if (bucket === env.supabaseDocsBucket) {
        throw new AppError('Gunakan endpoint /documents/:id untuk menghapus dokumen event.', 403, 'FORBIDDEN_BUCKET')
      }
      const segments = filePath.split('/').filter(Boolean).map((s) => s.toLowerCase())
      const userIdLower = String(req.user?.id || '').toLowerCase()
      const ownerSegment = segments.length >= 3 ? segments[segments.length - 2] : ''
      const isOwnerSegment = Boolean(userIdLower) && ownerSegment === userIdLower
      if (!isOwnerSegment) {
        throw new AppError('Akses ditolak: Anda hanya dapat menghapus file milik Anda sendiri.', 403, 'FORBIDDEN_MEDIA_DELETE')
      }
    }
    await deleteStorageObject(filePath, bucket)
    return sendSuccess(res, { path: filePath, bucket }, 'File dihapus dari Supabase Storage.')
  })
)

export default router
