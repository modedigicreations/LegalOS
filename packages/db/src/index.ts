import pg, { type Pool, type PoolClient } from 'pg';
import {
  LEGALOS_APP_ROLE_GRANTS_SQL,
  LEGALOS_SCHEMA_SQL,
} from './migrations.js';

export { LEGALOS_SCHEMA_SQL, LEGALOS_APP_ROLE_GRANTS_SQL };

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
    await client.query(LEGALOS_SCHEMA_SQL);
    await client.query(LEGALOS_APP_ROLE_GRANTS_SQL);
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
