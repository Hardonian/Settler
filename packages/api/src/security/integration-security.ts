/**
 * Integration Security Module
 *
 * Provides credential encryption, webhook signature validation,
 * quota enforcement, and health monitoring for integrations
 *
 * Priority: P0 (CRITICAL - Integration security)
 */

import { createClient } from "@supabase/supabase-js";
import * as crypto from "crypto";
import { logError } from "../utils/logger";

const HEX_64_CHAR_PATTERN = /^[0-9a-f]{64}$/i;
const HEX_PATTERN = /^[0-9a-f]+$/i;

function assertValidEncryptionKey(encryptionKey: string): void {
  if (!HEX_64_CHAR_PATTERN.test(encryptionKey)) {
    throw new Error("Invalid encryption key: expected 32-byte hex string");
  }
}

function normalizeSignature(signature: string, algorithm: "sha256" | "sha512"): string {
  const normalized = signature.trim().toLowerCase();
  const expectedPrefix = `${algorithm}=`;
  if (normalized.startsWith(expectedPrefix)) {
    return normalized.slice(expectedPrefix.length);
  }
  return normalized;
}

export interface IntegrationCredential {
  id: string;
  tenantId: string;
  integrationId: string;
  credentialType: "oauth_token" | "api_key" | "webhook_secret" | "api_secret";
  encryptedCredential: string;
  scopes?: string[];
  expiresAt?: Date | undefined;
  status: "active" | "expired" | "revoked" | "error";
}

/**
 * Encrypt credential using AES-256-GCM (12-byte nonce + optional tenant/integration AAD)
 * In production, back keys with KMS/HSM envelope wrapping.
 */
export function encryptCredential(
  credential: string,
  encryptionKey: string,
  aad?: string
): { encrypted: string; iv: string; tag: string } {
  assertValidEncryptionKey(encryptionKey);
  const algorithm = "aes-256-gcm";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(algorithm, Buffer.from(encryptionKey, "hex"), iv);
  if (aad) {
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }

  let encrypted = cipher.update(credential, "utf8", "hex");
  encrypted += cipher.final("hex");

  const tag = cipher.getAuthTag();

  return {
    encrypted,
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
  };
}

/**
 * Decrypt credential using AES-256-GCM (supports 12-byte and legacy 16-byte IVs + optional AAD)
 */
export function decryptCredential(
  encrypted: string,
  iv: string,
  tag: string,
  encryptionKey: string,
  aad?: string
): string {
  assertValidEncryptionKey(encryptionKey);
  if (!HEX_PATTERN.test(iv) || !HEX_PATTERN.test(tag) || !HEX_PATTERN.test(encrypted)) {
    throw new Error("Invalid encrypted payload: expected hex-encoded cipher data");
  }
  const algorithm = "aes-256-gcm";
  const decipher = crypto.createDecipheriv(
    algorithm,
    Buffer.from(encryptionKey, "hex"),
    Buffer.from(iv, "hex")
  );
  if (aad) {
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }

  decipher.setAuthTag(Buffer.from(tag, "hex"));

  let decrypted = decipher.update(encrypted, "hex", "utf8");
  decrypted += decipher.final("utf8");

  return decrypted;
}

/**
 * Validate webhook signature (HMAC)
 */
export function validateWebhookSignature(
  payload: string,
  signature: string,
  secret: string,
  algorithm: "sha256" | "sha512" = "sha256"
): boolean {
  const normalizedSignature = normalizeSignature(signature, algorithm);
  if (!HEX_PATTERN.test(normalizedSignature)) {
    return false;
  }

  const hmac = crypto.createHmac(algorithm, secret);
  hmac.update(payload);
  const computedSignature = hmac.digest("hex");

  // Constant-time comparison
  if (computedSignature.length !== normalizedSignature.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < computedSignature.length; i++) {
    result |= computedSignature.charCodeAt(i) ^ normalizedSignature.charCodeAt(i);
  }

  return result === 0;
}

/**
 * Validate webhook timestamp (prevent replay attacks)
 */
export function validateWebhookTimestamp(timestamp: number, maxAgeSeconds: number = 300): boolean {
  if (!Number.isFinite(timestamp) || timestamp <= 0 || !Number.isFinite(maxAgeSeconds)) {
    return false;
  }

  const now = Math.floor(Date.now() / 1000);
  const age = now - timestamp;

  return age >= 0 && age <= maxAgeSeconds;
}

/**
 * Get integration credential from database
 */
export async function getIntegrationCredential(
  supabaseUrl: string,
  supabaseServiceKey: string,
  tenantId: string,
  integrationId: string,
  credentialType: "oauth_token" | "api_key" | "webhook_secret" | "api_secret"
): Promise<IntegrationCredential | null> {
  try {
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const { data, error } = await supabase
      .from("integration_credentials")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("integration_id", integrationId)
      .eq("credential_type", credentialType)
      .eq("status", "active")
      .single();

    if (error || !data) {
      return null;
    }

    return {
      id: data.id,
      tenantId: data.tenant_id,
      integrationId: data.integration_id,
      credentialType: data.credential_type,
      encryptedCredential: data.encrypted_credential,
      scopes: data.scopes,
      ...(data.expires_at && { expiresAt: new Date(data.expires_at) }),
      status: data.status,
    };
  } catch (error: unknown) {
    logError("Error getting integration credential", error);
    return null;
  }
}

/**
 * Check integration quota
 */
export async function checkIntegrationQuota(
  supabaseUrl: string,
  supabaseServiceKey: string,
  tenantId: string,
  integrationId: string,
  quotaType: "api_calls" | "webhook_events" | "data_synced_mb",
  limit: number
): Promise<{ allowed: boolean; current: number; limit: number }> {
  try {
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const today = new Date().toISOString().split("T")[0];

    const { data, error } = await supabase
      .from("integration_quota_usage")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("integration_id", integrationId)
      .eq("date", today)
      .single();

    if (error && error.code !== "PGRST116") {
      // Error other than "not found"
      logError("Error checking quota", error);
      return { allowed: false, current: 0, limit };
    }

    const current =
      data?.[
        quotaType === "api_calls"
          ? "api_calls"
          : quotaType === "webhook_events"
            ? "webhook_events"
            : "data_synced_mb"
      ] || 0;

    return {
      allowed: current < limit,
      current,
      limit,
    };
  } catch (error: unknown) {
    logError("Error checking integration quota", error);
    return { allowed: false, current: 0, limit };
  }
}

/**
 * Record integration quota usage
 */
export async function recordIntegrationQuotaUsage(
  supabaseUrl: string,
  supabaseServiceKey: string,
  tenantId: string,
  integrationId: string,
  quotaType: "api_calls" | "webhook_events" | "data_synced_mb",
  amount: number
): Promise<void> {
  try {
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const today = new Date().toISOString().split("T")[0];

    const updateField =
      quotaType === "api_calls"
        ? "api_calls"
        : quotaType === "webhook_events"
          ? "webhook_events"
          : "data_synced_mb";

    // Get existing record to increment, or create new
    const { data: existing } = await supabase
      .from("integration_quota_usage")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("integration_id", integrationId)
      .eq("date", today)
      .single();

    const currentValue = (existing?.[updateField as keyof typeof existing] as number) || 0;
    const newValue = currentValue + amount;

    // Use upsert to create or update quota usage
    const updateData: Record<string, unknown> = {
      tenant_id: tenantId,
      integration_id: integrationId,
      date: today,
      updated_at: new Date().toISOString(),
    };
    updateData[updateField] = newValue;

    const { error } = await supabase.from("integration_quota_usage").upsert(updateData, {
      onConflict: "tenant_id,integration_id,date",
    });

    if (error) {
      logError("Error recording quota usage", error);
    }
  } catch (error: unknown) {
    logError("Error recording integration quota usage", error);
  }
}

/**
 * Update integration health
 */
export async function updateIntegrationHealth(
  supabaseUrl: string,
  supabaseServiceKey: string,
  tenantId: string,
  integrationId: string,
  success: boolean,
  errorMessage?: string
): Promise<void> {
  try {
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const { data: existing } = await supabase
      .from("integration_health")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("integration_id", integrationId)
      .single();

    const consecutiveFailures = success ? 0 : (existing?.consecutive_failures || 0) + 1;

    const healthScore = Math.max(
      0,
      100 - consecutiveFailures * 10 - (existing?.error_count || 0) * 5
    );

    const status =
      consecutiveFailures >= 5 ? "error" : consecutiveFailures >= 3 ? "degraded" : "healthy";

    const updateData: {
      health_score: number;
      status: string;
      consecutive_failures: number;
      updated_at: string;
      last_successful_sync?: string;
      last_failed_sync?: string;
      error_message?: string | null | undefined;
      error_count?: number;
      auto_disabled?: boolean;
    } = {
      health_score: healthScore,
      status,
      consecutive_failures: consecutiveFailures,
      updated_at: new Date().toISOString(),
    };

    if (success) {
      updateData.last_successful_sync = new Date().toISOString();
      updateData.error_message = null;
    } else {
      updateData.last_failed_sync = new Date().toISOString();
      updateData.error_message = errorMessage || null;
      updateData.error_count = (existing?.error_count || 0) + 1;
    }

    if (consecutiveFailures >= 5) {
      updateData.auto_disabled = true;
    }

    const { error } = await supabase.from("integration_health").upsert(
      {
        tenant_id: tenantId,
        integration_id: integrationId,
        ...updateData,
      },
      {
        onConflict: "tenant_id,integration_id",
      }
    );

    if (error) {
      logError("Error updating integration health", error);
    }
  } catch (error: unknown) {
    logError("Error updating integration health", error);
  }
}

/**
 * Integration-specific webhook validators
 */
export const webhookValidators = {
  stripe: (payload: string, signature: string, secret: string): boolean => {
    // Stripe uses timestamp + payload format
    const elements = signature.split(",");
    const timestamp = elements.find((e) => e.startsWith("t="))?.substring(2);
    const signatureHash = elements.find((e) => e.startsWith("v1="))?.substring(3);

    if (!timestamp || !signatureHash) {
      return false;
    }

    // Validate timestamp (prevent replay)
    if (!validateWebhookTimestamp(parseInt(timestamp, 10))) {
      return false;
    }

    // Validate signature
    const signedPayload = `${timestamp}.${payload}`;
    return validateWebhookSignature(signedPayload, signatureHash, secret);
  },

  shopify: (payload: string, signature: string, secret: string): boolean => {
    return validateWebhookSignature(payload, signature, secret, "sha256");
  },

  paypal: (payload: string, signature: string, secret: string): boolean => {
    // PayPal uses different signature format
    return validateWebhookSignature(payload, signature, secret, "sha256");
  },
};
