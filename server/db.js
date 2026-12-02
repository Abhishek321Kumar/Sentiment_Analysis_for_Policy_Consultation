import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import dotenv from 'dotenv';
import { normalizePrimaryDepartments } from './utils/departmentQuota.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

let pool;
let isInMemory = false;
let memDbInstance = null;

const schemaSql = fs.readFileSync(path.join(__dirname, 'migrations', 'schema.sql'), 'utf-8');

async function createDatabaseConnection() {
  const databaseUrl = process.env.DATABASE_URL;

  if (databaseUrl) {
    try {
      let cleanDisplayHost = 'specified host';
      try {
        const u = new URL(databaseUrl);
        cleanDisplayHost = `${u.hostname}:${u.port || 5432}`;
      } catch {
        cleanDisplayHost = databaseUrl.split('@').pop() || 'specified host';
      }

      console.log('Attempting connection to PostgreSQL database at:', cleanDisplayHost);
      const isCloudOrSsl = databaseUrl.includes('sslmode=') ||
        databaseUrl.includes('neon.tech') ||
        databaseUrl.includes('supabase.co') ||
        databaseUrl.includes('pooler.supabase.com') ||
        databaseUrl.includes('render.com') ||
        databaseUrl.includes('aivencloud.com');

      // Strip sslmode from the connection string so pg doesn't override our custom ssl config
      let cleanedUrl = databaseUrl;
      try {
        const parsed = new URL(databaseUrl);
        parsed.searchParams.delete('sslmode');
        cleanedUrl = parsed.toString();
      } catch {}

      const realPool = new pg.Pool({
        connectionString: cleanedUrl,
        connectionTimeoutMillis: 15000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
        ssl: isCloudOrSsl ? { rejectUnauthorized: false } : undefined,
      });
      realPool.on('error', err => {
        console.warn('⚠️ PostgreSQL idle pool client error (recovering):', err.message);
      });
      // Test connection with retry
      try {
        await realPool.query('SELECT 1');
      } catch (firstErr) {
        console.warn('Initial PostgreSQL connection attempt failed, retrying in 1.5s...', firstErr.message);
        await new Promise(r => setTimeout(r, 1500));
        await realPool.query('SELECT 1');
      }
      console.log('✅ Connected to real PostgreSQL database');
      pool = realPool;
      return;
    } catch (err) {
      console.warn('⚠️ Could not connect to PostgreSQL via DATABASE_URL:', err.message);
      if (process.argv.some(arg => arg.includes('seed') || arg.includes('reset'))) {
        throw new Error(`[Database Error] Could not connect to your PostgreSQL database: ${err.message}\nMake sure your password is URL-encoded (e.g. '@' becomes '%40') and use the Supabase Connection Pooler URI if your network uses IPv4.`);
      }
      console.log('Falling back to built-in in-memory PostgreSQL emulator (pg-mem)...');
    }
  }

  // Fallback to pg-mem
  const { newDb } = await import('pg-mem');
  memDbInstance = newDb({ noAstCoverageCheck: true });

  // Register common postgres functions if needed
  memDbInstance.public.registerFunction({
    name: 'now',
    returns: memDbInstance.public.getType('timestamp'),
    implementation: () => new Date(),
  });
  memDbInstance.public.registerFunction({
    name: 'trim',
    args: [memDbInstance.public.getType('text')],
    returns: memDbInstance.public.getType('text'),
    implementation: str => (str == null ? null : String(str).trim()),
  });

  const pgAdapter = memDbInstance.adapters.createPg();
  pool = new pgAdapter.Pool();
  isInMemory = true;
  console.log('✅ Using in-memory PostgreSQL adapter (pg-mem) for local zero-config operation');
}

export async function initDb() {
  if (!pool) {
    await createDatabaseConnection();
  }

  // Strip comments first, then split by semicolon
  const cleanSql = schemaSql.replace(/--.*$/gm, '');
  const statements = cleanSql
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0);

  for (const statement of statements) {
    try {
      await pool.query(statement);
    } catch (err) {
      if (!err.message.includes('already exists')) {
        console.error('Error executing schema statement:', err.message, '\nStatement:', statement);
      }
    }
  }

  // Ensure additive email delivery columns exist on existing databases
  const additiveMigrations = [
    `ALTER TABLE stakeholders ADD COLUMN IF NOT EXISTS email_delivery_mode VARCHAR(20) NOT NULL DEFAULT 'POTENTMAIL'`,
    `ALTER TABLE stakeholders ADD COLUMN IF NOT EXISTS invite_sent_at TIMESTAMP`,
    `ALTER TABLE stakeholders ADD COLUMN IF NOT EXISTS invite_potentmail_status VARCHAR(20) DEFAULT 'PENDING'`,
    `ALTER TABLE stakeholders ADD COLUMN IF NOT EXISTS invite_real_email_status VARCHAR(20) DEFAULT 'NOT_APPLICABLE'`,
    `ALTER TABLE stakeholders ADD COLUMN IF NOT EXISTS invite_real_email_error TEXT`,
    `ALTER TABLE campaign_participants ADD COLUMN IF NOT EXISTS delivery_mode VARCHAR(20) NOT NULL DEFAULT 'POTENTMAIL'`,
    `ALTER TABLE campaign_participants ADD COLUMN IF NOT EXISTS potentmail_status VARCHAR(20) NOT NULL DEFAULT 'PENDING'`,
    `ALTER TABLE campaign_participants ADD COLUMN IF NOT EXISTS real_email_status VARCHAR(20) NOT NULL DEFAULT 'NOT_APPLICABLE'`,
    `ALTER TABLE campaign_participants ADD COLUMN IF NOT EXISTS real_email_error TEXT`,
    `ALTER TABLE organisations ADD COLUMN IF NOT EXISTS primary_department_count INT DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS admin_transfer_verifications (
       id SERIAL PRIMARY KEY,
       organisation_id INT REFERENCES organisations(id) ON DELETE CASCADE,
       user_id INT REFERENCES users(id) ON DELETE CASCADE,
       initiated_by INT REFERENCES users(id) ON DELETE SET NULL,
       email VARCHAR(255) NOT NULL,
       token VARCHAR(255) NOT NULL UNIQUE,
       status VARCHAR(30) DEFAULT 'PENDING',
       expires_at TIMESTAMP NOT NULL,
       verified BOOLEAN DEFAULT FALSE,
       created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     )`,
    `ALTER TABLE admin_transfer_verifications ADD COLUMN IF NOT EXISTS initiated_by INT REFERENCES users(id) ON DELETE SET NULL`,
    `ALTER TABLE admin_transfer_verifications ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'PENDING'`,
    `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS scheduled_launch BOOLEAN DEFAULT FALSE`,
    `CREATE TABLE IF NOT EXISTS analysis_share_links (
       id SERIAL PRIMARY KEY,
       organisation_id INT REFERENCES organisations(id) ON DELETE CASCADE,
       campaign_id INT REFERENCES campaigns(id) ON DELETE CASCADE,
       snapshot_id INT,
       recipient_user_id INT REFERENCES users(id) ON DELETE CASCADE,
       recipient_email VARCHAR(255) NOT NULL,
       recipient_name VARCHAR(255),
       recipient_role VARCHAR(50),
       shared_by_user_id INT REFERENCES users(id) ON DELETE SET NULL,
       shared_by_name VARCHAR(255),
       token VARCHAR(255) NOT NULL UNIQUE,
       campaign_title VARCHAR(255),
       campaign_code VARCHAR(50),
       analysis_payload TEXT NOT NULL,
       expires_at TIMESTAMP NOT NULL,
       created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     )`,
  ];
  for (const sql of additiveMigrations) {
    try {
      await pool.query(sql);
    } catch (err) {
      if (!err.message.includes('already exists')) {
        console.warn('Note running additive schema migration:', err.message);
      }
    }
  }

  // Backfill primary_department_count for pre-existing organisations that have primary_departments saved
  try {
    const legacyOrgs = await pool.query(
      `SELECT id, primary_departments FROM organisations WHERE COALESCE(primary_department_count, 0) = 0 AND primary_departments IS NOT NULL`
    );
    for (const row of legacyOrgs.rows) {
      const count = normalizePrimaryDepartments(row.primary_departments).length;
      if (count > 0) {
        await pool.query('UPDATE organisations SET primary_department_count = $1 WHERE id = $2', [count, row.id]);
      }
    }
  } catch (err) {
    console.warn('Note backfilling primary_department_count:', err.message);
  }
}

export async function query(text, params) {
  if (!pool) {
    await initDb();
  }
  return pool.query(text, params);
}

export function getPool() {
  return pool;
}

export function isUsingInMemory() {
  return isInMemory;
}

export default {
  query,
  initDb,
  getPool,
  isUsingInMemory,
};
