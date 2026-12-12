import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import type { NextFunction, Request, Response } from "express";
import { DEFAULT_AUDIO_FORMAT, getAllowedAudioFormatConfig } from "../config/mediaConfig.ts";
import { AppError } from "../../../shared/middleware/errMiddleware.ts";
import type { CleanupService } from "../services/cleanupService.ts";
import type { JobManager } from "../services/jobManager.ts";
import { buildSafeContentDisposition, isValidJobId } from "../utils/pathSecurity.ts";

export interface ConversionControllerDeps {
    jobManager: JobManager;
    cleanupService: CleanupService;
}

export function createConversionController({ jobManager, cleanupService }: ConversionControllerDeps) {
    const createConversion = async (req: Request, res: Response, next: NextFunction) => {
        const uploadedFile = req.file;

        if (!uploadedFile) {
            return next(
                new AppError(
                    "Aucun fichier vidéo reçu (le champ multipart doit s'appeler 'video')",
                    400,
                    "MISSING_VIDEO_FILE"
                )
            );
        }

        try {
            if (uploadedFile.size <= 0) {
                throw new AppError("Le fichier vidéo envoyé est vide", 400, "EMPTY_FILE");
            }

            const rawFormat =
                req.body && typeof req.body === "object" && "format" in req.body
                    ? (req.body as { format?: unknown }).format
                    : undefined;

            const requestedFormat =
                rawFormat === undefined || rawFormat === "" ? DEFAULT_AUDIO_FORMAT : rawFormat;

            const formatConfig = getAllowedAudioFormatConfig(requestedFormat);
            if (!formatConfig) {
                throw new AppError(
                    "Format audio de sortie non autorisé (formats acceptés : mp3)",
                    400,
                    "UNSUPPORTED_AUDIO_FORMAT"
                );
            }

            const state = jobManager.createJob({
                inputPath: uploadedFile.path,
                originalName: uploadedFile.originalname,
                formatConfig
            });

            return res.status(202).json({
                success: true,
                message: "Fichier vidéo reçu, traitement démarré",
                data: {
                    ...state,
                    statusUrl: `/api/conversions/${state.jobId}`,
                    eventsUrl: `/api/conversions/${state.jobId}/events`,
                    downloadUrl: `/api/conversions/${state.jobId}/download`,
                    cancelUrl: `/api/conversions/${state.jobId}`
                }
            });
        } catch (error) {
            await cleanupService.safeDeleteFile(uploadedFile.path);
            return next(error);
        }
    };

    const getConversionStatus = (req: Request, res: Response, next: NextFunction) => {
        try {
            const { jobId } = req.params;
            if (!isValidJobId(jobId)) {
                throw new AppError("Identifiant de tâche invalide", 400, "INVALID_JOB_ID");
            }

            const state = jobManager.getPublicJobState(jobId);
            return res.status(200).json({
                success: true,
                data: state
            });
        } catch (error) {
            return next(error);
        }
    };

    const streamConversionEvents = (req: Request, res: Response, next: NextFunction) => {
        try {
            const { jobId } = req.params;
            if (!isValidJobId(jobId)) {
                throw new AppError("Identifiant de tâche invalide", 400, "INVALID_JOB_ID");
            }

            jobManager.subscribeSse(jobId, req, res);
        } catch (error) {
            return next(error);
        }
    };

    const downloadConversionResult = async (req: Request, res: Response, next: NextFunction) => {
        const { jobId } = req.params;
        if (!isValidJobId(jobId)) {
            return next(new AppError("Identifiant de tâche invalide", 400, "INVALID_JOB_ID"));
        }

        let handle;
        try {
            handle = await jobManager.acquireDownload(jobId);
        } catch (error) {
            return next(error);
        }

        let transferSucceeded = false;
        const readStream = fs.createReadStream(handle.filePath);

        try {
            res.setHeader("Content-Type", handle.mimeType);
            res.setHeader("Content-Length", String(handle.fileSizeBytes));
            res.setHeader("Content-Disposition", buildSafeContentDisposition(handle.downloadFilename));
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Content-Type-Options", "nosniff");

            await pipeline(readStream, res);
            transferSucceeded = res.writableFinished && !res.errored;
        } catch (error) {
            transferSucceeded = false;
            readStream.destroy();
            if (!res.headersSent) {
                return next(error);
            }
            if (!res.destroyed) {
                res.destroy();
            }
        } finally {
            await jobManager.releaseDownload(handle.job, transferSucceeded);
        }
    };

    const cancelConversion = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { jobId } = req.params;
            if (!isValidJobId(jobId)) {
                throw new AppError("Identifiant de tâche invalide", 400, "INVALID_JOB_ID");
            }

            const state = await jobManager.cancelJob(jobId);
            return res.status(200).json({
                success: true,
                message: "Tâche annulée",
                data: state
            });
        } catch (error) {
            return next(error);
        }
    };

    return {
        createConversion,
        getConversionStatus,
        streamConversionEvents,
        downloadConversionResult,
        cancelConversion
    };
}
