import { Router } from "express";
import { createConversionController } from "../controllers/conversionController.ts";
import type { CleanupService } from "../services/cleanupService.ts";
import type { JobManager } from "../services/jobManager.ts";
import { upload } from "../uploads/multerUploads.ts";

export interface ConversionRouterDeps {
    jobManager: JobManager;
    cleanupService: CleanupService;
}

export function createConversionRouter({ jobManager, cleanupService }: ConversionRouterDeps): Router {
    const router = Router();
    const controller = createConversionController({ jobManager, cleanupService });

    router.post("/", upload.single("video"), controller.createConversion);
    router.get("/:jobId", controller.getConversionStatus);
    router.get("/:jobId/events", controller.streamConversionEvents);
    router.get("/:jobId/download", controller.downloadConversionResult);
    router.delete("/:jobId", controller.cancelConversion);

    return router;
}
