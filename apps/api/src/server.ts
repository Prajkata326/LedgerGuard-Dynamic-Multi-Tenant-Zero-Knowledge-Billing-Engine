import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { Redis } from "ioredis";
import { authenticate } from "./auth.js";
import { config } from "./config.js";
import { closeTenantConnections } from "./db/tenant-connection.js";
import { billingRouter } from "./billing/routes.js";

const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2, enableReadyCheck: true });
redis.on("error", (error: Error) => console.error("Redis connection error", error.message));

const app = express();
app.disable("x-powered-by");
app.use(helmet());
app.use(cors({ origin: config.WEB_ORIGIN, methods: ["GET", "POST"], allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key"], exposedHeaders: ["X-Request-Id"] }));
app.use((req, res, next) => {
  const requestId = randomUUID();
  const startedAt = process.hrtime.bigint();
  res.setHeader("X-Request-Id", requestId);
  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    console.info(JSON.stringify({
      level: "info",
      event: "http_request",
      requestId,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs: Math.round(durationMs * 10) / 10,
    }));
  });
  next();
});
app.use(express.json({ limit: "32kb", strict: true }));
app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.get("/health/ready", async (_req, res) => {
  try {
    await redis.ping();
    return res.json({ status: "ready", dependencies: { redis: "ok" } });
  } catch {
    return res.status(503).json({ status: "not_ready", dependencies: { redis: "unavailable" } });
  }
});
app.use("/v1", rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false }));
app.use("/v1", authenticate);
app.use("/v1/billing", billingRouter(redis));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number" ? error.status : 500;
  console.error(JSON.stringify({
    level: "error",
    event: "request_error",
    requestId: res.getHeader("X-Request-Id"),
    statusCode: status,
    errorName: error instanceof Error ? error.name : "UnknownError",
  }));
  res.status(status).json({ error: status < 500 && error instanceof Error ? error.message : "Internal server error" });
});

const server = app.listen(config.API_PORT, () => console.log(`LedgerGuard API listening on :${config.API_PORT}`));

async function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down`);
  server.close(async () => {
    await Promise.all([redis.quit().catch(() => undefined), closeTenantConnections()]);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
