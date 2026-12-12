import type { ChildProcess } from "node:child_process";
import type { Response } from "express";

export type AudioFormat = "mp3";

export type JobStatus =
    | "queued"
    | "uploaded"
    | "probing"
    | "probed"
    | "processing"
    | "completed"
    | "failed"
    | "cancelled";

export type JobStage =
    | "upload"
    | "analysis"
    | "conversion"
    | "completed"
    | "error"
    | "cancelled";

export type JobEventType =
    | "received"
    | "analysis_started"
    | "analysis_completed"
    | "conversion_started"
    | "progress"
    | "completed"
    | "failed"
    | "cancelled";

export interface AudioFormatConfig {
    format: AudioFormat;
    codec: string;
    mimeType: string;
    extension: string;
    extraArgs: readonly string[];
}

export interface MediaProbeResult {
    formatName: string;
    durationSeconds: number;
    sizeBytes: number;
    hasAudio: boolean;
    hasVideo: boolean;
    audioCodec?: string;
    videoCodec?: string;
    sampleRate?: number;
    channels?: number;
}

export interface ConversionEventDetails {
    processedTime?: number;
    totalDuration?: number;
    format?: AudioFormat;
    mimeType?: string;
    outputSizeBytes?: number;
    code?: string;
}

export interface ConversionEvent {
    jobId: string;
    type: JobEventType;
    stage: JobStage;
    status: JobStatus;
    progress: number | null;
    message: string;
    details?: ConversionEventDetails;
    timestamp: string;
}

export interface ConversionJobPublicState {
    jobId: string;
    status: JobStatus;
    stage: JobStage;
    progress: number | null;
    format: AudioFormat;
    downloadFilename: string;
    downloadReady: boolean;
    mediaInfo: MediaProbeResult | null;
    error: string | null;
    createdAt: string;
    updatedAt: string;
    completedAt: string | null;
    expiresAt: string | null;
}

export interface ConversionJob {
    jobId: string;
    status: JobStatus;
    stage: JobStage;
    progress: number | null;
    format: AudioFormat;
    inputPath: string;
    outputPath: string;
    downloadFilename: string;
    inputDeleted: boolean;
    outputDeleted: boolean;
    outputCreated: boolean;
    activeDownloads: number;
    downloaded: boolean;
    mediaInfo: MediaProbeResult | null;
    error: string | null;
    createdAt: number;
    updatedAt: number;
    completedAt: number | null;
    expiresAt: number | null;
    abortController: AbortController;
    activeProcess: ChildProcess | null;
    eventHistory: ConversionEvent[];
    sseClients: Set<Response>;
    outputTtlTimer: ReturnType<typeof setTimeout> | null;
    jobStateTtlTimer: ReturnType<typeof setTimeout> | null;
}

export interface MediaConverterConfig {
    port: number;
    uploadDir: string;
    outputDir: string;
    ffmpegPath: string;
    ffprobePath: string;
    ffmpegPrefixArgs?: readonly string[];
    ffprobePrefixArgs?: readonly string[];
    maxDurationSeconds: number;
    maxConcurrentJobs: number;
    maxQueuedJobs: number;
    ffprobeTimeoutMs: number;
    ffmpegTimeoutMs: number;
    outputTtlMs: number;
    jobStateTtlMs: number;
    orphanMaxAgeMs: number;
    sseHeartbeatMs: number;
}
