
import { Router } from "express"
import { documentController } from "../controllers/document.controller.js"
import { zipController } from "../controllers/zip.controller.js"
import {
  authenticate,
  authorize,
  authorizeDocumentUpload,
} from "../middleware/auth.middleware.js"
import { validate } from "../middleware/validate.middleware.js"
import { upload, bulkUpload } from "../middleware/upload.middleware.js"
import { env } from "../config/env.js"
import {
  uploadDocumentSchema,
  listDocumentsSchema,
  createShareSchema,
  bulkUploadSchema,
  setTagsSchema,
  downloadZipSchema,
} from "../validation/document.validation.js"
import { asyncHandler } from "../utils/asyncHandler.js"
import { zipLimiter } from "../middleware/rateLimit.middleware.js"

const router = Router()

// ZIP download link from POST /download-zip/prepare. Registered BEFORE
// authenticate: the single-use 2-minute token is the authorisation, so the
// browser can fetch it straight from the API origin without the session
// cookie (which belongs to the web app's domain in production).
router.get(
  "/download-zip/:token",
  asyncHandler(zipController.downloadTicket),
)

router.use(authenticate)

// Anyone authenticated: view permitted documents and download
router.get(
  "/",
  validate(listDocumentsSchema, "query"),
  asyncHandler(documentController.list),
)

// Anyone authenticated: download several documents as one ZIP.
// Visibility rules are applied per document in the service.
// The web app uses prepare + the link above; this streams directly.
router.post(
  "/download-zip/prepare",
  zipLimiter,
  validate(downloadZipSchema),
  asyncHandler(zipController.prepare),
)

router.post(
  "/download-zip",
  zipLimiter,
  validate(downloadZipSchema),
  asyncHandler(zipController.download),
)

// Download a document
router.get(
  "/:id/download",
  asyncHandler(documentController.download),
)

router.post(
  "/:id/share",
  validate(createShareSchema),
  asyncHandler(documentController.share),
)

// Active share links of a document (ADMIN: all; others: their own)
router.get(
  "/:id/shares",
  asyncHandler(documentController.listShares),
)

// Revoke a share link — its creator or an ADMIN
router.post(
  "/:id/shares/:shareId/revoke",
  asyncHandler(documentController.revokeShare),
)

// Version history — any user with view access to the document
router.get(
  "/:id/versions",
  asyncHandler(documentController.listVersions),
)

router.get(
  "/:id/versions/:version/download",
  asyncHandler(documentController.downloadVersion),
)

// Restore an older version as the current file — ADMIN only
router.post(
  "/:id/versions/:version/revert",
  authorize("ADMIN"),
  asyncHandler(documentController.revertVersion),
)

// ADMIN only: upload
router.post(
  "/",
  authorizeDocumentUpload,
  upload.single("file"),
  validate(uploadDocumentSchema),
  asyncHandler(documentController.upload),
)

// ADMIN only: bulk upload
router.post(
  "/bulk",
  authorizeDocumentUpload,
  bulkUpload.array("files", env.bulkUploadMaxFiles),
  validate(bulkUploadSchema),
  asyncHandler(documentController.bulkUpload),
)

// ADMIN only
router.post(
  "/:id/reprocess",
  authorize("ADMIN"),
  asyncHandler(documentController.reprocess),
)

router.delete(
  "/:id",
  authorize("ADMIN"),
  asyncHandler(documentController.remove),
)

// Favorites
router.get(
  "/favorites/list",
  asyncHandler(documentController.listFavorites),
)

router.post(
  "/:id/favorite",
  asyncHandler(documentController.toggleFavorite),
)

// Tags
router.get(
  "/tags/list",
  asyncHandler(documentController.listTags),
)

// ADMIN only (matches the UI); body is validated.
router.put(
  "/:id/tags",
  authorize("ADMIN"),
  validate(setTagsSchema),
  asyncHandler(documentController.setTags),
)

// Pin (ADMIN only)
router.post(
  "/:id/pin",
  authorize("ADMIN"),
  asyncHandler(documentController.togglePin),
)

// Recent searches
router.get(
  "/searches/recent",
  asyncHandler(documentController.recentSearches),
)

router.delete(
  "/searches/clear",
  asyncHandler(documentController.clearSearches),
)

// Export: ADMIN + MANAGER
router.get(
  "/export/activity",
  authorize("ADMIN", "MANAGER"),
  asyncHandler(documentController.exportActivity),
)

router.get(
  "/export/documents",
  authorize("ADMIN", "MANAGER"),
  asyncHandler(documentController.exportDocuments),
)

// Export complete document inventory: ADMIN only
router.get(
  "/export/inventory",
  authorize("ADMIN"),
  asyncHandler(documentController.exportDocumentInventory),
)

export default router
