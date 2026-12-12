import path from "node:path";
import type { AudioFormat, AudioFormatConfig, MediaConverterConfig } from "../types/media.ts";

export const ALLOWED_AUDIO_FORMATS: Readonly<Record<AudioFormat, AudioFormatConfig>> = {
    mp3: {
        format: "mp3",
        codec: "libmp3lame",
        mimeType: "audio/mpeg",
        extension: ".mp3",
        extraArgs: ["-b:a", "192k"]
    }
};

export const DEFAULT_AUDIO_FORMAT: AudioFormat = "mp3";

function parsePositiveInt(value: string | undefined, fallback: number): number {
    if (!value) {
        return fallback;
    }
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return fallback;
    }
    return parsed;
}

export function getAllowedAudioFormatConfig(format: unknown): AudioFormatConfig | null {
    if (typeof format !== "string") {
        return null;
    }
    const normalized = format.trim().toLowerCase();
    if (Object.hasOwn(ALLOWED_AUDIO_FORMATS, normalized)) {
        return ALLOWED_AUDIO_FORMATS[normalized as AudioFormat];
    }
    return null;
}

export function loadMediaConfig(overrides: Partial<MediaConverterConfig> = {}): MediaConverterConfig {
    const baseConfig: MediaConverterConfig = {
        port: parsePositiveInt(process.env.PORT, 3000),
        uploadDir: path.resolve(process.env.UPLOAD_DIR || "upload"),
        outputDir: path.resolve(process.env.OUTPUT_DIR || "tmp_outputs"),
        ffmpegPath: process.env.FFMPEG_PATH?.trim() || "ffmpeg",
        ffprobePath: process.env.FFPROBE_PATH?.trim() || "ffprobe",
        maxDurationSeconds: parsePositiveInt(process.env.MAX_DURATION_SECONDS, 3600),
        maxConcurrentJobs: parsePositiveInt(process.env.MAX_CONCURRENT_JOBS, 2),
        maxQueuedJobs: parsePositiveInt(process.env.MAX_QUEUED_JOBS, 10),
        ffprobeTimeoutMs: parsePositiveInt(process.env.FFPROBE_TIMEOUT_MS, 30_000),
        ffmpegTimeoutMs: parsePositiveInt(process.env.FFMPEG_TIMEOUT_MS, 15 * 60 * 1000),
        outputTtlMs: parsePositiveInt(process.env.OUTPUT_TTL_MS, 15 * 60 * 1000),
        jobStateTtlMs: parsePositiveInt(process.env.JOB_STATE_TTL_MS, 30 * 60 * 1000),
        orphanMaxAgeMs: parsePositiveInt(process.env.ORPHAN_MAX_AGE_MS, 60 * 60 * 1000),
        sseHeartbeatMs: parsePositiveInt(process.env.SSE_HEARTBEAT_MS, 15_000)
    };

    return {
        ...baseConfig,
        ...overrides,
        uploadDir: path.resolve(overrides.uploadDir ?? baseConfig.uploadDir),
        outputDir: path.resolve(overrides.outputDir ?? baseConfig.outputDir)
    };
}
