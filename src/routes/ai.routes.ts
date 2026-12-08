import { Router } from "express"
import { aiController } from "../controllers/ai.controller.js"
import { authenticate } from "../middleware/auth.middleware.js"
import { validate } from "../middleware/validate.middleware.js"
import { aiSearchSchema, aiChatSchema, aiFeedbackSchema } from "../validation/ai.validation.js"
import { asyncHandler } from "../utils/asyncHandler.js"
import { aiLimiter } from "../middleware/rateLimit.middleware.js"

const router = Router()
router.use(authenticate)

// Feedback is cheap (no AI call), so it doesn't count against the AI limit.
router.post("/feedback", validate(aiFeedbackSchema), asyncHandler(aiController.feedback))

router.use(aiLimiter)

router.post("/search", validate(aiSearchSchema), asyncHandler(aiController.search))
router.post("/chat", validate(aiChatSchema), asyncHandler(aiController.chat))
router.post("/chat/stream", validate(aiChatSchema), asyncHandler(aiController.chatStream))

export default router
