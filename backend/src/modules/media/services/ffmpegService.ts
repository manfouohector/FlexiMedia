import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import { AppError } from "../../../shared/middleware/errMiddleware.ts";
import type { AudioFormatConfig } from "../types/media.ts";
import { appendBounded, terminateChildProcess } from "../utils/spawnHelper.ts";

export interface ConvertProgressUpdate {
    progress: number;
    processedTime: number;
    totalDuration: number;
}

export interface ConvertMediaOptions {
    ffmpegPath: string;
    ffmpegPrefixArgs?: readonly string[];
    formatConfig: AudioFormatConfig;
    totalDurationSeconds: number;
    timeoutMs: number;
    signal?: AbortSignal;
    onSpawn?: (child: ChildProcess) => void;
    onExit?: () => void;
    onProgress?: (update: ConvertProgressUpdate) => void;
}

export interface ConvertMediaResult {
    outputPath: string;
    outputSizeBytes: number;
}

const MAX_STDERR_CHARS = 64 * 1024;

export function parseFfmpegOutTimeSeconds(block: Readonly<Record<string, string>>): number | null {
    const outTimeUsRaw = block.out_time_us;
    if (outTimeUsRaw && outTimeUsRaw !== "N/A") {
        const us = Number(outTimeUsRaw);
        if (Number.isFinite(us) && us >= 0) {
            return us / 1_000_000;
        }
    }

    const outTimeRaw = block.out_time;
    if (outTimeRaw && outTimeRaw !== "N/A") {
        const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(outTimeRaw.trim());
        if (match) {
            const hours = Number(match[1]);
            const minutes = Number(match[2]);
            const seconds = Number(match[3]);
            const total = hours * 3600 + minutes * 60 + seconds;
            if (Number.isFinite(total) && total >= 0) {
                return total;
            }
        }
    }

    return null;
}

export function computeRealProgress(
    processedTimeSeconds: number,
    totalDurationSeconds: number
): ConvertProgressUpdate {
    const clampedProcessed = Math.min(totalDurationSeconds, Math.max(0, processedTimeSeconds));
    const rawPercent = totalDurationSeconds > 0
        ? Math.round((clampedProcessed / totalDurationSeconds) * 100)
        : 0;
    const clampedPercent = Math.min(99, Math.max(0, rawPercent));

    return {
        progress: clampedPercent,
        processedTime: Number(clampedProcessed.toFixed(2)),
        totalDuration: Number(totalDurationSeconds.toFixed(2))
    };
}

export async function convertVideoToAudio(
    inputPath: string,
    outputPath: string,
    options: ConvertMediaOptions
): Promise<ConvertMediaResult> {
    if (options.signal?.aborted) {
        throw new AppError("Conversion annulée", 499, "JOB_CANCELLED");
    }

    const ffmpegArgs = [
        ...(options.ffmpegPrefixArgs ?? []),
        "-y",
        "-hide_banner",
        "-loglevel",
        "warning",
        "-nostdin",
        "-i",
        inputPath,
        "-vn",
        "-map",
        "0:a:0",
        "-c:a",
        options.formatConfig.codec,
        ...options.formatConfig.extraArgs,
        "-progress",
        "pipe:1",
        "-nostats",
        outputPath
    ];

    return new Promise<ConvertMediaResult>((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let cancelled = false;
        let stderr = "";
        let stdoutBuffer = "";
        let currentBlock: Record<string, string> = {};
        let lastEmittedPercent = -1;
        let lastEmitTime = 0;

        let child: ChildProcess;
        try {
            child = spawn(options.ffmpegPath, ffmpegArgs, {
                shell: false,
                windowsHide: true
            });
        } catch {
            reject(
                new AppError(
                    "Impossible de démarrer l'outil de conversion (FFmpeg)",
                    500,
                    "FFMPEG_SPAWN_FAILED"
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

        const finishResolve = (result: ConvertMediaResult) => {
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

        const processProgressBlock = (block: Record<string, string>) => {
            const parsedTime = parseFfmpegOutTimeSeconds(block);
            if (parsedTime === null) {
                return;
            }

            const update = computeRealProgress(parsedTime, options.totalDurationSeconds);
            const now = Date.now();
            const isEnd = block.progress === "end";

            if (isEnd || update.progress > lastEmittedPercent || now - lastEmitTime >= 300) {
                lastEmittedPercent = update.progress;
                lastEmitTime = now;
                options.onProgress?.(update);
            }
        };

        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            stdoutBuffer += chunk;
            const lines = stdoutBuffer.split(/\r?\n/);
            stdoutBuffer = lines.pop() ?? "";

            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line) {
                    continue;
                }
                const eqIndex = line.indexOf("=");
                if (eqIndex <= 0) {
                    continue;
                }
                const key = line.slice(0, eqIndex).trim();
                const value = line.slice(eqIndex + 1).trim();
                currentBlock[key] = value;

                if (key === "progress") {
                    processProgressBlock(currentBlock);
                    currentBlock = {};
                }
            }
        });

        // stderr can contain non-fatal warnings/banners; only treat non-zero exit code as failure.
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
            stderr = appendBounded(stderr, chunk, MAX_STDERR_CHARS);
        });

        child.on("error", (err: NodeJS.ErrnoException) => {
            if (err.code === "ENOENT") {
                finishReject(
                    new AppError(
                        "L'outil de conversion (FFmpeg) est introuvable sur le serveur",
                        500,
                        "FFMPEG_UNAVAILABLE"
                    )
                );
                return;
            }
            finishReject(new AppError("Erreur lors de l'exécution de FFmpeg", 500, "FFMPEG_ERROR"));
        });

        child.on("close", async (code, signal) => {
            if (cancelled || options.signal?.aborted) {
                finishReject(new AppError("Conversion annulée", 499, "JOB_CANCELLED"));
                return;
            }

            if (timedOut) {
                finishReject(
                    new AppError(
                        "La conversion audio a dépassé le délai maximal autorisé",
                        408,
                        "CONVERSION_TIMEOUT"
                    )
                );
                return;
            }

            if (code !== 0 || signal !== null) {
                if (stderr.trim().length > 0) {
                    console.warn("[ffmpeg] Conversion échouée (code:", code, "):", stderr.trim().slice(0, 300));
                }
                finishReject(
                    new AppError(
                        "La conversion audio a échoué lors du traitement du fichier",
                        500,
                        "CONVERSION_FAILED"
                    )
                );
                return;
            }

            try {
                const stats = await fs.stat(outputPath);
                if (!stats.isFile() || stats.size <= 0) {
                    finishReject(
                        new AppError(
                            "Le fichier audio généré est introuvable ou vide",
                            500,
                            "EMPTY_OUTPUT"
                        )
                    );
                    return;
                }
                finishResolve({
                    outputPath,
                    outputSizeBytes: stats.size
                });
            } catch {
                finishReject(
                    new AppError(
                        "Le fichier audio généré est introuvable après conversion",
                        500,
                        "OUTPUT_MISSING"
                    )
                );
            }
        });
    });
}
