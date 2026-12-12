import fs from "node:fs/promises";
import path from "node:path";

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidJobId(jobId: unknown): jobId is string {
    return typeof jobId === "string" && UUID_V4_REGEX.test(jobId);
}

export function isPathInsideDir(targetPath: string, baseDir: string): boolean {
    if (!targetPath || !baseDir) {
        return false;
    }

    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    const rel = path.relative(resolvedBase, resolvedTarget);

    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export async function isRealPathInsideDir(targetPath: string, baseDir: string): Promise<boolean> {
    if (!isPathInsideDir(targetPath, baseDir)) {
        return false;
    }

    try {
        const targetStat = await fs.lstat(targetPath);
        if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
            return false;
        }
    } catch {
        return false;
    }

    try {
        const [realBase, realTarget] = await Promise.all([
            fs.realpath(baseDir),
            fs.realpath(targetPath)
        ]);
        return isPathInsideDir(realTarget, realBase);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // On Windows, realpath() can throw EPERM in restricted temp directories;
        // fallback to verified lexical containment + lstat non-symlink check.
        if (code === "EPERM" || code === "EACCES") {
            return true;
        }
        return false;
    }
}

export function sanitizeDownloadBaseName(originalName: unknown): string {
    if (typeof originalName !== "string" || originalName.trim().length === 0) {
        return "audio";
    }

    // Strip both POSIX and Windows directory components in case of crafted client filenames.
    const posixBase = path.posix.basename(originalName);
    const baseWithExt = path.win32.basename(posixBase);
    const ext = path.extname(baseWithExt);
    const rawBase = ext ? baseWithExt.slice(0, -ext.length) : baseWithExt;

    const cleaned = rawBase
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[<>:"/\\|?*;"']/g, "_")
        .replace(/\s+/g, " ")
        .replace(/^[.\s_-]+|[.\s_-]+$/g, "")
        .slice(0, 80)
        .trim();

    return cleaned.length > 0 ? cleaned : "audio";
}

export function buildSafeContentDisposition(filename: string): string {
    const safeName = filename
        .replace(/[\u0000-\u001f\u007f"\\;/]/g, "_")
        .trim() || "audio.mp3";

    const asciiFallback = safeName
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^\x20-\x7e]/g, "_")
        .replace(/["\\]/g, "_") || "audio.mp3";

    const utf8Encoded = encodeURIComponent(safeName).replace(
        /['()*!]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
    );

    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}
