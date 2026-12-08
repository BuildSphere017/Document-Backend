import multer from "multer"
import { env } from "../config/env.js"
import { ApiError } from "../utils/ApiError.js"
import { ALLOWED_MIME_TYPES, LEGACY_PPT_MIME } from "../utils/fileType.js"

/** In-memory storage — files are streamed to Supabase, never written to local disk. */
const storage = multer.memoryStorage()

const fileFilter: multer.Options["fileFilter"] = (_req, file, cb) => {
  if (
    file.mimetype === LEGACY_PPT_MIME ||
    /\.ppt$/i.test(file.originalname)
  ) {
    return cb(
      ApiError.badRequest(
        `"${file.originalname}" is an old PowerPoint (.ppt) file. Please save it as .pptx or PDF and upload again.`,
      ),
    )
  }
  if (ALLOWED_MIME_TYPES.includes(file.mimetype)) return cb(null, true)
  cb(ApiError.badRequest(`Unsupported file type: ${file.mimetype}`))
}

/** Single-file upload. */
export const upload = multer({
  storage,
  limits: { fileSize: env.maxFileSizeMb * 1024 * 1024, files: 1 },
  fileFilter,
})

/**
 * Bulk upload. Files are held in memory, so the worst case per request is
 * BULK_UPLOAD_MAX_FILES × MAX_FILE_SIZE_MB (default 10 × 25 MB).
 */
export const bulkUpload = multer({
  storage,
  limits: {
    fileSize: env.maxFileSizeMb * 1024 * 1024,
    files: env.bulkUploadMaxFiles,
  },
  fileFilter,
})
