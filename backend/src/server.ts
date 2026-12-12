import { createApp } from "./app.ts";

async function startServer(): Promise<void> {
    const { app, config, cleanupService, jobManager } = createApp();

    await cleanupService.ensureDirectories();

    const startupReport = await cleanupService.cleanupOrphanFiles({
        uploadDir: config.uploadDir,
        outputDir: config.outputDir,
        activePaths: jobManager.getActiveFilePaths(),
        maxAgeMs: config.orphanMaxAgeMs,
        cleanOutputRegardlessOfAge: true
    });

    if (startupReport.deletedFiles.length > 0) {
        console.log(
            `[cleanup] ${startupReport.deletedFiles.length} fichier(s) orphelin(s) supprimé(s) au démarrage`
        );
    }

    const orphanSweepIntervalMs = Math.min(config.orphanMaxAgeMs, 15 * 60 * 1000);
    const orphanSweepTimer = setInterval(() => {
        void cleanupService.cleanupOrphanFiles({
            uploadDir: config.uploadDir,
            outputDir: config.outputDir,
            activePaths: jobManager.getActiveFilePaths(),
            maxAgeMs: config.orphanMaxAgeMs
        });
    }, orphanSweepIntervalMs);
    orphanSweepTimer.unref();

    const server = app.listen(config.port, () => {
        console.log(`Le serveur est lancé sur le port ${config.port}`);
    });

    let shuttingDown = false;
    const handleShutdown = async (signal: string) => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        console.log(`[server] Signal ${signal} reçu, arrêt propre en cours...`);
        clearInterval(orphanSweepTimer);

        await new Promise<void>((resolve) => {
            server.close(() => resolve());
        });

        await jobManager.shutdown();
        process.exit(0);
    };

    process.on("SIGINT", () => {
        void handleShutdown("SIGINT");
    });

    process.on("SIGTERM", () => {
        void handleShutdown("SIGTERM");
    });
}

startServer().catch((error) => {
    console.error("[server] Erreur fatale au démarrage :", error);
    process.exit(1);
});
