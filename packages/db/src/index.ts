import pg, { type Pool, type PoolClient } from 'pg';
import {
  DEV_APP_ROLE_PASSWORD,
  LEGALOS_ACCOUNT_SQL,
  LEGALOS_COURT_SQL,
  LEGALOS_FEE_NOTES_SQL,
  LEGALOS_CLIENT_MONEY_SQL,
  LEGALOS_EVIDENCE_SQL,
  LEGALOS_PROPERTY_SQL,
  LEGALOS_CAC_SQL,
  LEGALOS_CLIENT_UPDATES_SQL,
  LEGALOS_COMPLIANCE_SQL,
  LEGALOS_SIGNATURES_SQL,
  LEGALOS_APP_ROLE_GRANTS_SQL,
  LEGALOS_CONTRACTS_SQL,
  LEGALOS_PLATFORM_SQL,
  LEGALOS_ENGINE_SQL,
  LEGALOS_SCHEMA_SQL,
  buildAppRoleGrantsSql,
} from './migrations.js';

export {
  LEGALOS_SCHEMA_SQL,
  LEGALOS_ENGINE_SQL,
  LEGALOS_CONTRACTS_SQL,
  LEGALOS_PLATFORM_SQL,
  LEGALOS_ACCOUNT_SQL,
  LEGALOS_COURT_SQL,
  LEGALOS_FEE_NOTES_SQL,
  LEGALOS_CLIENT_MONEY_SQL,
  LEGALOS_EVIDENCE_SQL,
  LEGALOS_PROPERTY_SQL,
  LEGALOS_CAC_SQL,
  LEGALOS_CLIENT_UPDATES_SQL,
  LEGALOS_COMPLIANCE_SQL,
  LEGALOS_SIGNATURES_SQL,
  LEGALOS_APP_ROLE_GRANTS_SQL,
  buildAppRoleGrantsSql,
};

/** The legalos_app password: LEGALOS_APP_DB_PASSWORD, required (and not the dev default) in production. */
export function resolveAppRolePassword(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.LEGALOS_APP_DB_PASSWORD?.trim();
  if (env.NODE_ENV === 'production') {
    if (!raw || raw === DEV_APP_ROLE_PASSWORD || raw.length < 16) {
      throw new Error(
        'LEGALOS_APP_DB_PASSWORD must be set to a strong (16+ character) value in production.',
      );
    }
  }
  return raw || DEV_APP_ROLE_PASSWORD;
}

export function createPgPool(connectionString: string): Pool {
  return new pg.Pool({
    connectionString,
    max: 16,
    idleTimeoutMillis: 30_000,
  });
}

export async function runMigrations(adminPool: Pool): Promise<void> {
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    // One migration at a time across app instances.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('legalos:migrations'))");
    await client.query(LEGALOS_SCHEMA_SQL);
    await client.query(LEGALOS_ENGINE_SQL);
    await client.query(LEGALOS_CONTRACTS_SQL);
    await client.query(LEGALOS_PLATFORM_SQL);
    await client.query(LEGALOS_ACCOUNT_SQL);
    await client.query(LEGALOS_COURT_SQL);
    await client.query(LEGALOS_FEE_NOTES_SQL);
    await client.query(LEGALOS_CLIENT_MONEY_SQL);
    await client.query(LEGALOS_EVIDENCE_SQL);
    await client.query(LEGALOS_PROPERTY_SQL);
    await client.query(LEGALOS_CAC_SQL);
    await client.query(LEGALOS_CLIENT_UPDATES_SQL);
    await client.query(LEGALOS_COMPLIANCE_SQL);
    await client.query(LEGALOS_SIGNATURES_SQL);
    await client.query(buildAppRoleGrantsSql(resolveAppRolePassword()));
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export interface WorkspaceRlsContext {
  tenantId: string;
  userId: string;
}

export interface PortalRlsContext {
  userId: string;
}

/**
 * Runs a callback inside a transaction with PostgreSQL RLS session variables
 * bound strictly to a specific tenant workspace and staff member.
 */
export async function withWorkspaceContext<T>(
  pool: Pool,
  ctx: WorkspaceRlsContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.mode', 'WORKSPACE', true)");
    await client.query('SELECT set_config(\'app.tenant_id\', $1, true)', [
      ctx.tenantId,
    ]);
    await client.query('SELECT set_config(\'app.user_id\', $1, true)', [
      ctx.userId,
    ]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs a callback inside a transaction with PostgreSQL RLS session variables
 * bound to a Unified Portal Identity ("One Client, One Portal").
 */
export async function withPortalContext<T>(
  pool: Pool,
  ctx: PortalRlsContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.mode', 'PORTAL', true)");
    await client.query("SELECT set_config('app.tenant_id', '', true)");
    await client.query('SELECT set_config(\'app.user_id\', $1, true)', [
      ctx.userId,
    ]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Used exclusively during tenant bootstrap / registration / login session setup
 * where tenant_id is newly created or being resolved.
 */
export async function withBootstrapContext<T>(
  pool: Pool,
  tenantId: string | null,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.mode', 'BOOTSTRAP', true)");
    await client.query('SELECT set_config(\'app.tenant_id\', $1, true)', [
      tenantId ?? '',
    ]);
    await client.query("SELECT set_config('app.user_id', '', true)");
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Tenant-bound context for background workers (no user). Only the tables whose
 * policies name SYSTEM mode are reachable: matters (read), obligations,
 * reminder_outbox, contracts and audit_events.
 */
export async function withSystemContext<T>(
  pool: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.mode', 'SYSTEM', true)");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await client.query("SELECT set_config('app.user_id', '', true)");
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Platform administration session: workspace metadata only, never matter data. */
export async function withPlatformContext<T>(
  pool: Pool,
  userId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.mode', 'PLATFORM', true)");
    await client.query("SELECT set_config('app.tenant_id', '', true)");
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
