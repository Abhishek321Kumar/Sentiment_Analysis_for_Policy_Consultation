import express from 'express';
import db from '../db.js';
import cryptoUtils from '../utils/crypto.js';
import emailUtils from '../utils/email.js';
import nlp from '../utils/nlp.js';
import authMiddleware from '../middleware/auth.js';
import {
  getTodayDateStr,
  extractDateStr,
  parseIstDateTime,
  formatIstDateTime,
  autoCompleteExpiredCampaigns,
  normalizeDeliveryMode,
  dispatchCampaignInviteBatch,
} from '../utils/campaignLifecycle.js';

const router = express.Router();

// ── Public Token-Gated Shared Analysis Endpoints (Verified by Share Token + Org Code + Account Password) ──
router.get('/shared-analysis/:token', async (req, res) => {
  try {
    await ensureAnalysisColumns();
    const token = String(req.params.token || '').trim();
    if (!token) {
      return res.status(400).json({ error: 'Share token is required.' });
    }

    const shareRes = await db.query(
      `SELECT asl.id, asl.campaign_title, asl.campaign_code, asl.shared_by_name,
              asl.recipient_name, asl.recipient_email, asl.recipient_role,
              asl.expires_at, asl.created_at, o.name as org_name
       FROM analysis_share_links asl
       JOIN organisations o ON asl.organisation_id = o.id
       WHERE asl.token = $1`,
      [token]
    );

    if (shareRes.rows.length === 0) {
      return res.status(404).json({ error: 'Shared analysis link not found or is invalid.' });
    }

    const row = shareRes.rows[0];
    if (new Date() > new Date(row.expires_at)) {
      return res.status(410).json({ error: 'This shared analysis link has expired. Please request a new link.' });
    }

    return res.json({
      valid: true,
      campaignTitle: row.campaign_title,
      campaignCode: row.campaign_code,
      orgName: row.org_name,
      sharedByName: row.shared_by_name,
      recipientName: row.recipient_name,
      recipientEmail: row.recipient_email,
      recipientRole: row.recipient_role,
      expiresAt: row.expires_at,
      sharedAt: row.created_at,
    });
  } catch (err) {
    console.error('Error checking shared analysis token:', err);
    return res.status(500).json({ error: 'Failed to validate shared analysis link.' });
  }
});

router.post('/shared-analysis/:token/verify', async (req, res) => {
  try {
    await ensureAnalysisColumns();
    const token = String(req.params.token || '').trim();
    const cleanOrgCode = String(req.body?.orgCode || '').trim().toUpperCase();
    const rawPassword = String(req.body?.password || '');

    if (!token) {
      return res.status(400).json({ error: 'Share token is required.' });
    }
    if (!cleanOrgCode || !rawPassword) {
      return res.status(400).json({ error: 'Organisation Code and your password are required.' });
    }

    const shareRes = await db.query(
      `SELECT asl.*, o.name as org_name, o.org_code, o.logo_url as org_logo_url,
              u.password_hash, u.account_status
       FROM analysis_share_links asl
       JOIN organisations o ON asl.organisation_id = o.id
       JOIN users u ON asl.recipient_user_id = u.id
       WHERE asl.token = $1`,
      [token]
    );

    if (shareRes.rows.length === 0) {
      return res.status(404).json({ error: 'Shared analysis link not found or is invalid.' });
    }

    const row = shareRes.rows[0];
    if (new Date() > new Date(row.expires_at)) {
      return res.status(410).json({ error: 'This shared analysis link has expired. Please request a new link.' });
    }

    if (String(row.account_status || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
      return res.status(403).json({ error: 'Your account is no longer active in this organisation.' });
    }

    if (cleanOrgCode !== String(row.org_code || '').trim().toUpperCase()) {
      return res.status(401).json({ error: 'Invalid Organisation Code.' });
    }

    const passwordValid = await cryptoUtils.comparePassword(rawPassword, row.password_hash);
    if (!passwordValid) {
      return res.status(401).json({ error: 'Incorrect account password.' });
    }

    let parsedPayload = null;
    try {
      parsedPayload = typeof row.analysis_payload === 'string'
        ? JSON.parse(row.analysis_payload)
        : row.analysis_payload;
    } catch {
      parsedPayload = null;
    }

    if (!parsedPayload) {
      return res.status(500).json({ error: 'Shared analysis report payload is unavailable.' });
    }

    return res.json({
      verified: true,
      analysis: parsedPayload,
      sharedMeta: {
        campaignTitle: row.campaign_title,
        campaignCode: row.campaign_code,
        orgName: row.org_name,
        orgLogoUrl: row.org_logo_url || '',
        sharedByName: row.shared_by_name,
        recipientName: row.recipient_name,
        recipientEmail: row.recipient_email,
        recipientRole: row.recipient_role,
        sharedAt: row.created_at,
        expiresAt: row.expires_at,
      },
    });
  } catch (err) {
    console.error('Error verifying shared analysis access:', err);
    return res.status(500).json({ error: 'Failed to verify credentials for shared analysis.' });
  }
});

router.use(authMiddleware.authenticate);

// Helper to check if user has Admin role
function isAdmin(user) {
  return user.roles && user.roles.includes('ADMIN');
}

// Helper to check if user has Campaign Manager role
function isManager(user) {
  return user.roles && user.roles.includes('CAMPAIGN_MANAGER');
}

// Helper to check if a user has Admin-granted edit permission on a peer manager's campaign
async function hasCampaignEditPermission(campaignId, userId) {
  try {
    const res = await db.query(
      'SELECT 1 FROM campaign_edit_permissions WHERE campaign_id = $1 AND manager_id = $2',
      [campaignId, userId]
    );
    return res.rows.length > 0;
  } catch {
    return false;
  }
}

async function canManagerEditCampaign(campaign, user) {
  if (isAdmin(user)) return true;
  if (campaign.created_by === user.userId) return true;
  if (isManager(user)) {
    return hasCampaignEditPermission(campaign.id, user.userId);
  }
  return false;
}

// Helper to record activity log
async function logActivity(orgId, userId, actionType, description) {
  try {
    await db.query(
      `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
       VALUES ($1, $2, $3, $4)`,
      [orgId, userId, actionType, description]
    );
  } catch (err) {
    console.warn('Activity log insert warning:', err.message);
  }
}

function resolveParticipantDeliveryMode(shId, participantDeliveryModes, defaultMode) {
  if (participantDeliveryModes && typeof participantDeliveryModes === 'object') {
    const override = participantDeliveryModes[shId] ?? participantDeliveryModes[String(shId)];
    if (override !== undefined && override !== null && override !== '') {
      return normalizeDeliveryMode(override);
    }
  }
  return normalizeDeliveryMode(defaultMode);
}

async function fetchStakeholderDeliveryDefaults(orgId, shIds = []) {
  const cleanIds = Array.from(new Set(shIds.map(id => parseInt(id, 10)).filter(Boolean)));
  const map = new Map();
  if (cleanIds.length === 0) return map;
  const res = await db.query(
    `SELECT id, COALESCE(email_delivery_mode, 'POTENTMAIL') as email_delivery_mode
     FROM stakeholders
     WHERE organisation_id = $1 AND id = ANY($2)`,
    [orgId, cleanIds]
  );
  for (const row of res.rows) {
    map.set(row.id, normalizeDeliveryMode(row.email_delivery_mode));
  }
  return map;
}

function areQuestionsValidForLaunch(questions = []) {
  if (!Array.isArray(questions) || questions.length < 1) return false;
  return questions.every(q => {
    const qText = typeof q === 'string' ? q : (q?.questionText || q?.question_text || q?.text || '');
    if (!qText || !qText.trim()) return false;
    const qType = typeof q === 'object' && (q.questionType || q.question_type)
      ? String(q.questionType || q.question_type).toUpperCase()
      : 'TEXT';
    if (['RADIO', 'CHECKBOX', 'DROPDOWN'].includes(qType)) {
      let opts = [];
      if (Array.isArray(q.options)) {
        opts = q.options.map(o => (typeof o === 'string' ? o.trim() : (o?.label || o?.value || '').trim())).filter(Boolean);
      } else if (typeof q.options === 'string') {
        try {
          const parsedOpts = JSON.parse(q.options);
          if (Array.isArray(parsedOpts)) {
            opts = parsedOpts.map(o => (typeof o === 'string' ? o.trim() : (o?.label || o?.value || '').trim())).filter(Boolean);
          }
        } catch {
          opts = [];
        }
      }
      if (opts.length < 2) return false;
      const uniqueOpts = new Set(opts.map(o => o.toLowerCase()));
      if (uniqueOpts.size !== opts.length) return false;
    }
    return true;
  });
}

let datesNullableEnsured = false;
async function ensureCampaignDatesNullable() {
  if (datesNullableEnsured) return;
  try {
    await db.query('ALTER TABLE campaigns ALTER COLUMN opening_date DROP NOT NULL');
    await db.query('ALTER TABLE campaigns ALTER COLUMN closing_date DROP NOT NULL');
    await db.query('ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS scheduled_launch BOOLEAN DEFAULT FALSE');
    datesNullableEnsured = true;
  } catch (err) {
    console.warn('Note ensuring nullable campaign dates:', err.message);
  }
}

async function clearPastDatesOnRevertedDraft(c) {
  if (!c || c.status !== 'DRAFT') return;
  const wasReverted = ['CLOSED', 'DELETED'].includes((c.previous_status || '').toUpperCase());
  if (!wasReverted) return;
  const todayStr = getTodayDateStr();
  const openD = parseIstDateTime(c.opening_date, false);
  const closeD = parseIstDateTime(c.closing_date, true);
  const openStr = openD ? extractDateStr(openD) : '';
  if ((openStr && openStr < todayStr) || (closeD && closeD.getTime() < Date.now())) {
    c.opening_date = null;
    c.closing_date = null;
    c.review_completed = false;
    try {
      await ensureCampaignDatesNullable();
      await db.query(
        `UPDATE campaigns
         SET opening_date = NULL, closing_date = NULL, review_completed = FALSE, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'DRAFT'`,
        [c.id]
      );
    } catch (err) {
      console.warn('Note clearing past dates on reverted draft:', err.message);
    }
  }
}

// ── 1. POST /api/campaigns ──
// CAMPAIGN_MANAGER only. Admin cannot create campaigns (returns 403).
router.post('/', async (req, res) => {
  try {
    // If user is Admin and NOT Campaign Manager -> 403 Forbidden
    if (isAdmin(req.user) && !isManager(req.user)) {
      return res.status(403).json({ error: 'Administrators cannot create campaigns. Only Campaign Managers have this capability.' });
    }

    if (!isManager(req.user)) {
      return res.status(403).json({ error: 'Only Campaign Managers can create campaigns.' });
    }

    const {
      title,
      description = '',
      objectives = '',
      additionalInstructions = '',
      openingDate,
      closingDate,
      questions = [],
      stakeholderIds = [],
      participantDeliveryModes = {},
      status = 'DRAFT',
      publishNow = false,
      reviewCompleted = false,
    } = req.body;
    const orgId = req.user.organisationId;

    const isDraft = !publishNow && status === 'DRAFT';

    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Campaign title is required.' });
    }

    const minAllowedMs = Math.floor(Date.now() / 60000) * 60000;
    const openD = parseIstDateTime(openingDate, false);
    const closeD = parseIstDateTime(closingDate, true);

    if (openingDate && !openD) {
      return res.status(400).json({ error: 'Invalid opening date & time.' });
    }
    if (openD && openD.getTime() < minAllowedMs) {
      return res.status(400).json({ error: 'Opening date & time must be now or in the future (IST). Past date/time cannot be assigned.' });
    }

    if (closingDate && !closeD) {
      return res.status(400).json({ error: 'Invalid closing date & time.' });
    }
    if (closeD && closeD.getTime() < minAllowedMs) {
      return res.status(400).json({ error: 'Closing date & time must be in the future (IST). Past date/time cannot be assigned.' });
    }
    if (openD && closeD && closeD.getTime() <= openD.getTime()) {
      return res.status(400).json({ error: 'End/closing date & time must be later than start/opening date & time.' });
    }

    if (!isDraft && (!openD || !closeD)) {
      return res.status(400).json({ error: 'Title, opening date/time, and closing date/time are required to publish.' });
    }

    // Enforce question validation for publishing
    if (!isDraft) {
      if (!Array.isArray(questions) || questions.length < 1) {
        return res.status(400).json({ error: 'A campaign must have at least 1 question.' });
      }

      // Validate each question structure and answer options
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        const qText = typeof q === 'string' ? q : (q.questionText || q.text || '');
        if (!qText || !qText.trim()) {
          return res.status(400).json({ error: `Question ${i + 1} text cannot be empty.` });
        }

        const qType = typeof q === 'object' && q.questionType ? q.questionType.toUpperCase() : 'TEXT';
        if (['RADIO', 'CHECKBOX', 'DROPDOWN'].includes(qType)) {
          let opts = [];
          if (Array.isArray(q.options)) {
            opts = q.options.map(o => (typeof o === 'string' ? o.trim() : (o.label || o.value || '').trim())).filter(Boolean);
          } else if (typeof q.options === 'string') {
            try { opts = JSON.parse(q.options); } catch { opts = []; }
          }

          if (opts.length < 2) {
            return res.status(400).json({ error: `Question ${i + 1} (${qType}) must have at least 2 non-empty answer options.` });
          }
          const set = new Set(opts.map(o => o.toLowerCase()));
          if (set.size !== opts.length) {
            return res.status(400).json({ error: `Question ${i + 1} contains duplicate answer options.` });
          }
        }
      }
    }

    // If initial stakeholderIds provided, verify all are ACTIVE in this organisation
    const uniqueShIds = Array.from(new Set((stakeholderIds || []).map(id => parseInt(id, 10)).filter(Boolean)));
    const shDefaultModeMap = new Map();
    if (uniqueShIds.length > 0) {
      for (const shId of uniqueShIds) {
        const shCheck = await db.query(
          `SELECT id, is_active, COALESCE(email_delivery_mode, 'POTENTMAIL') as email_delivery_mode
           FROM stakeholders WHERE id = $1 AND organisation_id = $2`,
          [shId, orgId]
        );
        if (shCheck.rows.length === 0 || !shCheck.rows[0].is_active) {
          return res.status(400).json({
            error: `Stakeholder ID ${shId} is not an active stakeholder in this organisation.`,
          });
        }
        shDefaultModeMap.set(shId, normalizeDeliveryMode(shCheck.rows[0].email_delivery_mode));
      }
    }

    const wantsPublish = Boolean(publishNow || status === 'OPEN');
    const isScheduledFutureLaunch = Boolean(
      wantsPublish && openD && Math.floor(openD.getTime() / 60000) > Math.floor(Date.now() / 60000)
    );
    const initialStatus = wantsPublish && !isScheduledFutureLaunch ? 'OPEN' : 'DRAFT';
    const hasMandatoryDetails = Boolean(
      title && title.trim() &&
      description && description.trim() &&
      openD && closeD &&
      areQuestionsValidForLaunch(questions) &&
      uniqueShIds.length > 0
    );
    const isReviewCompleted = initialStatus === 'OPEN' || isScheduledFutureLaunch || (Boolean(reviewCompleted) && hasMandatoryDetails);

    // If publishing or scheduling launch, require at least 1 active stakeholder
    if (wantsPublish && uniqueShIds.length === 0) {
      return res.status(400).json({ error: 'Cannot publish a campaign without selecting at least one active stakeholder.' });
    }

    // Generate unique 8-character uppercase campaign code
    let campaignCode;
    let isUnique = false;
    while (!isUnique) {
      campaignCode = cryptoUtils.generateCampaignCode();
      const existing = await db.query('SELECT id FROM campaigns WHERE campaign_code = $1', [campaignCode]);
      if (existing.rows.length === 0) isUnique = true;
    }

    await ensureCampaignDatesNullable();

    const campaignRes = await db.query(
      `INSERT INTO campaigns (
        organisation_id, campaign_code, title, description, objectives, additional_instructions,
        created_by, opening_date, closing_date, status, published_at, review_completed, scheduled_launch
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [
        orgId,
        campaignCode,
        title.trim(),
        description.trim(),
        (objectives || '').trim(),
        (additionalInstructions || '').trim(),
        req.user.userId,
        openD,
        closeD,
        initialStatus,
        initialStatus === 'OPEN' ? new Date() : null,
        isReviewCompleted,
        isScheduledFutureLaunch,
      ]
    );

    const campaign = campaignRes.rows[0];

    // Insert dynamic questions
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const qText = typeof q === 'string' ? q.trim() : (q.questionText || q.text || '').trim();
      const qType = typeof q === 'object' && q.questionType ? q.questionType.toUpperCase() : 'TEXT';
      const isReq = typeof q === 'object' && typeof q.isRequired === 'boolean' ? q.isRequired : true;

      let optionsStr = '[]';
      if (typeof q === 'object' && q.options) {
        if (Array.isArray(q.options)) {
          optionsStr = JSON.stringify(q.options.map(o => (typeof o === 'string' ? o.trim() : (o.label || o.value || '').trim())).filter(Boolean));
        } else if (typeof q.options === 'string') {
          optionsStr = q.options;
        }
      }

      const minVal = typeof q === 'object' && q.minValue !== undefined ? parseInt(q.minValue, 10) : 1;
      const maxVal = typeof q === 'object' && q.maxValue !== undefined ? parseInt(q.maxValue, 10) : 5;
      const minLen = typeof q === 'object' && q.minLength !== undefined && q.minLength !== null ? parseInt(q.minLength, 10) : null;
      const maxLen = typeof q === 'object' && q.maxLength !== undefined && q.maxLength !== null ? parseInt(q.maxLength, 10) : null;

      await db.query(
        `INSERT INTO campaign_questions (
          campaign_id, question_text, question_order, question_type, is_required, options, min_value, max_value, min_length, max_length
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [campaign.id, qText, i + 1, qType, isReq, optionsStr, minVal, maxVal, minLen, maxLen]
      );
    }

    // Insert participants with unique access tokens
    for (const shId of uniqueShIds) {
      const token = cryptoUtils.generateInvitationToken();
      const mode = resolveParticipantDeliveryMode(shId, participantDeliveryModes, shDefaultModeMap.get(shId));
      await db.query(
        `INSERT INTO campaign_participants (
           campaign_id, stakeholder_id, invitation_status, invitation_token,
           delivery_mode, potentmail_status, real_email_status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          campaign.id,
          shId,
          initialStatus === 'OPEN' ? 'SENT' : 'PENDING',
          token,
          mode,
          'PENDING',
          mode === 'BOTH' ? 'PENDING' : 'NOT_APPLICABLE',
        ]
      );
    }

    // If publishing immediately as OPEN, dispatch invitation emails to all assigned stakeholders
    if (initialStatus === 'OPEN' && uniqueShIds.length > 0) {
      try {
        const orgRes = await db.query('SELECT name FROM organisations WHERE id = $1', [orgId]);
        const orgName = orgRes.rows[0]?.name || 'PotentPolicy';

        const participantsRes = await db.query(
          `SELECT cp.id as participation_id, s.first_name, s.email, cp.invitation_token,
                  COALESCE(cp.delivery_mode, s.email_delivery_mode, 'POTENTMAIL') as delivery_mode
           FROM campaign_participants cp
           JOIN stakeholders s ON cp.stakeholder_id = s.id
           WHERE cp.campaign_id = $1`,
          [campaign.id]
        );

        const formattedClosingDate = formatIstDateTime(closeD);
        await dispatchCampaignInviteBatch(participantsRes.rows, campaign, orgName, formattedClosingDate);
      } catch (emailErr) {
        console.warn('Failed to dispatch campaign invitation emails on create:', emailErr.message);
      }
    }

    await logActivity(
      orgId,
      req.user.userId,
      initialStatus === 'OPEN'
        ? 'CAMPAIGN_OPENED'
        : isScheduledFutureLaunch
          ? 'CAMPAIGN_SCHEDULED'
          : 'CAMPAIGN_CREATED',
      initialStatus === 'OPEN'
        ? `Consultation campaign "${title.trim()}" (${campaignCode}) published with ${uniqueShIds.length} assigned stakeholders.`
        : isScheduledFutureLaunch
          ? `Consultation campaign "${title.trim()}" (${campaignCode}) scheduled to start on ${formatIstDateTime(openD)} (stays Draft until opening time) with ${uniqueShIds.length} assigned stakeholders.`
          : `Consultation campaign "${title.trim()}" (${campaignCode}) created as draft with ${uniqueShIds.length} assigned stakeholders.`
    );

    return res.status(201).json({
      scheduled: isScheduledFutureLaunch,
      status: initialStatus,
      message: initialStatus === 'OPEN'
        ? 'Campaign published successfully.'
        : isScheduledFutureLaunch
          ? `Consultation scheduled for ${formatIstDateTime(openD)}. It will stay as a Draft until the start date & time and activate automatically.`
          : 'Campaign saved as DRAFT.',
      campaign,
    });
  } catch (err) {
    console.error('Error creating campaign:', err);
    return res.status(500).json({ error: 'Failed to create campaign.' });
  }
});

// ── 2. GET /api/campaigns ──
// Admin sees all in org with response counts; Manager sees only own campaigns.
router.get('/', async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);

    await autoCompleteExpiredCampaigns(orgId);
    await ensureAnalysisColumns();

    let queryText = `
      SELECT c.id, c.campaign_code, c.title, c.description, c.objectives, c.status, c.previous_status,
             c.opening_date, c.closing_date, c.created_at, c.created_by,
             COALESCE(c.review_completed, FALSE) as review_completed,
             COALESCE(c.scheduled_launch, FALSE) as scheduled_launch,
             c.analysis_ran_at,
             c.deleted_by, c.deleted_at, c.deletion_reason,
             u.first_name as creator_first_name, u.last_name as creator_last_name, u.email as creator_email, u.department as creator_department
      FROM campaigns c
      JOIN users u ON c.created_by = u.id
      WHERE c.organisation_id = $1 AND c.status != 'DELETED'
    `;
    const params = [orgId];

    // Both Admins and Campaign Managers receive non-deleted org campaigns so multi-manager peers can collaborate/view
    if (!userIsAdmin && !isManager(req.user)) {
      queryText += ' AND c.created_by = $2';
      params.push(req.user.userId);
    }

    queryText += ' ORDER BY c.created_at DESC';

    let delQuery = `
      SELECT c.id, c.campaign_code, c.title, c.description, c.objectives, c.status, c.previous_status,
             c.opening_date, c.closing_date, c.created_at, c.created_by, c.analysis_ran_at,
             c.deleted_by, c.deleted_at, c.deletion_reason,
             u.first_name as creator_first_name, u.last_name as creator_last_name,
             du.first_name as deleter_first_name, du.last_name as deleter_last_name
      FROM campaigns c
      JOIN users u ON c.created_by = u.id
      LEFT JOIN users du ON c.deleted_by = du.id
      WHERE c.organisation_id = $1 AND c.status = 'DELETED'
    `;
    const delParams = [orgId];
    if (!userIsAdmin) {
      delQuery += ' AND c.created_by = $2';
      delParams.push(req.user.userId);
    }
    delQuery += ' ORDER BY c.deleted_at DESC';

    const [
      campaignsRes,
      permRes,
      deletedRes,
      faCountsRes,
      cmCountsRes,
      partCountsRes,
      qRowsRes,
      fsSubRes,
      cmSubRes,
      cpSubRes,
    ] = await Promise.all([
      db.query(queryText, params),
      db.query(
        `SELECT cep.campaign_id, cep.manager_id, u.first_name, u.last_name, u.email
         FROM campaign_edit_permissions cep
         JOIN campaigns c ON cep.campaign_id = c.id
         JOIN users u ON cep.manager_id = u.id
         WHERE c.organisation_id = $1`,
        [orgId]
      ).catch(() => ({ rows: [] })),
      db.query(delQuery, delParams),
      db.query(
        `SELECT fs.campaign_id, COUNT(*) as cnt
         FROM feedback_answers fa
         JOIN feedback_submissions fs ON fa.submission_id = fs.id
         JOIN campaigns c ON fs.campaign_id = c.id
         WHERE c.organisation_id = $1
         GROUP BY fs.campaign_id`,
        [orgId]
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT cm.campaign_id, COUNT(*) as cnt
         FROM comments cm
         JOIN campaigns c ON cm.campaign_id = c.id
         WHERE c.organisation_id = $1
         GROUP BY cm.campaign_id`,
        [orgId]
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT cp.campaign_id,
                COUNT(*) as total_cnt,
                SUM(CASE WHEN s.is_active = TRUE THEN 1 ELSE 0 END) as active_cnt
         FROM campaign_participants cp
         JOIN campaigns c ON cp.campaign_id = c.id
         LEFT JOIN stakeholders s ON cp.stakeholder_id = s.id
         WHERE c.organisation_id = $1
         GROUP BY cp.campaign_id`,
        [orgId]
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT q.campaign_id, q.question_text, q.question_type, q.options
         FROM campaign_questions q
         JOIN campaigns c ON q.campaign_id = c.id
         WHERE c.organisation_id = $1
         ORDER BY q.campaign_id ASC, q.question_order ASC`,
        [orgId]
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT fs.campaign_id, fs.stakeholder_id
         FROM feedback_submissions fs
         JOIN campaigns c ON fs.campaign_id = c.id
         WHERE c.organisation_id = $1`,
        [orgId]
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT cm.campaign_id, cm.stakeholder_id
         FROM comments cm
         JOIN campaigns c ON cm.campaign_id = c.id
         WHERE c.organisation_id = $1`,
        [orgId]
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT cp.campaign_id, cp.stakeholder_id
         FROM campaign_participants cp
         JOIN campaigns c ON cp.campaign_id = c.id
         WHERE c.organisation_id = $1 AND (cp.submission_status = 'SUBMITTED' OR cp.submitted_at IS NOT NULL)`,
        [orgId]
      ).catch(() => ({ rows: [] })),
    ]);

    const campaigns = campaignsRes.rows;
    const deletedCampaigns = deletedRes.rows;

    const permByCampaign = new Map();
    for (const p of permRes.rows) {
      if (!permByCampaign.has(p.campaign_id)) permByCampaign.set(p.campaign_id, []);
      permByCampaign.get(p.campaign_id).push({
        managerId: p.manager_id,
        firstName: p.first_name,
        lastName: p.last_name,
        email: p.email,
      });
    }

    const faCountMap = new Map(faCountsRes.rows.map(r => [r.campaign_id, parseInt(r.cnt || '0', 10)]));
    const cmCountMap = new Map(cmCountsRes.rows.map(r => [r.campaign_id, parseInt(r.cnt || '0', 10)]));
    const partCountMap = new Map(
      partCountsRes.rows.map(r => [
        r.campaign_id,
        { total: parseInt(r.total_cnt || '0', 10), active: parseInt(r.active_cnt || '0', 10) },
      ])
    );

    const questionsByCampaign = new Map();
    for (const q of qRowsRes.rows) {
      if (!questionsByCampaign.has(q.campaign_id)) questionsByCampaign.set(q.campaign_id, []);
      questionsByCampaign.get(q.campaign_id).push(q);
    }

    const fsHasSubmissionsSet = new Set(fsSubRes.rows.map(r => r.campaign_id));
    const subStakeholdersByCampaign = new Map();
    for (const r of [...fsSubRes.rows, ...cmSubRes.rows, ...cpSubRes.rows]) {
      if (!r.stakeholder_id) continue;
      if (!subStakeholdersByCampaign.has(r.campaign_id)) {
        subStakeholdersByCampaign.set(r.campaign_id, new Set());
      }
      subStakeholdersByCampaign.get(r.campaign_id).add(r.stakeholder_id);
    }

    for (const c of campaigns) {
      await clearPastDatesOnRevertedDraft(c);
      c.response_count = fsHasSubmissionsSet.has(c.id)
        ? (faCountMap.get(c.id) || 0)
        : (cmCountMap.get(c.id) || 0);
      const pCounts = partCountMap.get(c.id) || { total: 0, active: 0 };
      c.participant_count = pCounts.total;
      c.active_participant_count = pCounts.active;
      const qList = questionsByCampaign.get(c.id) || [];
      c.question_count = qList.length;
      c.has_valid_questions = areQuestionsValidForLaunch(qList);
      c.participated_count = subStakeholdersByCampaign.get(c.id)?.size || 0;
      const editors = permByCampaign.get(c.id) || [];
      c.allowed_editors = editors;
      c.can_edit = userIsAdmin || c.created_by === req.user.userId || editors.some(e => e.managerId === req.user.userId);
    }

    for (const dc of deletedCampaigns) {
      dc.response_count = cmCountMap.get(dc.id) || 0;
      dc.participant_count = partCountMap.get(dc.id)?.total || 0;
    }

    return res.json({
      campaigns,
      deletedCampaigns,
      isReadOnly: userIsAdmin && !isManager(req.user),
    });
  } catch (err) {
    console.error('Error fetching campaigns:', err);
    return res.status(500).json({ error: 'Failed to fetch campaigns.' });
  }
});

// ── 2b. GET /api/campaigns/share-recipients ──
// Lists active Organisation Administrators and peer Campaign Managers who can receive shared analysis links
router.get('/share-recipients', async (req, res) => {
  try {
    if (!isManager(req.user)) {
      return res.status(403).json({ error: 'Only Campaign Managers can share consultation analysis reports.' });
    }
    const orgId = req.user.organisationId;
    const rowsRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.department, u.designation, ur.role
       FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       WHERE u.organisation_id = $1
         AND u.id != $2
         AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'
         AND ur.role IN ('ADMIN', 'CAMPAIGN_MANAGER')
       ORDER BY ur.role ASC, u.first_name ASC, u.last_name ASC`,
      [orgId, req.user.userId]
    );

    const byUser = new Map();
    for (const r of rowsRes.rows) {
      if (!byUser.has(r.id)) {
        byUser.set(r.id, {
          id: r.id,
          firstName: r.first_name || '',
          lastName: r.last_name || '',
          fullName: `${r.first_name || ''} ${r.last_name || ''}`.trim() || r.email,
          email: r.email,
          department: r.department || '',
          designation: r.designation || '',
          roles: [r.role],
        });
      } else {
        const entry = byUser.get(r.id);
        if (!entry.roles.includes(r.role)) {
          entry.roles.push(r.role);
        }
      }
    }

    return res.json({ recipients: Array.from(byUser.values()) });
  } catch (err) {
    console.error('Error loading share recipients:', err);
    return res.status(500).json({ error: 'Failed to fetch recipients for analysis sharing.' });
  }
});

// ── 3. GET /api/campaigns/:id ──
router.get('/:id', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);
    const allowDeleted = req.query.allowDeleted === 'true';

    await autoCompleteExpiredCampaigns(orgId);

    const campRes = await db.query(
      `SELECT c.id, c.organisation_id, c.campaign_code, c.title, c.description, c.objectives, c.additional_instructions,
              c.status, c.previous_status, c.opening_date, c.closing_date, c.published_at, c.created_by, c.created_at, c.updated_at,
              COALESCE(c.review_completed, FALSE) as review_completed,
              COALESCE(c.scheduled_launch, FALSE) as scheduled_launch,
              c.deleted_by, c.deleted_at, c.deletion_reason,
              u.first_name as creator_first_name, u.last_name as creator_last_name, u.email as creator_email
       FROM campaigns c
       JOIN users u ON c.created_by = u.id
       WHERE c.id = $1 AND c.organisation_id = $2 ${allowDeleted ? '' : "AND c.status != 'DELETED'"}`,
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];
    await clearPastDatesOnRevertedDraft(campaign);
    const respCount = await db.query('SELECT COUNT(*) FROM comments WHERE campaign_id = $1', [campaignId]);
    campaign.response_count = parseInt(respCount.rows[0]?.count || '0', 10);

    // Ownership check: any Admin or Campaign Manager within the same organisation can view campaign details
    if (!userIsAdmin && !isManager(req.user) && campaign.created_by !== req.user.userId) {
      return res.status(403).json({ error: 'You are not authorized to access this campaign.' });
    }

    // Fetch dynamic questions
    const questionsRes = await db.query(
      `SELECT id, question_text, question_order, question_type, is_required, options, min_value, max_value, min_length, max_length
       FROM campaign_questions
       WHERE campaign_id = $1
       ORDER BY question_order ASC`,
      [campaignId]
    );

    const questions = questionsRes.rows.map(q => {
      let opts = [];
      try {
        opts = typeof q.options === 'string' ? JSON.parse(q.options) : (q.options || []);
      } catch {
        opts = [];
      }
      return {
        id: q.id,
        questionText: q.question_text,
        questionOrder: q.question_order,
        questionType: q.question_type || 'TEXT',
        isRequired: q.is_required !== false,
        options: opts,
        minValue: q.min_value ?? 1,
        maxValue: q.max_value ?? 5,
        minLength: q.min_length,
        maxLength: q.max_length,
      };
    });

    // Fetch participants with rich directory details, snapshot fallback (if deleted), submission status, and unique tokens
    const participantsRes = await db.query(
      `SELECT COALESCE(s.id, cp.id) as id,
              COALESCE(s.first_name, cp.snapshot_first_name, 'Deleted') as first_name,
              COALESCE(s.last_name, cp.snapshot_last_name, 'Stakeholder') as last_name,
              COALESCE(s.email, cp.snapshot_email, '') as email,
              s.alternate_email,
              s.contact,
              COALESCE(s.department, cp.snapshot_department, 'General') as department,
              COALESCE(s.designation, cp.snapshot_designation, 'Member') as designation,
              COALESCE(s.category, cp.snapshot_category, 'Employee') as category,
              COALESCE(s.employee_id, cp.snapshot_employee_id) as employee_id,
              COALESCE(s.is_active, false) as is_active,
              cp.stakeholder_id as directory_stakeholder_id,
              COALESCE(cp.delivery_mode, s.email_delivery_mode, 'POTENTMAIL') as delivery_mode,
              cp.potentmail_status,
              cp.real_email_status,
              cp.real_email_error,
              cp.id as participation_id, cp.invited_at, cp.invitation_status, cp.submission_status, cp.invitation_token, cp.submitted_at
       FROM campaign_participants cp
       LEFT JOIN stakeholders s ON cp.stakeholder_id = s.id
       WHERE cp.campaign_id = $1
       ORDER BY COALESCE(s.first_name, cp.snapshot_first_name, 'Deleted') ASC`,
      [campaignId]
    );

    // Check which participants have submitted comments / feedback
    const submittedShRes = await db.query(
      'SELECT DISTINCT stakeholder_id FROM comments WHERE campaign_id = $1 AND stakeholder_id IS NOT NULL',
      [campaignId]
    );
    const submittedSet = new Set(submittedShRes.rows.map(r => r.stakeholder_id));

    // Ensure all participants have an invitation token
    const participants = [];
    let totalParticipated = 0;
    for (const p of participantsRes.rows) {
      let token = p.invitation_token;
      if (!token) {
        token = cryptoUtils.generateInvitationToken();
        await db.query('UPDATE campaign_participants SET invitation_token = $1 WHERE id = $2', [token, p.participation_id]);
      }
      const hasSubmitted =
        (p.directory_stakeholder_id && submittedSet.has(p.directory_stakeholder_id)) ||
        p.submission_status === 'SUBMITTED' ||
        p.invitation_status === 'SUBMITTED' ||
        p.submitted_at !== null;
      if (hasSubmitted) totalParticipated += 1;
      const isInviteSent =
        campaign.status !== 'DRAFT' &&
        p.invitation_status !== 'NOT_SENT' &&
        p.invitation_status !== 'FAILED' &&
        p.invitation_status !== 'PENDING' &&
        (p.invitation_status === 'SENT' || p.invitation_status === 'SUBMITTED' || p.invited_at !== null);
      const invStatus = isInviteSent ? 'Sent' : 'Not Sent';
      const deliveryMode = normalizeDeliveryMode(p.delivery_mode);
      const potentmailStatus = p.potentmail_status || (isInviteSent ? 'SENT' : campaign.status === 'DRAFT' ? 'PENDING' : 'NOT_SENT');
      const realEmailStatus =
        deliveryMode === 'BOTH'
          ? (p.real_email_status && p.real_email_status !== 'NOT_APPLICABLE' ? p.real_email_status : 'PENDING')
          : 'NOT_APPLICABLE';

      participants.push({
        ...p,
        invitation_token: token,
        access_url: `/participate?token=${token}`,
        full_name: `${p.first_name} ${p.last_name}`.trim(),
        department: p.department || 'General',
        designation: p.designation || 'Member',
        category: p.category || 'Employee',
        delivery_mode: deliveryMode,
        potentmail_status: potentmailStatus,
        real_email_status: realEmailStatus,
        real_email_error: p.real_email_error || null,
        submission_status: hasSubmitted ? 'SUBMITTED' : (p.submission_status || 'PENDING'),
        invitation_status: invStatus,
        feedback_status: userIsAdmin && !isManager(req.user)
          ? undefined
          : (hasSubmitted ? 'Submitted' : 'Awaiting Feedback'),
        has_submitted: hasSubmitted,
      });
    }

    const isPermittedEditor = !userIsAdmin && (await hasCampaignEditPermission(campaignId, req.user.userId));
    return res.json({
      campaign: {
        ...campaign,
        response_count: parseInt(campaign.response_count || '0', 10),
        participant_count: participants.length,
        participated_count: totalParticipated,
      },
      questions,
      participants,
      canEdit: !userIsAdmin && (campaign.created_by === req.user.userId || isPermittedEditor) && campaign.status !== 'CLOSED' && campaign.status !== 'DELETED',
    });
  } catch (err) {
    console.error('Error fetching campaign details:', err);
    return res.status(500).json({ error: 'Failed to fetch campaign details.' });
  }
});

// ── 4. PUT /api/campaigns/:id ──
// Status-based edit rules. Admin gets 403.
router.put('/:id', async (req, res) => {
  try {
    // Admin cannot edit campaigns
    if (isAdmin(req.user) && !isManager(req.user)) {
      return res.status(403).json({ error: 'Administrators cannot edit campaigns. Only the Campaign Manager who created the campaign can edit it.' });
    }

    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;

    const campRes = await db.query(
      'SELECT * FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];

    // Must be creator or have Admin-granted edit permission
    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({
        error: 'You cannot edit a campaign created by another Campaign Manager unless permission is granted by your Administrator.',
      });
    }

    if (campaign.status === 'CLOSED') {
      return res.status(400).json({ error: 'Closed campaigns are read-only and cannot be edited.' });
    }

    const commentCountRes = await db.query('SELECT COUNT(*) FROM comments WHERE campaign_id = $1', [campaignId]);
    const subCountRes = await db.query('SELECT COUNT(*) FROM feedback_submissions WHERE campaign_id = $1', [campaignId]);
    const hasResponses = parseInt(commentCountRes.rows[0].count, 10) > 0 || parseInt(subCountRes.rows[0].count, 10) > 0;

    if (campaign.status === 'OPEN') {
      const { closingDate, questions } = req.body;
      if (!closingDate) {
        return res.status(400).json({ error: 'When a campaign is OPEN, closing date & time is required.' });
      }

      const minAllowedMs = Math.floor(Date.now() / 60000) * 60000;
      const closeD = parseIstDateTime(closingDate, true);
      const openD = parseIstDateTime(campaign.opening_date, false);
      if (!closeD || closeD.getTime() < minAllowedMs) {
        return res.status(400).json({ error: 'Closing date & time must be now or in the future (IST).' });
      }
      if (openD && closeD.getTime() <= openD.getTime()) {
        return res.status(400).json({ error: 'Closing date & time must be later than opening date & time.' });
      }

      if (hasResponses && questions && questions.length > 0) {
        return res.status(400).json({
          error: 'A published campaign with existing submissions cannot have its questions modified to preserve the integrity of previous responses.'
        });
      }

      await db.query(
        'UPDATE campaigns SET closing_date = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [closeD, campaignId]
      );
      return res.json({ message: 'Campaign closing date & time updated successfully.' });
    }

    // If DRAFT: full edit
    const {
      title,
      description = '',
      objectives = '',
      additionalInstructions = '',
      openingDate,
      closingDate,
      questions = [],
      stakeholderIds,
      participantDeliveryModes = {},
      reviewCompleted,
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Campaign title is required.' });
    }

    const isDraft = campaign.status === 'DRAFT';
    const minAllowedMs = Math.floor(Date.now() / 60000) * 60000;
    const openD = parseIstDateTime(openingDate, false);
    const closeD = parseIstDateTime(closingDate, true);

    if (openingDate) {
      if (!openD) {
        return res.status(400).json({ error: 'Valid opening date & time is required.' });
      }
      const existingOpenMs = campaign.opening_date ? new Date(campaign.opening_date).getTime() : NaN;
      const isUnchangedExistingToday =
        !Number.isNaN(existingOpenMs) &&
        Math.floor(openD.getTime() / 60000) === Math.floor(existingOpenMs / 60000) &&
        extractDateStr(openD) >= getTodayDateStr();
      if (openD.getTime() < minAllowedMs && !isUnchangedExistingToday) {
        return res.status(400).json({ error: 'Opening date & time must be now or in the future (IST). Past date/time cannot be assigned.' });
      }
    } else if (!isDraft) {
      return res.status(400).json({ error: 'Opening date/time and closing date/time are required.' });
    }

    if (closingDate) {
      if (!closeD) {
        return res.status(400).json({ error: 'Valid closing date & time is required.' });
      }
      if (closeD.getTime() < minAllowedMs) {
        return res.status(400).json({ error: 'Closing date & time must be in the future (IST). Past date/time cannot be assigned.' });
      }
      if (openD && closeD.getTime() <= openD.getTime()) {
        return res.status(400).json({ error: 'End/closing date & time must be later than start/opening date & time.' });
      }
    } else if (!isDraft) {
      return res.status(400).json({ error: 'Opening date/time and closing date/time are required.' });
    }

    if (questions.length < 1) {
      return res.status(400).json({ error: 'A campaign must have at least 1 question.' });
    }

    const rawQuestionsValid = areQuestionsValidForLaunch(questions);

    // Validate questions
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      let qText = typeof q === 'string' ? q : (q.questionText || q.text || '');
      if (!qText || !qText.trim()) {
        if (isDraft) {
          qText = `Question ${i + 1}`;
        } else {
          return res.status(400).json({ error: `Question ${i + 1} text cannot be empty.` });
        }
      }

      const qType = typeof q === 'object' && q.questionType ? q.questionType.toUpperCase() : 'TEXT';
      if (['RADIO', 'CHECKBOX', 'DROPDOWN'].includes(qType)) {
        let opts = [];
        if (Array.isArray(q.options)) {
          opts = q.options.map(o => (typeof o === 'string' ? o.trim() : (o.label || o.value || '').trim())).filter(Boolean);
        } else if (typeof q.options === 'string') {
          try { opts = JSON.parse(q.options); } catch { opts = []; }
        }

        if (!isDraft && opts.length < 2) {
          return res.status(400).json({ error: `Question ${i + 1} (${qType}) must have at least 2 non-empty answer options.` });
        }
        const set = new Set(opts.map(o => o.toLowerCase()));
        if (!isDraft && set.size !== opts.length) {
          return res.status(400).json({ error: `Question ${i + 1} contains duplicate answer options.` });
        }
      }
    }

    let effectiveParticipantCount = 0;
    if (Array.isArray(stakeholderIds)) {
      effectiveParticipantCount = Array.from(new Set(stakeholderIds.map(id => parseInt(id, 10)).filter(Boolean))).length;
    } else {
      const pcRes = await db.query('SELECT COUNT(*) FROM campaign_participants WHERE campaign_id = $1', [campaignId]);
      effectiveParticipantCount = parseInt(pcRes.rows[0]?.count || '0', 10);
    }

    const hasMandatoryDetails = Boolean(
      title && title.trim() &&
      description && description.trim() &&
      openD && closeD &&
      rawQuestionsValid &&
      effectiveParticipantCount > 0
    );
    const nextReviewCompleted = (Boolean(reviewCompleted) || Boolean(campaign.review_completed)) && hasMandatoryDetails;
    const explicitDraftSave = String(req.body?.status || '').toUpperCase() === 'DRAFT';
    const nextScheduledLaunch = explicitDraftSave
      ? false
      : Boolean(
          campaign.scheduled_launch &&
          openD &&
          Math.floor(openD.getTime() / 60000) > Math.floor(Date.now() / 60000)
        );

    await ensureCampaignDatesNullable();

    await db.query(
      `UPDATE campaigns
       SET title = $1, description = $2, objectives = $3, additional_instructions = $4,
           opening_date = $5, closing_date = $6, review_completed = $7, scheduled_launch = $8, updated_at = CURRENT_TIMESTAMP
       WHERE id = $9`,
      [
        title.trim(),
        description.trim(),
        (objectives || '').trim(),
        (additionalInstructions || '').trim(),
        openD,
        closeD,
        nextReviewCompleted,
        nextScheduledLaunch,
        campaignId,
      ]
    );

    // Update questions: delete old, insert new
    await db.query('DELETE FROM campaign_questions WHERE campaign_id = $1', [campaignId]);
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const qText = typeof q === 'string' ? q.trim() : (q.questionText || q.text || '').trim();
      const qType = typeof q === 'object' && q.questionType ? q.questionType.toUpperCase() : 'TEXT';
      const isReq = typeof q === 'object' && typeof q.isRequired === 'boolean' ? q.isRequired : true;

      let optionsStr = '[]';
      if (typeof q === 'object' && q.options) {
        if (Array.isArray(q.options)) {
          optionsStr = JSON.stringify(q.options.map(o => (typeof o === 'string' ? o.trim() : (o.label || o.value || '').trim())).filter(Boolean));
        } else if (typeof q.options === 'string') {
          optionsStr = q.options;
        }
      }

      const minVal = typeof q === 'object' && q.minValue !== undefined ? parseInt(q.minValue, 10) : 1;
      const maxVal = typeof q === 'object' && q.maxValue !== undefined ? parseInt(q.maxValue, 10) : 5;
      const minLen = typeof q === 'object' && q.minLength !== undefined && q.minLength !== null ? parseInt(q.minLength, 10) : null;
      const maxLen = typeof q === 'object' && q.maxLength !== undefined && q.maxLength !== null ? parseInt(q.maxLength, 10) : null;

      await db.query(
        `INSERT INTO campaign_questions (
          campaign_id, question_text, question_order, question_type, is_required, options, min_value, max_value, min_length, max_length
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [campaignId, qText, i + 1, qType, isReq, optionsStr, minVal, maxVal, minLen, maxLen]
      );
    }

    // If stakeholderIds provided in DRAFT, replace participant roster with secure invitation tokens
    if (Array.isArray(stakeholderIds)) {
      const cleanShIds = Array.from(new Set(stakeholderIds.map(id => parseInt(id, 10)).filter(Boolean)));
      const shDefaultModeMap = await fetchStakeholderDeliveryDefaults(orgId, cleanShIds);
      await db.query('DELETE FROM campaign_participants WHERE campaign_id = $1', [campaignId]);
      for (const shId of cleanShIds) {
        const token = cryptoUtils.generateInvitationToken();
        const mode = resolveParticipantDeliveryMode(shId, participantDeliveryModes, shDefaultModeMap.get(shId));
        await db.query(
          `INSERT INTO campaign_participants (
             campaign_id, stakeholder_id, invitation_status, invitation_token,
             delivery_mode, potentmail_status, real_email_status
           )
           VALUES ($1, $2, 'PENDING', $3, $4, 'PENDING', $5) ON CONFLICT DO NOTHING`,
          [campaignId, shId, token, mode, mode === 'BOTH' ? 'PENDING' : 'NOT_APPLICABLE']
        );
      }
    }

    return res.json({ message: 'Campaign updated successfully.' });
  } catch (err) {
    console.error('Error updating campaign:', err);
    return res.status(500).json({ error: 'Failed to update campaign.' });
  }
});

// ── 5. PUT /api/campaigns/:id/participants ──
// Active stakeholders only; removal only allowed in DRAFT status.
router.put('/:id/participants', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const { stakeholderIds = [], participantDeliveryModes = {} } = req.body;

    const campRes = await db.query(
      'SELECT id, status, created_by FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];

    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({ error: 'Not authorized to modify participants for this campaign without Administrator permission.' });
    }

    const currentParticipantsRes = await db.query(
      'SELECT stakeholder_id FROM campaign_participants WHERE campaign_id = $1',
      [campaignId]
    );
    const currentIds = currentParticipantsRes.rows.map(r => r.stakeholder_id);

    // If campaign is OPEN or CLOSED, removal is NOT allowed
    if (campaign.status !== 'DRAFT') {
      const removed = currentIds.filter(id => !stakeholderIds.includes(id));
      if (removed.length > 0) {
        return res.status(400).json({
          error: 'Participants can only be removed while the campaign is in DRAFT status.',
        });
      }
    }

    // Verify all newly selected stakeholders are ACTIVE in this organisation
    const newToAdd = stakeholderIds.filter(id => !currentIds.includes(id));
    if (newToAdd.length > 0) {
      for (const shId of newToAdd) {
        const shCheck = await db.query(
          'SELECT id, is_active FROM stakeholders WHERE id = $1 AND organisation_id = $2',
          [shId, orgId]
        );
        if (shCheck.rows.length === 0 || !shCheck.rows[0].is_active) {
          return res.status(400).json({
            error: `Stakeholder ID ${shId} is not an active stakeholder in this organisation.`,
          });
        }
      }
    }

    const shDefaultModeMap = await fetchStakeholderDeliveryDefaults(orgId, stakeholderIds);

    // If in DRAFT, replace participant list
    if (campaign.status === 'DRAFT') {
      await db.query('DELETE FROM campaign_participants WHERE campaign_id = $1', [campaignId]);
      for (const shId of stakeholderIds) {
        const token = cryptoUtils.generateInvitationToken();
        const mode = resolveParticipantDeliveryMode(shId, participantDeliveryModes, shDefaultModeMap.get(shId));
        await db.query(
          `INSERT INTO campaign_participants (
             campaign_id, stakeholder_id, invitation_status, invitation_token,
             delivery_mode, potentmail_status, real_email_status
           ) VALUES ($1, $2, $3, $4, $5, 'PENDING', $6) ON CONFLICT DO NOTHING`,
          [campaignId, shId, 'PENDING', token, mode, mode === 'BOTH' ? 'PENDING' : 'NOT_APPLICABLE']
        );
      }
    } else {
      // If OPEN, append new ones and dispatch invitations
      for (const shId of newToAdd) {
        const token = cryptoUtils.generateInvitationToken();
        const mode = resolveParticipantDeliveryMode(shId, participantDeliveryModes, shDefaultModeMap.get(shId));
        await db.query(
          `INSERT INTO campaign_participants (
             campaign_id, stakeholder_id, invitation_status, invitation_token,
             delivery_mode, potentmail_status, real_email_status
           ) VALUES ($1, $2, $3, $4, $5, 'PENDING', $6) ON CONFLICT DO NOTHING`,
          [campaignId, shId, 'SENT', token, mode, mode === 'BOTH' ? 'PENDING' : 'NOT_APPLICABLE']
        );
      }

      if (newToAdd.length > 0) {
        try {
          const orgRes = await db.query('SELECT name FROM organisations WHERE id = $1', [orgId]);
          const orgName = orgRes.rows[0]?.name || 'PotentPolicy';

          const newParticipants = await db.query(
            `SELECT cp.id as participation_id, s.first_name, s.email, cp.invitation_token,
                    COALESCE(cp.delivery_mode, s.email_delivery_mode, 'POTENTMAIL') as delivery_mode
             FROM campaign_participants cp
             JOIN stakeholders s ON cp.stakeholder_id = s.id
             WHERE cp.campaign_id = $1 AND s.id = ANY($2)`,
            [campaignId, newToAdd]
          );

          const formattedClosingDate = formatIstDateTime(campaign.closing_date);
          await dispatchCampaignInviteBatch(newParticipants.rows, campaign, orgName, formattedClosingDate);
        } catch (mailErr) {
          console.warn('Failed to dispatch emails to appended participants:', mailErr.message);
        }
      }
    }

    return res.json({ message: 'Campaign participants updated successfully.' });
  } catch (err) {
    console.error('Error updating participants:', err);
    return res.status(500).json({ error: 'Failed to update campaign participants.' });
  }
});

// ── 6. POST /api/campaigns/:id/open ──
// Sets status to OPEN and emails participants
router.post('/:id/open', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;

    const campRes = await db.query(
      'SELECT * FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];

    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({ error: 'Only the creator or a manager with Admin-granted permission can open this campaign.' });
    }

    if (campaign.status !== 'DRAFT') {
      return res.status(400).json({ error: `Cannot open campaign with status '${campaign.status}'.` });
    }

    if (!campaign.title || !campaign.title.trim() || !campaign.description || !campaign.description.trim()) {
      return res.status(400).json({ error: 'Please fill in all mandatory consultation details (title and description) and save before launching.' });
    }

    const openD = parseIstDateTime(campaign.opening_date, false);
    const closeD = parseIstDateTime(campaign.closing_date, true);
    if (!openD || !closeD) {
      return res.status(400).json({ error: 'Opening and closing date & time are required. Please edit the draft, fill valid dates & times, and save before launching.' });
    }
    if (closeD.getTime() <= Date.now()) {
      return res.status(400).json({ error: 'Closing date & time must be in the future (IST). Please edit the draft schedule before launching.' });
    }
    if (extractDateStr(openD) < getTodayDateStr()) {
      return res.status(400).json({ error: 'Opening date must be today or a future date (IST). Please edit the draft schedule before launching.' });
    }
    if (closeD.getTime() <= openD.getTime()) {
      return res.status(400).json({ error: 'Closing date & time must be later than opening date & time.' });
    }

    // Check participants and questions completeness
    const qRowsRes = await db.query(
      'SELECT question_text, question_type, options FROM campaign_questions WHERE campaign_id = $1 ORDER BY question_order ASC',
      [campaignId]
    );
    if (!areQuestionsValidForLaunch(qRowsRes.rows)) {
      return res.status(400).json({ error: 'All consultation questions (and choice options) must be completely filled before launching.' });
    }

    const pCount = await db.query(
      `SELECT COUNT(*) FROM campaign_participants cp
       JOIN stakeholders s ON cp.stakeholder_id = s.id
       WHERE cp.campaign_id = $1 AND s.is_active = TRUE`,
      [campaignId]
    );
    if (parseInt(pCount.rows[0].count, 10) === 0) {
      return res.status(400).json({ error: 'Cannot open a campaign with no active participants. Please select stakeholders first.' });
    }

    // If start date & time is strictly in the future, keep as DRAFT until opening time arrives
    const isFutureStart = Math.floor(openD.getTime() / 60000) > Math.floor(Date.now() / 60000);
    if (isFutureStart) {
      await ensureCampaignDatesNullable();
      await db.query(
        `UPDATE campaigns
         SET scheduled_launch = TRUE,
             review_completed = TRUE,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'DRAFT'`,
        [campaignId]
      );

      await logActivity(
        orgId,
        req.user.userId,
        'CAMPAIGN_SCHEDULED',
        `Consultation "${campaign.title}" (${campaign.campaign_code}) scheduled to open automatically on ${formatIstDateTime(openD)} (stays Draft until start time).`
      );

      return res.json({
        scheduled: true,
        status: 'DRAFT',
        message: `Consultation scheduled for ${formatIstDateTime(openD)}. It will remain in Draft until the start date & time and activate automatically.`,
      });
    }

    // Update status to OPEN
    await db.query(
      `UPDATE campaigns
       SET status = 'OPEN',
           previous_status = 'DRAFT',
           scheduled_launch = FALSE,
           review_completed = TRUE,
           published_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [campaignId]
    );

    // Update participant invitation status to SENT
    await db.query(
      `UPDATE campaign_participants SET invitation_status = 'SENT' WHERE campaign_id = $1 AND invitation_status = 'PENDING'`,
      [campaignId]
    );

    // Fetch all participants with unique tokens to dispatch invitation emails
    const participants = await db.query(
      `SELECT cp.id as participation_id, s.first_name, s.email, cp.invitation_token,
              COALESCE(cp.delivery_mode, s.email_delivery_mode, 'POTENTMAIL') as delivery_mode
       FROM campaign_participants cp
       JOIN stakeholders s ON cp.stakeholder_id = s.id
       WHERE cp.campaign_id = $1`,
      [campaignId]
    );

    const orgRes = await db.query('SELECT name FROM organisations WHERE id = $1', [orgId]);
    const orgName = orgRes.rows[0]?.name || 'PotentPolicy';

    const formattedClosingDate = formatIstDateTime(campaign.closing_date);
    const dispatchStats = await dispatchCampaignInviteBatch(participants.rows, campaign, orgName, formattedClosingDate);

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_OPENED',
      `Consultation "${campaign.title}" (${campaign.campaign_code}) opened: PotentMail sent to ${dispatchStats.potentmailSentCount}/${dispatchStats.total}${
        dispatchStats.realEmailTargetCount > 0
          ? `, Real Email sent to ${dispatchStats.realEmailSentCount}/${dispatchStats.realEmailTargetCount}`
          : ''
      }.`
    );

    let openMsg = `Campaign is now OPEN. PotentMail invitations dispatched to ${dispatchStats.potentmailSentCount} participants.`;
    if (dispatchStats.realEmailTargetCount > 0) {
      openMsg += ` Real email sent to ${dispatchStats.realEmailSentCount}/${dispatchStats.realEmailTargetCount}`;
      if (dispatchStats.realEmailFailedCount > 0 || dispatchStats.realEmailNotConfiguredCount > 0) {
        openMsg += ` (${dispatchStats.realEmailFailedCount + dispatchStats.realEmailNotConfiguredCount} real email issue(s) — check Delivery Status in Details).`;
      } else {
        openMsg += '.';
      }
    }

    return res.json({
      message: openMsg,
      status: 'OPEN',
      dispatchStats,
    });
  } catch (err) {
    console.error('Error opening campaign:', err);
    return res.status(500).json({ error: 'Failed to open campaign.' });
  }
});

// ── 6b. POST /api/campaigns/:id/resend-invitations ──
// Dispatches or resends invitation emails to all assigned participants (or specific stakeholder)
router.post('/:id/resend-invitations', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const { stakeholderId } = req.body || {};

    const campRes = await db.query(
      'SELECT * FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];
    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({ error: 'Not authorized to resend invitations for another manager\'s campaign.' });
    }

    const orgRes = await db.query('SELECT name FROM organisations WHERE id = $1', [orgId]);
    const orgName = orgRes.rows[0]?.name || 'PotentPolicy';

    let queryText = `
      SELECT cp.id as participation_id, cp.invitation_token, cp.submission_status,
             COALESCE(cp.delivery_mode, s.email_delivery_mode, 'POTENTMAIL') as delivery_mode,
             s.id as stakeholder_id, s.first_name, s.email
      FROM campaign_participants cp
      JOIN stakeholders s ON cp.stakeholder_id = s.id
      WHERE cp.campaign_id = $1
    `;
    const params = [campaignId];

    if (stakeholderId) {
      queryText += ' AND s.id = $2';
      params.push(parseInt(stakeholderId, 10));
    }

    const participantsRes = await db.query(queryText, params);
    const targetParticipants = participantsRes.rows.filter(p => p.submission_status !== 'SUBMITTED');

    if (targetParticipants.length === 0) {
      return res.status(400).json({ error: 'No awaiting participants found to dispatch invitations.' });
    }

    for (const p of targetParticipants) {
      if (!p.invitation_token) {
        p.invitation_token = cryptoUtils.generateInvitationToken();
        await db.query('UPDATE campaign_participants SET invitation_token = $1 WHERE id = $2', [p.invitation_token, p.participation_id]);
      }
    }

    const formattedClosingDate = formatIstDateTime(campaign.closing_date);
    const dispatchStats = await dispatchCampaignInviteBatch(targetParticipants, campaign, orgName, formattedClosingDate);

    await logActivity(
      orgId,
      req.user.userId,
      'INVITATIONS_RESENT',
      `Resent invitations for "${campaign.title}": PotentMail ${dispatchStats.potentmailSentCount}/${dispatchStats.total}${
        dispatchStats.realEmailTargetCount > 0
          ? `, Real Email ${dispatchStats.realEmailSentCount}/${dispatchStats.realEmailTargetCount}`
          : ''
      }.`
    );

    let resendMsg = `PotentMail invitations dispatched to ${dispatchStats.potentmailSentCount} of ${dispatchStats.total} stakeholder(s).`;
    if (dispatchStats.realEmailTargetCount > 0) {
      resendMsg += ` Real email sent to ${dispatchStats.realEmailSentCount}/${dispatchStats.realEmailTargetCount}`;
      if (dispatchStats.realEmailFailedCount > 0 || dispatchStats.realEmailNotConfiguredCount > 0) {
        resendMsg += ` (${dispatchStats.realEmailFailedCount + dispatchStats.realEmailNotConfiguredCount} failed or not configured).`;
      } else {
        resendMsg += '.';
      }
    }

    return res.json({
      message: resendMsg,
      count: dispatchStats.potentmailSentCount,
      dispatchStats,
    });
  } catch (err) {
    console.error('Error resending invitations:', err);
    return res.status(500).json({ error: 'Failed to send invitations.' });
  }
});

// ── 7. POST /api/campaigns/:id/close ──
router.post('/:id/close', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;

    const campRes = await db.query(
      'SELECT * FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];

    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({ error: 'Only the creator or a manager with Admin-granted permission can close this campaign.' });
    }

    if (campaign.status !== 'OPEN') {
      return res.status(400).json({ error: `Cannot close campaign with status '${campaign.status}'.` });
    }

    await db.query(
      'UPDATE campaigns SET status = \'CLOSED\', previous_status = \'OPEN\', updated_at = CURRENT_TIMESTAMP WHERE id = $1',
      [campaignId]
    );

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_COMPLETED',
      `Consultation "${campaign.title}" (${campaign.campaign_code}) marked as completed.`
    );

    return res.json({ message: 'Campaign closed successfully.', status: 'CLOSED' });
  } catch (err) {
    console.error('Error closing campaign:', err);
    return res.status(500).json({ error: 'Failed to close campaign.' });
  }
});

// ── 7b. PATCH /api/campaigns/:id/reassign (ADMIN ONLY) ──
// Admin can reassign a consultation campaign to another active Campaign Manager in the same organisation
router.patch('/:id/reassign', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const { newManagerId, reason = '' } = req.body || {};
    const targetMgrId = parseInt(newManagerId, 10);

    if (!targetMgrId || Number.isNaN(targetMgrId)) {
      return res.status(400).json({ error: 'Please select a valid target Campaign Manager.' });
    }

    const campRes = await db.query(
      `SELECT c.id, c.title, c.campaign_code, c.created_by, c.status,
              u.first_name as old_first_name, u.last_name as old_last_name
       FROM campaigns c
       JOIN users u ON c.created_by = u.id
       WHERE c.id = $1 AND c.organisation_id = $2 AND c.status != 'DELETED'`,
      [campaignId, orgId]
    );
    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }
    const camp = campRes.rows[0];

    if (camp.created_by === targetMgrId) {
      return res.status(400).json({ error: 'Campaign is already assigned to this Campaign Manager.' });
    }

    const mgrRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.department
       FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       WHERE u.id = $1 AND u.organisation_id = $2 AND ur.role = 'CAMPAIGN_MANAGER' AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'`,
      [targetMgrId, orgId]
    );
    if (mgrRes.rows.length === 0) {
      return res.status(404).json({ error: 'Selected Campaign Manager was not found or is inactive.' });
    }
    const newMgr = mgrRes.rows[0];

    await db.query(
      'UPDATE campaigns SET created_by = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND organisation_id = $3',
      [targetMgrId, campaignId, orgId]
    );

    const oldName = `${camp.old_first_name || ''} ${camp.old_last_name || ''}`.trim();
    const newName = `${newMgr.first_name || ''} ${newMgr.last_name || ''}`.trim();
    const reasonSuffix = reason.trim() ? ` Reason: ${reason.trim()}` : '';

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_REASSIGNED',
      `Campaign "${camp.title}" (${camp.campaign_code}) reassigned from ${oldName} to ${newName} by Administrator.${reasonSuffix}`
    );

    return res.json({
      message: `Campaign "${camp.title}" reassigned to ${newName}.`,
      newManager: {
        id: newMgr.id,
        firstName: newMgr.first_name,
        lastName: newMgr.last_name,
        email: newMgr.email,
      },
    });
  } catch (err) {
    console.error('Error reassigning campaign:', err);
    return res.status(500).json({ error: 'Failed to reassign campaign.' });
  }
});

// ── 7c. PUT /api/campaigns/:id/edit-permissions (ADMIN ONLY) ──
// Admin grants or revokes edit permissions for peer Campaign Managers on a campaign
router.put('/:id/edit-permissions', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const rawIds = Array.isArray(req.body?.managerIds) ? req.body.managerIds : [];

    const campRes = await db.query(
      'SELECT id, title, campaign_code, created_by FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );
    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }
    const camp = campRes.rows[0];

    const targetIds = Array.from(
      new Set(rawIds.map(id => parseInt(id, 10)).filter(id => !Number.isNaN(id) && id !== camp.created_by))
    );

    let validIds = [];
    if (targetIds.length > 0) {
      const placeholders = targetIds.map((_, i) => `$${i + 2}`).join(', ');
      const validMgrsRes = await db.query(
        `SELECT u.id
         FROM users u
         JOIN user_roles ur ON u.id = ur.user_id
         WHERE u.organisation_id = $1 AND ur.role = 'CAMPAIGN_MANAGER' AND u.id IN (${placeholders})`,
        [orgId, ...targetIds]
      );
      validIds = validMgrsRes.rows.map(r => r.id);
    }

    await db.query('DELETE FROM campaign_edit_permissions WHERE campaign_id = $1', [campaignId]);
    for (const mgrId of validIds) {
      await db.query(
        `INSERT INTO campaign_edit_permissions (campaign_id, manager_id, granted_by)
         VALUES ($1, $2, $3)`,
        [campaignId, mgrId, req.user.userId]
      );
    }

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_PERMISSION_UPDATED',
      `Administrator updated collaborator edit permissions for "${camp.title}" (${camp.campaign_code}): ${validIds.length} peer manager(s) authorised.`
    );

    return res.json({
      message: `Edit permissions updated (${validIds.length} authorised peer manager${validIds.length === 1 ? '' : 's'}).`,
      managerIds: validIds,
    });
  } catch (err) {
    console.error('Error updating campaign edit permissions:', err);
    return res.status(500).json({ error: 'Failed to update campaign edit permissions.' });
  }
});

// ── 7d. POST /api/campaigns/:id/request-deletion ──
// Campaign Manager sends an email request to Organisation Administrator(s) to delete an active or completed campaign
router.post('/:id/request-deletion', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const reason = (req.body?.reason || '').toString().trim();

    const campRes = await db.query(
      'SELECT * FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );
    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }
    const campaign = campRes.rows[0];

    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({
        error: 'You are not authorised to request deletion for this campaign.',
      });
    }

    if (!['OPEN', 'CLOSED'].includes(campaign.status)) {
      return res.status(400).json({
        error: 'Deletion requests via email apply only to active (OPEN) or completed (CLOSED) campaigns.',
      });
    }

    const [orgRes, reqUserRes, adminsRes, countRes, ownerRes, coEditorsRes] = await Promise.all([
      db.query('SELECT name FROM organisations WHERE id = $1', [orgId]),
      db.query('SELECT first_name, last_name, email FROM users WHERE id = $1', [req.user.userId]),
      db.query(
        `SELECT u.id, u.first_name, u.last_name, u.email
         FROM users u
         JOIN user_roles ur ON u.id = ur.user_id
         WHERE u.organisation_id = $1 AND ur.role = 'ADMIN' AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'`,
        [orgId]
      ),
      db.query('SELECT COUNT(*) FROM feedback_submissions WHERE campaign_id = $1', [campaignId]),
      db.query(
        `SELECT u.id, u.first_name, u.last_name, u.email
         FROM users u
         WHERE u.id = $1 AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'`,
        [campaign.created_by]
      ),
      db.query(
        `SELECT u.id, u.first_name, u.last_name, u.email
         FROM campaign_edit_permissions cep
         JOIN users u ON cep.manager_id = u.id
         WHERE cep.campaign_id = $1 AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'`,
        [campaignId]
      ).catch(() => ({ rows: [] })),
    ]);

    const orgName = orgRes.rows[0]?.name || 'PotentPolicy';
    const requester = reqUserRes.rows[0];
    const requesterName = requester
      ? `${requester.first_name || ''} ${requester.last_name || ''}`.trim() || 'Campaign Manager'
      : 'Campaign Manager';
    const responseCount = parseInt(countRes.rows[0]?.count || '0', 10);

    // Determine all Campaign Managers associated with this campaign (owner + Admin-authorised co-editors)
    const associatedManagersMap = new Map();
    for (const r of [...ownerRes.rows, ...coEditorsRes.rows]) {
      if (r && r.id) associatedManagersMap.set(r.id, r);
    }
    const isMultiManager = associatedManagersMap.size > 1;
    const otherManagers = Array.from(associatedManagersMap.values()).filter(m => m.id !== req.user.userId);

    if (adminsRes.rows.length === 0) {
      return res.status(404).json({ error: 'No active Administrator found for this organisation.' });
    }

    const recipientsMap = new Map();
    for (const adm of adminsRes.rows) {
      recipientsMap.set(adm.email.toLowerCase(), { ...adm, isManager: false });
    }
    if (isMultiManager) {
      for (const mgr of otherManagers) {
        if (mgr.email) {
          const key = mgr.email.toLowerCase();
          if (!recipientsMap.has(key)) {
            recipientsMap.set(key, { ...mgr, isManager: true });
          }
        }
      }
    }

    let sentCount = 0;
    for (const recipient of recipientsMap.values()) {
      const payload = {
        to: recipient.email,
        firstName: recipient.first_name || 'Member',
        template: 'CAMPAIGN_DELETION_REQUEST',
        data: {
          title: campaign.title,
          campaignCode: campaign.campaign_code,
          status: campaign.status,
          orgName,
          isMultiManager,
          requesterName,
          responseCount,
          reason,
        },
      };
      if (recipient.isManager) {
        const resDetailed = await emailUtils.sendEmailDetailed({ ...payload, deliveryMode: 'BOTH' });
        if (resDetailed.potentmailStatus === 'SENT' || resDetailed.realEmailStatus === 'SENT') {
          sentCount += 1;
        }
      } else {
        const ok = await emailUtils.sendEmail(payload);
        if (ok) sentCount += 1;
      }
    }

    await db.query(
      'UPDATE campaigns SET deletion_requested_by = $1, deletion_requested_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [req.user.userId, campaignId]
    );

    const statusDescriptor = campaign.status === 'CLOSED' ? 'completed' : 'active';
    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_DELETION_REQUESTED',
      `${requesterName} emailed Administrator requesting deletion of ${statusDescriptor} campaign "${campaign.title}" (${campaign.campaign_code})${reason ? `: ${reason}` : '.'}`
    );

    return res.json({
      message: `Deletion request for ${campaign.title} (${campaign.campaign_code}) sent to Administrator via email.`,
      sentCount,
    });
  } catch (err) {
    console.error('Error requesting active campaign deletion:', err);
    return res.status(500).json({ error: 'Failed to send deletion request to Administrator.' });
  }
});

// ── 8. DELETE /api/campaigns/:id ──
// Soft deletion with reason and audit trail
router.delete('/:id', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);
    const deletionReason = (req.body?.reason || req.body?.deletionReason || req.query?.reason || 'Administrative / Manager action').trim();

    const campRes = await db.query(
      'SELECT * FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];
    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({
        error: 'You cannot delete another manager\'s campaign unless permission is granted by your Administrator.',
      });
    }

    // Draft campaigns can be permanently deleted without specifying a reason and without moving to Deleted Campaign History
    if (campaign.status === 'DRAFT') {
      try {
        await db.query('DELETE FROM feedback_answers WHERE submission_id IN (SELECT id FROM feedback_submissions WHERE campaign_id = $1)', [campaignId]);
        await db.query('DELETE FROM feedback_submissions WHERE campaign_id = $1', [campaignId]);
        await db.query('DELETE FROM comments WHERE campaign_id = $1', [campaignId]);
        await db.query('DELETE FROM campaign_participants WHERE campaign_id = $1', [campaignId]);
        await db.query('DELETE FROM campaign_questions WHERE campaign_id = $1', [campaignId]);
      } catch (cascadeErr) {
        console.warn('Note on draft cascade delete:', cascadeErr.message);
      }

      await db.query('DELETE FROM campaigns WHERE id = $1 AND organisation_id = $2', [campaignId, orgId]);

      try {
        await db.query(
          `DELETE FROM dev_emails WHERE template = 'CAMPAIGN_INVITE' AND (body LIKE $1 OR subject LIKE $2)`,
          [`%${campaign.campaign_code}%`, `%${campaign.title}%`]
        );
      } catch (_) {}

      await logActivity(
        orgId,
        req.user.userId,
        'CAMPAIGN_PERMANENTLY_DELETED',
        `Draft campaign "${campaign.title}" (${campaign.campaign_code}) was permanently deleted.`
      );

      return res.json({
        message: `Draft campaign "${campaign.title}" permanently deleted.`,
        permanentlyDeleted: true,
        campaignId,
      });
    }

    // Check comment count for active/completed campaigns
    const commentCountRes = await db.query(
      'SELECT COUNT(*) FROM comments WHERE campaign_id = $1',
      [campaignId]
    );
    const commentCount = parseInt(commentCountRes.rows[0].count, 10);

    // If Admin: can soft-delete any active/completed campaign into Deleted Campaign History
    if (userIsAdmin) {
      await db.query(
        `UPDATE campaigns
         SET status = 'DELETED', previous_status = $1, deleted_by = $2, deleted_at = CURRENT_TIMESTAMP,
             deletion_reason = $3, updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [campaign.status, req.user.userId, deletionReason, campaignId]
      );

      await logActivity(
        orgId,
        req.user.userId,
        'CAMPAIGN_DELETED',
        `Campaign "${campaign.title}" (${campaign.campaign_code}) soft-deleted by Administrator. Reason: ${deletionReason}`
      );

      return res.json({ message: 'Campaign moved to Deleted Campaign History by administrator.' });
    }

    if (commentCount > 0 || campaign.status === 'CLOSED') {
      return res.status(409).json({
        error: 'Deleting a campaign that has responses needs administrator approval (available in the next stage)',
        needsApproval: true,
      });
    }

    // Active (OPEN) with 0 comments: soft-delete into Deleted Campaign History with reason
    await db.query(
      `UPDATE campaigns
       SET status = 'DELETED', previous_status = $1, deleted_by = $2, deleted_at = CURRENT_TIMESTAMP,
           deletion_reason = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $4`,
      [campaign.status, req.user.userId, deletionReason, campaignId]
    );

    // Remove obsolete CAMPAIGN_INVITE dev emails for this campaign
    try {
      await db.query(
        `DELETE FROM dev_emails WHERE template = 'CAMPAIGN_INVITE' AND (body LIKE $1 OR subject LIKE $2)`,
        [`%${campaign.campaign_code}%`, `%${campaign.title}%`]
      );
    } catch (_) {}

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_DELETED',
      `Campaign "${campaign.title}" (${campaign.campaign_code}) soft-deleted by Campaign Manager. Reason: ${deletionReason}`
    );

    return res.json({ message: 'Campaign deleted successfully.' });
  } catch (err) {
    console.error('Error deleting campaign:', err);
    return res.status(500).json({ error: 'Failed to delete campaign.' });
  }
});

// ── 8b. POST /api/campaigns/:id/revert-draft ──
// Privileges:
// 1. Deleted consultations can ONLY be reverted by Administrator. Campaign managers cannot restore deleted campaigns.
// 2. Completed / Closed consultations can be restarted (reverted to DRAFT) by the Campaign Manager who owns it or Admin.
router.post('/:id/revert-draft', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);

    const campRes = await db.query(
      'SELECT id, title, campaign_code, status, previous_status, created_by FROM campaigns WHERE id = $1 AND organisation_id = $2',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found in your organisation.' });
    }

    const campaign = campRes.rows[0];

    // Strict Privilege Enforcement:
    // Case A: Deleted campaign -> Only Administrators can revert.
    if (campaign.status === 'DELETED') {
      if (!userIsAdmin) {
        return res.status(403).json({
          error: 'Forbidden: Only Administrators have the privilege to revert deleted campaigns back to draft. Campaign Managers do not have permission to restore deleted campaigns.',
        });
      }
    } else if (campaign.status === 'CLOSED') {
      // Case B: Completed / Closed campaign -> Campaign Manager (owner or permitted editor) or Admin can restart/revert to draft
      const allowed = await canManagerEditCampaign(campaign, req.user);
      if (!allowed) {
        return res.status(403).json({
          error: 'Forbidden: Only the campaign owner, a Campaign Manager granted edit permission by the Administrator, or an Administrator can restart this completed consultation.',
        });
      }
    } else {
      return res.status(400).json({
        error: `Campaign is currently in '${campaign.status}' status. Only completed or deleted consultations can be reverted to draft.`,
      });
    }

    // Ensure DB allows NULL dates even if server reloaded via watch without re-running schema.sql
    await ensureCampaignDatesNullable();
    await ensureAnalysisColumns();

    // If this CLOSED campaign had NLP analysis performed, preserve/archive its analysis snapshot before reverting or clearing responses
    if (campaign.status === 'CLOSED') {
      try {
        const existingSnapRes = await db.query(
          'SELECT id FROM campaign_analysis_snapshots WHERE campaign_id = $1 AND organisation_id = $2 AND is_archived = FALSE LIMIT 1',
          [campaignId, orgId]
        );
        if (existingSnapRes.rows.length === 0) {
          const checkAnalyzed = await db.query(
            `SELECT analysis_ran_at FROM campaigns WHERE id = $1`,
            [campaignId]
          );
          if (checkAnalyzed.rows[0]?.analysis_ran_at) {
            const snapPayloadRes = await buildCampaignAnalysisPayload(campaignId, orgId, req.user);
            if (snapPayloadRes.status === 200 && snapPayloadRes.payload?.analysisStatus?.isAnalyzed) {
              await upsertCampaignAnalysisSnapshot(campaignId, orgId, req.user.userId, snapPayloadRes.payload);
            }
          }
        }
        await db.query(
          'UPDATE campaign_analysis_snapshots SET is_archived = TRUE WHERE campaign_id = $1 AND organisation_id = $2',
          [campaignId, orgId]
        );
      } catch (snapErr) {
        console.warn('Note archiving analysis snapshot on revert-draft:', snapErr.message);
      }
    }

    // Reverted consultations always start cleanly as a new consultation cycle (old snapshots remain independent & archived)
    const clearHistorical = campaign.status === 'CLOSED' || (req.body && req.body.clearHistoricalData === true);

    // Revert status to DRAFT, clear all prior cycle dates & analysis state so new cycle gets its own dates and report
    await db.query(
      `UPDATE campaigns
       SET status = 'DRAFT',
           previous_status = $1,
           opening_date = NULL,
           closing_date = NULL,
           published_at = NULL,
           review_completed = FALSE,
           scheduled_launch = FALSE,
           analysis_ran_at = NULL,
           analysis_notes = NULL,
           deleted_by = NULL,
           deleted_at = NULL,
           deletion_reason = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [campaign.status, campaignId]
    );

    // Remove obsolete CAMPAIGN_INVITE dev emails for this campaign so they don't linger in PotentSim
    try {
      await db.query(
        `DELETE FROM dev_emails WHERE template = 'CAMPAIGN_INVITE' AND (body LIKE $1 OR subject LIKE $2)`,
        [`%${campaign.campaign_code}%`, `%${campaign.title}%`]
      );
    } catch (_) {}

    if (clearHistorical) {
      // Clear past submissions and reset participants
      try {
        await db.query('DELETE FROM feedback_answers WHERE submission_id IN (SELECT id FROM feedback_submissions WHERE campaign_id = $1)', [campaignId]);
      } catch (_) {}
      await db.query('DELETE FROM feedback_submissions WHERE campaign_id = $1', [campaignId]);
      await db.query('DELETE FROM comments WHERE campaign_id = $1', [campaignId]);

      // Reset invitation and submission statuses for all participants so they can participate fresh
      await db.query(
        `UPDATE campaign_participants
         SET invitation_status = 'PENDING',
             potentmail_status = 'PENDING',
             real_email_status = CASE WHEN delivery_mode = 'BOTH' THEN 'PENDING' ELSE 'NOT_APPLICABLE' END,
             real_email_error = NULL,
             submission_status = 'PENDING',
             submitted_at = NULL
         WHERE campaign_id = $1`,
        [campaignId]
      );
    }

    const actionDesc = campaign.status === 'CLOSED'
      ? `Completed campaign "${campaign.title}" (${campaign.campaign_code}) was restarted and reverted to DRAFT by ${userIsAdmin ? 'Administrator' : 'Campaign Manager'}`
      : `Campaign "${campaign.title}" (${campaign.campaign_code}) was restored from DELETED back to DRAFT by Administrator`;

    await logActivity(
      orgId,
      req.user.userId,
      campaign.status === 'CLOSED' ? 'CAMPAIGN_RESTARTED' : 'CAMPAIGN_RESTORED',
      `${actionDesc} (${clearHistorical ? 'historical responses cleared for fresh feedbacks' : 'historical data preserved'}).`
    );

    // Notify Organisation Administrator(s) via email whenever a Campaign Manager restarts/reverts a campaign to DRAFT
    if (!userIsAdmin) {
      try {
        const [orgRes, mgrRes, adminsRes] = await Promise.all([
          db.query('SELECT name FROM organisations WHERE id = $1', [orgId]),
          db.query('SELECT first_name, last_name, email FROM users WHERE id = $1', [req.user.userId]),
          db.query(
            `SELECT u.id, u.first_name, u.last_name, u.email
             FROM users u
             JOIN user_roles ur ON u.id = ur.user_id
             WHERE u.organisation_id = $1 AND ur.role = 'ADMIN' AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'`,
            [orgId]
          ),
        ]);

        const orgName = orgRes.rows[0]?.name || 'PotentPolicy';
        const mgr = mgrRes.rows[0];
        const managerName = mgr
          ? `${mgr.first_name || ''} ${mgr.last_name || ''}`.trim() || 'Campaign Manager'
          : 'Campaign Manager';
        const managerEmail = mgr?.email || '';
        const timestampStr = formatIstDateTime(new Date());

        for (const adm of adminsRes.rows) {
          if (!adm.email) continue;
          await emailUtils.sendEmail({
            to: adm.email,
            firstName: adm.first_name || 'Administrator',
            template: 'CAMPAIGN_REVERTED_TO_DRAFT',
            data: {
              title: campaign.title,
              campaignCode: campaign.campaign_code,
              previousStatus: campaign.status,
              orgName,
              managerName,
              managerEmail,
              clearHistorical: Boolean(clearHistorical),
              timestamp: timestampStr,
            },
          });
        }
      } catch (mailErr) {
        console.warn('Failed to send campaign revert notification email to Administrator:', mailErr.message);
      }
    }

    return res.json({
      message: clearHistorical
        ? `Consultation "${campaign.title}" reverted to DRAFT with historical data cleared for fresh feedback. Administrator has been notified.`
        : `Consultation "${campaign.title}" reverted to DRAFT with historical feedback preserved. Administrator has been notified.`,
      campaign: {
        id: campaign.id,
        status: 'DRAFT',
      },
    });
  } catch (err) {
    console.error('Error reverting campaign to draft:', err);
    return res.status(500).json({ error: 'Failed to revert campaign to draft.' });
  }
});

// ── 8c. DELETE /api/campaigns/:id/permanent ──
// Administrator-only privilege: permanently delete a campaign from the database
router.delete('/:id/permanent', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);

    const campRes = await db.query(
      'SELECT id, title, campaign_code, status, created_by FROM campaigns WHERE id = $1 AND organisation_id = $2',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found in this organisation.' });
    }

    const campaign = campRes.rows[0];

    // Administrators can permanently delete any campaign; Campaign Managers can permanently delete their own DRAFT campaigns
    const isDraftOwner = campaign.status === 'DRAFT' && campaign.created_by === req.user.userId;
    if (!userIsAdmin && !isDraftOwner) {
      return res.status(403).json({
        error: 'Forbidden: Only Administrators can permanently delete active, completed, or archived campaigns.',
      });
    }

    // Explicitly delete all child records to ensure clean deletion regardless of db engine
    try {
      await db.query('DELETE FROM feedback_answers WHERE submission_id IN (SELECT id FROM feedback_submissions WHERE campaign_id = $1)', [campaignId]);
      await db.query('DELETE FROM feedback_submissions WHERE campaign_id = $1', [campaignId]);
      await db.query('DELETE FROM comments WHERE campaign_id = $1', [campaignId]);
      await db.query('DELETE FROM campaign_participants WHERE campaign_id = $1', [campaignId]);
      await db.query('DELETE FROM campaign_questions WHERE campaign_id = $1', [campaignId]);
    } catch (cascadeErr) {
      console.warn('Note on cascade delete dependencies:', cascadeErr.message);
    }

    await db.query('DELETE FROM campaigns WHERE id = $1 AND organisation_id = $2', [campaignId, orgId]);

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_PERMANENTLY_DELETED',
      `Campaign "${campaign.title}" (${campaign.campaign_code}) was permanently deleted from the database by Administrator.`
    );

    return res.json({
      message: `Campaign "${campaign.title}" (${campaign.campaign_code}) was permanently deleted from the database.`,
      campaignId,
    });
  } catch (err) {
    console.error('Error permanently deleting campaign:', err);
    return res.status(500).json({ error: 'Failed to permanently delete campaign from database.' });
  }
});

// ── 9. GET /api/campaigns/:id/responses ──
// Paginated responses screen data with anonymised author & "Not analysed yet" placeholder
router.get('/:id/responses', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);

    const campRes = await db.query(
      'SELECT id, title, campaign_code, status, created_by FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];

    if (userIsAdmin && !isManager(req.user)) {
      return res.status(403).json({
        error: 'Administrators cannot view individual stakeholder feedback or sentiment classification. Only aggregate participation counts are visible to Administrators.',
      });
    }

    if (campaign.created_by !== req.user.userId && !isManager(req.user) && !userIsAdmin) {
      return res.status(403).json({ error: 'You are not authorized to view responses for this campaign.' });
    }

    const page = parseInt(req.query.page || '1', 10);
    const limit = parseInt(req.query.limit || '100', 10);
    const offset = (page - 1) * limit;

    // Fetch all configured questions for this campaign
    const questionsRes = await db.query(
      'SELECT id, question_text, question_order, question_type FROM campaign_questions WHERE campaign_id = $1 ORDER BY question_order ASC',
      [campaignId]
    );

    // Total count across feedback_answers and comments
    const totalCountRes = await db.query(
      `SELECT COUNT(*) FROM (
        SELECT fa.id
        FROM feedback_answers fa
        JOIN feedback_submissions fs ON fa.submission_id = fs.id
        WHERE fs.campaign_id = $1
        UNION ALL
        SELECT c.id
        FROM comments c
        WHERE c.campaign_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM feedback_submissions fs2 WHERE fs2.campaign_id = $1
          )
      ) cnt`,
      [campaignId]
    );
    const total = parseInt(totalCountRes.rows[0]?.count || '0', 10);

    // Fetch responses with question context, snapshot fallback (if stakeholder deleted), and real sentiment classification
    const commentsRes = await db.query(
      `SELECT r.id, r.question_id, r.stakeholder_id, r.text, r.sentiment, r.created_at,
              q.question_text, q.question_order, q.question_type,
              COALESCE(s.first_name, r.snapshot_first_name) as first_name,
              COALESCE(s.last_name, r.snapshot_last_name) as last_name,
              COALESCE(s.department, r.snapshot_department, 'General') as department,
              COALESCE(s.designation, r.snapshot_designation, 'Participant') as designation,
              COALESCE(s.category, r.snapshot_category, 'Stakeholder') as category
       FROM (
         SELECT fa.id, fa.question_id, fs.stakeholder_id, fa.answer_value as text, fa.sentiment, fa.created_at,
                fs.snapshot_first_name, fs.snapshot_last_name, fs.snapshot_department, fs.snapshot_designation, fs.snapshot_category
         FROM feedback_answers fa
         JOIN feedback_submissions fs ON fa.submission_id = fs.id
         WHERE fs.campaign_id = $1
         UNION ALL
         SELECT c.id, c.question_id, c.stakeholder_id, c.text, c.sentiment, c.created_at,
                c.snapshot_first_name, c.snapshot_last_name, c.snapshot_department, c.snapshot_designation, c.snapshot_category
         FROM comments c
         WHERE c.campaign_id = $1
           AND NOT EXISTS (
             SELECT 1 FROM feedback_submissions fs2 WHERE fs2.campaign_id = $1
           )
       ) r
       JOIN campaign_questions q ON r.question_id = q.id
       LEFT JOIN stakeholders s ON r.stakeholder_id = s.id
       ORDER BY r.created_at DESC
       LIMIT $2 OFFSET $3`,
      [campaignId, limit, offset]
    );

    // Build deterministic anonymised mapping per stakeholder within this campaign
    const distinctStakeholders = await db.query(
      `SELECT DISTINCT stakeholder_id
       FROM (
         SELECT fs.stakeholder_id FROM feedback_submissions fs WHERE fs.campaign_id = $1
         UNION
         SELECT c.stakeholder_id FROM comments c WHERE c.campaign_id = $1
       ) st
       WHERE stakeholder_id IS NOT NULL`,
      [campaignId]
    );

    const anonMap = new Map();
    distinctStakeholders.rows.forEach((row, idx) => {
      anonMap.set(row.stakeholder_id, `Stakeholder ${idx + 1}`);
    });

    const showIdentity = process.env.SHOW_COMMENTER_IDENTITY !== 'false';

    const formattedComments = commentsRes.rows.map(cm => {
      const realName = `${cm.first_name || ''} ${cm.last_name || ''}`.trim();
      const fallbackAnon = anonMap.get(cm.stakeholder_id) || 'Stakeholder';
      const displayName = showIdentity && realName ? realName : (realName || fallbackAnon);

      return {
        id: cm.id,
        questionId: cm.question_id,
        questionText: cm.question_text,
        questionOrder: cm.question_order,
        questionType: cm.question_type || 'TEXT',
        text: cm.text,
        stakeholderId: cm.stakeholder_id,
        department: cm.department || 'General',
        designation: cm.designation || 'Participant',
        category: cm.category || 'Stakeholder',
        author: displayName,
        stakeholderName: displayName,
        createdAt: cm.created_at,
        sentiment: cm.sentiment ? (cm.sentiment.charAt(0).toUpperCase() + cm.sentiment.slice(1).toLowerCase()) : 'Not analysed yet',
      };
    });

    const canEdit = await canManagerEditCampaign(campaign, req.user);

    return res.json({
      campaign: {
        id: campaign.id,
        title: campaign.title,
        campaignCode: campaign.campaign_code,
        status: campaign.status,
        createdBy: campaign.created_by,
        created_by: campaign.created_by,
        canEdit,
      },
      questions: questionsRes.rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
      responses: formattedComments,
    });
  } catch (err) {
    console.error('Error fetching campaign responses:', err);
    return res.status(500).json({ error: 'Failed to fetch campaign responses.' });
  }
});

// ── 9b. DELETE /api/campaigns/:id/responses/:responseId ──
// Campaign Manager or Admin privilege: delete a specific response
router.delete('/:id/responses/:responseId', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const responseId = parseInt(req.params.responseId, 10);
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);

    const campRes = await db.query(
      'SELECT id, title, campaign_code, status, created_by FROM campaigns WHERE id = $1 AND organisation_id = $2',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found in your organisation.' });
    }

    const campaign = campRes.rows[0];

    // Permission check: Admin, Campaign Owner, or Manager with Admin-granted permission
    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to delete responses for another manager\'s campaign.' });
    }

    let deleted = false;

    // 1. Check if response is in feedback_answers
    const faRes = await db.query(
      `SELECT fa.id, fa.submission_id, fs.stakeholder_id, fa.question_id
       FROM feedback_answers fa
       JOIN feedback_submissions fs ON fa.submission_id = fs.id
       WHERE fa.id = $1 AND fs.campaign_id = $2`,
      [responseId, campaignId]
    );

    if (faRes.rows.length > 0) {
      const { submission_id, stakeholder_id, question_id } = faRes.rows[0];
      await db.query('DELETE FROM feedback_answers WHERE id = $1', [responseId]);
      deleted = true;

      // Clean up matching legacy comments row if synced
      try {
        await db.query(
          'DELETE FROM comments WHERE campaign_id = $1 AND stakeholder_id = $2 AND question_id = $3',
          [campaignId, stakeholder_id, question_id]
        );
      } catch (_) {}

      // Check if submission has remaining answers
      const remainingAnswers = await db.query(
        'SELECT COUNT(*) FROM feedback_answers WHERE submission_id = $1',
        [submission_id]
      );
      if (parseInt(remainingAnswers.rows[0].count, 10) === 0) {
        await db.query('DELETE FROM feedback_submissions WHERE id = $1', [submission_id]);
        await db.query(
          `UPDATE campaign_participants
           SET submission_status = 'PENDING', submitted_at = NULL
           WHERE campaign_id = $1 AND stakeholder_id = $2`,
          [campaignId, stakeholder_id]
        );
      }
    } else {
      // 2. Check if response is in comments table
      const commRes = await db.query(
        'SELECT id, stakeholder_id, question_id FROM comments WHERE id = $1 AND campaign_id = $2',
        [responseId, campaignId]
      );
      if (commRes.rows.length > 0) {
        const { stakeholder_id } = commRes.rows[0];
        await db.query('DELETE FROM comments WHERE id = $1', [responseId]);
        deleted = true;

        const remainingComments = await db.query(
          'SELECT COUNT(*) FROM comments WHERE campaign_id = $1 AND stakeholder_id = $2',
          [campaignId, stakeholder_id]
        );
        if (parseInt(remainingComments.rows[0].count, 10) === 0) {
          await db.query(
            `UPDATE campaign_participants
             SET submission_status = 'PENDING', submitted_at = NULL
             WHERE campaign_id = $1 AND stakeholder_id = $2`,
            [campaignId, stakeholder_id]
          );
        }
      }
    }

    if (!deleted) {
      return res.status(404).json({ error: 'Response record not found for this campaign.' });
    }

    await logActivity(
      orgId,
      req.user.userId,
      'RESPONSE_DELETED',
      `Deleted individual response (#${responseId}) from campaign "${campaign.title}" (${campaign.campaign_code}).`
    );

    return res.json({ message: 'Response deleted successfully.' });
  } catch (err) {
    console.error('Error deleting response:', err);
    return res.status(500).json({ error: 'Failed to delete response.' });
  }
});

// ── 9c. DELETE /api/campaigns/:id/responses ──
// Campaign Manager (owner) or Admin privilege: delete ALL responses for a campaign
router.delete('/:id/responses', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);

    const campRes = await db.query(
      'SELECT id, title, campaign_code, status, created_by FROM campaigns WHERE id = $1 AND organisation_id = $2',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found in your organisation.' });
    }

    const campaign = campRes.rows[0];

    // Permission check: Admin, Campaign Owner, or Manager with Admin-granted permission
    if (!(await canManagerEditCampaign(campaign, req.user))) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to delete responses for another manager\'s campaign.' });
    }

    // Purge all responses and submissions for this campaign
    try {
      await db.query(
        'DELETE FROM feedback_answers WHERE submission_id IN (SELECT id FROM feedback_submissions WHERE campaign_id = $1)',
        [campaignId]
      );
    } catch (_) {}
    await db.query('DELETE FROM feedback_submissions WHERE campaign_id = $1', [campaignId]);
    await db.query('DELETE FROM comments WHERE campaign_id = $1', [campaignId]);

    // Reset all participants
    await db.query(
      `UPDATE campaign_participants
       SET submission_status = 'PENDING', submitted_at = NULL
       WHERE campaign_id = $1`,
      [campaignId]
    );

    await logActivity(
      orgId,
      req.user.userId,
      'ALL_RESPONSES_DELETED',
      `Purged all responses and reset participants for campaign "${campaign.title}" (${campaign.campaign_code}).`
    );

    return res.json({ message: 'All responses for this consultation campaign have been deleted.' });
  } catch (err) {
    console.error('Error deleting all responses:', err);
    return res.status(500).json({ error: 'Failed to delete all responses.' });
  }
});

let analysisColumnsEnsured = false;
async function ensureAnalysisColumns() {
  if (analysisColumnsEnsured) return;
  try {
    await db.query("ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS analysis_notes TEXT DEFAULT ''");
    await db.query('ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS analysis_ran_at TIMESTAMP DEFAULT NULL');
    await db.query(
      `CREATE TABLE IF NOT EXISTS campaign_analysis_snapshots (
         id SERIAL PRIMARY KEY,
         campaign_id INTEGER NOT NULL,
         organisation_id INTEGER NOT NULL,
         campaign_code VARCHAR(64),
         campaign_title TEXT NOT NULL,
         is_archived BOOLEAN DEFAULT FALSE,
         turnout_pct INTEGER DEFAULT 0,
         invited_count INTEGER DEFAULT 0,
         participated_count INTEGER DEFAULT 0,
         positive_pct INTEGER DEFAULT 0,
         neutral_pct INTEGER DEFAULT 0,
         negative_pct INTEGER DEFAULT 0,
         average_rating NUMERIC(4,2),
         consensus_verdict TEXT,
         system_decision TEXT,
         analysis_payload TEXT NOT NULL,
         created_by INTEGER,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
       )`
    );
    await db.query(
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
       )`
    );
    analysisColumnsEnsured = true;
  } catch (err) {
    console.warn('Note ensuring campaign analysis columns:', err.message);
  }
}

async function upsertCampaignAnalysisSnapshot(campaignId, orgId, userId, payload, { updateTimestamp = false } = {}) {
  await ensureAnalysisColumns();
  if (!payload || !payload.campaign) return null;

  const camp = payload.campaign;
  const kpis = payload.kpis || {};
  const sent = kpis.sentiment || {};
  const rat = kpis.rating || {};
  const sysDec = payload.systemDecision || {};
  const analyzedTimestamp = payload.analysisStatus?.analysisRanAt || camp.analysisRanAt || null;
  const analyzedAtDate = analyzedTimestamp ? new Date(analyzedTimestamp) : new Date();
  const serialized = JSON.stringify(payload);

  const existing = await db.query(
    `SELECT id, created_at FROM campaign_analysis_snapshots
     WHERE campaign_id = $1 AND organisation_id = $2 AND is_archived = FALSE
     ORDER BY created_at DESC LIMIT 1`,
    [campaignId, orgId]
  );

  if (existing.rows.length > 0) {
    const snapId = existing.rows[0].id;
    await db.query(
      `UPDATE campaign_analysis_snapshots
       SET campaign_code = $1,
           campaign_title = $2,
           turnout_pct = $3,
           invited_count = $4,
           participated_count = $5,
           positive_pct = $6,
           neutral_pct = $7,
           negative_pct = $8,
           average_rating = $9,
           consensus_verdict = $10,
           system_decision = $11,
           analysis_payload = $12,
           created_at = CASE WHEN $13 THEN $14 ELSE created_at END
       WHERE id = $15`,
      [
        camp.campaignCode || '',
        camp.title || 'Consultation Campaign',
        Number(kpis.turnoutPct || 0),
        Number(kpis.invitedCount || 0),
        Number(kpis.participatedCount || 0),
        Number(sent.positivePct || 0),
        Number(sent.neutralPct || 0),
        Number(sent.negativePct || 0),
        rat.averageRating !== null && rat.averageRating !== undefined ? Number(rat.averageRating) : null,
        kpis.consensus?.verdict || 'ANALYZED',
        sysDec.decisionTitle || kpis.consensus?.verdict || 'ANALYZED',
        serialized,
        Boolean(updateTimestamp),
        analyzedAtDate,
        snapId,
      ]
    );
    return snapId;
  }

  const ins = await db.query(
    `INSERT INTO campaign_analysis_snapshots (
       campaign_id, organisation_id, campaign_code, campaign_title, is_archived,
       turnout_pct, invited_count, participated_count,
       positive_pct, neutral_pct, negative_pct, average_rating,
       consensus_verdict, system_decision, analysis_payload, created_by, created_at
     )
     VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     RETURNING id`,
    [
      campaignId,
      orgId,
      camp.campaignCode || '',
      camp.title || 'Consultation Campaign',
      Number(kpis.turnoutPct || 0),
      Number(kpis.invitedCount || 0),
      Number(kpis.participatedCount || 0),
      Number(sent.positivePct || 0),
      Number(sent.neutralPct || 0),
      Number(sent.negativePct || 0),
      rat.averageRating !== null && rat.averageRating !== undefined ? Number(rat.averageRating) : null,
      kpis.consensus?.verdict || 'ANALYZED',
      sysDec.decisionTitle || kpis.consensus?.verdict || 'ANALYZED',
      serialized,
      userId || null,
      analyzedAtDate,
    ]
  );
  return ins.rows[0]?.id || null;
}

function normalizeSentimentLabel(val) {
  const s = String(val || '').toUpperCase().trim();
  if (s.includes('POS')) return 'POSITIVE';
  if (s.includes('NEG') || s.includes('CRIT')) return 'NEGATIVE';
  if (s.includes('NEU')) return 'NEUTRAL';
  return null;
}

/**
 * Shared synthesis helper for both live consultation analysis and snapshot re-runs.
 */
function computeAnalysisSynthesis({
  title,
  campaignCode,
  invitedCount,
  participatedCount,
  turnoutPct,
  overallPositive,
  overallNeutral,
  overallNegative,
  averageRating,
  totalRatingsCount,
  totalAnalyzableAnswers,
  pendingAnswersCount,
  departmentBreakdown = [],
}) {
  const totalClassified = overallPositive + overallNeutral + overallNegative;
  const positivePct = totalClassified > 0 ? Math.round((overallPositive / totalClassified) * 100) : 0;
  const neutralPct = totalClassified > 0 ? Math.round((overallNeutral / totalClassified) * 100) : 0;
  const negativePct = totalClassified > 0 ? Math.max(0, 100 - positivePct - neutralPct) : 0;
  const hasPendingAnalysis = pendingAnswersCount > 0;

  let consensus = {
    verdict: 'PENDING NLP ANALYSIS',
    badgeTone: 'pending',
    subtitle: totalAnalyzableAnswers > 0
      ? `${pendingAnswersCount} response(s) awaiting manual NLP analysis`
      : 'No analyzable responses submitted yet',
  };

  if (participatedCount === 0) {
    consensus = {
      verdict: 'NO RESPONSES RECORDED',
      badgeTone: 'neutral',
      subtitle: 'Consultation closed without stakeholder submissions',
    };
  } else if (totalClassified > 0 && !hasPendingAnalysis) {
    if (positivePct >= 75) {
      consensus = {
        verdict: 'STRONG CONSENSUS (APPROVE)',
        badgeTone: 'positive',
        subtitle: `Exceeds 75% institutional endorsement threshold (${positivePct}% positive)`,
      };
    } else if (positivePct >= 60) {
      consensus = {
        verdict: 'PASS WITH MINOR REVISIONS',
        badgeTone: 'positive',
        subtitle: `Meets 60% endorsement baseline (${positivePct}% positive)`,
      };
    } else if (positivePct >= 40) {
      consensus = {
        verdict: 'MIXED ALIGNMENT (DELIBERATE)',
        badgeTone: 'warning',
        subtitle: `Below 60% endorsement baseline (${positivePct}% positive, ${negativePct}% critical)`,
      };
    } else {
      consensus = {
        verdict: 'CRITICAL FRICTION (REVISE)',
        badgeTone: 'negative',
        subtitle: `High stakeholder friction (${negativePct}% critical concerns)`,
      };
    }
  } else if (totalClassified > 0 && hasPendingAnalysis) {
    consensus = {
      verdict: 'PARTIAL ANALYSIS (RE-RUN NLP)',
      badgeTone: 'warning',
      subtitle: `${pendingAnswersCount} response(s) still pending NLP classification`,
    };
  }

  const lowAlignedDepts = departmentBreakdown.filter(d => d.lowAlignment).map(d => d.department);
  const topAlignedDepts = departmentBreakdown.filter(d => d.positivePct !== null && d.positivePct >= 70).map(d => d.department);

  let executiveSummaryNote = '';
  if (participatedCount === 0) {
    executiveSummaryNote = 'No stakeholder responses were recorded for this consultation campaign.';
  } else if (totalClassified === 0) {
    executiveSummaryNote = `Responses are currently in Pending status (${pendingAnswersCount} qualitative/rating answer${pendingAnswersCount === 1 ? '' : 's'}). Click "Get Analysis" or "Re-run NLP Analysis" to classify stakeholder sentiment and generate alignment insights.`;
  } else {
    const parts = [
      `Consultation achieved ${turnoutPct}% stakeholder turnout (${participatedCount}/${invitedCount} invited) with ${positivePct}% positive endorsement (${overallPositive} positive, ${overallNeutral} neutral, ${overallNegative} critical).`,
    ];
    if (averageRating !== null) {
      parts.push(`Average quantitative scale rating is ${averageRating} / 5.0 across ${totalRatingsCount} rating response(s).`);
    }
    if (topAlignedDepts.length > 0) {
      parts.push(`Strongest alignment observed in ${topAlignedDepts.slice(0, 3).join(', ')}.`);
    }
    if (lowAlignedDepts.length > 0) {
      parts.push(`Departmental friction (<60% positive) flagged in ${lowAlignedDepts.join(', ')} — review open-ended feedback below for targeted revisions.`);
    }
    executiveSummaryNote = parts.join(' ');
  }

  const suggestedNotes = [
    `Key Consultation Takeaways (${title} • ${campaignCode}):`,
    `1. Turnout & Participation: ${participatedCount} of ${invitedCount} invited stakeholders submitted feedback (${turnoutPct}% turnout).`,
    totalClassified > 0
      ? `2. Policy Polarity & Verdict: ${positivePct}% Positive (${overallPositive} Endorsed, ${overallNeutral} Neutral, ${overallNegative} Critical) — ${consensus.verdict}.`
      : '2. Policy Polarity: Pending manual NLP analysis trigger.',
    lowAlignedDepts.length > 0
      ? `3. Departmental Friction: ${lowAlignedDepts.join(', ')} recorded <60% positive alignment; recommend targeted clause review.`
      : topAlignedDepts.length > 0
        ? `3. Departmental Consensus: Strong positive alignment across ${topAlignedDepts.slice(0, 3).join(', ')}.`
        : '3. Departmental Alignment: Reviewed across participating cohorts.',
  ].join('\n');

  const confidenceTier = `${turnoutPct}% Turnout (${participatedCount}/${invitedCount} Stakeholders)`;
  let systemDecision = {
    decisionTitle: 'Re-run NLP Analysis to View Final Decision',
    decisionCode: 'PENDING',
    tone: 'pending',
    confidenceLabel: confidenceTier,
    summaryRationale:
      participatedCount === 0
        ? 'No stakeholder feedback was recorded before this consultation closed.'
        : 'Click "Get Analysis" or "Re-run NLP Analysis" to analyze responses and generate the final consultation decision.',
    suggestions: [],
  };

  if (participatedCount > 0 && totalClassified > 0 && !hasPendingAnalysis) {
    if (positivePct >= 75 && (averageRating === null || averageRating >= 3.8) && lowAlignedDepts.length === 0) {
      systemDecision.decisionTitle = 'Ready to Approve';
      systemDecision.decisionCode = 'APPROVE';
      systemDecision.tone = 'positive';
      systemDecision.summaryRationale = `${positivePct}% of stakeholder responses are positive (${overallPositive} positive, ${overallNeutral} neutral, ${overallNegative} critical)${averageRating !== null ? ` with an average rating of ${averageRating}/5.0` : ''}. There are no major objections across departments, so this policy is ready to roll out.`;
    } else if (positivePct >= 60 && (averageRating === null || averageRating >= 3.2)) {
      systemDecision.decisionTitle = 'Approve with Small Changes';
      systemDecision.decisionCode = 'APPROVE_WITH_REVISIONS';
      systemDecision.tone = 'positive';
      systemDecision.summaryRationale = `${positivePct}% of responses support the policy (${overallPositive} positive, ${overallNeutral} neutral, ${overallNegative} critical). Overall sentiment supports moving forward with minor updates to address the concerns raised.`;
    } else if (positivePct >= 40) {
      systemDecision.decisionTitle = 'Revise Before Approving';
      systemDecision.decisionCode = 'DEFER_AND_REVISE';
      systemDecision.tone = 'warning';
      systemDecision.summaryRationale = `Feedback is mixed (${positivePct}% positive, ${neutralPct}% neutral, ${negativePct}% critical), which is below the 60% approval target. Revisions are needed before launching the policy.`;
    } else {
      systemDecision.decisionTitle = 'Major Changes Needed';
      systemDecision.decisionCode = 'MAJOR_REVISION';
      systemDecision.tone = 'negative';
      systemDecision.summaryRationale = `Many stakeholders raised concerns (${negativePct}% critical vs. ${positivePct}% positive). Major policy revisions are needed before moving forward.`;
    }
  }

  return {
    totalClassified,
    positivePct,
    neutralPct,
    negativePct,
    hasPendingAnalysis,
    consensus,
    executiveSummaryNote,
    suggestedNotes,
    systemDecision,
  };
}

async function buildCampaignAnalysisPayload(campaignId, orgId, user) {
  await ensureAnalysisColumns();
  await autoCompleteExpiredCampaigns(orgId);

  const campRes = await db.query(
    `SELECT c.id, c.organisation_id, c.campaign_code, c.title, c.description, c.objectives,
            c.additional_instructions, c.status, c.opening_date, c.closing_date,
            c.created_by, c.created_at, c.updated_at,
            COALESCE(c.analysis_notes, '') as analysis_notes,
            c.analysis_ran_at,
            u.first_name as creator_first_name, u.last_name as creator_last_name
     FROM campaigns c
     JOIN users u ON c.created_by = u.id
     WHERE c.id = $1 AND c.organisation_id = $2 AND c.status != 'DELETED'`,
    [campaignId, orgId]
  );

  if (campRes.rows.length === 0) {
    return { status: 404, payload: { error: 'Campaign not found.' } };
  }

  const campaign = campRes.rows[0];
  const userIsAdmin = isAdmin(user);

  if (userIsAdmin && !isManager(user)) {
    return {
      status: 403,
      payload: {
        error: 'Administrators cannot view individual stakeholder feedback or sentiment analysis. Only Campaign Managers have access to Policy Consultation Analysis.',
      },
    };
  }

  if (campaign.status !== 'CLOSED') {
    return {
      status: 400,
      payload: {
        error: 'Policy Consultation Analysis is only available for completed (CLOSED) consultation campaigns.',
      },
    };
  }

  const [questionsRes, participantsRes, answersRes] = await Promise.all([
    db.query(
      `SELECT id, question_text, question_order, question_type, is_required, options, min_value, max_value, min_length, max_length
       FROM campaign_questions
       WHERE campaign_id = $1
       ORDER BY question_order ASC`,
      [campaignId]
    ),
    db.query(
      `SELECT cp.id as participation_id, cp.stakeholder_id,
              cp.submission_status, cp.invitation_status, cp.submitted_at,
              COALESCE(s.first_name, cp.snapshot_first_name, 'Deleted') as first_name,
              COALESCE(s.last_name, cp.snapshot_last_name, 'Stakeholder') as last_name,
              COALESCE(s.email, cp.snapshot_email, '') as email,
              COALESCE(s.department, cp.snapshot_department, 'General') as department,
              COALESCE(s.designation, cp.snapshot_designation, 'Member') as designation,
              COALESCE(s.category, cp.snapshot_category, 'Employee') as category,
              COALESCE(s.employee_id, cp.snapshot_employee_id, '') as employee_id
       FROM campaign_participants cp
       LEFT JOIN stakeholders s ON cp.stakeholder_id = s.id
       WHERE cp.campaign_id = $1`,
      [campaignId]
    ),
    db.query(
      `SELECT r.id, r.source, r.question_id, r.stakeholder_id, r.response_type, r.answer_value,
              r.sentiment, r.sentiment_processing_status, r.created_at,
              COALESCE(s.first_name, r.snapshot_first_name, 'Stakeholder') as first_name,
              COALESCE(s.last_name, r.snapshot_last_name, '') as last_name,
              COALESCE(s.department, r.snapshot_department, 'General') as department,
              COALESCE(s.designation, r.snapshot_designation, 'Member') as designation,
              COALESCE(s.category, r.snapshot_category, 'Stakeholder') as category
       FROM (
         SELECT fa.id, 'FA' as source, fa.question_id, fs.stakeholder_id,
                UPPER(COALESCE(fa.response_type, 'TEXT')) as response_type,
                fa.answer_value, fa.sentiment,
                COALESCE(fa.sentiment_processing_status, 'PENDING') as sentiment_processing_status,
                fa.created_at,
                fs.snapshot_first_name, fs.snapshot_last_name, fs.snapshot_department,
                fs.snapshot_designation, fs.snapshot_category
         FROM feedback_answers fa
         JOIN feedback_submissions fs ON fa.submission_id = fs.id
         WHERE fs.campaign_id = $1
         UNION ALL
         SELECT c.id, 'CM' as source, c.question_id, c.stakeholder_id,
                UPPER(COALESCE(q2.question_type, 'TEXT')) as response_type,
                c.text as answer_value, c.sentiment,
                CASE WHEN c.sentiment IS NOT NULL THEN 'COMPLETED' ELSE 'PENDING' END as sentiment_processing_status,
                c.created_at,
                c.snapshot_first_name, c.snapshot_last_name, c.snapshot_department,
                c.snapshot_designation, c.snapshot_category
         FROM comments c
         LEFT JOIN campaign_questions q2 ON c.question_id = q2.id
         WHERE c.campaign_id = $1
           AND NOT EXISTS (
             SELECT 1 FROM feedback_submissions fs2 WHERE fs2.campaign_id = $1
           )
       ) r
       LEFT JOIN stakeholders s ON r.stakeholder_id = s.id
       ORDER BY r.created_at DESC`,
      [campaignId]
    ),
  ]);

  const submittedShIds = new Set();
  for (const ans of answersRes.rows) {
    if (ans.stakeholder_id) submittedShIds.add(ans.stakeholder_id);
  }

  const deptStatsMap = new Map();
  let invitedCount = participantsRes.rows.length;
  let participatedCount = 0;

  for (const p of participantsRes.rows) {
    const dept = (p.department || 'General').trim() || 'General';
    if (!deptStatsMap.has(dept)) {
      deptStatsMap.set(dept, {
        department: dept,
        invitedCount: 0,
        participatedCount: 0,
        positiveCount: 0,
        neutralCount: 0,
        negativeCount: 0,
        classifiedCount: 0,
      });
    }
    const dEntry = deptStatsMap.get(dept);
    dEntry.invitedCount += 1;

    const hasSub =
      (p.stakeholder_id && submittedShIds.has(p.stakeholder_id)) ||
      p.submission_status === 'SUBMITTED' ||
      p.invitation_status === 'SUBMITTED' ||
      p.submitted_at !== null;
    if (hasSub) {
      participatedCount += 1;
      dEntry.participatedCount += 1;
    }
  }

  // If submissions came from stakeholders not in campaign_participants snapshot
  if (participatedCount < submittedShIds.size) {
    participatedCount = submittedShIds.size;
  }
  if (invitedCount < participatedCount) {
    invitedCount = participatedCount;
  }

  const answersByQuestion = new Map();
  let totalAnalyzableAnswers = 0;
  let analyzedAnswersCount = 0;
  let pendingAnswersCount = 0;

  let overallPositive = 0;
  let overallNeutral = 0;
  let overallNegative = 0;

  let ratingSumNormalized5 = 0;
  let totalRatingsCount = 0;

  const questionsMap = new Map();
  for (const qRow of questionsRes.rows) {
    questionsMap.set(qRow.id, qRow);
    answersByQuestion.set(qRow.id, []);
  }

  for (const ans of answersRes.rows) {
    const qRow = questionsMap.get(ans.question_id);
    const qType = String(qRow?.question_type || ans.response_type || 'TEXT').toUpperCase();
    const rawVal = String(ans.answer_value ?? '').trim();
    if (!rawVal) continue;

    // Legacy comments table stored "Rating: 4 / 5" for rating questions
    let cleanedVal = rawVal;
    if (qType === 'RATING' && rawVal.startsWith('Rating:')) {
      const m = rawVal.match(/Rating:\s*([\d.]+)/i);
      if (m) cleanedVal = m[1];
    }

    const normSentiment = normalizeSentimentLabel(ans.sentiment);
    const isAnalyzable = qType === 'TEXT' || qType === 'RATING';

    if (isAnalyzable) {
      totalAnalyzableAnswers += 1;
      if (normSentiment) {
        analyzedAnswersCount += 1;
        if (normSentiment === 'POSITIVE') overallPositive += 1;
        else if (normSentiment === 'NEGATIVE') overallNegative += 1;
        else overallNeutral += 1;

        const dept = (ans.department || 'General').trim() || 'General';
        if (!deptStatsMap.has(dept)) {
          deptStatsMap.set(dept, {
            department: dept,
            invitedCount: 1,
            participatedCount: 1,
            positiveCount: 0,
            neutralCount: 0,
            negativeCount: 0,
            classifiedCount: 0,
          });
        }
        const dEntry = deptStatsMap.get(dept);
        dEntry.classifiedCount += 1;
        if (normSentiment === 'POSITIVE') dEntry.positiveCount += 1;
        else if (normSentiment === 'NEGATIVE') dEntry.negativeCount += 1;
        else dEntry.neutralCount += 1;
      } else {
        pendingAnswersCount += 1;
      }
    }

    if (qType === 'RATING') {
      const num = Number(cleanedVal);
      const minV = Number(qRow?.min_value) || 1;
      const maxV = Number(qRow?.max_value) || 5;
      if (!Number.isNaN(num) && num >= minV && num <= maxV) {
        const scaled5 = maxV === 5 && minV === 1 ? num : 1 + ((num - minV) / Math.max(1, maxV - minV)) * 4;
        ratingSumNormalized5 += scaled5;
        totalRatingsCount += 1;
      }
    }

    if (!answersByQuestion.has(ans.question_id)) {
      answersByQuestion.set(ans.question_id, []);
    }
    const cleanFirst = (ans.first_name || '').trim();
    const cleanLast = (ans.last_name || '').trim();
    const fullName = [cleanFirst, cleanLast && cleanLast !== '-' ? cleanLast : ''].filter(Boolean).join(' ') || 'Stakeholder';

    answersByQuestion.get(ans.question_id).push({
      id: ans.id,
      source: ans.source,
      stakeholderId: ans.stakeholder_id,
      stakeholderName: fullName,
      department: (ans.department || 'General').trim() || 'General',
      designation: (ans.designation || 'Member').trim() || 'Member',
      category: (ans.category || 'Stakeholder').trim() || 'Stakeholder',
      value: cleanedVal,
      sentiment: normSentiment,
      createdAt: ans.created_at,
    });
  }

  let ratingQuestionsCount = 0;
  let choiceQuestionsCount = 0;
  let textQuestionsCount = 0;

  const formattedQuestions = questionsRes.rows.map(qRow => {
    const qType = String(qRow.question_type || 'TEXT').toUpperCase();
    const qAnswers = answersByQuestion.get(qRow.id) || [];
    let parsedOptions = [];
    try {
      parsedOptions = typeof qRow.options === 'string' ? JSON.parse(qRow.options) : (qRow.options || []);
    } catch {
      parsedOptions = [];
    }
    const cleanOptions = Array.isArray(parsedOptions)
      ? parsedOptions.map(o => (typeof o === 'string' ? o.trim() : String(o?.label || o?.value || '').trim())).filter(Boolean)
      : [];

    if (qType === 'RATING') {
      ratingQuestionsCount += 1;
      const minV = Number(qRow.min_value) || 1;
      const maxV = Number(qRow.max_value) || 5;
      const countsByStar = new Map();
      for (let s = maxV; s >= minV; s--) countsByStar.set(s, 0);

      let qSum = 0;
      let qValidCount = 0;
      const sentimentCounts = { positive: 0, neutral: 0, negative: 0, pending: 0 };

      for (const a of qAnswers) {
        const n = Math.round(Number(a.value));
        if (!Number.isNaN(n) && n >= minV && n <= maxV) {
          qSum += n;
          qValidCount += 1;
          countsByStar.set(n, (countsByStar.get(n) || 0) + 1);
        }
        if (a.sentiment === 'POSITIVE') sentimentCounts.positive += 1;
        else if (a.sentiment === 'NEGATIVE') sentimentCounts.negative += 1;
        else if (a.sentiment === 'NEUTRAL') sentimentCounts.neutral += 1;
        else sentimentCounts.pending += 1;
      }

      const distribution = [];
      for (let s = maxV; s >= minV; s--) {
        const cnt = countsByStar.get(s) || 0;
        const pct = qValidCount > 0 ? Math.round((cnt / qValidCount) * 100) : 0;
        distribution.push({ star: s, count: cnt, pct });
      }

      return {
        id: qRow.id,
        questionOrder: qRow.question_order,
        questionText: qRow.question_text,
        questionType: 'RATING',
        filterCategory: 'RATING',
        isRequired: qRow.is_required !== false,
        minValue: minV,
        maxValue: maxV,
        totalResponses: qValidCount,
        average: qValidCount > 0 ? Number((qSum / qValidCount).toFixed(1)) : 0,
        distribution,
        sentimentCounts,
      };
    }

    if (['RADIO', 'DROPDOWN', 'CHECKBOX'].includes(qType)) {
      choiceQuestionsCount += 1;
      const optionVoteMap = new Map();
      for (const opt of cleanOptions) optionVoteMap.set(opt, 0);

      let totalSelections = 0;
      for (const a of qAnswers) {
        let chosen = [];
        if (qType === 'CHECKBOX') {
          try {
            const parsed = JSON.parse(a.value);
            chosen = Array.isArray(parsed) ? parsed.map(x => String(x).trim()).filter(Boolean) : [a.value];
          } catch {
            chosen = a.value.split(',').map(x => x.trim()).filter(Boolean);
          }
        } else {
          chosen = [a.value];
        }

        for (const item of chosen) {
          if (!item) continue;
          totalSelections += 1;
          optionVoteMap.set(item, (optionVoteMap.get(item) || 0) + 1);
        }
      }

      const denom = qType === 'CHECKBOX' ? Math.max(1, qAnswers.length) : Math.max(1, totalSelections);
      const optionsBreakdown = Array.from(optionVoteMap.entries()).map(([label, votes]) => ({
        label,
        votes,
        pct: qAnswers.length > 0 ? Math.min(100, Math.round((votes / denom) * 100)) : 0,
      }));

      return {
        id: qRow.id,
        questionOrder: qRow.question_order,
        questionText: qRow.question_text,
        questionType: qType,
        filterCategory: 'CHOICE',
        isRequired: qRow.is_required !== false,
        totalResponses: qAnswers.length,
        optionsBreakdown,
      };
    }

    // Default: TEXT (Open-Ended Feedback)
    textQuestionsCount += 1;
    const sentimentCounts = { positive: 0, neutral: 0, negative: 0, pending: 0 };
    const responses = qAnswers.map(a => {
      if (a.sentiment === 'POSITIVE') sentimentCounts.positive += 1;
      else if (a.sentiment === 'NEGATIVE') sentimentCounts.negative += 1;
      else if (a.sentiment === 'NEUTRAL') sentimentCounts.neutral += 1;
      else sentimentCounts.pending += 1;

      return {
        id: a.id,
        stakeholderId: a.stakeholderId,
        stakeholderName: a.stakeholderName,
        department: a.department,
        designation: a.designation,
        category: a.category,
        text: a.value,
        sentiment: a.sentiment || 'PENDING',
        createdAt: a.createdAt,
      };
    });

    return {
      id: qRow.id,
      questionOrder: qRow.question_order,
      questionText: qRow.question_text,
      questionType: 'TEXT',
      filterCategory: 'TEXT',
      isRequired: qRow.is_required !== false,
      totalResponses: responses.length,
      sentimentCounts,
      responses,
    };
  });

  const turnoutPct = invitedCount > 0 ? Math.min(100, Math.round((participatedCount / invitedCount) * 100)) : 0;
  const averageRating = totalRatingsCount > 0 ? Number((ratingSumNormalized5 / totalRatingsCount).toFixed(1)) : null;

  const departmentBreakdown = Array.from(deptStatsMap.values())
    .map(d => {
      const dTurnoutPct = d.invitedCount > 0 ? Math.min(100, Math.round((d.participatedCount / d.invitedCount) * 100)) : 0;
      const dPosPct = d.classifiedCount > 0 ? Math.round((d.positiveCount / d.classifiedCount) * 100) : null;
      return {
        ...d,
        turnoutPct: dTurnoutPct,
        positivePct: dPosPct,
        lowAlignment: dPosPct !== null && dPosPct < 60,
      };
    })
    .sort((a, b) => b.invitedCount - a.invitedCount || a.department.localeCompare(b.department));

  const {
    totalClassified,
    positivePct,
    neutralPct,
    negativePct,
    hasPendingAnalysis,
    consensus,
    executiveSummaryNote,
    suggestedNotes,
    systemDecision,
  } = computeAnalysisSynthesis({
    title: campaign.title,
    campaignCode: campaign.campaign_code,
    invitedCount,
    participatedCount,
    turnoutPct,
    overallPositive,
    overallNeutral,
    overallNegative,
    averageRating,
    totalRatingsCount,
    totalAnalyzableAnswers,
    pendingAnswersCount,
    departmentBreakdown,
  });

  const isAnalyzed = Boolean(campaign.analysis_ran_at || totalClassified > 0);
  const canEdit = await canManagerEditCampaign(campaign, user);

  return {
    status: 200,
    payload: {
      campaign: {
        id: campaign.id,
        campaignCode: campaign.campaign_code,
        title: campaign.title,
        description: campaign.description,
        objectives: campaign.objectives,
        status: campaign.status,
        openingDate: campaign.opening_date,
        closingDate: campaign.closing_date,
        createdBy: campaign.created_by,
        creatorName: `${campaign.creator_first_name || ''} ${campaign.creator_last_name || ''}`.trim(),
        analysisNotes: campaign.analysis_notes || '',
        suggestedNotes,
        analysisRanAt: campaign.analysis_ran_at,
        canEdit,
      },
      analysisStatus: {
        isAnalyzed,
        hasPendingAnalysis,
        totalAnalyzableAnswers,
        analyzedAnswersCount,
        pendingAnswersCount,
        analysisRanAt: campaign.analysis_ran_at,
      },
      kpis: {
        invitedCount,
        participatedCount,
        turnoutPct,
        sentiment: {
          positive: overallPositive,
          neutral: overallNeutral,
          negative: overallNegative,
          totalClassified,
          positivePct,
          neutralPct,
          negativePct,
        },
        rating: {
          averageRating,
          maxScale: 5.0,
          totalRatingsCount,
          ratingQuestionsCount,
        },
        consensus,
      },
      systemDecision,
      questionCounts: {
        all: formattedQuestions.length,
        rating: ratingQuestionsCount,
        choice: choiceQuestionsCount,
        text: textQuestionsCount,
      },
      executiveSummaryNote,
      departmentBreakdown,
      questions: formattedQuestions,
    },
  };
}

// ── 10a. GET /api/campaigns/:id/analysis ──
// Returns comprehensive consultation analysis for a CLOSED campaign
router.get('/:id/analysis', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const result = await buildCampaignAnalysisPayload(campaignId, orgId, req.user);
    if (result.status === 200 && result.payload?.analysisStatus?.isAnalyzed) {
      try {
        await upsertCampaignAnalysisSnapshot(campaignId, orgId, req.user.userId, result.payload);
      } catch (_) {}
    }
    return res.status(result.status).json(result.payload);
  } catch (err) {
    console.error('Error building campaign analysis:', err);
    return res.status(500).json({ error: 'Failed to load campaign analysis.' });
  }
});

// ── 10b. POST /api/campaigns/:id/analyze ──
// Manually triggers NLP sentiment classification across all responses for a CLOSED campaign
router.post('/:id/analyze', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;

    await ensureAnalysisColumns();
    await autoCompleteExpiredCampaigns(orgId);

    const campRes = await db.query(
      `SELECT id, title, campaign_code, status, created_by, COALESCE(analysis_notes, '') as analysis_notes
       FROM campaigns
       WHERE id = $1 AND organisation_id = $2 AND status != 'DELETED'`,
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];
    if (isAdmin(req.user) && !isManager(req.user)) {
      return res.status(403).json({
        error: 'Only Campaign Managers can run NLP sentiment analysis on consultation feedback.',
      });
    }

    if (campaign.status !== 'CLOSED') {
      return res.status(400).json({
        error: 'NLP sentiment analysis can only be triggered on completed (CLOSED) consultation campaigns.',
      });
    }

    // 1. Classify all feedback_answers for this campaign
    const faRes = await db.query(
      `SELECT fa.id, fa.question_id, fa.answer_value,
              UPPER(COALESCE(q.question_type, fa.response_type, 'TEXT')) as question_type,
              COALESCE(q.min_value, 1) as min_value,
              COALESCE(q.max_value, 5) as max_value
       FROM feedback_answers fa
       JOIN feedback_submissions fs ON fa.submission_id = fs.id
       LEFT JOIN campaign_questions q ON fa.question_id = q.id
       WHERE fs.campaign_id = $1`,
      [campaignId]
    );

    let classifiedCount = 0;
    const engineCounts = { python: 0, fallback: 0, rating: 0 };

    const textFaRows = faRes.rows.filter(
      row => row.question_type === 'TEXT' && String(row.answer_value ?? '').trim()
    );
    const textFaResults = await nlp.analyzeSentimentsBatch(
      textFaRows.map(row => String(row.answer_value ?? '').trim())
    );
    const textFaById = new Map(textFaRows.map((row, idx) => [row.id, textFaResults[idx]]));

    for (const row of faRes.rows) {
      const qType = row.question_type;
      const val = String(row.answer_value ?? '').trim();
      if (!val) continue;

      let sentiment = null;
      if (qType === 'TEXT') {
        const nlpOut = textFaById.get(row.id) || (await nlp.analyzeSentiment(val));
        sentiment = nlpOut.sentiment || 'NEUTRAL';
        if (nlpOut.engine && nlpOut.engine.startsWith('python')) engineCounts.python += 1;
        else engineCounts.fallback += 1;
      } else if (qType === 'RATING') {
        sentiment = nlp.classifyRatingSentiment(val, row.min_value, row.max_value);
        engineCounts.rating += 1;
      }

      if (sentiment) {
        await db.query(
          `UPDATE feedback_answers
           SET sentiment = $1,
               sentiment_processing_status = 'COMPLETED',
               sentiment_processed_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [sentiment, row.id]
        );
        classifiedCount += 1;
      }
    }

    // 2. Also classify legacy comments table rows for this campaign
    const cmRes = await db.query(
      `SELECT c.id, c.text,
              UPPER(COALESCE(q.question_type, 'TEXT')) as question_type,
              COALESCE(q.min_value, 1) as min_value,
              COALESCE(q.max_value, 5) as max_value
       FROM comments c
       LEFT JOIN campaign_questions q ON c.question_id = q.id
       WHERE c.campaign_id = $1`,
      [campaignId]
    );

    const textCmRows = cmRes.rows.filter(row => {
      const raw = String(row.text ?? '').trim();
      return raw && !(row.question_type === 'RATING' || raw.startsWith('Rating:')) && row.question_type === 'TEXT';
    });
    const textCmResults = await nlp.analyzeSentimentsBatch(
      textCmRows.map(row => String(row.text ?? '').trim())
    );
    const textCmById = new Map(textCmRows.map((row, idx) => [row.id, textCmResults[idx]]));

    for (const row of cmRes.rows) {
      const raw = String(row.text ?? '').trim();
      if (!raw) continue;

      let sentiment = null;
      if (row.question_type === 'RATING' || raw.startsWith('Rating:')) {
        const m = raw.match(/Rating:\s*([\d.]+)/i);
        const numVal = m ? m[1] : raw;
        sentiment = nlp.classifyRatingSentiment(numVal, row.min_value, row.max_value);
      } else if (row.question_type === 'TEXT') {
        const nlpOut = textCmById.get(row.id) || (await nlp.analyzeSentiment(raw));
        sentiment = nlpOut.sentiment || 'NEUTRAL';
      }

      if (sentiment) {
        await db.query('UPDATE comments SET sentiment = $1 WHERE id = $2', [sentiment, row.id]);
      }
    }

    const nlpEngine =
      engineCounts.python > 0 && engineCounts.fallback === 0
        ? 'python-vader'
        : engineCounts.python > 0
          ? 'mixed'
          : engineCounts.fallback > 0
            ? 'js-fallback'
            : 'rating-scale';

    await db.query(
      `UPDATE campaigns
       SET analysis_ran_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [campaignId]
    );

    const result = await buildCampaignAnalysisPayload(campaignId, orgId, req.user);

    // If manager hasn't saved custom analysis_notes yet, seed with suggested takeaway summary
    if (result.status === 200 && !campaign.analysis_notes.trim() && result.payload.campaign.suggestedNotes) {
      await db.query(
        'UPDATE campaigns SET analysis_notes = $1 WHERE id = $2',
        [result.payload.campaign.suggestedNotes, campaignId]
      );
      result.payload.campaign.analysisNotes = result.payload.campaign.suggestedNotes;
    }

    // Persist/update the analysis snapshot in database using the latest analysis timestamp
    let snapshotId = null;
    if (result.status === 200) {
      try {
        snapshotId = await upsertCampaignAnalysisSnapshot(campaignId, orgId, req.user.userId, result.payload, {
          updateTimestamp: true,
        });
      } catch (snapErr) {
        console.warn('Failed to save analysis snapshot:', snapErr.message);
      }
    }

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_NLP_ANALYZED',
      `Ran NLP sentiment analysis (${nlpEngine}) across ${classifiedCount} response(s) for closed campaign "${campaign.title}" (${campaign.campaign_code}) and saved analysis snapshot.`
    );

    return res.status(result.status).json({
      message: `NLP Sentiment Analysis completed (${nlpEngine}) across ${classifiedCount} response(s) and saved to Analysis History.`,
      snapshotId,
      nlpEngine,
      ...result.payload,
    });
  } catch (err) {
    console.error('Error running campaign NLP analysis:', err);
    return res.status(500).json({ error: 'Failed to run NLP sentiment analysis.' });
  }
});

// ── 10c. PUT /api/campaigns/:id/analysis-notes ──
// Persists Campaign Manager deliberation & policy recommendation notes
router.put('/:id/analysis-notes', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const { analysisNotes = '' } = req.body || {};

    await ensureAnalysisColumns();

    const campRes = await db.query(
      'SELECT id, title, campaign_code, status, created_by FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != \'DELETED\'',
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    if (isAdmin(req.user) && !isManager(req.user)) {
      return res.status(403).json({ error: 'Only Campaign Managers can update policy deliberation notes.' });
    }

    const cleanNotes = String(analysisNotes || '');
    await db.query(
      `UPDATE campaigns
       SET analysis_notes = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [cleanNotes, campaignId]
    );

    // Also update the active saved snapshot if one exists for this campaign
    try {
      const snapRes = await db.query(
        `SELECT id, analysis_payload FROM campaign_analysis_snapshots
         WHERE campaign_id = $1 AND organisation_id = $2 AND is_archived = FALSE
         ORDER BY created_at DESC LIMIT 1`,
        [campaignId, orgId]
      );
      if (snapRes.rows.length > 0) {
        const parsed = JSON.parse(snapRes.rows[0].analysis_payload);
        if (parsed && parsed.campaign) {
          parsed.campaign.analysisNotes = cleanNotes;
          await db.query(
            'UPDATE campaign_analysis_snapshots SET analysis_payload = $1 WHERE id = $2',
            [JSON.stringify(parsed), snapRes.rows[0].id]
          );
        }
      }
    } catch (_) {}

    return res.json({
      message: 'Deliberation and policy notes saved successfully.',
      analysisNotes: cleanNotes,
    });
  } catch (err) {
    console.error('Error saving campaign analysis notes:', err);
    return res.status(500).json({ error: 'Failed to save deliberation notes.' });
  }
});

// ── 10d. GET /api/campaigns/analysis-snapshots/all ──
// Lists all saved analysis snapshots in the organisation (including historical cycles from restarted/reverted campaigns)
router.get('/analysis-snapshots/all', async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    if (isAdmin(req.user) && !isManager(req.user)) {
      return res.status(403).json({ error: 'Only Campaign Managers can view saved consultation analysis reports.' });
    }

    await ensureAnalysisColumns();

    const snapRes = await db.query(
      `SELECT s.id, s.campaign_id, s.campaign_code, s.campaign_title, s.is_archived,
              s.turnout_pct, s.invited_count, s.participated_count,
              s.positive_pct, s.neutral_pct, s.negative_pct, s.average_rating,
              s.consensus_verdict, s.system_decision, s.analysis_payload,
              s.created_by, s.created_at,
              COALESCE(c.status, 'DELETED') as current_campaign_status
       FROM campaign_analysis_snapshots s
       LEFT JOIN campaigns c ON s.campaign_id = c.id
       WHERE s.organisation_id = $1
       ORDER BY s.created_at DESC, s.id DESC`,
      [orgId]
    );

    const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    const mapped = snapRes.rows.map(row => {
      let parsedPayload = null;
      try {
        parsedPayload = typeof row.analysis_payload === 'string'
          ? JSON.parse(row.analysis_payload)
          : row.analysis_payload;
      } catch {
        parsedPayload = null;
      }

      const analyzedAt =
        parsedPayload?.analysisStatus?.analysisRanAt ||
        parsedPayload?.campaign?.analysisRanAt ||
        row.created_at;

      return {
        id: row.id,
        campaignId: row.campaign_id,
        campaignCode: row.campaign_code,
        campaignTitle: row.campaign_title,
        isArchived: Boolean(row.is_archived),
        turnoutPct: Number(row.turnout_pct || 0),
        invitedCount: Number(row.invited_count || 0),
        participatedCount: Number(row.participated_count || 0),
        positivePct: Number(row.positive_pct || 0),
        neutralPct: Number(row.neutral_pct || 0),
        negativePct: Number(row.negative_pct || 0),
        averageRating: row.average_rating !== null ? Number(row.average_rating) : null,
        consensusVerdict: row.consensus_verdict,
        systemDecision: row.system_decision,
        createdAt: analyzedAt,
        analysisPayload: parsedPayload,
      };
    });

    // Strict 5-day separation by when the analysis was performed:
    // - <= 5 days: recentSnapshots (belongs in Consultation Analysis tab)
    // - > 5 days: snapshots (belongs in Saved Analysis History tab)
    const recentSnapshots = [];
    const snapshots = [];
    for (const item of mapped) {
      const parsedDate = parseIstDateTime(item.createdAt, false);
      const analyzedMs = parsedDate ? parsedDate.getTime() : NaN;
      if (!Number.isNaN(analyzedMs) && nowMs - analyzedMs > FIVE_DAYS_MS) {
        snapshots.push(item);
      } else {
        recentSnapshots.push(item);
      }
    }

    return res.json({ snapshots, recentSnapshots });
  } catch (err) {
    console.error('Error fetching saved analysis snapshots:', err);
    return res.status(500).json({ error: 'Failed to load saved analysis reports.' });
  }
});

// ── 10e-alt. DELETE /api/campaigns/:id/analysis ──
// Deletes the active cycle's analysis report for a CLOSED campaign (preserving any older archived snapshots)
router.delete('/:id/analysis', async (req, res) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;

    if (isAdmin(req.user) && !isManager(req.user)) {
      return res.status(403).json({ error: 'Only Campaign Managers can delete consultation analysis reports.' });
    }

    await ensureAnalysisColumns();

    const campRes = await db.query(
      `SELECT id, title, campaign_code, status FROM campaigns WHERE id = $1 AND organisation_id = $2 AND status != 'DELETED'`,
      [campaignId, orgId]
    );

    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const campaign = campRes.rows[0];
    if (campaign.status !== 'CLOSED') {
      return res.status(400).json({ error: 'Only completed consultation analysis reports can be deleted.' });
    }

    await db.query(
      'DELETE FROM campaign_analysis_snapshots WHERE campaign_id = $1 AND organisation_id = $2 AND is_archived = FALSE',
      [campaignId, orgId]
    );

    await db.query(
      `UPDATE campaigns
       SET analysis_ran_at = NULL,
           analysis_notes = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [campaignId]
    );

    await db.query(
      `UPDATE feedback_answers
       SET sentiment = NULL,
           sentiment_processing_status = 'PENDING',
           sentiment_processed_at = NULL
       WHERE submission_id IN (SELECT id FROM feedback_submissions WHERE campaign_id = $1)`,
      [campaignId]
    );
    await db.query('UPDATE comments SET sentiment = NULL WHERE campaign_id = $1', [campaignId]);

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_ANALYSIS_DELETED',
      `Deleted consultation analysis report for "${campaign.title}" (${campaign.campaign_code}).`
    );

    return res.json({
      message: `Analysis report for "${campaign.title}" deleted successfully.`,
      campaignId,
    });
  } catch (err) {
    console.error('Error deleting campaign analysis report:', err);
    return res.status(500).json({ error: 'Failed to delete consultation analysis report.' });
  }
});

// ── 10e. DELETE /api/campaigns/analysis-snapshots/:snapshotId ──
// Deletes a saved analysis snapshot from the database
router.delete('/analysis-snapshots/:snapshotId', async (req, res) => {
  try {
    const snapshotId = parseInt(req.params.snapshotId, 10);
    const orgId = req.user.organisationId;

    if (isAdmin(req.user) && !isManager(req.user)) {
      return res.status(403).json({ error: 'Only Campaign Managers can delete saved analysis reports.' });
    }

    await ensureAnalysisColumns();

    const checkRes = await db.query(
      `SELECT s.id, s.campaign_id, s.campaign_title, s.campaign_code, c.created_by
       FROM campaign_analysis_snapshots s
       LEFT JOIN campaigns c ON s.campaign_id = c.id
       WHERE s.id = $1 AND s.organisation_id = $2`,
      [snapshotId, orgId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'Saved analysis report not found.' });
    }

    const snap = checkRes.rows[0];
    await db.query('DELETE FROM campaign_analysis_snapshots WHERE id = $1 AND organisation_id = $2', [snapshotId, orgId]);

    await logActivity(
      orgId,
      req.user.userId,
      'ANALYSIS_SNAPSHOT_DELETED',
      `Deleted saved analysis report for "${snap.campaign_title}" (${snap.campaign_code}).`
    );

    return res.json({ message: 'Saved analysis report deleted successfully.', id: snapshotId });
  } catch (err) {
    console.error('Error deleting analysis snapshot:', err);
    return res.status(500).json({ error: 'Failed to delete saved analysis report.' });
  }
});

// ── 10f. POST /api/campaigns/analysis-snapshots/:snapshotId/rerun ──
// Re-runs NLP sentiment classification across stored responses preserved inside a saved/archived snapshot
router.post('/analysis-snapshots/:snapshotId/rerun', async (req, res) => {
  try {
    const snapshotId = parseInt(req.params.snapshotId, 10);
    const orgId = req.user.organisationId;

    if (isAdmin(req.user) && !isManager(req.user)) {
      return res.status(403).json({ error: 'Only Campaign Managers can re-run NLP sentiment analysis.' });
    }

    await ensureAnalysisColumns();

    const snapRes = await db.query(
      `SELECT id, campaign_id, campaign_code, campaign_title, is_archived, analysis_payload
       FROM campaign_analysis_snapshots
       WHERE id = $1 AND organisation_id = $2`,
      [snapshotId, orgId]
    );

    if (snapRes.rows.length === 0) {
      return res.status(404).json({ error: 'Saved analysis report not found.' });
    }

    const snapRow = snapRes.rows[0];
    let payload = null;
    try {
      payload = typeof snapRow.analysis_payload === 'string'
        ? JSON.parse(snapRow.analysis_payload)
        : snapRow.analysis_payload;
    } catch {
      payload = null;
    }

    if (!payload || !Array.isArray(payload.questions)) {
      return res.status(400).json({ error: 'Stored snapshot does not contain valid question responses to re-analyze.' });
    }

    const textInputs = [];
    const textLocations = [];
    payload.questions.forEach((q, qIdx) => {
      if (q.filterCategory === 'TEXT' && Array.isArray(q.responses)) {
        q.responses.forEach((resp, rIdx) => {
          const txt = String(resp?.text ?? '').trim();
          if (txt) {
            textInputs.push(txt);
            textLocations.push({ qIdx, rIdx, txt });
          }
        });
      }
    });

    const batchResults = textInputs.length > 0 ? await nlp.analyzeSentimentsBatch(textInputs) : [];
    const engineCounts = { python: 0, fallback: 0, rating: 0 };
    const textResultMap = new Map();
    textLocations.forEach((loc, idx) => {
      textResultMap.set(`${loc.qIdx}:${loc.rIdx}`, batchResults[idx] || null);
    });

    let overallPositive = 0;
    let overallNeutral = 0;
    let overallNegative = 0;
    let totalAnalyzableAnswers = 0;
    const deptTextSentMap = new Map();

    const updatedQuestions = payload.questions.map((q, qIdx) => {
      if (q.filterCategory === 'RATING') {
        const minVal = q.minValue ?? 1;
        const maxVal = q.maxValue ?? 5;
        const dist = Array.isArray(q.distribution) ? q.distribution : [];
        let ratingAnswers = 0;
        for (const item of dist) {
          const count = Number(item.count || 0);
          if (count <= 0) continue;
          ratingAnswers += count;
          const sent = nlp.classifyRatingSentiment(item.star, minVal, maxVal);
          if (sent === 'POSITIVE') overallPositive += count;
          else if (sent === 'NEGATIVE') overallNegative += count;
          else overallNeutral += count;
          engineCounts.rating += count;
        }
        totalAnalyzableAnswers += ratingAnswers;
        return q;
      }

      if (q.filterCategory === 'TEXT' && Array.isArray(q.responses)) {
        const sentimentCounts = { positive: 0, neutral: 0, negative: 0 };
        const updatedResponses = q.responses.map((resp, rIdx) => {
          const txt = String(resp?.text ?? '').trim();
          if (!txt) return resp;
          totalAnalyzableAnswers += 1;
          const nlpOut = textResultMap.get(`${qIdx}:${rIdx}`) || {};
          const sentiment = nlpOut.sentiment || resp.sentiment || 'NEUTRAL';
          if (nlpOut.engine && nlpOut.engine.startsWith('python')) engineCounts.python += 1;
          else engineCounts.fallback += 1;

          if (sentiment === 'POSITIVE') {
            sentimentCounts.positive += 1;
            overallPositive += 1;
          } else if (sentiment === 'NEGATIVE') {
            sentimentCounts.negative += 1;
            overallNegative += 1;
          } else {
            sentimentCounts.neutral += 1;
            overallNeutral += 1;
          }

          const deptKey = resp.department || 'General';
          if (!deptTextSentMap.has(deptKey)) {
            deptTextSentMap.set(deptKey, { classified: 0, positive: 0 });
          }
          const ds = deptTextSentMap.get(deptKey);
          ds.classified += 1;
          if (sentiment === 'POSITIVE') ds.positive += 1;

          return { ...resp, sentiment };
        });

        return {
          ...q,
          sentimentCounts,
          responses: updatedResponses,
        };
      }

      return q;
    });

    const kpis = payload.kpis || {};
    const invitedCount = Number(kpis.invitedCount || 0);
    const participatedCount = Number(kpis.participatedCount || 0);
    const turnoutPct = Number(kpis.turnoutPct || (invitedCount > 0 ? Math.min(100, Math.round((participatedCount / invitedCount) * 100)) : 0));
    const ratingInfo = kpis.rating || {};
    const totalRatingsCount = Number(ratingInfo.totalRatingsCount || 0);
    const averageRating = ratingInfo.averageRating !== null && ratingInfo.averageRating !== undefined
      ? Number(ratingInfo.averageRating)
      : null;

    const existingDepts = Array.isArray(payload.departmentBreakdown) ? payload.departmentBreakdown : [];
    const updatedDepartmentBreakdown = existingDepts.map(d => {
      if (totalRatingsCount === 0 && deptTextSentMap.has(d.department)) {
        const ds = deptTextSentMap.get(d.department);
        const dPosPct = ds.classified > 0 ? Math.round((ds.positive / ds.classified) * 100) : null;
        return {
          ...d,
          classifiedCount: ds.classified,
          positiveCount: ds.positive,
          positivePct: dPosPct,
          lowAlignment: dPosPct !== null && dPosPct < 60,
        };
      }
      return d;
    });

    const synth = computeAnalysisSynthesis({
      title: payload.campaign?.title || snapRow.campaign_title,
      campaignCode: payload.campaign?.campaignCode || snapRow.campaign_code,
      invitedCount,
      participatedCount,
      turnoutPct,
      overallPositive,
      overallNeutral,
      overallNegative,
      averageRating,
      totalRatingsCount,
      totalAnalyzableAnswers,
      pendingAnswersCount: 0,
      departmentBreakdown: updatedDepartmentBreakdown,
    });

    const nowDate = new Date();
    const nowIso = nowDate.toISOString();

    const updatedPayload = {
      ...payload,
      campaign: {
        ...(payload.campaign || {}),
        suggestedNotes: synth.suggestedNotes,
        analysisRanAt: nowIso,
      },
      analysisStatus: {
        ...(payload.analysisStatus || {}),
        isAnalyzed: true,
        hasPendingAnalysis: false,
        totalAnalyzableAnswers,
        analyzedAnswersCount: synth.totalClassified,
        pendingAnswersCount: 0,
        analysisRanAt: nowIso,
      },
      kpis: {
        ...kpis,
        invitedCount,
        participatedCount,
        turnoutPct,
        sentiment: {
          positive: overallPositive,
          neutral: overallNeutral,
          negative: overallNegative,
          totalClassified: synth.totalClassified,
          positivePct: synth.positivePct,
          neutralPct: synth.neutralPct,
          negativePct: synth.negativePct,
        },
        rating: ratingInfo,
        consensus: synth.consensus,
      },
      systemDecision: synth.systemDecision,
      executiveSummaryNote: synth.executiveSummaryNote,
      departmentBreakdown: updatedDepartmentBreakdown,
      questions: updatedQuestions,
    };

    const nlpEngine =
      engineCounts.python > 0 && engineCounts.fallback === 0
        ? 'python-vader'
        : engineCounts.python > 0
          ? 'mixed'
          : engineCounts.fallback > 0
            ? 'js-fallback'
            : 'rating-scale';

    await db.query(
      `UPDATE campaign_analysis_snapshots
       SET positive_pct = $1,
           neutral_pct = $2,
           negative_pct = $3,
           consensus_verdict = $4,
           system_decision = $5,
           analysis_payload = $6,
           created_at = $7
       WHERE id = $8 AND organisation_id = $9`,
      [
        synth.positivePct,
        synth.neutralPct,
        synth.negativePct,
        synth.consensus.verdict,
        synth.systemDecision.decisionTitle,
        JSON.stringify(updatedPayload),
        nowDate,
        snapshotId,
        orgId,
      ]
    );

    if (!snapRow.is_archived && snapRow.campaign_id) {
      await db.query(
        `UPDATE campaigns SET analysis_ran_at = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND status = 'CLOSED'`,
        [nowDate, snapRow.campaign_id]
      ).catch(() => {});
    }

    await logActivity(
      orgId,
      req.user.userId,
      'CAMPAIGN_NLP_ANALYZED',
      `Re-ran NLP sentiment analysis (${nlpEngine}) on stored responses for "${snapRow.campaign_title}" (${snapRow.campaign_code}).`
    );

    return res.json({
      message: `NLP Sentiment Analysis re-run completed (${nlpEngine}) across ${totalAnalyzableAnswers} stored response(s).`,
      snapshotId,
      nlpEngine,
      ...updatedPayload,
    });
  } catch (err) {
    console.error('Error re-running NLP analysis on snapshot:', err);
    return res.status(500).json({ error: 'Failed to re-run NLP sentiment analysis on saved report.' });
  }
});

// ── 10g. POST /api/campaigns/:id/share-analysis ──
// Creates per-recipient token-gated share links and sends emails (PotentMail + SMTP)
router.post('/:id/share-analysis', async (req, res) => {
  try {
    if (!isManager(req.user)) {
      return res.status(403).json({ error: 'Only Campaign Managers can share consultation analysis reports.' });
    }

    const campaignId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const snapshotId = req.body?.snapshotId ? parseInt(req.body.snapshotId, 10) : null;
    const rawRecipientIds = Array.isArray(req.body?.recipientIds) ? req.body.recipientIds : [];
    const recipientIds = Array.from(new Set(rawRecipientIds.map(id => parseInt(id, 10)).filter(Boolean)));

    if (recipientIds.length === 0) {
      return res.status(400).json({ error: 'Select at least one Administrator or Campaign Manager to share with.' });
    }

    await ensureAnalysisColumns();

    let payloadToShare = null;
    let campTitle = '';
    let campCode = '';
    let effectiveCampaignId = Number.isNaN(campaignId) ? null : campaignId;

    if (snapshotId) {
      const snapRes = await db.query(
        `SELECT id, campaign_id, campaign_title, campaign_code, analysis_payload
         FROM campaign_analysis_snapshots
         WHERE id = $1 AND organisation_id = $2`,
        [snapshotId, orgId]
      );
      if (snapRes.rows.length === 0) {
        return res.status(404).json({ error: 'Saved analysis snapshot not found.' });
      }
      const snap = snapRes.rows[0];
      effectiveCampaignId = snap.campaign_id;
      campTitle = snap.campaign_title;
      campCode = snap.campaign_code;
      payloadToShare = typeof snap.analysis_payload === 'string'
        ? JSON.parse(snap.analysis_payload)
        : snap.analysis_payload;
    } else {
      const payloadRes = await buildCampaignAnalysisPayload(campaignId, orgId, req.user);
      if (payloadRes.status !== 200) {
        return res.status(payloadRes.status).json({ error: payloadRes.error });
      }
      if (!payloadRes.payload?.analysisStatus?.isAnalyzed) {
        return res.status(400).json({ error: 'Please run NLP analysis before sharing this report.' });
      }
      payloadToShare = payloadRes.payload;
      campTitle = payloadToShare.campaign?.title || 'Consultation Analysis';
      campCode = payloadToShare.campaign?.campaignCode || '';
    }

    const idPlaceholders = recipientIds.map((_, idx) => `$${idx + 3}`).join(', ');
    const [orgRes, senderRes, recRowsRes] = await Promise.all([
      db.query('SELECT name FROM organisations WHERE id = $1', [orgId]),
      db.query('SELECT first_name, last_name, email FROM users WHERE id = $1', [req.user.userId]),
      db.query(
        `SELECT u.id, u.first_name, u.last_name, u.email, ur.role
         FROM users u
         JOIN user_roles ur ON u.id = ur.user_id
         WHERE u.organisation_id = $1
           AND u.id IN (${idPlaceholders})
           AND u.id != $2
           AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'
           AND ur.role IN ('ADMIN', 'CAMPAIGN_MANAGER')`,
        [orgId, req.user.userId, ...recipientIds]
      ),
    ]);

    const recMap = new Map();
    for (const row of recRowsRes.rows) {
      if (!recMap.has(row.id)) {
        recMap.set(row.id, {
          id: row.id,
          firstName: row.first_name || 'Member',
          lastName: row.last_name || '',
          email: row.email,
          roles: [row.role],
        });
      } else {
        const cur = recMap.get(row.id);
        if (!cur.roles.includes(row.role)) cur.roles.push(row.role);
      }
    }

    const validRecipients = Array.from(recMap.values());
    if (validRecipients.length === 0) {
      return res.status(400).json({ error: 'No eligible active recipients found in this organisation.' });
    }

    const orgName = orgRes.rows[0]?.name || 'PotentPolicy';
    const senderRow = senderRes.rows[0];
    const sharedByName = senderRow
      ? `${senderRow.first_name || ''} ${senderRow.last_name || ''}`.trim() || senderRow.email
      : 'Campaign Manager';
    const serializedPayload = JSON.stringify(payloadToShare);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const expiresAtText = formatIstDateTime(expiresAt);

    const shareLinks = [];
    for (const rec of validRecipients) {
      const shareToken = cryptoUtils.generateInvitationToken();
      const recName = `${rec.firstName} ${rec.lastName}`.trim() || rec.email;
      const primaryRole = rec.roles.includes('ADMIN') ? 'ADMIN' : 'CAMPAIGN_MANAGER';

      await db.query(
        `INSERT INTO analysis_share_links (
           organisation_id, campaign_id, snapshot_id, recipient_user_id, recipient_email,
           recipient_name, recipient_role, shared_by_user_id, shared_by_name, token,
           campaign_title, campaign_code, analysis_payload, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          orgId,
          effectiveCampaignId,
          snapshotId || null,
          rec.id,
          rec.email,
          recName,
          primaryRole,
          req.user.userId,
          sharedByName,
          shareToken,
          campTitle,
          campCode,
          serializedPayload,
          expiresAt,
        ]
      );

      const shareUrl = `http://localhost:5173/shared-analysis?token=${shareToken}`;
      await emailUtils.sendEmailDetailed({
        to: rec.email,
        firstName: rec.firstName,
        template: 'ANALYSIS_SHARED',
        deliveryMode: 'BOTH',
        data: {
          campaignTitle: campTitle,
          campaignCode: campCode,
          orgName,
          sharedByName,
          shareUrl,
          expiresAtText,
        },
      });
      shareLinks.push({ email: rec.email, name: recName, token: shareToken });
    }

    const recipientSummary = validRecipients
      .map(r => `${`${r.firstName} ${r.lastName}`.trim() || r.email} (${r.roles.includes('ADMIN') ? 'Admin' : 'Campaign Manager'})`)
      .join(', ');

    await logActivity(
      orgId,
      req.user.userId,
      'ANALYSIS_SHARED',
      `Shared analysis report for "${campTitle}" (${campCode}) with: ${recipientSummary}.`
    );

    return res.json({
      message: `Analysis share link emailed to ${validRecipients.length} recipient${validRecipients.length === 1 ? '' : 's'}.`,
      sharedCount: validRecipients.length,
      shareLinks,
    });
  } catch (err) {
    console.error('Error sharing analysis report:', err);
    return res.status(500).json({ error: 'Failed to share consultation analysis report.' });
  }
});

export default router;
