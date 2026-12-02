import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

import db from './db.js';
import { autoCompleteExpiredCampaigns } from './utils/campaignLifecycle.js';

import authRoutes from './routes/auth.js';
import orgRoutes from './routes/organisation.js';
import membersRoutes from './routes/members.js';
import campaignsRoutes from './routes/campaigns.js';
import participateRoutes from './routes/participate.js';
import devRoutes from './routes/dev.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = process.env.PORT || 5000;

// Enable CORS for frontend (PotentPolicy :5173 & Standalone PotentMail :5174)
const allowedOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+):(5173|5174)$/.test(origin)) {
      callback(null, true);
    } else {
      callback(null, true);
    }
  },
  credentials: true,
}));

app.use(express.json({ limit: '5mb' }));

let isServerReady = false;
let startupError = null;
let readyPromise = null;

// Wait for DB initialization before handling API routes (prevents Vite proxy 500 errors during startup)
app.use('/api', async (req, res, next) => {
  if (req.path === '/health' || isServerReady) return next();
  if (startupError) {
    return res.status(503).json({ error: 'Server failed to initialize. Please try again.' });
  }
  try {
    if (readyPromise) await readyPromise;
    if (startupError) {
      return res.status(503).json({ error: 'Server failed to initialize. Please try again.' });
    }
    return next();
  } catch {
    return res.status(503).json({ error: 'Server is still starting up. Please try again in a moment.' });
  }
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/organisation', orgRoutes);
app.use('/api/members', membersRoutes);
app.use('/api/campaigns', campaignsRoutes);
app.use('/api/participate', participateRoutes);
app.use('/api/dev', devRoutes);

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: isServerReady ? 'ok' : 'starting',
    mode: process.env.NODE_ENV || 'development',
    database: db.isUsingInMemory() ? 'in-memory (pg-mem)' : 'postgresql',
    emailMode: process.env.EMAIL_MODE || 'capture',
    timestamp: new Date().toISOString(),
  });
});

// Central Error Handler
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(err.status || 500).json({
    error: err.message || 'An unexpected internal server error occurred.',
  });
});

// Remove legacy PotentPolicy Demo Institute (DEMOORG2026) data if present in database
async function cleanupDemoInstitute() {
  try {
    const orgsRes = await db.query(
      `SELECT id FROM organisations WHERE UPPER(COALESCE(org_code, '')) = 'DEMOORG2026' OR LOWER(name) = 'potentpolicy demo institute'`
    );
    if (orgsRes.rows.length > 0) {
      const orgIds = orgsRes.rows.map(r => r.id);
      const orgPlaceholders = orgIds.map((_, i) => `$${i + 1}`).join(', ');

      const campsRes = await db.query(`SELECT id FROM campaigns WHERE organisation_id IN (${orgPlaceholders})`, orgIds);
      const campIds = campsRes.rows.map(r => r.id);
      if (campIds.length > 0) {
        const cPlaceholders = campIds.map((_, i) => `$${i + 1}`).join(', ');
        await db.query(`DELETE FROM feedback_answers WHERE submission_id IN (SELECT id FROM feedback_submissions WHERE campaign_id IN (${cPlaceholders}))`, campIds).catch(() => {});
        await db.query(`DELETE FROM feedback_submissions WHERE campaign_id IN (${cPlaceholders})`, campIds).catch(() => {});
        await db.query(`DELETE FROM comments WHERE campaign_id IN (${cPlaceholders})`, campIds).catch(() => {});
        await db.query(`DELETE FROM campaign_participants WHERE campaign_id IN (${cPlaceholders})`, campIds).catch(() => {});
        await db.query(`DELETE FROM campaign_questions WHERE campaign_id IN (${cPlaceholders})`, campIds).catch(() => {});
        await db.query(`DELETE FROM campaign_edit_permissions WHERE campaign_id IN (${cPlaceholders})`, campIds).catch(() => {});
        await db.query(`DELETE FROM campaigns WHERE id IN (${cPlaceholders})`, campIds).catch(() => {});
      }

      const usersRes = await db.query(`SELECT id, LOWER(email) as email FROM users WHERE organisation_id IN (${orgPlaceholders})`, orgIds);
      const userIds = usersRes.rows.map(r => r.id);
      if (userIds.length > 0) {
        const uPlaceholders = userIds.map((_, i) => `$${i + 1}`).join(', ');
        await db.query(`DELETE FROM password_reset_tokens WHERE user_id IN (${uPlaceholders})`, userIds).catch(() => {});
        await db.query(`DELETE FROM user_roles WHERE user_id IN (${uPlaceholders})`, userIds).catch(() => {});
      }

      await db.query(`DELETE FROM manager_absence_notices WHERE organisation_id IN (${orgPlaceholders})`, orgIds).catch(() => {});
      await db.query(`DELETE FROM manager_invitations WHERE organisation_id IN (${orgPlaceholders})`, orgIds).catch(() => {});
      await db.query(`DELETE FROM stakeholders WHERE organisation_id IN (${orgPlaceholders})`, orgIds).catch(() => {});
      await db.query(`DELETE FROM activity_logs WHERE organisation_id IN (${orgPlaceholders})`, orgIds).catch(() => {});
      await db.query(`DELETE FROM users WHERE organisation_id IN (${orgPlaceholders})`, orgIds).catch(() => {});
      await db.query(`DELETE FROM organisations WHERE id IN (${orgPlaceholders})`, orgIds);
      console.log(`🧹 Removed legacy PotentPolicy Demo Institute (${orgIds.length} tenant record(s)).`);
    }

    await db.query(
      `DELETE FROM dev_emails WHERE LOWER(to_email) LIKE '%@demo.org' OR body LIKE '%DEMOORG2026%' OR body LIKE '%CAMP2026%'`
    ).catch(() => {});
  } catch (cleanErr) {
    console.warn('Note during demo cleanup:', cleanErr.message);
  }
}

// Start Server
async function startServer() {
  app.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`🚀 PotentPolicy Backend Server listening on port ${PORT}`);
    console.log(`   API URL: http://localhost:${PORT}/api`);
    console.log(`=======================================================`);
  });

  readyPromise = (async () => {
    await db.initDb();
    await cleanupDemoInstitute();
    await autoCompleteExpiredCampaigns();
    isServerReady = true;

    console.log(`✅ Database ready (${db.isUsingInMemory() ? 'In-Memory PostgreSQL (pg-mem)' : 'PostgreSQL'}), Email Mode: ${process.env.EMAIL_MODE || 'capture'}`);

    // Periodically auto-complete campaigns whose IST closing date & time has passed
    setInterval(() => {
      autoCompleteExpiredCampaigns();
    }, 30 * 1000);
  })();

  try {
    await readyPromise;
  } catch (err) {
    startupError = err;
    console.error('Fatal server startup error:', err);
    process.exit(1);
  }
}

startServer();

export default app;
