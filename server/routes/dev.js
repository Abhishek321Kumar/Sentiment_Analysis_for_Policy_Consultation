import express from 'express';
import db from '../db.js';
import {
  autoCompleteExpiredCampaigns,
  parseIstDateTime,
  formatIstDateTime,
} from '../utils/campaignLifecycle.js';

const router = express.Router();

// Guard: Disabled in production
router.use((req, res, next) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).json({ error: 'Dev endpoints are disabled in production.' });
  }
  next();
});

// GET /api/dev/emails (optional ?to=email query)
router.get('/emails', async (req, res) => {
  try {
    const toFilter = req.query.to ? req.query.to.toLowerCase().trim() : null;
    let queryText = 'SELECT id, to_email, subject, body, template, sent_at FROM dev_emails';
    const params = [];

    if (toFilter) {
      queryText += ' WHERE LOWER(to_email) = $1';
      params.push(toFilter);
    }

    queryText += ' ORDER BY sent_at DESC';

    const result = await db.query(queryText, params);
    const emails = result.rows;

    // Enrich CAMPAIGN_INVITE emails with current invitation_token & live submission status
    const hasCampaignInvites = emails.some(em => em.template === 'CAMPAIGN_INVITE' && em.body);
    if (hasCampaignInvites) {
      try {
        const [partTokensRes, subsRes, commentsRes] = await Promise.all([
          db.query(
            `SELECT cp.campaign_id, cp.stakeholder_id,
                    UPPER(c.campaign_code) as campaign_code,
                    LOWER(COALESCE(s.email, cp.snapshot_email, '')) as email,
                    LOWER(COALESCE(s.alternate_email, '')) as alternate_email,
                    COALESCE(s.first_name, cp.snapshot_first_name, '') as first_name,
                    COALESCE(s.last_name, cp.snapshot_last_name, '') as last_name,
                    cp.invitation_token, cp.submission_status, cp.submitted_at
             FROM campaign_participants cp
             JOIN campaigns c ON cp.campaign_id = c.id
             LEFT JOIN stakeholders s ON cp.stakeholder_id = s.id
             WHERE cp.invitation_token IS NOT NULL`
          ),
          db.query(`SELECT DISTINCT campaign_id, stakeholder_id FROM feedback_submissions`).catch(() => ({ rows: [] })),
          db.query(`SELECT DISTINCT campaign_id, stakeholder_id FROM comments`).catch(() => ({ rows: [] })),
        ]);

        const submittedPairs = new Set();
        for (const r of subsRes.rows) submittedPairs.add(`${r.campaign_id}::${r.stakeholder_id}`);
        for (const r of commentsRes.rows) submittedPairs.add(`${r.campaign_id}::${r.stakeholder_id}`);

        const partLookup = new Map();
        for (const r of partTokensRes.rows) {
          const alreadySubmitted =
            r.submission_status === 'SUBMITTED' ||
            r.submitted_at !== null ||
            submittedPairs.has(`${r.campaign_id}::${r.stakeholder_id}`);
          const info = {
            token: r.invitation_token,
            alreadySubmitted,
            stakeholderName: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
          };
          if (r.email) partLookup.set(`${r.email}::${r.campaign_code}`, info);
          if (r.alternate_email) partLookup.set(`${r.alternate_email}::${r.campaign_code}`, info);
        }

        for (const em of emails) {
          if (em.template === 'CAMPAIGN_INVITE' && em.body) {
            const codeMatch =
              em.body.match(/Campaign Code:\s*([A-Z0-9]+)/i) ||
              em.body.match(/\/participate\?[^ \n]*code=([A-Z0-9]+)/i);
            const codeUpper = codeMatch ? codeMatch[1].trim().toUpperCase() : '';
            const emailLower = (em.to_email || '').toLowerCase().trim();
            const info = partLookup.get(`${emailLower}::${codeUpper}`);
            if (info) {
              em.alreadySubmitted = info.alreadySubmitted;
              em.stakeholderName = info.stakeholderName;
              if (info.token) {
                if (/([?&])token=[a-f0-9]+/i.test(em.body)) {
                  em.body = em.body.replace(/([?&]token=)[a-f0-9]+/i, `$1${info.token}`);
                } else {
                  em.body = em.body.replace(
                    /(https?:\/\/[^\s]*\/participate\?code=[A-Z0-9]+)/i,
                    `$1&token=${info.token}`
                  );
                }
              }
            }
          }
        }
      } catch (enrichErr) {
        console.warn('Note enriching campaign invite links:', enrichErr.message);
      }
    }

    return res.json({ emails });
  } catch (err) {
    console.error('Error fetching dev emails:', err);
    return res.status(500).json({ error: 'Failed to fetch dev emails.' });
  }
});

// GET /api/dev/stakeholder-statuses (Real-time enrollment status sync for PotentSim)
router.get('/stakeholder-statuses', async (req, res) => {
  try {
    const [result, orgsRes] = await Promise.all([
      db.query(
        `SELECT s.id, LOWER(s.email) as email, s.first_name, s.last_name,
                s.employee_id, s.department, s.designation, s.category,
                s.status, s.is_active, s.created_at,
                o.id as organisation_id, o.name as org_name, UPPER(o.org_code) as org_code
         FROM stakeholders s
         JOIN organisations o ON s.organisation_id = o.id
         WHERE UPPER(COALESCE(o.org_code, '')) != 'DEMOORG2026'
         ORDER BY s.created_at DESC, s.id DESC`
      ),
      db.query(
        `SELECT id, name, UPPER(org_code) as org_code
         FROM organisations
         WHERE UPPER(COALESCE(org_code, '')) != 'DEMOORG2026'
         ORDER BY name ASC`
      ),
    ]);
    return res.json({ statuses: result.rows, organisations: orgsRes.rows });
  } catch (err) {
    console.error('Error fetching stakeholder statuses:', err);
    return res.status(500).json({ error: 'Failed to fetch stakeholder statuses.' });
  }
});

// GET /api/dev/campaign-invites (Real-time OPEN & non-expired campaign invitations across all organisations for PotentSim)
router.get('/campaign-invites', async (req, res) => {
  try {
    await autoCompleteExpiredCampaigns();

    const result = await db.query(
      `SELECT c.id as campaign_id, c.campaign_code, c.title, c.opening_date, c.closing_date, c.status as campaign_status,
              o.id as organisation_id, o.name as org_name, UPPER(o.org_code) as org_code,
              COALESCE(s.email, cp.snapshot_email, '') as to_email,
              COALESCE(s.first_name, cp.snapshot_first_name, 'Stakeholder') as first_name,
              COALESCE(s.last_name, cp.snapshot_last_name, '') as last_name,
              cp.invitation_token as token, cp.invited_at, cp.submission_status
       FROM campaigns c
       JOIN organisations o ON c.organisation_id = o.id
       JOIN campaign_participants cp ON cp.campaign_id = c.id
       LEFT JOIN stakeholders s ON cp.stakeholder_id = s.id
       WHERE c.status = 'OPEN' AND cp.invitation_token IS NOT NULL AND UPPER(COALESCE(o.org_code, '')) != 'DEMOORG2026'
       ORDER BY c.updated_at DESC, cp.id ASC`
    );

    const nowMs = Date.now();
    const byCode = {};
    for (const row of result.rows) {
      const closingEnd = parseIstDateTime(row.closing_date, true);

      // Include all published OPEN campaigns whose closing window has not yet passed
      if (closingEnd && nowMs > closingEnd.getTime()) {
        continue;
      }

      if (!byCode[row.campaign_code]) {
        byCode[row.campaign_code] = {
          campaignCode: row.campaign_code,
          title: row.title,
          organisationId: row.organisation_id,
          orgName: row.org_name,
          orgCode: row.org_code,
          closingDate: row.closing_date ? formatIstDateTime(row.closing_date) : '',
          participants: [],
        };
      }
      byCode[row.campaign_code].participants.push({
        emailId: `db-${row.campaign_id}-${row.token}`,
        toEmail: row.to_email,
        token: row.token,
        firstName: row.first_name || 'Stakeholder',
        sentAt: row.invited_at || new Date().toISOString(),
        submissionStatus: row.submission_status,
      });
    }

    return res.json({ campaigns: Object.values(byCode) });
  } catch (err) {
    console.error('Error fetching live campaign invites:', err);
    return res.status(500).json({ error: 'Failed to fetch campaign invites.' });
  }
});

// POST /api/dev/verify-stakeholders-batch (Batch enrollment verification for PotentSim without rate-limit cap)
router.post('/verify-stakeholders-batch', async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      return res.status(400).json({ error: 'No stakeholders provided for batch verification.' });
    }

    const orgCodes = Array.from(
      new Set(items.map(i => (i.orgCode || '').toString().toUpperCase().trim()).filter(Boolean))
    );
    if (orgCodes.length === 0) {
      return res.status(400).json({ error: 'Valid organisation codes are required.' });
    }

    const orgPlaceholders = orgCodes.map((_, idx) => `$${idx + 1}`).join(', ');
    const orgRes = await db.query(
      `SELECT id, name, UPPER(org_code) as org_code FROM organisations WHERE UPPER(org_code) IN (${orgPlaceholders})`,
      orgCodes
    );
    const orgByCode = new Map(orgRes.rows.map(o => [o.org_code, o]));

    const matchedIdsByOrg = new Map();
    const matchedStakeholders = [];
    let failedCount = 0;

    // Fetch all unverified/matching stakeholders for the referenced organisations in one query
    const orgIds = Array.from(new Set(orgRes.rows.map(o => o.id)));
    const orgIdPlaceholders = orgIds.map((_, idx) => `$${idx + 1}`).join(', ');
    const shRes = orgIds.length > 0
      ? await db.query(
          `SELECT id, organisation_id, first_name, last_name, LOWER(COALESCE(email, '')) as email,
                  UPPER(COALESCE(employee_id, '')) as employee_id, is_active, status
           FROM stakeholders
           WHERE organisation_id IN (${orgIdPlaceholders})`,
          orgIds
        )
      : { rows: [] };

    const shByOrg = new Map();
    for (const row of shRes.rows) {
      if (!shByOrg.has(row.organisation_id)) shByOrg.set(row.organisation_id, []);
      shByOrg.get(row.organisation_id).push(row);
    }

    const seenShIds = new Set();
    for (const item of items) {
      const cleanUserId = (item.userId || '').toString().trim();
      const cleanOrgCode = (item.orgCode || '').toString().toUpperCase().trim();
      const org = orgByCode.get(cleanOrgCode);
      if (!org || !cleanUserId) {
        failedCount++;
        continue;
      }

      const upperId = cleanUserId.toUpperCase();
      const lowerEmail = cleanUserId.toLowerCase();
      const numericId = /^\d+$/.test(cleanUserId) ? parseInt(cleanUserId, 10) : -1;
      const candidates = (shByOrg.get(org.id) || []).filter(
        s => s.employee_id === upperId || s.email === lowerEmail || s.id === numericId
      );

      if (candidates.length === 0) {
        failedCount++;
        continue;
      }

      const sh = candidates.find(r => !r.is_active || r.status !== 'ACTIVE') || candidates[0];
      if (!seenShIds.has(sh.id)) {
        seenShIds.add(sh.id);
        if (!matchedIdsByOrg.has(org.id)) matchedIdsByOrg.set(org.id, []);
        matchedIdsByOrg.get(org.id).push(sh.id);
        matchedStakeholders.push({ id: sh.id, email: sh.email, employeeId: sh.employee_id });
      }
    }

    let verifiedCount = 0;
    for (const [orgId, ids] of matchedIdsByOrg.entries()) {
      const idPlaceholders = ids.map((_, idx) => `$${idx + 2}`).join(', ');
      const updRes = await db.query(
        `UPDATE stakeholders
         SET is_active = true, status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP
         WHERE organisation_id = $1 AND id IN (${idPlaceholders})`,
        [orgId, ...ids]
      );
      verifiedCount += typeof updRes.rowCount === 'number' ? updRes.rowCount : ids.length;

      try {
        await db.query(
          `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
           VALUES ($1, NULL, 'STAKEHOLDER_VERIFIED', $2)`,
          [orgId, `${ids.length} stakeholder(s) verified their enrollment and are now Active.`]
        );
      } catch (_) {}
    }

    return res.json({
      message: `Verified and activated ${verifiedCount} stakeholder(s).`,
      verifiedCount,
      failedCount,
      verifiedIds: Array.from(seenShIds),
      matchedStakeholders,
    });
  } catch (err) {
    console.error('Error in batch dev stakeholder verification:', err);
    return res.status(500).json({ error: 'Batch stakeholder verification failed.' });
  }
});

// DELETE /api/dev/emails/:id
router.delete('/emails/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await db.query('DELETE FROM dev_emails WHERE id = $1', [id]);
    return res.json({ message: 'Email deleted from outbox.' });
  } catch (err) {
    console.error('Error deleting dev email:', err);
    return res.status(500).json({ error: 'Failed to delete email.' });
  }
});

// DELETE /api/dev/emails
router.delete('/emails', async (req, res) => {
  try {
    await db.query('DELETE FROM dev_emails');
    return res.json({ message: 'All dev emails cleared.' });
  } catch (err) {
    console.error('Error clearing dev emails:', err);
    return res.status(500).json({ error: 'Failed to clear dev emails.' });
  }
});

export default router;
