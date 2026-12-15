import { Pool, PoolClient } from "pg";

/** Re-export so Prisma adapter wiring shares the same `Pool` type identity as this module. */
export { Pool, PoolClient };
import { config } from "../config";
import { logError } from "../utils/logger";
import { TenantContext } from "../infrastructure/tenancy/TenantContext";

const isServerlessRuntime = Boolean(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.FUNCTIONS_WORKER_RUNTIME
);

// Database connection pool with serverless-safe scale-to-zero defaults
export const pool = new Pool({
  ...(config.database.url
    ? { connectionString: config.database.url }
    : {
        host: config.database.host,
        port: config.database.port,
        database: config.database.name,
        user: config.database.user,
        password: config.database.password,
      }),
  max: isServerlessRuntime ? Math.min(config.database.poolMax, 5) : config.database.poolMax,
  min: isServerlessRuntime || config.nodeEnv === "test" ? 0 : config.database.poolMin,
  idleTimeoutMillis: isServerlessRuntime ? 10_000 : 30_000,
  allowExitOnIdle: isServerlessRuntime || config.nodeEnv === "test",
  connectionTimeoutMillis: config.database.connectionTimeout,
  statement_timeout: config.database.statementTimeout,
  query_timeout: config.database.statementTimeout,
  ssl: config.database.ssl
    ? {
        rejectUnauthorized: config.nodeEnv === "production" || config.nodeEnv === "preview",
      }
    : false,
});

// Never terminate the process on transient idle pool errors (e.g. PgBouncer recycle
// or serverless scale-to-zero disconnects). pg.Pool automatically evicts the dead client
// and opens a fresh connection on the next checkout.
pool.on("error", (err) => {
  logError("Unexpected error on idle database client (evicted by pool)", err, {
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
  });
});

// Helper function to execute queries
type QueryParam = string | number | boolean | null | Date | string[];

/**
 * @deprecated WARNING: This function does NOT enforce tenant isolation!
 * It bypasses RLS policies and should only be used for:
 * - Admin/schema operations
 * - Tenant management queries (where tenant context doesn't exist yet)
 * - Migrations
 *
 * For all tenant-scoped data access, use queryWithTenant() from TenantEnforcement
 * or use the TenantScopedRepository base class.
 *
 * See docs/SECURITY_INVARIANTS.md for details.
 */
export async function query<T = Record<string, unknown>>(
  text: string,
  params?: QueryParam[]
): Promise<T[]> {
  // Log warning in development to help identify unscoped queries
  if (config.nodeEnv === "development") {
    console.warn(`[SECURITY WARNING] Unscoped query() called. Stack: ${new Error().stack}`);
  }

  const client = await pool.connect();
  try {
    const result = await client.query(text, params);
    return result.rows;
  } finally {
    client.release();
  }
}

/**
 * Execute a query with mandatory tenant context
 * This is the REQUIRED way to query tenant-scoped data
 */
export async function queryWithTenant<T = Record<string, unknown>>(
  tenantId: string,
  text: string,
  params?: QueryParam[]
): Promise<T[]> {
  // Validate tenant ID
  if (
    !tenantId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantId)
  ) {
    throw new Error(`[TENANT ISOLATION VIOLATION] Invalid or missing tenantId: ${tenantId}`);
  }

  // Runtime assertion to prevent unscoped tenant-table access.
  assertTenantScoped(text);

  const client = await pool.connect();
  try {
    // Set tenant context for RLS
    await TenantContext.setTenantContext(client, tenantId);
    const result = await client.query(text, params);
    return result.rows;
  } finally {
    await TenantContext.clearTenantContext(client);
    client.release();
  }
}

// ============================================================================
// TENANT-SCOPED QUERY GUARD
// ============================================================================
// Tables that MUST include tenant_id in every SELECT/UPDATE/DELETE WHERE clause.
// INSERT is excluded because tenant_id is set by DB triggers or explicitly.
//
// IMPORTANT: Every public table with a tenant_id column MUST be listed here.
// If you add a new tenant-scoped table, add it to this set. The assertTenantScoped
// guard will throw for any query on these tables that omits tenant_id.
const TENANT_SCOPED_TABLES = new Set([
  // Core user & tenant tables
  "users",
  "jobs",
  "executions",
  "matches",
  "unmatched",
  "reports",
  "webhooks",
  "api_keys",
  "webhook_configs",
  "webhook_payloads",
  "audit_logs",
  "idempotency_keys",
  "tenant_usage",
  "tenant_quota_usage",
  "audit_exports",
  "alert_rules",
  "alert_history",
  "operator_runtime_events",

  // Reconciliation core tables
  "recon_jobs",
  "recon_results",
  "recon_audits",
  "recon_runs",
  "recon_templates",
  "reconciliation_matches",
  "reconciliation_candidates",
  "reconciliation_graph_edges",
  "reconciliation_graph_nodes",
  "normalized_transactions",

  // Evidence & proofpack tables
  "proof_packages",
  "exception_adjudication_memory",
  "exception_archetypes",

  // Ingestion & export tables
  "ingestions",
  "ingestion_sources",
  "exports",
  "tolerance_settings",

  // Intelligence & analytics tables
  "ai_analyses",
  "ai_analysis_usage",
  "ai_usage_events",
  "ai_usage_quotas",

  // Billing & account tables
  "billing_accounts",
  "account_balances",

  // Activity & notification tables
  "activity_logs",
  "notifications",
  "alert_notifications",
  "alerts",

  // Autonomous agent & monitoring tables
  "agent_status",
  "monitoring_alerts",
  "deploys",
  "security_audits",
]);

/**
 * Asserts that a SQL query touching tenant-scoped tables includes a tenant_id filter.
 * This is a lightweight runtime guard that prevents accidental unscoped queries.
 *
 * Skipped for: DDL (CREATE/ALTER/DROP), INSERT without subselect, RETURNING-only.
 * Active for: SELECT, UPDATE, DELETE on tenant-scoped tables.
 *
 * SECURITY: Throws in ALL environments (including production).
 * A missing tenant_id filter is a data isolation violation that must never
 * be silently allowed. If this breaks a query, the query is wrong.
 */
export function assertTenantScoped(sql: string): void {
  const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();

  // Skip DDL and schema operations
  if (
    /^(create|alter|drop|grant|revoke|set|reset|begin|commit|rollback|explain)\b/.test(normalized)
  ) {
    return;
  }

  // Skip INSERT without subselect (INSERT VALUES is safe — tenant_id set by trigger or caller)
  if (/^insert\b/.test(normalized) && !normalized.includes("select")) {
    return;
  }

  // Determine which tenant-scoped tables are referenced
  for (const table of TENANT_SCOPED_TABLES) {
    // Match table name as a word boundary (handles "FROM users", "JOIN users", "UPDATE users")
    const tablePattern = new RegExp(`\\b${table}\\b`);
    if (!tablePattern.test(normalized)) {
      continue;
    }

    // Check if tenant_id appears in the WHERE clause
    if (!normalized.includes("tenant_id")) {
      const message = `TENANT ISOLATION VIOLATION: Query on "${table}" missing tenant_id filter. SQL: ${sql.substring(0, 200)}`;
      // HARDENED: Always throw. Never silently allow unscoped tenant queries.
      logError(message);
      throw new Error(message);
    }
    // Found the table and it has tenant_id — pass
    return;
  }
}

/**
 * Tenant-scoped query helper. Use this instead of raw `query()` for all
 * application-level data access. It enforces the tenant_id guard.
 */
export async function tenantScopedQuery<T = Record<string, unknown>>(
  text: string,
  params?: QueryParam[]
): Promise<T[]> {
  assertTenantScoped(text);
  return query<T>(text, params);
}

// Transaction helper
export async function transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Execute a transaction with mandatory tenant context
 * This is the REQUIRED way to execute tenant-scoped transactions
 */
export async function transactionWithTenant<T>(
  tenantId: string,
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  // Validate tenant ID
  if (
    !tenantId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantId)
  ) {
    throw new Error(`[TENANT ISOLATION VIOLATION] Invalid or missing tenantId: ${tenantId}`);
  }

  const client = await pool.connect();
  try {
    await TenantContext.setTenantContext(client, tenantId);
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await TenantContext.clearTenantContext(client);
    client.release();
  }
}

// Verify database readiness. Schema changes are release operations and must never
// run implicitly during process startup.
export async function initDatabase(): Promise<void> {
  await pool.query("SELECT 1");
}
