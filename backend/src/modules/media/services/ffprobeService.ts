import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import { AppError } from "../../../shared/middleware/errMiddleware.ts";
import type { MediaProbeResult } from "../types/media.ts";
import { appendBounded, terminateChildProcess } from "../utils/spawnHelper.ts";

export interface ProbeMediaOptions {
    ffprobePath: string;
    ffprobePrefixArgs?: readonly string[];
    timeoutMs: number;
    maxDurationSeconds: number;
    signal?: AbortSignal;
    onSpawn?: (child: ChildProcess) => void;
    onExit?: () => void;
}

interface RawFfprobeStream {
    codec_type?: string;
    codec_name?: string;
    duration?: string;
    sample_rate?: string;
    channels?: number;
    disposition?: {
        attached_pic?: number;
    };
}

interface RawFfprobeOutput {
    streams?: RawFfprobeStream[];
    format?: {
        format_name?: string;
        duration?: string;
        size?: string;
    };
}

const MAX_STDOUT_CHARS = 2 * 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;
const ALLOWED_CONTAINER_TOKENS = new Set(["mp4", "mov", "avi", "matroska", "webm"]);

function parsePositiveNumber(value: unknown): number | null {
    if (typeof value === "number") {
        return Number.isFinite(value) && value > 0 ? value : null;
    }
    if (typeof value === "string" && value.trim().length > 0) {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
    return null;
}

export function parseFfprobeJson(
    rawStdout: string,
    fileSizeBytes: number,
    maxDurationSeconds: number
): MediaProbeResult {
    let parsed: RawFfprobeOutput;
    try {
        parsed = JSON.parse(rawStdout) as RawFfprobeOutput;
    } catch {
        throw new AppError("Impossible de lire les métadonnées du fichier vidéo", 400, "INVALID_MEDIA_METADATA");
    }

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const format = parsed.format && typeof parsed.format === "object" ? parsed.format : null;
    const formatName = typeof format?.format_name === "string" ? format.format_name.trim() : "";

    if (!format || !formatName) {
        throw new AppError("Le fichier ne correspond pas à un conteneur vidéo reconnu", 400, "INVALID_CONTAINER");
    }

    const containerTokens = formatName
        .toLowerCase()
        .split(",")
        .map((token) => token.trim())
        .filter(Boolean);

    const isSupportedContainer = containerTokens.some((token) => ALLOWED_CONTAINER_TOKENS.has(token));
    if (!isSupportedContainer) {
        throw new AppError("Le format réel du fichier n'est pas un conteneur vidéo autorisé", 400, "UNSUPPORTED_CONTAINER");
    }

    const videoStream = streams.find(
        (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1
    );
    const audioStream = streams.find((stream) => stream.codec_type === "audio");

    if (!videoStream) {
        throw new AppError("Le fichier fourni ne contient aucun flux vidéo exploitable", 400, "NO_VIDEO_STREAM");
    }

    if (!audioStream) {
        throw new AppError("La vidéo ne contient aucun flux audio à extraire", 400, "NO_AUDIO_STREAM");
    }

    const durationSeconds =
        parsePositiveNumber(format.duration) ??
        parsePositiveNumber(audioStream.duration) ??
        parsePositiveNumber(videoStream.duration);

    if (durationSeconds === null) {
        throw new AppError("Impossible de déterminer une durée valide pour cette vidéo", 400, "INVALID_DURATION");
    }

    if (durationSeconds > maxDurationSeconds) {
        throw new AppError(
            `La durée de la vidéo dépasse la limite maximale autorisée (${maxDurationSeconds} secondes)`,
            400,
            "DURATION_LIMIT_EXCEEDED"
        );
    }

    const sampleRate = parsePositiveNumber(audioStream.sample_rate) ?? undefined;
    const channels =
        typeof audioStream.channels === "number" && Number.isInteger(audioStream.channels) && audioStream.channels > 0
            ? audioStream.channels
            : undefined;
    const reportedSize = parsePositiveNumber(format.size) ?? fileSizeBytes;

    return {
        formatName,
        durationSeconds,
        sizeBytes: reportedSize,
        hasAudio: true,
        hasVideo: true,
        audioCodec: typeof audioStream.codec_name === "string" ? audioStream.codec_name : undefined,
        videoCodec: typeof videoStream.codec_name === "string" ? videoStream.codec_name : undefined,
        sampleRate,
        channels
    };
}

export async function probeMediaFile(
    inputPath: string,
    options: ProbeMediaOptions
): Promise<MediaProbeResult> {
    if (options.signal?.aborted) {
        throw new AppError("Analyse annulée", 499, "JOB_CANCELLED");
    }

    let fileStats;
    try {
        fileStats = await fs.stat(inputPath);
    } catch {
        throw new AppError("Le fichier vidéo temporaire est introuvable", 400, "INPUT_FILE_MISSING");
    }

    if (!fileStats.isFile() || fileStats.size <= 0) {
        throw new AppError("Le fichier vidéo reçu est vide", 400, "EMPTY_FILE");
    }

    const ffprobeArgs = [
        ...(options.ffprobePrefixArgs ?? []),
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        inputPath
    ];

    return new Promise<MediaProbeResult>((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let cancelled = false;
        let stdout = "";
        let stderr = "";

        let child: ChildProcess;
        try {
            child = spawn(options.ffprobePath, ffprobeArgs, {
                shell: false,
                windowsHide: true
            });
        } catch (error) {
            reject(
                new AppError(
                    "Impossible de démarrer l'outil d'analyse média (FFprobe)",
                    500,
                    "FFPROBE_SPAWN_FAILED"
                )
            );
            return;
        }

        options.onSpawn?.(child);

        const cleanup = () => {
            clearTimeout(timeoutTimer);
            options.signal?.removeEventListener("abort", onAbort);
            options.onExit?.();
        };

        const finishReject = (err: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            reject(err);
        };

        const finishResolve = (result: MediaProbeResult) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve(result);
        };

        const onAbort = () => {
            cancelled = true;
            terminateChildProcess(child);
        };

        if (options.signal) {
            options.signal.addEventListener("abort", onAbort, { once: true });
        }

        const timeoutTimer = setTimeout(() => {
            timedOut = true;
            terminateChildProcess(child);
        }, options.timeoutMs);

        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            stdout = appendBounded(stdout, chunk, MAX_STDOUT_CHARS);
        });

        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
            stderr = appendBounded(stderr, chunk, MAX_STDERR_CHARS);
        });

        child.on("error", (err: NodeJS.ErrnoException) => {
            if (err.code === "ENOENT") {
                finishReject(
                    new AppError(
                        "L'outil d'analyse média (FFprobe) est introuvable sur le serveur",
                        500,
                        "FFPROBE_UNAVAILABLE"
                    )
                );
                return;
            }
            finishReject(
                new AppError("Erreur lors de l'exécution de l'analyse média", 500, "FFPROBE_ERROR")
            );
        });

        child.on("close", (code, signal) => {
            if (cancelled || options.signal?.aborted) {
                finishReject(new AppError("Analyse annulée", 499, "JOB_CANCELLED"));
                return;
            }

            if (timedOut) {
                finishReject(new AppError("L'analyse de la vidéo a expiré", 408, "PROBE_TIMEOUT"));
                return;
            }

            if (code !== 0 || signal !== null) {
                if (stderr.trim().length > 0) {
                    console.warn("[ffprobe] Analyse échouée (code:", code, "):", stderr.trim().slice(0, 300));
                }
                finishReject(
                    new AppError(
                        "Le fichier vidéo est invalide, corrompu ou illisible",
                        400,
                        "INVALID_MEDIA"
                    )
                );
                return;
            }

            try {
                const probeResult = parseFfprobeJson(stdout, fileStats.size, options.maxDurationSeconds);
                finishResolve(probeResult);
            } catch (err) {
                finishReject(err instanceof Error ? err : new AppError("Erreur d'analyse média", 400));
            }
        });
    });
}
