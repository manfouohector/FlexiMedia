import express, { type Express } from "express";
import { loadMediaConfig } from "./modules/media/config/mediaConfig.ts";
import { createConversionRouter } from "./modules/media/routes/conversionRoutes.ts";
import { CleanupService } from "./modules/media/services/cleanupService.ts";
import { JobManager } from "./modules/media/services/jobManager.ts";
import type { MediaConverterConfig } from "./modules/media/types/media.ts";
import { upload } from "./modules/media/uploads/multerUploads.ts";
import errMiddleware from "./shared/middleware/errMiddleware.ts";

export interface AppContext {
    app: Express;
    config: MediaConverterConfig;
    cleanupService: CleanupService;
    jobManager: JobManager;
}

export function createApp(configOverrides: Partial<MediaConverterConfig> = {}): AppContext {
    const config = loadMediaConfig(configOverrides);
    const cleanupService = new CleanupService([config.uploadDir, config.outputDir]);
    const jobManager = new JobManager(config, cleanupService);

    const app = express();
    app.disable("x-powered-by");

    app.use((req, res, next) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        next();
    });

    app.get("/api/health", (req, res) => {
        res.status(200).json({
            success: true,
            status: "ok",
            ...jobManager.getStats()
        });
    });

    app.use("/api/conversions", createConversionRouter({ jobManager, cleanupService }));

    // Route historique conservée pour compatibilité avec les tests initiaux Multer.
    app.post("/test", upload.single("video"), (req, res) => {
        console.log(req.file);
        res.send("video bien reçu");
    });

    app.use(errMiddleware);

    return {
        app,
        config,
        cleanupService,
        jobManager
    };
}
