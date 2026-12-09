import "dotenv/config";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  WEB_ORIGIN: z.string().url().default("http://localhost:5173"),
  JWT_ISSUER: z.string().min(1).default("ledgerguard"),
  JWT_AUDIENCE: z.string().min(1).default("ledgerguard-api"),
  JWT_PUBLIC_KEY_PATH: z.string().min(1).default("./keys/jwt-public.pem"),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  TENANT_DATABASE_URIS: z.string().default("{}"),
  TENANT_DATABASE_URIS_FILE: z.string().min(1).optional(),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) throw new Error(`Invalid environment: ${parsed.error.message}`);

const tenantUrisFile = parsed.data.TENANT_DATABASE_URIS_FILE;
if (tenantUrisFile && process.env.TENANT_DATABASE_URIS !== undefined) {
  throw new Error("Configure either TENANT_DATABASE_URIS or TENANT_DATABASE_URIS_FILE, not both");
}

let tenantRegistryJson: string;
if (tenantUrisFile) {
  try {
    tenantRegistryJson = readFileSync(tenantUrisFile, "utf8");
  } catch {
    throw new Error("Could not read tenant registry file configured by TENANT_DATABASE_URIS_FILE");
  }
} else {
  tenantRegistryJson = parsed.data.TENANT_DATABASE_URIS;
}

let tenantUris: Record<string, string>;
try {
  tenantUris = z.record(z.string().min(1), z.string().url()).parse(JSON.parse(tenantRegistryJson));
} catch {
  throw new Error("Tenant registry must be a JSON map of organization IDs to MongoDB URIs");
}

export const config = { ...parsed.data, tenantUris };

export async function loadJwtPublicKey() {
  const pem = await readFile(config.JWT_PUBLIC_KEY_PATH, "utf8");
  return pem;
}
