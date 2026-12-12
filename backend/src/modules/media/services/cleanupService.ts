import fs from "node:fs/promises";
import path from "node:path";
import type { ConversionJob } from "../types/media.ts";
import { isPathInsideDir } from "../utils/pathSecurity.ts";

export interface CleanupJobFilesOptions {
    deleteInput?: boolean;
    deleteOutput?: boolean;
}

export interface OrphanCleanupOptions {
    uploadDir: string;
    outputDir: string;
    activePaths?: ReadonlySet<string>;
    maxAgeMs: number;
    cleanOutputRegardlessOfAge?: boolean;
}

export interface OrphanCleanupReport {
    deletedFiles: string[];
    skippedFiles: string[];
    errors: number;
}

const RETRYABLE_UNLINK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CleanupService {
    private readonly allowedDirs: string[];
    private readonly inFlightDeletes = new Map<string, Promise<boolean>>();

    constructor(allowedDirs: string[]) {
        this.allowedDirs = allowedDirs.map((dir) => path.resolve(dir));
    }

    async ensureDirectories(): Promise<void> {
        await Promise.all(
            this.allowedDirs.map((dir) => fs.mkdir(dir, { recursive: true }))
        );
    }

    async safeDeleteFile(filePath: string | null | undefined): Promise<boolean> {
        if (!filePath) {
            return false;
        }

        const resolvedPath = path.resolve(filePath);
        const isAllowed = this.allowedDirs.some((dir) => isPathInsideDir(resolvedPath, dir));
        if (!isAllowed) {
            return false;
        }

        const existingDelete = this.inFlightDeletes.get(resolvedPath);
        if (existingDelete) {
            return existingDelete;
        }

        const deletePromise = this.unlinkWithRetry(resolvedPath).finally(() => {
            this.inFlightDeletes.delete(resolvedPath);
        });

        this.inFlightDeletes.set(resolvedPath, deletePromise);
        return deletePromise;
    }

    private async unlinkWithRetry(resolvedPath: string): Promise<boolean> {
        const retryDelaysMs = [50, 150, 300];

        for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
            try {
                await fs.unlink(resolvedPath);
                return true;
            } catch (error) {
                const errCode = (error as NodeJS.ErrnoException).code;
                if (errCode === "ENOENT") {
                    return true;
                }
                if (errCode && RETRYABLE_UNLINK_CODES.has(errCode) && attempt < retryDelaysMs.length) {
                    await sleep(retryDelaysMs[attempt]);
                    continue;
                }
                return false;
            }
        }

        return false;
    }

    async cleanupJobFiles(job: ConversionJob, options: CleanupJobFilesOptions): Promise<void> {
        const tasks: Promise<void>[] = [];

        if (options.deleteInput && !job.inputDeleted && job.inputPath && !job.activeProcess) {
            tasks.push(
                this.safeDeleteFile(job.inputPath).then((deleted) => {
                    if (deleted) {
                        job.inputDeleted = true;
                    }
                })
            );
        }

        if (
            options.deleteOutput &&
            !job.outputDeleted &&
            job.outputPath &&
            !job.activeProcess &&
            job.activeDownloads === 0
        ) {
            tasks.push(
                this.safeDeleteFile(job.outputPath).then((deleted) => {
                    if (deleted) {
                        job.outputDeleted = true;
                    }
                })
            );
        }

        await Promise.all(tasks);
    }

    async cleanupOrphanFiles(options: OrphanCleanupOptions): Promise<OrphanCleanupReport> {
        const report: OrphanCleanupReport = {
            deletedFiles: [],
            skippedFiles: [],
            errors: 0
        };

        const activeResolved = new Set(
            Array.from(options.activePaths ?? [], (p) => path.resolve(p))
        );

        const targets: Array<{ dir: string; ignoreAge: boolean }> = [
            { dir: path.resolve(options.outputDir), ignoreAge: Boolean(options.cleanOutputRegardlessOfAge) },
            { dir: path.resolve(options.uploadDir), ignoreAge: false }
        ];

        const now = Date.now();

        for (const target of targets) {
            let entries;
            try {
                entries = await fs.readdir(target.dir, { withFileTypes: true });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                    continue;
                }
                report.errors += 1;
                continue;
            }

            for (const entry of entries) {
                if (!entry.isFile() || entry.name.startsWith(".")) {
                    continue;
                }

                const fullPath = path.resolve(target.dir, entry.name);
                if (activeResolved.has(fullPath)) {
                    report.skippedFiles.push(fullPath);
                    continue;
                }

                try {
                    const stats = await fs.lstat(fullPath);
                    if (!stats.isFile()) {
                        continue;
                    }

                    const ageMs = now - stats.mtimeMs;
                    if (!target.ignoreAge && ageMs < options.maxAgeMs) {
                        report.skippedFiles.push(fullPath);
                        continue;
                    }

                    const deleted = await this.safeDeleteFile(fullPath);
                    if (deleted) {
                        report.deletedFiles.push(fullPath);
                    } else {
                        report.errors += 1;
                    }
                } catch {
                    report.errors += 1;
                }
            }
        }

        return report;
    }
}
