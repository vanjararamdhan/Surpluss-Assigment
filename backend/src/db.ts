import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { SCHEMA_SQL } from './schema';

const logger = new Logger('Database');
const MIGRATION_LOCK_KEY = 727_001;

export function createPool(databaseUrl: string, max = 10): Pool {
  const pool = new Pool({ connectionString: databaseUrl, max });
  // An idle client erroring (e.g. DB restart) must not crash the process.
  pool.on('error', (err) => logger.error(`Idle client error: ${err.message}`));
  return pool;
}

export async function waitForDatabase(pool: Pool, attempts = 60): Promise<void> {
  for (let i = 1; i <= attempts; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (i === attempts) throw err;
      logger.warn(`Database not ready (attempt ${i}/${attempts}), retrying...`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Safe to run concurrently from several processes: serialised by an advisory lock. */
export async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(SCHEMA_SQL);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
