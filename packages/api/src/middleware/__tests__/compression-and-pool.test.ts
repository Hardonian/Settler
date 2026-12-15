import express from "express";
import request from "supertest";
import zlib from "node:zlib";
import {
  BROTLI_FAST_OPTIONS,
  brotliCompressionMiddleware,
  compressionMiddleware,
} from "../compression";
import { pool } from "../../db";

describe("API compression middleware & DB pool resilience", () => {
  it("uses fast Brotli quality 4 in text mode instead of blocking quality 11", () => {
    expect(BROTLI_FAST_OPTIONS.params?.[zlib.constants.BROTLI_PARAM_QUALITY]).toBe(4);
    expect(BROTLI_FAST_OPTIONS.params?.[zlib.constants.BROTLI_PARAM_MODE]).toBe(
      zlib.constants.BROTLI_MODE_TEXT
    );
  });

  it("compresses large JSON with Brotli once and sets Vary: Accept-Encoding", async () => {
    const app = express();
    app.use(compressionMiddleware);
    app.use(brotliCompressionMiddleware);
    app.get("/large", (_req, res) => {
      res.json({
        items: Array.from({ length: 120 }, (_, i) => ({
          id: `tx_${i}`,
          description: "deterministic settlement audit proofpack record",
          amountCents: 1000 + i,
        })),
      });
    });

    const res = await request(app).get("/large").set("Accept-Encoding", "gzip, deflate, br");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(String(res.headers["vary"] || "").toLowerCase()).toContain("accept-encoding");
    expect(Array.isArray(res.body.items)).toBe(true);
    expect(res.body.items).toHaveLength(120);
  });

  it("falls back to Gzip when client accepts gzip but not br", async () => {
    const app = express();
    app.use(compressionMiddleware);
    app.use(brotliCompressionMiddleware);
    app.get("/large", (_req, res) => {
      res.json({ payload: "settler-reconciliation-".repeat(200) });
    });

    const res = await request(app).get("/large").set("Accept-Encoding", "gzip");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.body.payload).toContain("settler-reconciliation-");
  });

  it("passes binary Buffer responses through untouched without JSON stringification", async () => {
    const app = express();
    app.use(compressionMiddleware);
    app.use(brotliCompressionMiddleware);
    const rawBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, ...Array(2048).fill(0xab)]);
    app.get("/binary", (_req, res) => {
      res.setHeader("content-type", "application/octet-stream");
      res.send(rawBytes);
    });

    const res = await request(app)
      .get("/binary")
      .set("Accept-Encoding", "gzip, br")
      .buffer(true)
      .parse((resStream: NodeJS.ReadableStream, cb: (err: Error | null, body: Buffer) => void) => {
        const chunks: Buffer[] = [];
        resStream.on("data", (chunk: Buffer) => chunks.push(chunk));
        resStream.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(Buffer.compare(res.body, rawBytes)).toBe(0);
  });

  it("does not crash the process when pg.Pool emits an idle client error", () => {
    const exitSpy = jest.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit should not be called");
    }) as never);
    try {
      expect(() => pool.emit("error", new Error("PgBouncer idle recycle"))).not.toThrow();
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
    }
  });
});
