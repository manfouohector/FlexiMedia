import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import { getAllowedAudioFormatConfig } from "../config/mediaConfig.ts";
import { AppError } from "../../../shared/middleware/errMiddleware.ts";
import type {
    AudioFormatConfig,
    ConversionEvent,
    ConversionJob,
    ConversionJobPublicState,
    JobEventType,
    MediaConverterConfig
} from "../types/media.ts";
import { isRealPathInsideDir, sanitizeDownloadBaseName } from "../utils/pathSecurity.ts";
import { terminateChildProcess } from "../utils/spawnHelper.ts";
import type { CleanupService } from "./cleanupService.ts";
import { convertVideoToAudio } from "./ffmpegService.ts";
import { probeMediaFile } from "./ffprobeService.ts";

export interface CreateJobInput {
    inputPath: string;
    originalName: string;
    formatConfig: AudioFormatConfig;
}

export interface DownloadHandle {
    job: ConversionJob;
    filePath: string;
    fileSizeBytes: number;
    mimeType: string;
    downloadFilename: string;
}

export class JobManager {
    private readonly config: MediaConverterConfig;
    private readonly cleanupService: CleanupService;
    private readonly jobs = new Map<string, ConversionJob>();
    private readonly pendingQueue: string[] = [];
    private readonly runningPromises = new Map<string, Promise<void>>();
    private activeProcessingCount = 0;
    private isShuttingDown = false;

    constructor(config: MediaConverterConfig, cleanupService: CleanupService) {
        this.config = config;
        this.cleanupService = cleanupService;
    }

    getStats(): { totalJobs: number; activeJobs: number; queuedJobs: number } {
        return {
            totalJobs: this.jobs.size,
            activeJobs: this.activeProcessingCount,
            queuedJobs: this.pendingQueue.length
        };
    }

    getActiveFilePaths(): Set<string> {
        const paths = new Set<string>();
        for (const job of this.jobs.values()) {
            if (!job.inputDeleted && job.inputPath) {
                paths.add(path.resolve(job.inputPath));
            }
            if (!job.outputDeleted && job.outputPath) {
                paths.add(path.resolve(job.outputPath));
            }
        }
        return paths;
    }

    createJob(input: CreateJobInput): ConversionJobPublicState {
        if (this.isShuttingDown) {
            throw new AppError("Le serveur est en cours d'arrêt", 503, "SERVER_SHUTTING_DOWN");
        }

        const totalInFlight = this.activeProcessingCount + this.pendingQueue.length;
        const maxInFlight = this.config.maxConcurrentJobs + this.config.maxQueuedJobs;
        if (totalInFlight >= maxInFlight) {
            throw new AppError(
                "Le serveur traite actuellement trop de conversions, veuillez réessayer plus tard",
                503,
                "CONCURRENCY_LIMIT_REACHED"
            );
        }

        const jobId = randomUUID();
        const safeBaseName = sanitizeDownloadBaseName(input.originalName);
        const downloadFilename = `${safeBaseName}${input.formatConfig.extension}`;
        const outputPath = path.resolve(
            this.config.outputDir,
            `${jobId}${input.formatConfig.extension}`
        );

        const now = Date.now();
        const job: ConversionJob = {
            jobId,
            status: "uploaded",
            stage: "upload",
            progress: null,
            format: input.formatConfig.format,
            inputPath: path.resolve(input.inputPath),
            outputPath,
            downloadFilename,
            inputDeleted: false,
            outputDeleted: false,
            outputCreated: false,
            activeDownloads: 0,
            downloaded: false,
            mediaInfo: null,
            error: null,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
            expiresAt: null,
            abortController: new AbortController(),
            activeProcess: null,
            eventHistory: [],
            sseClients: new Set<Response>(),
            outputTtlTimer: null,
            jobStateTtlTimer: null
        };

        this.jobs.set(jobId, job);

        this.emitEvent(job, {
            type: "received",
            stage: "upload",
            status: "uploaded",
            progress: null,
            message: "Fichier vidéo reçu par le serveur",
            details: {
                format: job.format
            }
        });

        this.pendingQueue.push(jobId);
        this.drainQueue();

        return this.toPublicState(job);
    }

    getPublicJobState(jobId: string): ConversionJobPublicState {
        const job = this.jobs.get(jobId);
        if (!job) {
            throw new AppError("Tâche de conversion introuvable ou expirée", 404, "JOB_NOT_FOUND");
        }
        return this.toPublicState(job);
    }

    async cancelJob(jobId: string): Promise<ConversionJobPublicState> {
        const job = this.jobs.get(jobId);
        if (!job) {
            throw new AppError("Tâche de conversion introuvable ou expirée", 404, "JOB_NOT_FOUND");
        }

        if (job.status === "completed") {
            throw new AppError("Impossible d'annuler une conversion déjà terminée", 409, "JOB_ALREADY_COMPLETED");
        }

        if (job.status === "failed" || job.status === "cancelled") {
            return this.toPublicState(job);
        }

        const queueIndex = this.pendingQueue.indexOf(jobId);
        job.abortController.abort();

        if (queueIndex !== -1) {
            this.pendingQueue.splice(queueIndex, 1);
            await this.cleanupService.cleanupJobFiles(job, { deleteInput: true, deleteOutput: true });
            this.markCancelled(job);
            return this.toPublicState(job);
        }

        if (job.activeProcess) {
            terminateChildProcess(job.activeProcess);
        }

        const runningPromise = this.runningPromises.get(jobId);
        if (runningPromise) {
            await Promise.race([
                runningPromise,
                new Promise<void>((resolve) => setTimeout(resolve, 4000))
            ]);
        } else {
            await this.cleanupService.cleanupJobFiles(job, { deleteInput: true, deleteOutput: true });
            this.markCancelled(job);
        }

        return this.toPublicState(job);
    }

    subscribeSse(jobId: string, req: Request, res: Response): void {
        const job = this.jobs.get(jobId);
        if (!job) {
            throw new AppError("Tâche de conversion introuvable ou expirée", 404, "JOB_NOT_FOUND");
        }

        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        for (let i = 0; i < job.eventHistory.length; i++) {
            this.writeSseEvent(res, i + 1, job.eventHistory[i]);
        }

        if (this.isTerminalStatus(job.status)) {
            res.end();
            return;
        }

        job.sseClients.add(res);

        const heartbeatTimer = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) {
                res.write(": heartbeat\n\n");
            }
        }, this.config.sseHeartbeatMs);
        heartbeatTimer.unref();

        let cleaned = false;
        const detachClient = () => {
            if (cleaned) {
                return;
            }
            cleaned = true;
            clearInterval(heartbeatTimer);
            job.sseClients.delete(res);
        };

        req.on("close", detachClient);
        res.on("close", detachClient);
        res.on("error", detachClient);
    }

    async acquireDownload(jobId: string): Promise<DownloadHandle> {
        const job = this.jobs.get(jobId);
        if (!job) {
            throw new AppError("Tâche de conversion introuvable ou expirée", 404, "JOB_NOT_FOUND");
        }

        if (job.status === "failed" || job.status === "cancelled") {
            throw new AppError(
                "Aucun fichier disponible : la conversion a échoué ou été annulée",
                410,
                "JOB_NOT_DOWNLOADABLE"
            );
        }

        if (job.status !== "completed") {
            throw new AppError(
                "La conversion n'est pas encore terminée",
                409,
                "CONVERSION_IN_PROGRESS"
            );
        }

        if (job.outputDeleted) {
            throw new AppError(
                "Le fichier audio a expiré ou a déjà été supprimé après téléchargement",
                410,
                "OUTPUT_EXPIRED"
            );
        }

        const isSafePath = await isRealPathInsideDir(job.outputPath, this.config.outputDir);
        if (!isSafePath) {
            throw new AppError("Fichier résultat inaccessible", 404, "OUTPUT_UNAVAILABLE");
        }

        let stats;
        try {
            stats = await fs.stat(job.outputPath);
        } catch {
            throw new AppError("Le fichier audio résultat est introuvable", 410, "OUTPUT_MISSING");
        }

        if (!stats.isFile() || stats.size <= 0) {
            throw new AppError("Le fichier audio résultat est vide ou invalide", 500, "OUTPUT_INVALID");
        }

        const formatConfig = getAllowedAudioFormatConfig(job.format);
        if (!formatConfig) {
            throw new AppError("Format audio invalide", 500, "INVALID_FORMAT");
        }

        job.activeDownloads += 1;

        return {
            job,
            filePath: job.outputPath,
            fileSizeBytes: stats.size,
            mimeType: formatConfig.mimeType,
            downloadFilename: job.downloadFilename
        };
    }

    async releaseDownload(job: ConversionJob, transferSucceeded: boolean): Promise<void> {
        job.activeDownloads = Math.max(0, job.activeDownloads - 1);

        if (transferSucceeded) {
            job.downloaded = true;
            if (job.outputTtlTimer) {
                clearTimeout(job.outputTtlTimer);
                job.outputTtlTimer = null;
            }
            if (job.activeDownloads === 0) {
                await this.cleanupService.cleanupJobFiles(job, { deleteOutput: true });
                job.expiresAt = null;
            }
            return;
        }

        // Interrupted transfer: preserve output file until retry or TTL expiration.
        if (job.activeDownloads === 0 && job.expiresAt !== null && Date.now() >= job.expiresAt) {
            await this.cleanupService.cleanupJobFiles(job, { deleteOutput: true });
            job.expiresAt = null;
        }
    }

    async shutdown(): Promise<void> {
        this.isShuttingDown = true;

        while (this.pendingQueue.length > 0) {
            const queuedId = this.pendingQueue.shift();
            if (!queuedId) {
                continue;
            }
            const job = this.jobs.get(queuedId);
            if (job) {
                job.abortController.abort();
                await this.cleanupService.cleanupJobFiles(job, { deleteInput: true, deleteOutput: true });
                this.markCancelled(job);
            }
        }

        for (const job of this.jobs.values()) {
            if (job.outputTtlTimer) {
                clearTimeout(job.outputTtlTimer);
                job.outputTtlTimer = null;
            }
            if (job.jobStateTtlTimer) {
                clearTimeout(job.jobStateTtlTimer);
                job.jobStateTtlTimer = null;
            }
            if (!this.isTerminalStatus(job.status)) {
                job.abortController.abort();
                if (job.activeProcess) {
                    terminateChildProcess(job.activeProcess);
                }
            }
            this.closeAllSseClients(job);
        }

        await Promise.allSettled(Array.from(this.runningPromises.values()));
    }

    private drainQueue(): void {
        if (this.isShuttingDown) {
            return;
        }

        while (
            this.activeProcessingCount < this.config.maxConcurrentJobs &&
            this.pendingQueue.length > 0
        ) {
            const nextJobId = this.pendingQueue.shift();
            if (!nextJobId) {
                continue;
            }

            const job = this.jobs.get(nextJobId);
            if (!job || job.abortController.signal.aborted || job.status === "cancelled") {
                continue;
            }

            this.activeProcessingCount += 1;
            const promise = this.processJob(job).finally(() => {
                this.activeProcessingCount = Math.max(0, this.activeProcessingCount - 1);
                this.runningPromises.delete(job.jobId);
                this.drainQueue();
            });
            this.runningPromises.set(job.jobId, promise);
        }
    }

    private async processJob(job: ConversionJob): Promise<void> {
        const formatConfig = getAllowedAudioFormatConfig(job.format);
        if (!formatConfig) {
            await this.cleanupService.cleanupJobFiles(job, { deleteInput: true, deleteOutput: true });
            this.markFailed(job, "Format audio de sortie non autorisé", "UNSUPPORTED_FORMAT");
            return;
        }

        try {
            if (job.abortController.signal.aborted) {
                throw new AppError("Conversion annulée", 499, "JOB_CANCELLED");
            }

            this.emitEvent(job, {
                type: "analysis_started",
                stage: "analysis",
                status: "probing",
                progress: null,
                message: "Analyse du fichier vidéo en cours"
            });

            const probeResult = await probeMediaFile(job.inputPath, {
                ffprobePath: this.config.ffprobePath,
                ffprobePrefixArgs: this.config.ffprobePrefixArgs,
                timeoutMs: this.config.ffprobeTimeoutMs,
                maxDurationSeconds: this.config.maxDurationSeconds,
                signal: job.abortController.signal,
                onSpawn: (child) => {
                    job.activeProcess = child;
                },
                onExit: () => {
                    job.activeProcess = null;
                }
            });

            if (job.abortController.signal.aborted) {
                throw new AppError("Conversion annulée", 499, "JOB_CANCELLED");
            }

            job.mediaInfo = probeResult;
            this.emitEvent(job, {
                type: "analysis_completed",
                stage: "analysis",
                status: "probed",
                progress: null,
                message: "Analyse vidéo terminée",
                details: {
                    totalDuration: Number(probeResult.durationSeconds.toFixed(2)),
                    format: job.format
                }
            });

            this.emitEvent(job, {
                type: "conversion_started",
                stage: "conversion",
                status: "processing",
                progress: 0,
                message: "Conversion audio démarrée",
                details: {
                    processedTime: 0,
                    totalDuration: Number(probeResult.durationSeconds.toFixed(2)),
                    format: job.format
                }
            });

            job.outputCreated = true;

            const conversionResult = await convertVideoToAudio(job.inputPath, job.outputPath, {
                ffmpegPath: this.config.ffmpegPath,
                ffmpegPrefixArgs: this.config.ffmpegPrefixArgs,
                formatConfig,
                totalDurationSeconds: probeResult.durationSeconds,
                timeoutMs: this.config.ffmpegTimeoutMs,
                signal: job.abortController.signal,
                onSpawn: (child) => {
                    job.activeProcess = child;
                },
                onExit: () => {
                    job.activeProcess = null;
                },
                onProgress: (update) => {
                    if (job.abortController.signal.aborted || job.status !== "processing") {
                        return;
                    }
                    this.emitEvent(job, {
                        type: "progress",
                        stage: "conversion",
                        status: "processing",
                        progress: update.progress,
                        message: "Conversion en cours",
                        details: {
                            processedTime: update.processedTime,
                            totalDuration: update.totalDuration
                        }
                    });
                }
            });

            if (job.abortController.signal.aborted) {
                throw new AppError("Conversion annulée", 499, "JOB_CANCELLED");
            }

            // Delete input video immediately after successful conversion & verification.
            await this.cleanupService.cleanupJobFiles(job, { deleteInput: true, deleteOutput: false });

            const completedAt = Date.now();
            job.completedAt = completedAt;
            job.expiresAt = completedAt + this.config.outputTtlMs;

            this.emitEvent(job, {
                type: "completed",
                stage: "completed",
                status: "completed",
                progress: 100,
                message: "Conversion audio terminée",
                details: {
                    processedTime: Number(probeResult.durationSeconds.toFixed(2)),
                    totalDuration: Number(probeResult.durationSeconds.toFixed(2)),
                    format: job.format,
                    mimeType: formatConfig.mimeType,
                    outputSizeBytes: conversionResult.outputSizeBytes
                }
            });

            this.closeAllSseClients(job);
            this.scheduleOutputTtl(job);
            this.scheduleJobStateTtl(job);
        } catch (error) {
            job.activeProcess = null;
            const isCancelled =
                job.abortController.signal.aborted ||
                (error instanceof AppError && error.code === "JOB_CANCELLED");

            await this.cleanupService.cleanupJobFiles(job, { deleteInput: true, deleteOutput: true });

            if (isCancelled) {
                this.markCancelled(job);
                return;
            }

            const message = error instanceof AppError
                ? error.message
                : "Une erreur est survenue pendant la conversion";
            const code = error instanceof AppError ? error.code : "CONVERSION_ERROR";
            this.markFailed(job, message, code);
        }
    }

    private markFailed(job: ConversionJob, message: string, code?: string): void {
        if (this.isTerminalStatus(job.status)) {
            return;
        }
        job.error = message;
        this.emitEvent(job, {
            type: "failed",
            stage: "error",
            status: "failed",
            progress: job.progress,
            message,
            details: code ? { code } : undefined
        });
        this.closeAllSseClients(job);
        this.scheduleJobStateTtl(job);
    }

    private markCancelled(job: ConversionJob): void {
        if (job.status === "failed" || job.status === "completed") {
            return;
        }
        if (job.eventHistory.some((ev) => ev.type === "cancelled")) {
            this.closeAllSseClients(job);
            this.scheduleJobStateTtl(job);
            return;
        }
        job.error = "Conversion annulée";
        this.emitEvent(job, {
            type: "cancelled",
            stage: "cancelled",
            status: "cancelled",
            progress: job.progress,
            message: "Conversion annulée",
            details: { code: "JOB_CANCELLED" }
        });
        this.closeAllSseClients(job);
        this.scheduleJobStateTtl(job);
    }

    private scheduleOutputTtl(job: ConversionJob): void {
        if (job.outputTtlTimer) {
            clearTimeout(job.outputTtlTimer);
        }

        job.outputTtlTimer = setTimeout(async () => {
            job.outputTtlTimer = null;
            if (job.activeDownloads > 0 || job.outputDeleted) {
                return;
            }
            await this.cleanupService.cleanupJobFiles(job, { deleteOutput: true });
            if (job.outputDeleted) {
                job.expiresAt = null;
            }
        }, this.config.outputTtlMs);

        job.outputTtlTimer.unref();
    }

    private scheduleJobStateTtl(job: ConversionJob): void {
        if (job.jobStateTtlTimer) {
            clearTimeout(job.jobStateTtlTimer);
        }

        job.jobStateTtlTimer = setTimeout(async () => {
            job.jobStateTtlTimer = null;
            if (job.activeDownloads > 0 || job.sseClients.size > 0) {
                this.scheduleJobStateTtl(job);
                return;
            }
            await this.cleanupService.cleanupJobFiles(job, { deleteInput: true, deleteOutput: true });
            this.jobs.delete(job.jobId);
        }, this.config.jobStateTtlMs);

        job.jobStateTtlTimer.unref();
    }

    private emitEvent(
        job: ConversionJob,
        payload: {
            type: JobEventType;
            stage: ConversionJob["stage"];
            status: ConversionJob["status"];
            progress: number | null;
            message: string;
            details?: ConversionEvent["details"];
        }
    ): void {
        job.status = payload.status;
        job.stage = payload.stage;
        job.progress = payload.progress;
        job.updatedAt = Date.now();

        const event: ConversionEvent = {
            jobId: job.jobId,
            type: payload.type,
            stage: payload.stage,
            status: payload.status,
            progress: payload.progress,
            message: payload.message,
            ...(payload.details ? { details: payload.details } : {}),
            timestamp: new Date(job.updatedAt).toISOString()
        };

        job.eventHistory.push(event);
        const eventId = job.eventHistory.length;

        for (const client of Array.from(job.sseClients)) {
            if (client.writableEnded || client.destroyed) {
                job.sseClients.delete(client);
                continue;
            }
            this.writeSseEvent(client, eventId, event);
        }
    }

    private writeSseEvent(res: Response, eventId: number, event: ConversionEvent): void {
        try {
            res.write(`id: ${eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        } catch {
            // Disconnected SSE clients are cleaned up by close/error handlers.
        }
    }

    private closeAllSseClients(job: ConversionJob): void {
        for (const client of Array.from(job.sseClients)) {
            try {
                if (!client.writableEnded && !client.destroyed) {
                    client.end();
                }
            } catch {
                // Ignore already-closed stream errors.
            }
            job.sseClients.delete(client);
        }
    }

    private isTerminalStatus(status: ConversionJob["status"]): boolean {
        return status === "completed" || status === "failed" || status === "cancelled";
    }

    private toPublicState(job: ConversionJob): ConversionJobPublicState {
        return {
            jobId: job.jobId,
            status: job.status,
            stage: job.stage,
            progress: job.progress,
            format: job.format,
            downloadFilename: job.downloadFilename,
            downloadReady: job.status === "completed" && !job.outputDeleted,
            mediaInfo: job.mediaInfo,
            error: job.error,
            createdAt: new Date(job.createdAt).toISOString(),
            updatedAt: new Date(job.updatedAt).toISOString(),
            completedAt: job.completedAt !== null ? new Date(job.completedAt).toISOString() : null,
            expiresAt: job.expiresAt !== null ? new Date(job.expiresAt).toISOString() : null
        };
    }
}
