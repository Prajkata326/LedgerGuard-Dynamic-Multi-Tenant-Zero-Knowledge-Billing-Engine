import { Schema } from "mongoose";

export const chargeSchema = new Schema({
  amountMinor: { type: Number, required: true, min: 1 },
  currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
  customerId: { type: String, required: true, maxlength: 120 },
  description: { type: String, maxlength: 500 },
  idempotencyKey: { type: String, required: true },
  createdBy: { type: String, required: true },
  refundedMinor: { type: Number, default: 0, min: 0 },
}, { timestamps: true, versionKey: false });

export const customerSchema = new Schema({
  customerId: { type: String, required: true, unique: true, maxlength: 120 },
  name: { type: String, required: true, trim: true, maxlength: 160 },
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
  createdBy: { type: String, required: true },
}, { timestamps: true, versionKey: false });

export const customerIdempotencySchema = new Schema({
  key: { type: String, required: true, unique: true },
  requestHash: { type: String, required: true },
  customerId: { type: String, required: true },
}, { timestamps: true, versionKey: false });

export const idempotencySchema = new Schema({
  key: { type: String, required: true, unique: true },
  requestHash: { type: String, required: true },
  chargeId: { type: Schema.Types.ObjectId, required: true },
}, { timestamps: true, versionKey: false });

export const refundSchema = new Schema({
  chargeId: { type: Schema.Types.ObjectId, required: true, index: true },
  amountMinor: { type: Number, required: true, min: 1 },
  currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
  reason: { type: String, maxlength: 300 },
  idempotencyKey: { type: String, required: true },
  createdBy: { type: String, required: true },
}, { timestamps: true, versionKey: false });

export const refundIdempotencySchema = new Schema({
  key: { type: String, required: true, unique: true },
  requestHash: { type: String, required: true },
  refundId: { type: Schema.Types.ObjectId, required: true },
}, { timestamps: true, versionKey: false });

export const subscriptionSchema = new Schema({
  customerId: { type: String, required: true, maxlength: 120 },
  planName: { type: String, required: true, maxlength: 120 },
  amountMinor: { type: Number, required: true, min: 1 },
  currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
  interval: { type: String, required: true, enum: ["month", "year"] },
  status: { type: String, required: true, enum: ["active", "canceled"], default: "active" },
  currentPeriodStart: { type: Date, required: true },
  currentPeriodEnd: { type: Date, required: true },
  canceledAt: { type: Date },
  idempotencyKey: { type: String, required: true },
  createdBy: { type: String, required: true },
}, { timestamps: true, versionKey: false });

export const subscriptionIdempotencySchema = new Schema({
  key: { type: String, required: true, unique: true },
  requestHash: { type: String, required: true },
  subscriptionId: { type: Schema.Types.ObjectId, required: true },
}, { timestamps: true, versionKey: false });

export function tenantModels(connection: import("mongoose").Connection) {
  return {
    Customer: connection.model("Customer", customerSchema),
    CustomerIdempotency: connection.model("CustomerIdempotency", customerIdempotencySchema),
    Charge: connection.model("Charge", chargeSchema),
    Idempotency: connection.model("Idempotency", idempotencySchema),
    Refund: connection.model("Refund", refundSchema),
    RefundIdempotency: connection.model("RefundIdempotency", refundIdempotencySchema),
    Subscription: connection.model("Subscription", subscriptionSchema),
    SubscriptionIdempotency: connection.model("SubscriptionIdempotency", subscriptionIdempotencySchema),
  };
}
