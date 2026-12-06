import { createHash, randomUUID } from "node:crypto";
import { Router } from "express";
import type { Connection } from "mongoose";
import type { Redis } from "ioredis";
import { z } from "zod";
import { getTenantConnection } from "../db/tenant-connection.js";
import { tenantModels } from "./models.js";

const chargeInput = z.object({
  amountMinor: z.number().int().positive().max(100_000_000),
  currency: z.string().regex(/^[A-Za-z]{3}$/).transform((value) => value.toUpperCase()),
  customerId: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
}).strict();

const subscriptionInput = z.object({
  customerId: z.string().trim().min(1).max(120),
  planName: z.string().trim().min(1).max(120),
  amountMinor: z.number().int().positive().max(100_000_000),
  currency: z.string().regex(/^[A-Za-z]{3}$/).transform((value) => value.toUpperCase()),
  interval: z.enum(["month", "year"]),
}).strict();

const customerInput = z.object({
  name: z.string().trim().min(1).max(160),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
}).strict();

const releaseLock = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function addBillingInterval(start: Date, interval: "month" | "year") {
  const end = new Date(start);
  const day = end.getUTCDate();
  end.setUTCDate(1);
  if (interval === "month") end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCFullYear(end.getUTCFullYear() + 1);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end;
}

export function billingRouter(redis: Redis) {
  const router = Router();

  router.post("/customers", async (req, res, next) => {
    const parsed = customerInput.safeParse(req.body);
    const key = req.header("idempotency-key")?.trim();
    if (!parsed.success) return res.status(400).json({ error: "Invalid customer", details: parsed.error.flatten() });
    if (!key || key.length > 128) return res.status(400).json({ error: "A 1-128 character Idempotency-Key header is required" });

    const { organizationId, subject } = req.auth!;
    const requestHash = createHash("sha256").update(JSON.stringify(parsed.data)).digest("hex");
    const redisKey = `ledgerguard:customer-lock:${organizationId}:${createHash("sha256").update(key).digest("hex")}`;
    const lockToken = randomUUID();
    let locked = false;
    let connection: Connection | undefined;
    try {
      locked = (await redis.set(redisKey, lockToken, "PX", 15000, "NX")) === "OK";
      if (!locked) return res.status(409).json({ error: "A request with this idempotency key is in progress; retry shortly" });
      connection = getTenantConnection(organizationId);
      await connection.asPromise();
      const { Customer, CustomerIdempotency } = tenantModels(connection);
      await Promise.all([Customer.init(), CustomerIdempotency.init()]);
      const existing = await CustomerIdempotency.findOne({ key }).lean();
      if (existing) {
        if (existing.requestHash !== requestHash) return res.status(409).json({ error: "Idempotency key was already used with different customer details" });
        const customer = await Customer.findOne({ customerId: existing.customerId }).lean();
        if (!customer) return res.status(500).json({ error: "Customer idempotency record is inconsistent" });
        return res.status(200).json({ customer, replayed: true });
      }

      const session = await connection.startSession();
      const customerId = `cus_${randomUUID()}`;
      let customer: Record<string, unknown> | undefined;
      try {
        await session.withTransaction(async () => {
          const [created] = await Customer.create([{ ...parsed.data, customerId, createdBy: subject }], { session });
          if (!created) throw new Error("Customer creation failed");
          await CustomerIdempotency.create([{ key, requestHash, customerId }], { session });
          customer = created.toObject();
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      } finally { await session.endSession(); }
      return res.status(201).json({ customer, replayed: false });
    } catch (error) {
      if (connection && typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
        const { Customer, CustomerIdempotency } = tenantModels(connection);
        const existing = await CustomerIdempotency.findOne({ key }).lean();
        if (existing?.requestHash === requestHash) {
          const customer = await Customer.findOne({ customerId: existing.customerId }).lean();
          if (customer) return res.status(200).json({ customer, replayed: true });
        }
        if (existing) return res.status(409).json({ error: "Idempotency key was already used with different customer details" });
      }
      return next(error);
    } finally {
      if (locked) await redis.eval(releaseLock, 1, redisKey, lockToken).catch(() => undefined);
    }
  });

  router.get("/customers", async (req, res, next) => {
    const query = z.object({
      page: z.coerce.number().int().min(1).max(1_000_000).default(1),
      limit: z.coerce.number().int().min(1).max(50).default(20),
      q: z.string().trim().max(160).optional(),
    }).safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: "Invalid customer query", details: query.error.flatten() });
    try {
      const connection = getTenantConnection(req.auth!.organizationId);
      await connection.asPromise();
      const { Customer } = tenantModels(connection);
      const { page, limit, q } = query.data;
      const filter = q ? { $or: [
        { name: { $regex: escapeRegex(q), $options: "i" } },
        { email: { $regex: escapeRegex(q), $options: "i" } },
      ] } : {};
      const [total, customers] = await Promise.all([
        Customer.countDocuments(filter),
        Customer.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ]);
      return res.json({ page, limit, total, pages: Math.ceil(total / limit), customers });
    } catch (error) { return next(error); }
  });

  router.post("/subscriptions", async (req, res, next) => {
    const parsed = subscriptionInput.safeParse(req.body);
    const key = req.header("idempotency-key")?.trim();
    if (!parsed.success) return res.status(400).json({ error: "Invalid subscription", details: parsed.error.flatten() });
    if (!key || key.length > 128) return res.status(400).json({ error: "A 1-128 character Idempotency-Key header is required" });

    const { organizationId, subject } = req.auth!;
    const requestHash = createHash("sha256").update(JSON.stringify(parsed.data)).digest("hex");
    const redisKey = `ledgerguard:subscription-lock:${organizationId}:${createHash("sha256").update(key).digest("hex")}`;
    const lockToken = randomUUID();
    let locked = false;
    let connection: Connection | undefined;
    try {
      locked = (await redis.set(redisKey, lockToken, "PX", 15000, "NX")) === "OK";
      if (!locked) return res.status(409).json({ error: "A request with this idempotency key is in progress; retry shortly" });

      connection = getTenantConnection(organizationId);
      await connection.asPromise();
      const { Subscription, SubscriptionIdempotency } = tenantModels(connection);
      await Promise.all([Subscription.init(), SubscriptionIdempotency.init()]);
      const existing = await SubscriptionIdempotency.findOne({ key }).lean();
      if (existing) {
        if (existing.requestHash !== requestHash) return res.status(409).json({ error: "Idempotency key was already used with different subscription details" });
        const subscription = await Subscription.findById(existing.subscriptionId).lean();
        if (!subscription) return res.status(500).json({ error: "Subscription idempotency record is inconsistent" });
        return res.status(200).json({ subscription, replayed: true });
      }

      const now = new Date();
      const session = await connection.startSession();
      let subscription: Record<string, unknown> | undefined;
      try {
        await session.withTransaction(async () => {
          const [created] = await Subscription.create([{
            ...parsed.data,
            status: "active",
            currentPeriodStart: now,
            currentPeriodEnd: addBillingInterval(now, parsed.data.interval),
            idempotencyKey: key,
            createdBy: subject,
          }], { session });
          if (!created) throw new Error("Subscription creation failed");
          await SubscriptionIdempotency.create([{ key, requestHash, subscriptionId: created._id }], { session });
          subscription = created.toObject();
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      } finally {
        await session.endSession();
      }
      return res.status(201).json({ subscription, replayed: false, note: "Subscription record created; no payment processor or recurring collection was started." });
    } catch (error) {
      if (connection && typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
        const { Subscription, SubscriptionIdempotency } = tenantModels(connection);
        const existing = await SubscriptionIdempotency.findOne({ key }).lean();
        if (existing?.requestHash === requestHash) {
          const subscription = await Subscription.findById(existing.subscriptionId).lean();
          if (subscription) return res.status(200).json({ subscription, replayed: true });
        }
        if (existing) return res.status(409).json({ error: "Idempotency key was already used with different subscription details" });
      }
      return next(error);
    } finally {
      if (locked) await redis.eval(releaseLock, 1, redisKey, lockToken).catch(() => undefined);
    }
  });

  router.get("/subscriptions", async (req, res, next) => {
    const query = z.object({
      page: z.coerce.number().int().min(1).max(1_000_000).default(1),
      limit: z.coerce.number().int().min(1).max(50).default(20),
      status: z.enum(["active", "canceled"]).optional(),
    }).safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: "Invalid subscription query", details: query.error.flatten() });

    try {
      const connection = getTenantConnection(req.auth!.organizationId);
      await connection.asPromise();
      const { Subscription } = tenantModels(connection);
      const { page, limit, status } = query.data;
      const filter = status ? { status } : {};
      const [total, subscriptions] = await Promise.all([
        Subscription.countDocuments(filter),
        Subscription.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ]);
      return res.json({
        page, limit, total, pages: Math.ceil(total / limit),
        subscriptions: subscriptions.map((subscription) => ({
          id: String(subscription._id), customerId: subscription.customerId, planName: subscription.planName,
          amountMinor: subscription.amountMinor, currency: subscription.currency, interval: subscription.interval,
          status: subscription.status, currentPeriodStart: subscription.currentPeriodStart,
          currentPeriodEnd: subscription.currentPeriodEnd,
          canceledAt: subscription.canceledAt ?? null, createdAt: subscription.createdAt,
        })),
      });
    } catch (error) { return next(error); }
  });

  router.post("/subscriptions/:id/cancel", async (req, res, next) => {
    if (!/^[a-f\d]{24}$/i.test(req.params.id ?? "")) return res.status(400).json({ error: "Invalid subscription ID" });

    try {
      const connection = getTenantConnection(req.auth!.organizationId);
      await connection.asPromise();
      const { Subscription } = tenantModels(connection);
      const subscription = await Subscription.findById(req.params.id);
      if (!subscription) return res.status(404).json({ error: "Subscription not found for this tenant" });
      if (subscription.status === "active") {
        subscription.status = "canceled";
        subscription.canceledAt = new Date();
        await subscription.save();
      }
      return res.json({ subscription, note: "Cancellation immediately updates the subscription record; no payment processor was contacted and no prorated refund was issued." });
    } catch (error) { return next(error); }
  });

  router.post("/refunds", async (req, res, next) => {
    const parsed = z.object({
      chargeId: z.string().regex(/^[a-f\d]{24}$/i),
      amountMinor: z.number().int().positive().max(100_000_000),
      reason: z.string().trim().max(300).optional(),
    }).strict().safeParse(req.body);
    const key = req.header("idempotency-key")?.trim();
    if (!parsed.success) return res.status(400).json({ error: "Invalid refund record", details: parsed.error.flatten() });
    if (!key || key.length > 128) return res.status(400).json({ error: "A 1-128 character Idempotency-Key header is required" });

    const { organizationId, subject } = req.auth!;
    const requestHash = createHash("sha256").update(JSON.stringify(parsed.data)).digest("hex");
    const redisKey = `ledgerguard:refund-lock:${organizationId}:${createHash("sha256").update(key).digest("hex")}`;
    const lockToken = randomUUID();
    let locked = false;
    let connection: Connection | undefined;
    try {
      locked = (await redis.set(redisKey, lockToken, "PX", 15000, "NX")) === "OK";
      if (!locked) return res.status(409).json({ error: "A request with this idempotency key is in progress; retry shortly" });

      connection = getTenantConnection(organizationId);
      await connection.asPromise();
      const { Charge, Refund, RefundIdempotency } = tenantModels(connection);
      await Promise.all([Charge.init(), Refund.init(), RefundIdempotency.init()]);
      const existing = await RefundIdempotency.findOne({ key }).lean();
      if (existing) {
        if (existing.requestHash !== requestHash) return res.status(409).json({ error: "Idempotency key was already used with a different refund" });
        const refund = await Refund.findById(existing.refundId).lean();
        if (!refund) return res.status(500).json({ error: "Refund idempotency record is inconsistent" });
        return res.status(200).json({ refund, replayed: true });
      }

      const session = await connection.startSession();
      let refund: Record<string, unknown> | undefined;
      try {
        await session.withTransaction(async () => {
          const charge = await Charge.findById(parsed.data.chargeId).session(session);
          if (!charge) throw Object.assign(new Error("Charge not found for this tenant"), { status: 404 });
          const updated = await Charge.findOneAndUpdate({
            _id: charge._id,
            $expr: { $lte: [{ $add: [{ $ifNull: ["$refundedMinor", 0] }, parsed.data.amountMinor] }, "$amountMinor"] },
          }, { $inc: { refundedMinor: parsed.data.amountMinor } }, { session, new: false });
          if (!updated) throw Object.assign(new Error("Refund amount exceeds the remaining charge balance"), { status: 409 });

          const [created] = await Refund.create([{
            chargeId: charge._id,
            amountMinor: parsed.data.amountMinor,
            currency: charge.currency,
            reason: parsed.data.reason,
            idempotencyKey: key,
            createdBy: subject,
          }], { session });
          if (!created) throw new Error("Refund record creation failed");
          await RefundIdempotency.create([{ key, requestHash, refundId: created._id }], { session });
          refund = created.toObject();
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      } finally {
        await session.endSession();
      }
      return res.status(201).json({ refund, replayed: false, note: "Accounting record created; no payment processor was contacted." });
    } catch (error) {
      if (connection && typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
        const { Refund, RefundIdempotency } = tenantModels(connection);
        const existing = await RefundIdempotency.findOne({ key }).lean();
        if (existing?.requestHash === requestHash) {
          const refund = await Refund.findById(existing.refundId).lean();
          if (refund) return res.status(200).json({ refund, replayed: true });
        }
        if (existing) return res.status(409).json({ error: "Idempotency key was already used with a different refund" });
      }
      return next(error);
    } finally {
      if (locked) await redis.eval(releaseLock, 1, redisKey, lockToken).catch(() => undefined);
    }
  });

  router.get("/refunds", async (req, res, next) => {
    const query = z.object({
      page: z.coerce.number().int().min(1).max(1_000_000).default(1),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }).safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: "Invalid pagination", details: query.error.flatten() });

    let connection: Connection | undefined;
    try {
      connection = getTenantConnection(req.auth!.organizationId);
      await connection.asPromise();
      const { Refund } = tenantModels(connection);
      const { page, limit } = query.data;
      const [total, refunds] = await Promise.all([
        Refund.countDocuments({}),
        Refund.find({}).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ]);
      return res.json({
        page, limit, total, pages: Math.ceil(total / limit),
        refunds: refunds.map((refund) => ({
          id: String(refund._id), chargeId: String(refund.chargeId), amountMinor: refund.amountMinor,
          currency: refund.currency, reason: refund.reason ?? "", createdAt: refund.createdAt,
        })),
      });
    } catch (error) { return next(error); }
  });

  router.get("/charges", async (req, res, next) => {
    const query = z.object({
      page: z.coerce.number().int().min(1).max(1_000_000).default(1),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }).safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: "Invalid pagination", details: query.error.flatten() });

    let connection: Connection | undefined;
    try {
      connection = getTenantConnection(req.auth!.organizationId);
      await connection.asPromise();
      const { Charge } = tenantModels(connection);
      const { page, limit } = query.data;
      const [total, charges] = await Promise.all([
        Charge.countDocuments({}),
        Charge.find({}).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ]);
      return res.json({
        page, limit, total, pages: Math.ceil(total / limit),
        charges: charges.map((charge) => ({
          id: String(charge._id), customerId: charge.customerId, description: charge.description ?? "Charge",
          amountMinor: charge.amountMinor, currency: charge.currency, createdAt: charge.createdAt,
        })),
      });
    } catch (error) { return next(error); }
  });

  router.get("/analytics", async (req, res, next) => {
    const period = req.query.period === undefined ? "7d" : req.query.period;
    if (period !== "7d" && period !== "24h" && period !== "30d") return res.status(400).json({ error: "period must be 24h, 7d, or 30d" });
    try {
      const connection = getTenantConnection(req.auth!.organizationId);
      await connection.asPromise();
      const { Refund, Subscription } = tenantModels(connection);
      const now = new Date();
      const start = new Date(now);
      if (period === "24h") start.setTime(now.getTime() - 24 * 60 * 60 * 1000);
      else {
        start.setUTCHours(0, 0, 0, 0);
        start.setUTCDate(start.getUTCDate() - (period === "30d" ? 29 : 6));
      }
      const [refunds, activeSubscriptions, canceledSubscriptionCount] = await Promise.all([
        Refund.aggregate([
          { $match: { createdAt: { $gte: start, $lte: now } } },
          { $group: { _id: "$currency", refundCount: { $sum: 1 }, totalMinor: { $sum: "$amountMinor" } } },
          { $sort: { _id: 1 } },
        ]),
        Subscription.aggregate([
          { $match: { status: "active" } },
          { $group: { _id: { currency: "$currency", interval: "$interval" }, count: { $sum: 1 }, totalMinor: { $sum: "$amountMinor" } } },
          { $sort: { "_id.currency": 1, "_id.interval": 1 } },
        ]),
        Subscription.countDocuments({ status: "canceled" }),
      ]);
      return res.json({
        organizationId: req.auth!.organizationId,
        period,
        start: start.toISOString(),
        generatedAt: now.toISOString(),
        refunds: {
          count: refunds.reduce((sum, item) => sum + item.refundCount, 0),
          currencies: refunds.map((item) => ({ currency: item._id, count: item.refundCount, totalMinor: item.totalMinor })),
        },
        subscriptions: {
          activeCount: activeSubscriptions.reduce((sum, item) => sum + item.count, 0),
          canceledCount: canceledSubscriptionCount,
          commitments: activeSubscriptions.map((item) => ({ currency: item._id.currency, interval: item._id.interval, count: item.count, totalMinor: item.totalMinor })),
        },
        note: "Refunds are internal accounting records. Subscription commitments are scheduled amounts; no payment collection or processor status is represented.",
      });
    } catch (error) { return next(error); }
  });

  router.post("/charges", async (req, res, next) => {
    const parsed = chargeInput.safeParse(req.body);
    const key = req.header("idempotency-key")?.trim();
    if (!parsed.success) return res.status(400).json({ error: "Invalid charge", details: parsed.error.flatten() });
    if (!key || key.length > 128) return res.status(400).json({ error: "A 1-128 character Idempotency-Key header is required" });

    const { organizationId, subject } = req.auth!;
    const requestHash = createHash("sha256").update(JSON.stringify(parsed.data)).digest("hex");
    const redisKey = `ledgerguard:lock:${organizationId}:${createHash("sha256").update(key).digest("hex")}`;
    const lockToken = randomUUID();
    let locked = false;
    let connection: Connection | undefined;
    try {
      locked = (await redis.set(redisKey, lockToken, "PX", 15000, "NX")) === "OK";
      if (!locked) return res.status(409).json({ error: "A request with this idempotency key is in progress; retry shortly" });

      connection = getTenantConnection(organizationId);
      await connection.asPromise();
      const { Charge, Idempotency } = tenantModels(connection);
      await Promise.all([Charge.init(), Idempotency.init()]);
      const existing = await Idempotency.findOne({ key }).lean();
      if (existing) {
        if (existing.requestHash !== requestHash) return res.status(409).json({ error: "Idempotency key was already used with a different request" });
        const charge = await Charge.findById(existing.chargeId).lean();
        if (!charge) return res.status(500).json({ error: "Idempotency record is inconsistent" });
        return res.status(200).json({ charge, replayed: true });
      }

      const session = await connection.startSession();
      let charge: Record<string, unknown> | undefined;
      try {
        await session.withTransaction(async () => {
          const [created] = await Charge.create([{ ...parsed.data, idempotencyKey: key, createdBy: subject }], { session });
          if (!created) throw new Error("Charge creation failed");
          await Idempotency.create([{ key, requestHash, chargeId: created._id }], { session });
          charge = created.toObject();
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      } finally {
        await session.endSession();
      }
      return res.status(201).json({ charge, replayed: false });
    } catch (error) {
      if (connection && typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
        const { Charge, Idempotency } = tenantModels(connection);
        const existing = await Idempotency.findOne({ key }).lean();
        if (existing?.requestHash === requestHash) {
          const charge = await Charge.findById(existing.chargeId).lean();
          if (charge) return res.status(200).json({ charge, replayed: true });
        }
        if (existing) return res.status(409).json({ error: "Idempotency key was already used with a different request" });
      }
      return next(error);
    } finally {
      if (locked) await redis.eval(releaseLock, 1, redisKey, lockToken).catch(() => undefined);
    }
  });

  router.get("/summary", async (req, res, next) => {
    const period = req.query.period === undefined ? "7d" : req.query.period;
    if (period !== "7d" && period !== "24h" && period !== "30d") return res.status(400).json({ error: "period must be 24h, 7d, or 30d" });

    let connection: Connection | undefined;
    try {
      connection = getTenantConnection(req.auth!.organizationId);
      await connection.asPromise();
      const { Charge } = tenantModels(connection);

      const now = new Date();
      const start = new Date(now);
      if (period === "24h") start.setTime(now.getTime() - 24 * 60 * 60 * 1000);
      else {
        start.setUTCHours(0, 0, 0, 0);
        start.setUTCDate(start.getUTCDate() - (period === "30d" ? 29 : 6));
      }

      const filter = { createdAt: { $gte: start, $lte: now } };
      const bucketId = period === "24h"
        ? { $dateTrunc: { date: "$createdAt", unit: "hour", binSize: 4, timezone: "UTC" } }
        : { $dateTrunc: { date: "$createdAt", unit: "day", timezone: "UTC" } };
      const [byCurrency, byBucket, chargeCount, customerIds, charges] = await Promise.all([
        Charge.aggregate([
          { $match: filter },
          { $group: { _id: "$currency", chargeCount: { $sum: 1 }, totalMinor: { $sum: "$amountMinor" } } },
          { $sort: { _id: 1 } },
        ]),
        Charge.aggregate([
          { $match: filter },
          { $group: { _id: { bucket: bucketId, currency: "$currency" }, chargeCount: { $sum: 1 }, totalMinor: { $sum: "$amountMinor" } } },
          { $sort: { "_id.bucket": 1 } },
        ]),
        Charge.countDocuments(filter),
        Charge.distinct("customerId", filter),
        Charge.find(filter).sort({ createdAt: -1 }).limit(8).lean(),
      ]);
      const buckets = new Map<string, { bucket: string; chargeCount: number; currencies: Record<string, number> }>();
      for (const item of byBucket) {
        const bucketKey = new Date(item._id.bucket).toISOString();
        const bucket = buckets.get(bucketKey) ?? { bucket: bucketKey, chargeCount: 0, currencies: {} };
        bucket.chargeCount += item.chargeCount;
        bucket.currencies[item._id.currency] = item.totalMinor;
        buckets.set(bucketKey, bucket);
      }
      const recentCharges = charges.map((charge) => ({
        id: String(charge._id), customerId: charge.customerId, description: charge.description ?? "Charge",
        amountMinor: charge.amountMinor, currency: charge.currency, createdAt: charge.createdAt,
      }));

      return res.json({
        organizationId: req.auth!.organizationId,
        period, start: start.toISOString(), generatedAt: now.toISOString(),
        chargeCount,
        customerCount: customerIds.length,
        currencies: byCurrency.map((item) => ({ currency: item._id, chargeCount: item.chargeCount, totalMinor: item.totalMinor })),
        timeSeries: [...buckets.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
        recentCharges,
      });
    } catch (error) { return next(error); }
  });

  return router;
}
