import type { ChildProcess } from "node:child_process";

export function appendBounded(current: string, chunk: string, maxChars: number): string {
    if (current.length >= maxChars) {
        return current;
    }
    const remaining = maxChars - current.length;
    return current + chunk.slice(0, remaining);
}

export function terminateChildProcess(child: ChildProcess, graceMs = 2000): void {
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }

    try {
        child.kill("SIGTERM");
    } catch {
        return;
    }

    const forceKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
            try {
                child.kill("SIGKILL");
            } catch {
                // Process already exited.
            }
        }
    }, graceMs);

    forceKillTimer.unref();

    const clearForceTimer = () => {
        clearTimeout(forceKillTimer);
    };

    child.once("exit", clearForceTimer);
    child.once("close", clearForceTimer);
}
