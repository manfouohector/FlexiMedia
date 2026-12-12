import fs from "node:fs/promises";
import type { Request, Response, NextFunction } from "express";
import multer from "multer";

export class AppError extends Error {
  status: number;
  code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function cleanupUploadedFileIfPresent(req: Request): void {
  const filePath = req.file?.path;
  if (filePath) {
    void fs.unlink(filePath).catch(() => {
      // Best-effort cleanup when a request fails before job creation.
    });
  }
}

export default function errMiddleware(err: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) {
    return next(err);
  }

  // erreur de multer
  if (err instanceof multer.MulterError) {
    cleanupUploadedFileIfPresent(req);
    const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    return res.status(status).json({ success: false, message: err.message, code: err.code });
  }

  // erreur de filtre de type Multer
  if (err instanceof Error && err.message === "Le fichier est incompatible") {
    cleanupUploadedFileIfPresent(req);
    return res.status(400).json({ success: false, message: err.message, code: "UNSUPPORTED_MEDIA_TYPE" });
  }

  // erreur personnalisees
  if (err instanceof AppError) {
    return res.status(err.status).json({
      success: false,
      message: err.message,
      ...(err.code ? { code: err.code } : {})
    });
  }

  // erreur survenue ou inattendue
  cleanupUploadedFileIfPresent(req);
  console.error(err);
  return res.status(500).json({ success: false, message: "Une erreur est survenue" });
}