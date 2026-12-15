/**
 * Compression Middleware
 * Supports Brotli (quality 4, text mode) and Gzip compression for API responses
 * without double-compressing or blocking the event loop at default Brotli quality 11.
 */

import { Request, Response, NextFunction } from "express";
import compression from "compression";
import * as zlib from "zlib";
import { promisify } from "util";
import { logError } from "../utils/logger";

const brotliCompress = promisify(zlib.brotliCompress);

export const BROTLI_FAST_OPTIONS: zlib.BrotliOptions = {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
  },
};

const COMPRESSIBLE_CONTENT_TYPE = /json|text|html|javascript|xml|svg/i;
const COMPRESSION_THRESHOLD_BYTES = 1024;

function acceptsBrotli(req: Request): boolean {
  const acceptEncoding = req.headers["accept-encoding"] || "";
  return typeof acceptEncoding === "string" && /\bbr\b/i.test(acceptEncoding);
}

function acceptsGzip(req: Request): boolean {
  const acceptEncoding = req.headers["accept-encoding"] || "";
  return typeof acceptEncoding === "string" && /\bgzip\b/i.test(acceptEncoding);
}

// Standard compression middleware (Gzip fallback when client does not accept Brotli)
export const compressionMiddleware: any = compression({
  filter: (req: Request, res: Response) => {
    // Delegate to brotliCompressionMiddleware when the client supports Brotli
    // so responses are never double-processed.
    if (acceptsBrotli(req)) {
      return false;
    }

    if (!acceptsGzip(req)) {
      return false;
    }

    if (res.getHeader("content-encoding")) {
      return false;
    }

    const contentLength = res.getHeader("content-length");
    if (contentLength && parseInt(contentLength as string, 10) < COMPRESSION_THRESHOLD_BYTES) {
      return false;
    }

    const contentType = String(res.getHeader("content-type") || "");
    return COMPRESSIBLE_CONTENT_TYPE.test(contentType);
  },
  level: 6,
  threshold: COMPRESSION_THRESHOLD_BYTES,
});

// Fast Brotli compression middleware (quality 4 beats Gzip-6 ratio at ~15-40x lower CPU than default 11)
export function brotliCompressionMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!acceptsBrotli(req)) {
    next();
    return;
  }

  const originalSend = res.send.bind(res);
  res.send = function (body: unknown) {
    if (
      res.headersSent ||
      res.getHeader("content-encoding") ||
      body === undefined ||
      body === null ||
      Buffer.isBuffer(body) ||
      body instanceof Uint8Array
    ) {
      return originalSend(body);
    }

    const contentType = String(res.getHeader("content-type") || "");
    if (!COMPRESSIBLE_CONTENT_TYPE.test(contentType)) {
      return originalSend(body);
    }

    const bodyString = typeof body === "string" ? body : JSON.stringify(body);
    if (!bodyString || Buffer.byteLength(bodyString, "utf8") < COMPRESSION_THRESHOLD_BYTES) {
      return originalSend(body);
    }

    const rawBuffer = Buffer.from(bodyString, "utf8");
    brotliCompress(rawBuffer, BROTLI_FAST_OPTIONS)
      .then((compressed: Buffer) => {
        if (res.headersSent) return;
        res.vary("Accept-Encoding");
        if (compressed.length >= rawBuffer.length) {
          originalSend(body);
          return;
        }
        res.setHeader("content-encoding", "br");
        res.setHeader("content-length", compressed.length.toString());
        originalSend(compressed);
      })
      .catch((error: unknown) => {
        logError("Brotli compression failed", error);
        if (!res.headersSent) {
          originalSend(body);
        }
      });

    return res;
  };

  next();
}
