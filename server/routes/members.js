import express from 'express';
import db from '../db.js';
import cryptoUtils from '../utils/crypto.js';
import emailUtils from '../utils/email.js';
import authMiddleware from '../middleware/auth.js';
import { autoCompleteExpiredCampaigns } from '../utils/campaignLifecycle.js';
import {
  evaluateBulkDepartments,
  evaluateManualDepartment,
  normalizePrimaryDepartments,
  resolveCanonicalDepartment,
  validateOrgEmailDomain,
} from '../utils/departmentQuota.js';

const router = express.Router();

// Fetch organisation department quota context (managers, pending invites, stakeholders) in parallel
async function fetchOrgDeptQuotaContext(orgId) {
  const [orgRes, managersRes, invitesRes, stakeholdersRes] = await Promise.all([
    db.query(
      'SELECT name, org_code, domain, department_count, primary_departments, primary_department_count FROM organisations WHERE id = $1',
      [orgId]
    ),
    db.query(
      `SELECT u.id, LOWER(u.email) as email, u.department
       FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       WHERE u.organisation_id = $1 AND ur.role = 'CAMPAIGN_MANAGER'`,
      [orgId]
    ),
    db.query(
      `SELECT id, LOWER(email) as email, department
       FROM manager_invitations
       WHERE organisation_id = $1 AND status = 'PENDING' AND expires_at > $2`,
      [orgId, new Date()]
    ),
    db.query(
      'SELECT id, LOWER(email) as email, employee_id, department, category FROM stakeholders WHERE organisation_id = $1',
      [orgId]
    ),
  ]);
  return {
    org: orgRes.rows[0] || {},
    managers: managersRes.rows,
    pendingInvites: invitesRes.rows,
    stakeholders: stakeholdersRes.rows,
  };
}

// Helper to parse name whether passed as fullName or firstName + lastName
function parseNameFields({ fullName, firstName, lastName }) {
  if (firstName && lastName) {
    return { firstName: firstName.trim(), lastName: lastName.trim() === '-' ? '' : lastName.trim() };
  }
  if (fullName && fullName.trim()) {
    const parts = fullName.trim().split(/\s+/);
    const fName = parts[0];
    const lName = parts.length > 1 ? parts.slice(1).join(' ') : '';
    return { firstName: fName, lastName: lName };
  }
  if (firstName && firstName.trim()) {
    const cleanLast = (lastName || '').trim();
    return { firstName: firstName.trim(), lastName: cleanLast === '-' ? '' : cleanLast };
  }
  return { firstName: '', lastName: '' };
}

// ── Public Manager Invitation Token Validation & Setup ──
// Accessed via activation link: /activate-manager?token=...
router.get('/managers/invitation/:token', async (req, res) => {
  try {
    const { token } = req.params;
    if (!token) return res.status(400).json({ error: 'Invitation token is required.' });

    const inviteRes = await db.query(
      `SELECT mi.*, o.name as org_name, o.org_code, o.logo_url, o.primary_departments, o.department_count
       FROM manager_invitations mi
       JOIN organisations o ON mi.organisation_id = o.id
       WHERE mi.token = $1`,
      [token]
    );

    if (inviteRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid or expired manager invitation link.' });
    }

    const invite = inviteRes.rows[0];

    if (invite.status === 'ACTIVATED' || invite.status === 'ACCEPTED') {
      return res.status(400).json({
        error: 'This invitation has already been activated. Please proceed to login.',
        alreadyActivated: true,
        email: invite.email,
      });
    }

    if (new Date() > new Date(invite.expires_at)) {
      return res.status(400).json({
        error: 'This invitation link has expired. Please contact your organisation administrator for a new invite.',
        expired: true,
      });
    }

    return res.json({
      invitation: {
        id: invite.id,
        firstName: invite.first_name,
        lastName: invite.last_name,
        fullName: `${invite.first_name} ${invite.last_name}`.trim(),
        email: invite.email,
        phone: invite.phone || '',
        department: invite.department || '',
        designation: invite.designation || '',
        token: invite.token,
        orgName: invite.org_name,
        orgCode: invite.org_code,
        logoUrl: invite.logo_url,
        primaryDepartments: normalizePrimaryDepartments(invite.primary_departments),
      },
    });
  } catch (err) {
    console.error('Error fetching manager invitation:', err);
    return res.status(500).json({ error: 'Failed to verify invitation link.' });
  }
});

// Lookup Manager Invitation by Email + Org Code OR Token (Public Onboarding)
router.post('/managers/invitation-lookup', async (req, res) => {
  try {
    const { email, orgCode, token } = req.body;
    let inviteRes;

    if (token && token.trim()) {
      inviteRes = await db.query(
        `SELECT mi.*, o.name as org_name, o.org_code, o.logo_url, o.primary_departments, o.department_count
         FROM manager_invitations mi
         JOIN organisations o ON mi.organisation_id = o.id
         WHERE mi.token = $1`,
        [token.trim()]
      );
    } else if (email && orgCode) {
      inviteRes = await db.query(
        `SELECT mi.*, o.name as org_name, o.org_code, o.logo_url, o.primary_departments, o.department_count
         FROM manager_invitations mi
         JOIN organisations o ON mi.organisation_id = o.id
         WHERE LOWER(mi.email) = $1 AND LOWER(o.org_code) = $2`,
        [email.toLowerCase().trim(), orgCode.toLowerCase().trim()]
      );
    } else {
      return res.status(400).json({ error: 'Please provide either an activation token or your email and organisation code.' });
    }

    if (inviteRes.rows.length === 0) {
      if (orgCode) {
        const orgCheck = await db.query(`SELECT name FROM organisations WHERE LOWER(org_code) = $1`, [orgCode.toLowerCase().trim()]);
        if (orgCheck.rows.length === 0) {
          return res.status(404).json({
            error: `Organisation code "${orgCode.toUpperCase()}" does not match any registered institution in the system. Please verify the code with your administrator.`
          });
        }
      }
      return res.status(404).json({
        error: `No pending invitation found for "${email}". Please verify that this email was invited by your administrator.`
      });
    }

    const invite = inviteRes.rows[0];

    if (invite.status === 'ACTIVATED' || invite.status === 'ACCEPTED') {
      return res.status(400).json({ error: 'This invitation has already been activated. Please proceed to login.', alreadyActivated: true });
    }

    if (new Date() > new Date(invite.expires_at)) {
      return res.status(400).json({ error: 'This invitation link has expired. Please ask your administrator to click Resend in the dashboard.', expired: true });
    }

    return res.json({
      invitation: {
        id: invite.id,
        email: invite.email,
        fullName: `${invite.first_name} ${invite.last_name}`.trim(),
        firstName: invite.first_name,
        lastName: invite.last_name,
        department: invite.department,
        designation: invite.designation,
        phone: invite.phone,
        organisationId: invite.organisation_id,
        orgName: invite.org_name,
        orgCode: invite.org_code,
        token: invite.token,
        expiresAt: invite.expires_at,
        status: invite.status,
        logoUrl: invite.logo_url,
        primaryDepartments: normalizePrimaryDepartments(invite.primary_departments),
      }
    });
  } catch (err) {
    console.error('Error looking up manager invitation:', err);
    return res.status(500).json({ error: 'Failed to look up manager invitation.' });
  }
});

// Activate Campaign Manager Account via Invitation Token
router.post('/managers/activate/:token', async (req, res) => {
  try {
    const { token } = req.params;
    const { firstName, lastName, fullName, phone, department, designation, password } = req.body;

    if (!token) return res.status(400).json({ error: 'Invitation token is required.' });

    const inviteRes = await db.query(
      `SELECT mi.*, o.name as org_name, o.org_code, o.primary_departments, o.department_count
       FROM manager_invitations mi
       JOIN organisations o ON mi.organisation_id = o.id
       WHERE mi.token = $1`,
      [token]
    );

    if (inviteRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid or expired manager invitation link.' });
    }

    const invite = inviteRes.rows[0];

    if (invite.status === 'ACTIVATED' || invite.status === 'ACCEPTED') {
      return res.status(400).json({
        error: 'This invitation has already been activated. Please proceed to login.',
        alreadyActivated: true,
      });
    }

    if (new Date() > new Date(invite.expires_at)) {
      return res.status(400).json({ error: 'This invitation link has expired. Please contact your administrator.' });
    }

    const { firstName: fName, lastName: lName } = parseNameFields({
      fullName,
      firstName: firstName || invite.first_name,
      lastName: lastName || invite.last_name,
    });

    if (!fName) {
      return res.status(400).json({ error: 'First name is required.' });
    }

    const rawDept = (department !== undefined ? String(department || '') : String(invite.department || '')).trim();
    if (!rawDept) {
      return res.status(400).json({ error: 'Department is required.' });
    }
    const deptEval = evaluateManualDepartment({
      department: rawDept,
      org: {
        department_count: invite.department_count,
        primary_departments: invite.primary_departments,
      },
    });
    if (!deptEval.valid) {
      return res.status(400).json({ error: deptEval.error });
    }
    const cleanDept = deptEval.canonicalDepartment;

    const cleanDesig = (designation || invite.designation || '').trim();
    if (!cleanDesig) {
      return res.status(400).json({ error: 'Designation is required.' });
    }

    const rawPhoneInput = phone !== undefined ? String(phone || '') : String(invite.phone || '');
    const cleanPhone = rawPhoneInput.trim().replace(/[^0-9]/g, '');
    if (cleanPhone.length > 0 && !/^[0-9]{10}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Contact number must be exactly 10 digits (numbers only).' });
    }

    if (!password || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }
    if (!/[A-Z]/.test(password) || !/\d/.test(password) || !/[!@#$%^&*]/.test(password)) {
      return res.status(400).json({
        error: 'Password must contain at least 1 uppercase letter, 1 number, and 1 special character (!@#$%^&*).',
      });
    }

    const cleanEmail = invite.email.toLowerCase().trim();

    // Check if user already exists
    const existing = await db.query(
      'SELECT id FROM users WHERE organisation_id = $1 AND LOWER(email) = $2',
      [invite.organisation_id, cleanEmail]
    );
    let userId;
    const hashedPass = await cryptoUtils.hashPassword(password);

    if (existing.rows.length > 0) {
      userId = existing.rows[0].id;
      await db.query(
        `UPDATE users
         SET first_name = $1, last_name = $2, phone = $3, department = $4, designation = $5,
             password_hash = $6, email_verified = true, account_status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP
         WHERE id = $7`,
        [fName, lName, cleanPhone, cleanDept, cleanDesig, hashedPass, userId]
      );
    } else {
      const userRes = await db.query(
        `INSERT INTO users (
           organisation_id, first_name, last_name, email, phone,
           department, designation, account_status, password_hash, email_verified
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8, true)
         RETURNING id`,
        [invite.organisation_id, fName, lName, cleanEmail, cleanPhone, cleanDept, cleanDesig, hashedPass]
      );
      userId = userRes.rows[0].id;
    }

    // Ensure CAMPAIGN_MANAGER role
    await db.query(
      `INSERT INTO user_roles (user_id, role)
       VALUES ($1, 'CAMPAIGN_MANAGER')
       ON CONFLICT DO NOTHING`,
      [userId]
    );

    // Update invitation status
    await db.query(
      `UPDATE manager_invitations
       SET status = 'ACTIVATED'
       WHERE id = $1`,
      [invite.id]
    );

    await db.query(
      `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
       VALUES ($1, $2, 'MANAGER_ACTIVATED', $3)`,
      [
        invite.organisation_id,
        userId,
        `Campaign Manager ${fName} ${lName} activated account via invitation link.`,
      ]
    );

    return res.json({
      message: 'You are good to go! Your Campaign Manager account has been activated successfully.',
      email: cleanEmail,
    });
  } catch (err) {
    console.error('Error activating manager account:', err);
    return res.status(500).json({ error: 'Failed to activate account.' });
  }
});

// All following routes require authentication
router.use(authMiddleware.authenticate);

function isAdmin(user) {
  return user.roles && user.roles.includes('ADMIN');
}

function isManager(user) {
  return user.roles && user.roles.includes('CAMPAIGN_MANAGER');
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

// ── 1. GET /api/members/stats ──
// Summary counts for Administrator & Campaign Manager Dashboards
router.get('/stats', async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const userId = req.user.userId;

    await autoCompleteExpiredCampaigns(orgId);

    const [
      managersByStatusRes,
      pendingInvitesRes,
      stakeholdersByActiveRes,
      campaignsByStatusRes,
      totalFeedbackRes,
      myCampaignsRes,
      fsFeedbackCountsRes,
      cmFeedbackCountsRes,
      feedbackExtras,
    ] = await Promise.all([
      db.query(
        `SELECT COALESCE(u.account_status, 'ACTIVE') as status, COUNT(*) as count
         FROM users u
         JOIN user_roles ur ON u.id = ur.user_id
         WHERE u.organisation_id = $1 AND ur.role = 'CAMPAIGN_MANAGER'
         GROUP BY COALESCE(u.account_status, 'ACTIVE')`,
        [orgId]
      ),
      db.query(
        `SELECT COUNT(*) FROM manager_invitations
         WHERE organisation_id = $1 AND status = 'PENDING' AND expires_at > $2`,
        [orgId, new Date()]
      ),
      db.query(
        `SELECT is_active, COUNT(*) as count FROM stakeholders
         WHERE organisation_id = $1
         GROUP BY is_active`,
        [orgId]
      ),
      db.query(
        `SELECT status, COUNT(*) as count FROM campaigns
         WHERE organisation_id = $1
         GROUP BY status`,
        [orgId]
      ),
      db.query(
        `SELECT COUNT(*) FROM comments cm
         JOIN campaigns c ON cm.campaign_id = c.id
         WHERE c.organisation_id = $1 AND c.status != 'DELETED'`,
        [orgId]
      ),
      db.query(
        `SELECT status FROM campaigns WHERE organisation_id = $1 AND created_by = $2 AND status != 'DELETED'`,
        [orgId, userId]
      ),
      db.query(
        `SELECT fs.campaign_id, COUNT(*) as count
         FROM feedback_submissions fs
         JOIN campaigns c ON fs.campaign_id = c.id
         WHERE c.organisation_id = $1 AND c.status != 'DELETED'
         GROUP BY fs.campaign_id`,
        [orgId]
      ),
      db.query(
        `SELECT cm.campaign_id, COUNT(*) as count
         FROM comments cm
         JOIN campaigns c ON cm.campaign_id = c.id
         WHERE c.organisation_id = $1 AND c.status != 'DELETED'
         GROUP BY cm.campaign_id`,
        [orgId]
      ),
      Promise.all([
        db.query(
          `SELECT sentiment, COUNT(*) as count FROM (
            SELECT fa.sentiment
            FROM feedback_answers fa
            JOIN feedback_submissions fs ON fa.submission_id = fs.id
            JOIN campaigns c ON fs.campaign_id = c.id
            WHERE c.organisation_id = $1 AND c.status != 'DELETED'
              AND fa.sentiment IS NOT NULL AND fa.sentiment != ''
            UNION ALL
            SELECT cm.sentiment
            FROM comments cm
            JOIN campaigns c ON cm.campaign_id = c.id
            WHERE c.organisation_id = $1 AND c.status != 'DELETED'
              AND cm.sentiment IS NOT NULL AND cm.sentiment != ''
              AND NOT EXISTS (
                SELECT 1 FROM feedback_submissions fs2
                JOIN feedback_answers fa2 ON fa2.submission_id = fs2.id
                WHERE fs2.campaign_id = c.id AND fa2.sentiment IS NOT NULL
              )
          ) all_s
          GROUP BY sentiment`,
          [orgId]
        ),
        db.query(
          `SELECT id, text, sentiment, created_at, campaign_title, campaign_code FROM (
            SELECT cm.id, cm.text, cm.sentiment, cm.created_at, c.title as campaign_title, c.campaign_code
            FROM comments cm
            JOIN campaigns c ON cm.campaign_id = c.id
            WHERE c.organisation_id = $1 AND c.status != 'DELETED'
            UNION ALL
            SELECT fa.id, fa.answer_value as text, fa.sentiment, fa.created_at, c.title as campaign_title, c.campaign_code
            FROM feedback_answers fa
            JOIN feedback_submissions fs ON fa.submission_id = fs.id
            JOIN campaigns c ON fs.campaign_id = c.id
            WHERE c.organisation_id = $1 AND c.status != 'DELETED'
              AND fa.response_type = 'TEXT' AND fa.answer_value IS NOT NULL AND LENGTH(TRIM(fa.answer_value)) > 0
              AND NOT EXISTS (
                SELECT 1 FROM comments cm2 WHERE cm2.campaign_id = c.id AND cm2.text = fa.answer_value
              )
          ) recent_stream
          ORDER BY created_at DESC
          LIMIT 5`,
          [orgId]
        ),
      ]).catch(fbErr => {
        console.warn('Feedback stats notice:', fbErr.message);
        return [null, null];
      }),
    ]);

    let totalManagers = 0;
    let activeManagers = 0;
    for (const r of managersByStatusRes.rows) {
      const cnt = parseInt(r.count, 10) || 0;
      totalManagers += cnt;
      if (r.status === 'ACTIVE') activeManagers += cnt;
    }

    let totalStakeholders = 0;
    let activeStakeholders = 0;
    for (const r of stakeholdersByActiveRes.rows) {
      const cnt = parseInt(r.count, 10) || 0;
      totalStakeholders += cnt;
      if (r.is_active) activeStakeholders += cnt;
    }

    let totalCampaigns = 0;
    let activeCampaigns = 0;
    let completedCampaigns = 0;
    let draftCampaigns = 0;
    let deletedCampaigns = 0;
    for (const r of campaignsByStatusRes.rows) {
      const cnt = parseInt(r.count, 10) || 0;
      if (r.status === 'DELETED') {
        deletedCampaigns += cnt;
      } else {
        totalCampaigns += cnt;
        if (r.status === 'OPEN') activeCampaigns += cnt;
        else if (r.status === 'CLOSED') completedCampaigns += cnt;
        else if (r.status === 'DRAFT') draftCampaigns += cnt;
      }
    }

    const myRows = myCampaignsRes.rows;
    const fsCampIds = new Set(fsFeedbackCountsRes.rows.map(r => Number(r.campaign_id)));
    const myFeedbackCount =
      fsFeedbackCountsRes.rows.reduce((sum, r) => sum + (parseInt(r.count, 10) || 0), 0) +
      cmFeedbackCountsRes.rows.reduce(
        (sum, r) => (fsCampIds.has(Number(r.campaign_id)) ? sum : sum + (parseInt(r.count, 10) || 0)),
        0
      );
    const totalFeedbackCount = parseInt(totalFeedbackRes.rows[0]?.count || '0', 10);

    const mySentiment = { positive: 0, neutral: 0, negative: 0 };
    const [sentimentRows, recentFbRows] = feedbackExtras || [null, null];
    if (sentimentRows?.rows) {
      sentimentRows.rows.forEach(r => {
        const s = (r.sentiment || '').toLowerCase();
        const cnt = parseInt(r.count, 10) || 0;
        if (s.includes('pos')) mySentiment.positive += cnt;
        else if (s.includes('neg') || s.includes('crit')) mySentiment.negative += cnt;
        else mySentiment.neutral += cnt;
      });
    }
    const recentFeedback = recentFbRows?.rows || [];

    return res.json({
      stats: {
        totalManagers,
        totalCampaignManagers: totalManagers,
        activeManagers,
        pendingInvites: parseInt(pendingInvitesRes.rows[0]?.count || '0', 10),
        totalStakeholders,
        activeStakeholders,
        inactiveStakeholders: totalStakeholders - activeStakeholders,
        totalCampaigns,
        activeCampaigns,
        completedCampaigns,
        draftCampaigns,
        deletedCampaigns,
        totalFeedback: totalFeedbackCount,
        totalFeedbackSubmissions: totalFeedbackCount,
        myTotalCampaigns: myRows.length,
        myActiveCampaigns: myRows.filter(r => r.status === 'OPEN').length,
        myCompletedCampaigns: myRows.filter(r => r.status === 'CLOSED').length,
        myDraftCampaigns: myRows.filter(r => r.status === 'DRAFT').length,
        myFeedbackSubmissions: myFeedbackCount,
      },
      myStats: {
        totalCampaigns: myRows.length,
        activeCampaigns: myRows.filter(r => r.status === 'OPEN').length,
        completedCampaigns: myRows.filter(r => r.status === 'CLOSED').length,
        draftCampaigns: myRows.filter(r => r.status === 'DRAFT').length,
        totalFeedback: myFeedbackCount,
      },
      mySentiment,
      recentFeedback,
    });
  } catch (err) {
    console.error('Error fetching dashboard stats:', err);
    return res.status(500).json({ error: 'Failed to fetch dashboard statistics.' });
  }
});

// ── 2. GET /api/members/activity ──
// Recent activity logs from database
router.get('/activity', async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const activityRes = await db.query(
      `SELECT a.id, a.action_type, a.description, a.created_at,
              u.first_name, u.last_name, u.email
       FROM activity_logs a
       LEFT JOIN users u ON a.user_id = u.id
       WHERE a.organisation_id = $1
       ORDER BY a.created_at DESC
       LIMIT 15`,
      [orgId]
    );

    return res.json({
      activities: activityRes.rows.map(row => ({
        id: row.id,
        actionType: row.action_type,
        description: row.description,
        createdAt: row.created_at,
        actorName: row.first_name ? `${row.first_name} ${row.last_name}` : 'System',
        actorEmail: row.email || '',
      })),
    });
  } catch (err) {
    console.error('Error fetching activity logs:', err);
    return res.status(500).json({ error: 'Failed to fetch recent activity.' });
  }
});

// ── 3. GET /api/members ──
// Admin gets full managers + stakeholders; Campaign Manager gets active stakeholders for directory selection
router.get('/', async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);

    let managersList = [];

    if (userIsAdmin) {
      // Fetch active managers, their campaign counts, and pending invitations in parallel
      const [activeManagersRes, mgrCountsRes, pendingInvitesRes] = await Promise.all([
        db.query(
          `SELECT u.id, u.first_name, u.last_name, u.email, u.phone,
                  u.department, u.designation, u.account_status, u.created_at
           FROM users u
           JOIN user_roles ur ON u.id = ur.user_id
           WHERE u.organisation_id = $1 AND ur.role = 'CAMPAIGN_MANAGER'
           ORDER BY u.created_at DESC`,
          [orgId]
        ),
        db.query(
          `SELECT created_by, COUNT(*) as cnt
           FROM campaigns
           WHERE organisation_id = $1 AND status != 'DELETED'
           GROUP BY created_by`,
          [orgId]
        ),
        db.query(
          `SELECT id, first_name, last_name, email, phone, department, designation, status, token, expires_at, created_at
           FROM manager_invitations
           WHERE organisation_id = $1 AND status = 'PENDING' AND expires_at > $2
           ORDER BY created_at DESC`,
          [orgId, new Date()]
        ),
      ]);

      const countByMgr = new Map(mgrCountsRes.rows.map(r => [r.created_by, parseInt(r.cnt || '0', 10)]));
      const managersWithCounts = activeManagersRes.rows.map(m => {
        const acctStatus = (m.account_status || 'ACTIVE').toUpperCase();
        const cCountInt = countByMgr.get(m.id) || 0;
        return {
          ...m,
          full_name: `${m.first_name} ${m.last_name}`.trim(),
          department: m.department || 'General',
          designation: m.designation || 'Campaign Manager',
          account_status: acctStatus,
          status: acctStatus === 'ACTIVE' ? 'active' : 'inactive',
          type: 'active',
          campaigns_count: cCountInt,
          campaigns_created_count: cCountInt,
          hasParticipated: cCountInt > 0,
          canDelete: cCountInt === 0,
        };
      });

      managersList = [
        ...managersWithCounts,
        ...pendingInvitesRes.rows.map(i => ({
          ...i,
          id: null,
          invitation_id: i.id,
          token: i.token,
          full_name: `${i.first_name} ${i.last_name}`.trim(),
          department: i.department || 'General',
          designation: i.designation || 'Invited Manager',
          account_status: 'INVITED',
          type: 'invited',
          status: 'pending_invite',
          campaigns_count: 0,
          campaigns_created_count: 0,
          hasParticipated: false,
          canDelete: true,
        })),
      ];
    } else {
      // Campaign Managers also receive lightweight active peer manager directory (for cross-manager filters & leave handover)
      const peerMgrRes = await db.query(
        `SELECT u.id, u.first_name, u.last_name, u.email, u.department, u.designation, u.account_status
         FROM users u
         JOIN user_roles ur ON u.id = ur.user_id
         WHERE u.organisation_id = $1 AND ur.role = 'CAMPAIGN_MANAGER' AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'
         ORDER BY u.first_name ASC`,
        [orgId]
      );
      managersList = peerMgrRes.rows.map(m => ({
        ...m,
        full_name: `${m.first_name} ${m.last_name || ''}`.trim(),
        department: m.department || 'General',
        designation: m.designation || 'Campaign Manager',
        account_status: m.account_status || 'ACTIVE',
        status: 'active',
        type: 'active',
      }));
    }

    // Stakeholders query (Admin sees all with participation counts; Manager sees only active)
    const shQuery = userIsAdmin
      ? `SELECT s.id, s.first_name, s.last_name, s.email, s.alternate_email, s.contact,
                s.department, s.designation, s.category, s.employee_id, s.notes, s.is_active, s.status,
                COALESCE(s.email_delivery_mode, 'POTENTMAIL') as email_delivery_mode,
                s.invite_sent_at,
                COALESCE(s.invite_potentmail_status, 'PENDING') as invite_potentmail_status,
                COALESCE(s.invite_real_email_status, CASE WHEN COALESCE(s.email_delivery_mode, 'POTENTMAIL') = 'BOTH' THEN 'PENDING' ELSE 'NOT_APPLICABLE' END) as invite_real_email_status,
                s.invite_real_email_error,
                s.created_at, s.updated_at,
                COALESCE(cp_agg.cnt, 0) as campaign_count,
                COALESCE(cm_agg.cnt, 0) as comment_count
         FROM stakeholders s
         LEFT JOIN (
           SELECT stakeholder_id, COUNT(*) as cnt FROM campaign_participants GROUP BY stakeholder_id
         ) cp_agg ON cp_agg.stakeholder_id = s.id
         LEFT JOIN (
           SELECT stakeholder_id, COUNT(*) as cnt FROM comments GROUP BY stakeholder_id
         ) cm_agg ON cm_agg.stakeholder_id = s.id
         WHERE s.organisation_id = $1
         ORDER BY s.created_at DESC`
      : `SELECT s.id, s.first_name, s.last_name, s.email, s.alternate_email, s.contact,
                s.department, s.designation, s.category, s.employee_id, s.notes, s.is_active, s.status,
                COALESCE(s.email_delivery_mode, 'POTENTMAIL') as email_delivery_mode,
                s.created_at, s.updated_at,
                0 as campaign_count,
                0 as comment_count
         FROM stakeholders s
         WHERE s.organisation_id = $1 AND s.is_active = true
         ORDER BY s.first_name ASC`;

    const stakeholdersRes = await db.query(shQuery, [orgId]);

    const stakeholders = stakeholdersRes.rows.map(s => {
      const normalizedStatus = s.status
        ? s.status.toLowerCase()
        : s.is_active
        ? 'active'
        : 'inactive';
      const campaignCount = parseInt(s.campaign_count || '0', 10);
      const commentCount = parseInt(s.comment_count || '0', 10);
      const hasParticipated = (campaignCount > 0 || commentCount > 0);
      const normalizedDeliveryMode =
        String(s.email_delivery_mode || 'POTENTMAIL').toUpperCase() === 'BOTH' ? 'BOTH' : 'POTENTMAIL';
      return {
        ...s,
        full_name: `${s.first_name} ${s.last_name}`.trim(),
        department: s.department || 'General',
        designation: s.designation || 'Member',
        category: s.category || 'Employee',
        status: normalizedStatus,
        email_delivery_mode: normalizedDeliveryMode,
        campaign_count: campaignCount,
        comment_count: commentCount,
        hasParticipated,
        canDelete: (normalizedStatus === 'not_registered' || normalizedStatus === 'inactive'),
      };
    });

    return res.json({
      managers: managersList,
      stakeholders,
    });
  } catch (err) {
    console.error('Error fetching members:', err);
    return res.status(500).json({ error: 'Failed to fetch organisation members.' });
  }
});

// ── 4. GET /api/members/stakeholders ──
// Searchable and filterable central stakeholder directory
router.get('/stakeholders', async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const userIsAdmin = isAdmin(req.user);
    const { search = '', department = '', designation = '', category = '', status = 'all' } = req.query;

    // Discard unverified / unregistered stakeholder records older than 4 days
    await db.query(
      `DELETE FROM stakeholders
       WHERE organisation_id = $1
         AND is_active = false
         AND status = 'NOT_REGISTERED'
         AND created_at < CURRENT_TIMESTAMP - INTERVAL '4 days'`,
      [orgId]
    );

    const allRes = await db.query(
      `SELECT s.id, s.first_name, s.last_name, s.email, s.alternate_email, s.contact,
              s.department, s.designation, s.category, s.employee_id, s.notes, s.is_active, s.status,
              COALESCE(s.email_delivery_mode, 'POTENTMAIL') as email_delivery_mode,
              s.invite_sent_at,
              COALESCE(s.invite_potentmail_status, 'PENDING') as invite_potentmail_status,
              COALESCE(s.invite_real_email_status, CASE WHEN COALESCE(s.email_delivery_mode, 'POTENTMAIL') = 'BOTH' THEN 'PENDING' ELSE 'NOT_APPLICABLE' END) as invite_real_email_status,
              s.invite_real_email_error,
              s.created_at, s.updated_at,
              (SELECT COUNT(*) FROM campaign_participants cp WHERE cp.stakeholder_id = s.id) as campaign_count,
              (SELECT COUNT(*) FROM comments c WHERE c.stakeholder_id = s.id) as comment_count
       FROM stakeholders s
       WHERE s.organisation_id = $1
       ORDER BY s.first_name ASC`,
      [orgId]
    );

    const rawRows = allRes.rows.map(s => {
      const normalizedStatus = s.status
        ? s.status.toLowerCase()
        : s.is_active
        ? 'active'
        : 'inactive';
      const campaignCount = parseInt(s.campaign_count || '0', 10);
      const commentCount = parseInt(s.comment_count || '0', 10);
      const hasParticipated = (campaignCount > 0 || commentCount > 0);
      const normalizedDeliveryMode =
        String(s.email_delivery_mode || 'POTENTMAIL').toUpperCase() === 'BOTH' ? 'BOTH' : 'POTENTMAIL';
      return {
        ...s,
        full_name: `${s.first_name} ${s.last_name}`.trim(),
        department: s.department || 'General',
        designation: s.designation || 'Member',
        category: s.category || 'Employee',
        status: normalizedStatus,
        email_delivery_mode: normalizedDeliveryMode,
        campaign_count: campaignCount,
        comment_count: commentCount,
        hasParticipated,
        canDelete: (normalizedStatus === 'not_registered' || normalizedStatus === 'inactive'),
      };
    });

    // Extract distinct metadata for filter dropdowns and quick-cohort chips
    const departments = Array.from(new Set(rawRows.map(r => r.department).filter(Boolean))).sort();
    const designations = Array.from(new Set(rawRows.map(r => r.designation).filter(Boolean))).sort();
    const categories = Array.from(new Set(rawRows.map(r => r.category).filter(Boolean))).sort();

    // Filter rows
    const filtered = rawRows.filter(s => {
      // Non-admin managers can ONLY view active stakeholders
      if (!userIsAdmin && !s.is_active) return false;

      if (status === 'active' && s.status !== 'active') return false;
      if ((status === 'inactive' || status === 'removed') && s.status !== 'inactive') return false;
      if (status === 'not_registered' && s.status !== 'not_registered') return false;

      if (department && department !== 'ALL' && s.department.toLowerCase() !== department.toLowerCase()) {
        return false;
      }
      if (designation && designation !== 'ALL' && s.designation.toLowerCase() !== designation.toLowerCase()) {
        return false;
      }
      if (category && category !== 'ALL' && s.category.toLowerCase() !== category.toLowerCase()) {
        return false;
      }

      if (search && search.trim()) {
        const q = search.toLowerCase().trim();
        const matchName = s.full_name.toLowerCase().includes(q);
        const matchEmail = s.email.toLowerCase().includes(q);
        const matchAlt = (s.alternate_email || '').toLowerCase().includes(q);
        const matchEmpId = (s.employee_id || '').toLowerCase().includes(q);
        const matchDept = s.department.toLowerCase().includes(q);
        return matchName || matchEmail || matchAlt || matchEmpId || matchDept;
      }

      return true;
    });

    return res.json({
      stakeholders: filtered,
      filters: {
        departments,
        designations,
        categories,
      },
    });
  } catch (err) {
    console.error('Error querying stakeholder directory:', err);
    return res.status(500).json({ error: 'Failed to load stakeholder directory.' });
  }
});

// ── 5. POST /api/members/managers (ADMIN ONLY) ──
router.post('/managers', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const { fullName, firstName, lastName, email, phone, department, designation } = req.body;
    const orgId = req.user.organisationId;

    const { firstName: fName, lastName: lName } = parseNameFields({ fullName, firstName, lastName });

    if (!fName || !email) {
      return res.status(400).json({ error: 'Name and official email address are required.' });
    }
    if (/@/.test(fName) || /@/.test(lName)) {
      return res.status(400).json({ error: 'Full Name must be a person’s name, not an email address.' });
    }

    const cleanEmail = email.toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please provide a valid official email address.' });
    }

    const cleanDept = (department || '').trim();
    if (!cleanDept) {
      return res.status(400).json({ error: 'Department is required.' });
    }

    const cleanDesig = (designation || '').trim();
    if (!cleanDesig) {
      return res.status(400).json({ error: 'Designation is required and cannot be empty.' });
    }

    const cleanPhone = (phone || '').toString().trim().replace(/[^0-9]/g, '');
    if (!cleanPhone || !/^[0-9]{10}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Contact number is required and must be exactly 10 digits (numbers only).' });
    }

    // Fetch org details & quota context
    const quotaCtx = await fetchOrgDeptQuotaContext(orgId);
    const org = quotaCtx.org;

    // Validate email domain: If referencing organisation name, must match official domain
    const domainCheck = validateOrgEmailDomain(cleanEmail, org?.domain, org?.name);
    if (!domainCheck.valid) {
      return res.status(400).json({ error: domainCheck.error });
    }

    const deptEval = evaluateManualDepartment({
      department: cleanDept,
      org,
      managers: quotaCtx.managers,
      pendingInvites: quotaCtx.pendingInvites,
      stakeholders: quotaCtx.stakeholders,
    });
    if (!deptEval.valid) {
      return res.status(400).json({ error: deptEval.error });
    }
    const finalDept = deptEval.canonicalDepartment || cleanDept;

    // Check if email already belongs to an existing user in this org
    const existingUser = await db.query(
      'SELECT id FROM users WHERE organisation_id = $1 AND LOWER(email) = $2',
      [orgId, cleanEmail]
    );

    if (existingUser.rows.length > 0) {
      const existingUserId = existingUser.rows[0].id;

      // Strict Institutional Separation Rule: An Administrator cannot take the role of Campaign Manager
      const hasAdminRole = await db.query(
        `SELECT id FROM user_roles WHERE user_id = $1 AND role = 'ADMIN'`,
        [existingUserId]
      );
      if (hasAdminRole.rows.length > 0) {
        return res.status(400).json({
          error: 'An Administrator cannot take the role of Campaign Manager. Please invite a dedicated Campaign Manager account.',
        });
      }

      // Check if already has CAMPAIGN_MANAGER role
      const hasRole = await db.query(
        `SELECT id FROM user_roles WHERE user_id = $1 AND role = 'CAMPAIGN_MANAGER'`,
        [existingUserId]
      );

      if (hasRole.rows.length > 0) {
        return res.status(409).json({ error: 'This user is already a Campaign Manager in this organisation.' });
      }

      // Grant CAMPAIGN_MANAGER role directly (never ADMIN)
      await db.query(
        `INSERT INTO user_roles (user_id, role) VALUES ($1, 'CAMPAIGN_MANAGER')`,
        [existingUserId]
      );

      await logActivity(
        orgId,
        req.user.userId,
        'MANAGER_ADDED',
        `Campaign Manager role granted directly to ${fName} ${lName} (${cleanEmail}).`
      );

      return res.status(201).json({
        message: 'Campaign Manager role granted directly to the existing organisation user.',
        isDirect: true,
      });
    }

    // Check if an unexpired pending invitation already exists
    const existingInvite = await db.query(
      `SELECT id FROM manager_invitations
       WHERE organisation_id = $1 AND LOWER(email) = $2 AND status = 'PENDING' AND expires_at > $3`,
      [orgId, cleanEmail, new Date()]
    );

    if (existingInvite.rows.length > 0) {
      return res.status(409).json({ error: 'A pending invitation already exists for this email.' });
    }

    // Generate unique invitation token & expiry (7 days)
    const token = cryptoUtils.generateInvitationToken();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const inviteRes = await db.query(
      `INSERT INTO manager_invitations (
         organisation_id, first_name, last_name, email, phone,
         department, designation, status, invited_by, expires_at, token
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8, $9, $10) RETURNING id`,
      [
        orgId,
        fName,
        lName,
        cleanEmail,
        cleanPhone,
        finalDept,
        cleanDesig,
        req.user.userId,
        expiresAt,
        token,
      ]
    );

    // Fetch administrator name for invitation email
    const adminUserRes = await db.query('SELECT first_name, last_name FROM users WHERE id = $1', [req.user.userId]);
    const adminName = adminUserRes.rows[0]
      ? `${adminUserRes.rows[0].first_name} ${adminUserRes.rows[0].last_name || ''}`.trim()
      : 'your administrator';

    const activationUrl = `http://localhost:5173/activate-manager?token=${token}`;

    // Send invitation email via both PotentMail and real email by default for Campaign Managers
    const sendRes = await emailUtils.sendEmailDetailed({
      to: cleanEmail,
      firstName: fName,
      template: 'MANAGER_INVITE',
      deliveryMode: 'BOTH',
      data: {
        orgName: org.name,
        orgCode: org.org_code,
        adminName,
        token,
        activationUrl,
        verifyUrl: activationUrl,
        expiryDate: expiresAt.toLocaleDateString(),
      },
    });

    await logActivity(
      orgId,
      req.user.userId,
      'MANAGER_ADDED',
      `Campaign Manager invitation sent to ${fName} ${lName} (${cleanEmail}, ${cleanDept}, ${cleanDesig}).`
    );

    let msg = `Invitation sent to ${cleanEmail} via PotentMail`;
    if (sendRes.realEmailStatus === 'SENT') {
      msg += ' and real email.';
    } else if (sendRes.realEmailStatus === 'NOT_CONFIGURED') {
      msg += '; real email skipped (configure Gmail SMTP credentials in server/.env).';
    } else {
      msg += `; real email failed (${sendRes.realEmailError || 'SMTP error'}).`;
    }

    return res.status(201).json({
      message: msg,
      invitationId: inviteRes.rows[0].id,
      token,
      isDirect: false,
      deliveryMode: 'BOTH',
      potentmailStatus: sendRes.potentmailStatus,
      realEmailStatus: sendRes.realEmailStatus,
      realEmailError: sendRes.realEmailError,
    });
  } catch (err) {
    console.error('Error inviting manager:', err);
    return res.status(500).json({ error: 'Failed to invite campaign manager.' });
  }
});

// ── 5B. POST /api/members/managers/bulk (ADMIN ONLY) ──
// Bulk CSV Import for Campaign Managers with full validation and invitation links
router.post('/managers/bulk', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const { managers = [], mode = 'ignore_duplicates' } = req.body;
    const orgId = req.user.organisationId;
    const overwriteExisting = mode === 'overwrite';

    if (!Array.isArray(managers) || managers.length === 0) {
      return res.status(400).json({ error: 'No campaign manager records provided for bulk import.' });
    }

    // Pre-fetch org quota context, existing users, pending invites, and admin name in parallel
    const [quotaCtx, existingUsersRes, adminUserRes] = await Promise.all([
      fetchOrgDeptQuotaContext(orgId),
      db.query('SELECT id, LOWER(email) as email FROM users WHERE organisation_id = $1', [orgId]),
      db.query('SELECT first_name, last_name FROM users WHERE id = $1', [req.user.userId]),
    ]);
    const orgName = quotaCtx.org?.name || 'your organisation';
    const orgCode = quotaCtx.org?.org_code || '';
    const orgDomain = quotaCtx.org?.domain || '';
    const adminName = adminUserRes.rows[0]
      ? `${adminUserRes.rows[0].first_name} ${adminUserRes.rows[0].last_name || ''}`.trim()
      : 'your administrator';

    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const errors = [];

    const existingUsersMap = new Map(existingUsersRes.rows.map(r => [r.email, r.id]));
    const pendingInvitesMap = new Map(quotaCtx.pendingInvites.map(r => [r.email, r.id]));
    const batchSeenEmails = new Set();
    const validToInsert = [];
    const userUpdates = [];
    const inviteUpdates = [];
    const overwriteManagerEmails = new Set();
    const bulkDeptRows = [];

    for (let i = 0; i < managers.length; i++) {
      const m = managers[i];
      const rowNum = i + 1;
      const { firstName: fName, lastName: lName } = parseNameFields({
        fullName: m.fullName || m.name,
        firstName: m.firstName,
        lastName: m.lastName,
      });
      const cleanEmail = (m.email || m.officialEmail || '').toLowerCase().trim();
      const rawDept = (m.department || 'General').trim();
      const canonicalDept = resolveCanonicalDepartment(rawDept, quotaCtx.org).canonical || rawDept;
      const cleanDesig = (m.designation || '').trim();
      const cleanPhone = (m.phone || m.contact || m.contactNumber || '').toString().trim().replace(/[^0-9]/g, '');

      if (!fName || !cleanEmail) {
        skippedCount++;
        errors.push(`Row ${rowNum}: Full name and email address are required.`);
        continue;
      }

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        skippedCount++;
        errors.push(`Row ${rowNum} (${cleanEmail}): Invalid email format.`);
        continue;
      }

      const domainCheck = validateOrgEmailDomain(cleanEmail, orgDomain, orgName);
      if (!domainCheck.valid) {
        skippedCount++;
        errors.push(`Row ${rowNum} (${cleanEmail}): ${domainCheck.error}`);
        continue;
      }

      if (!cleanDesig) {
        skippedCount++;
        errors.push(`Row ${rowNum} (${cleanEmail}): Designation is required and cannot be empty.`);
        continue;
      }

      if (!cleanPhone || !/^[0-9]{10}$/.test(cleanPhone)) {
        skippedCount++;
        errors.push(`Row ${rowNum} (${cleanEmail}): Contact number must be exactly 10 digits (numbers only).`);
        continue;
      }

      if (batchSeenEmails.has(cleanEmail)) {
        skippedCount++;
        errors.push(`Row ${rowNum} (${cleanEmail}): Repeated email inside uploaded file.`);
        continue;
      }
      batchSeenEmails.add(cleanEmail);

      const matchedUserId = existingUsersMap.get(cleanEmail);
      const matchedInviteId = pendingInvitesMap.get(cleanEmail);

      if (matchedUserId || matchedInviteId) {
        if (!overwriteExisting) {
          skippedCount++;
          errors.push(`Row ${rowNum} (${cleanEmail}): Account or pending invitation already exists.`);
          continue;
        }
        if (matchedUserId) {
          userUpdates.push({ id: matchedUserId, fName, lName, cleanPhone, cleanDept: canonicalDept, cleanDesig });
        } else {
          inviteUpdates.push({ id: matchedInviteId, fName, lName, cleanPhone, cleanDept: canonicalDept, cleanDesig });
        }
        overwriteManagerEmails.add(cleanEmail);
        bulkDeptRows.push({ department: canonicalDept });
        continue;
      }

      bulkDeptRows.push({ department: canonicalDept });
      validToInsert.push({
        fName,
        lName,
        cleanEmail,
        cleanPhone,
        cleanDept: canonicalDept,
        cleanDesig,
        token: cryptoUtils.generateInvitationToken(),
      });
    }

    const bulkDeptEval = evaluateBulkDepartments({
      rows: bulkDeptRows,
      org: quotaCtx.org,
      managers: quotaCtx.managers,
      pendingInvites: quotaCtx.pendingInvites,
      stakeholders: quotaCtx.stakeholders,
      overwriteManagerEmails,
    });
    if (!bulkDeptEval.valid) {
      return res.status(400).json({ error: bulkDeptEval.error });
    }

    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const CHUNK_SIZE = 200;
    const managerEmailPayloads = [];

    for (let c = 0; c < validToInsert.length; c += CHUNK_SIZE) {
      const chunk = validToInsert.slice(c, c + CHUNK_SIZE);
      const valueClauses = [];
      const params = [];
      let pIdx = 1;

      for (const item of chunk) {
        valueClauses.push(
          `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, 'PENDING', $${pIdx++}, $${pIdx++}, $${pIdx++})`
        );
        params.push(
          orgId,
          item.fName,
          item.lName,
          item.cleanEmail,
          item.cleanPhone,
          item.cleanDept,
          item.cleanDesig,
          req.user.userId,
          expiresAt,
          item.token
        );
      }

      await db.query(
        `INSERT INTO manager_invitations (
           organisation_id, first_name, last_name, email, phone,
           department, designation, status, invited_by, expires_at, token
         )
         VALUES ${valueClauses.join(', ')}`,
        params
      );

      for (const item of chunk) {
        const activationUrl = `http://localhost:5173/activate-manager?token=${item.token}`;
        managerEmailPayloads.push({
          to: item.cleanEmail,
          firstName: item.fName,
          template: 'MANAGER_INVITE',
          deliveryMode: 'BOTH',
          data: {
            orgName,
            orgCode,
            adminName,
            token: item.token,
            activationUrl,
            verifyUrl: activationUrl,
            expiryDate: expiresAt.toLocaleDateString(),
          },
        });
        importedCount++;
      }
    }

    // Dispatch Campaign Manager invitations via both PotentMail and real email by default
    let realEmailSentCount = 0;
    let realEmailFailedCount = 0;
    const EMAIL_CHUNK_SIZE = 5;
    for (let i = 0; i < managerEmailPayloads.length; i += EMAIL_CHUNK_SIZE) {
      const emailChunk = managerEmailPayloads.slice(i, i + EMAIL_CHUNK_SIZE);
      const batchResults = await Promise.all(
        emailChunk.map(payload => emailUtils.sendEmailDetailed(payload))
      );
      for (const r of batchResults) {
        if (r.realEmailStatus === 'SENT') realEmailSentCount += 1;
        else if (r.realEmailStatus === 'FAILED' || r.realEmailStatus === 'NOT_CONFIGURED') realEmailFailedCount += 1;
      }
    }

    if (userUpdates.length > 0) {
      await Promise.all(
        userUpdates.map(u =>
          db.query(
            `UPDATE users SET first_name = $1, last_name = $2, phone = $3, department = $4, designation = $5, updated_at = CURRENT_TIMESTAMP
             WHERE id = $6 AND organisation_id = $7`,
            [u.fName, u.lName, u.cleanPhone, u.cleanDept, u.cleanDesig, u.id, orgId]
          )
        )
      );
      updatedCount += userUpdates.length;
    }

    if (inviteUpdates.length > 0) {
      await Promise.all(
        inviteUpdates.map(u =>
          db.query(
            `UPDATE manager_invitations SET first_name = $1, last_name = $2, phone = $3, department = $4, designation = $5
             WHERE id = $6 AND organisation_id = $7`,
            [u.fName, u.lName, u.cleanPhone, u.cleanDept, u.cleanDesig, u.id, orgId]
          )
        )
      );
      updatedCount += inviteUpdates.length;
    }

    if (importedCount > 0 || updatedCount > 0) {
      await logActivity(
        orgId,
        req.user.userId,
        'MANAGER_ADDED',
        `Bulk import completed: ${importedCount} Campaign Manager(s) invited${updatedCount > 0 ? `, ${updatedCount} existing record(s) overwritten` : ''}.`
      );
    }

    const realEmailNote = importedCount > 0
      ? ` (PotentMail & Real Email: ${realEmailSentCount}/${importedCount} real sent${realEmailFailedCount > 0 ? `, ${realEmailFailedCount} failed/not configured` : ''})`
      : '';

    return res.status(201).json({
      message: `Bulk import completed: ${importedCount} new invited${updatedCount > 0 ? `, ${updatedCount} existing overwritten` : ''}${skippedCount > 0 ? ` (${skippedCount} skipped)` : ''}${realEmailNote}.`,
      importedCount,
      updatedCount,
      skippedCount,
      realEmailSentCount,
      realEmailFailedCount,
      errors,
    });
  } catch (err) {
    console.error('Error in bulk manager import:', err);
    return res.status(500).json({ error: 'Bulk manager import failed.' });
  }
});

// ── 6. PUT /api/members/managers/:id (ADMIN ONLY) ──
// Edit Campaign Manager details (Name, Email, Department, Designation, Phone)
router.put('/managers/:id', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const { fullName, firstName, lastName, email, department, designation, phone } = req.body;

    const { firstName: fName, lastName: lName } = parseNameFields({ fullName, firstName, lastName });
    if (!fName || !email) {
      return res.status(400).json({ error: 'Name and official email are required.' });
    }

    const cleanEmail = email.toLowerCase().trim();

    // Verify manager belongs to this org
    const checkRes = await db.query(
      `SELECT u.id FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       WHERE u.id = $1 AND u.organisation_id = $2 AND ur.role = 'CAMPAIGN_MANAGER'`,
      [managerId, orgId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign Manager not found.' });
    }

    // Check duplicate email against other users in this org
    const dupRes = await db.query(
      'SELECT id FROM users WHERE organisation_id = $1 AND LOWER(email) = $2 AND id != $3',
      [orgId, cleanEmail, managerId]
    );

    if (dupRes.rows.length > 0) {
      return res.status(409).json({ error: 'Another user in this organisation already uses this email.' });
    }

    const cleanDept = (department || 'General').trim();
    const quotaCtx = await fetchOrgDeptQuotaContext(orgId);
    const deptEval = evaluateManualDepartment({
      department: cleanDept,
      org: quotaCtx.org,
      managers: quotaCtx.managers,
      pendingInvites: quotaCtx.pendingInvites,
      stakeholders: quotaCtx.stakeholders,
      excludeManagerUserId: managerId,
    });
    if (!deptEval.valid) {
      return res.status(400).json({ error: deptEval.error });
    }
    const finalDept = deptEval.canonicalDepartment || cleanDept;

    await db.query(
      `UPDATE users
       SET first_name = $1, last_name = $2, email = $3, department = $4, designation = $5, phone = $6, updated_at = CURRENT_TIMESTAMP
       WHERE id = $7`,
      [
        fName,
        lName,
        cleanEmail,
        finalDept,
        (designation || 'Campaign Manager').trim(),
        (phone || '').trim(),
        managerId,
      ]
    );

    await logActivity(
      orgId,
      req.user.userId,
      'MANAGER_UPDATED',
      `Campaign Manager ${fName} ${lName} (${cleanEmail}) details updated.`
    );

    return res.json({ message: 'Campaign Manager details updated successfully.' });
  } catch (err) {
    console.error('Error updating manager:', err);
    return res.status(500).json({ error: 'Failed to update Campaign Manager details.' });
  }
});

// ── 7. PATCH /api/members/managers/:id/status (ADMIN ONLY) ──
// Activate or Deactivate Campaign Manager (preserving existing campaigns and feedback)
router.patch('/managers/:id/status', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const { status } = req.body; // 'ACTIVE' | 'INACTIVE'

    const checkRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.account_status
       FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       WHERE u.id = $1 AND u.organisation_id = $2 AND ur.role = 'CAMPAIGN_MANAGER'`,
      [managerId, orgId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign Manager not found.' });
    }

    const mgr = checkRes.rows[0];
    const currentStatus = (mgr.account_status || 'ACTIVE').toUpperCase();
    const nextStatus = status
      ? status.toUpperCase()
      : currentStatus === 'ACTIVE'
      ? 'INACTIVE'
      : 'ACTIVE';

    await db.query(
      `UPDATE users SET account_status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [nextStatus, managerId]
    );

    await logActivity(
      orgId,
      req.user.userId,
      'MANAGER_UPDATED',
      `Campaign Manager ${mgr.first_name} ${mgr.last_name} account ${nextStatus === 'ACTIVE' ? 'activated' : 'deactivated'}.`
    );

    return res.json({
      message: `Campaign Manager account is now ${nextStatus}. Existing campaigns and feedback remain preserved.`,
      accountStatus: nextStatus,
    });
  } catch (err) {
    console.error('Error toggling manager status:', err);
    return res.status(500).json({ error: 'Failed to update manager account status.' });
  }
});

// ── 7B. DELETE /api/members/managers/invitations/:id (ADMIN ONLY) ──
// Revoke and delete a pending campaign manager invitation
router.delete('/managers/invitations/:id', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const rawId = req.params.id;
    const isNumeric = /^\d+$/.test(rawId);
    const inviteId = isNumeric ? parseInt(rawId, 10) : -1;
    const emailTarget = isNumeric ? (req.query.email || '').toLowerCase().trim() : rawId.toLowerCase().trim();
    const orgId = req.user.organisationId;

    const checkRes = await db.query(
      `SELECT id, first_name, last_name, email
       FROM manager_invitations
       WHERE (id = $1 OR LOWER(email) = $2) AND organisation_id = $3 AND status = 'PENDING'`,
      [inviteId, emailTarget, orgId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'Pending invitation not found or already activated.' });
    }

    const invite = checkRes.rows[0];

    await db.query('DELETE FROM manager_invitations WHERE id = $1', [invite.id]);

    await logActivity(
      orgId,
      req.user.userId,
      'MANAGER_INVITATION_REVOKED',
      `Invitation for ${invite.first_name} ${invite.last_name} (${invite.email}) was cancelled and removed.`
    );

    return res.json({
      message: `Invitation for ${invite.first_name} ${invite.last_name} has been revoked and removed.`,
    });
  } catch (err) {
    console.error('Error revoking manager invitation:', err);
    return res.status(500).json({ error: 'Failed to revoke invitation.' });
  }
});

// ── 7C. POST /api/members/managers/invitations/:id/resend (ADMIN ONLY) ──
// Resend activation email with valid link
router.post('/managers/invitations/:id/resend', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const rawId = req.params.id;
    const bodyEmail = (req.body?.email || '').toLowerCase().trim();
    const isNumeric = /^\d+$/.test(rawId);
    const inviteId = isNumeric ? parseInt(rawId, 10) : -1;
    const emailTarget = bodyEmail || (isNumeric ? '' : rawId.toLowerCase().trim());
    const orgId = req.user.organisationId;

    const checkRes = await db.query(
      `SELECT mi.*, o.name as org_name, o.org_code, u.first_name as admin_fname, u.last_name as admin_lname
       FROM manager_invitations mi
       JOIN organisations o ON mi.organisation_id = o.id
       LEFT JOIN users u ON u.id = mi.invited_by
       WHERE (mi.id = $1 OR LOWER(mi.email) = $2 OR LOWER(mi.email) = $3) AND mi.organisation_id = $4`,
      [inviteId, emailTarget, bodyEmail, orgId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'Pending invitation record not found for this manager in your organisation.' });
    }

    const inv = checkRes.rows[0];

    if (inv.status === 'ACTIVATED') {
      return res.status(400).json({ error: `Manager ${inv.first_name} ${inv.last_name} has already activated their account.` });
    }

    const newExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const token = inv.token || cryptoUtils.generateInvitationToken();

    await db.query(
      `UPDATE manager_invitations SET token = $1, expires_at = $2, status = 'PENDING' WHERE id = $3`,
      [token, newExpiresAt, inv.id]
    );

    const activationUrl = `http://localhost:5173/register/manager?token=${token}`;
    const adminName = inv.admin_fname ? `${inv.admin_fname} ${inv.admin_lname || ''}`.trim() : 'Administrator';

    // Dispatch via both PotentMail and real email by default for Campaign Managers
    const sendRes = await emailUtils.sendEmailDetailed({
      to: inv.email,
      firstName: inv.first_name,
      template: 'MANAGER_INVITE',
      deliveryMode: 'BOTH',
      data: {
        orgName: inv.org_name,
        orgCode: inv.org_code,
        adminName,
        token,
        activationUrl,
        verifyUrl: activationUrl,
        expiryDate: newExpiresAt.toLocaleDateString(),
      },
    });

    let msg = `Activation invitation re-sent to ${inv.email} via PotentMail`;
    if (sendRes.realEmailStatus === 'SENT') {
      msg += ' and real email.';
    } else if (sendRes.realEmailStatus === 'NOT_CONFIGURED') {
      msg += '; real email skipped (configure Gmail SMTP credentials in server/.env).';
    } else {
      msg += `; real email failed (${sendRes.realEmailError || 'SMTP error'}).`;
    }

    return res.json({
      message: msg,
      token,
      activationUrl,
      deliveryMode: 'BOTH',
      potentmailStatus: sendRes.potentmailStatus,
      realEmailStatus: sendRes.realEmailStatus,
      realEmailError: sendRes.realEmailError,
    });
  } catch (err) {
    console.error('Error resending manager invitation:', err);
    return res.status(500).json({ error: 'Failed to resend invitation.' });
  }
});

// ── 7D. DELETE /api/members/managers/:id (ADMIN ONLY) ──
// Delete or permanently retire an activated Campaign Manager
router.delete('/managers/:id', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;

    if (managerId === req.user.userId) {
      return res.status(400).json({ error: 'You cannot delete your own administrative account.' });
    }

    const checkRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email
       FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       WHERE u.id = $1 AND u.organisation_id = $2 AND ur.role = 'CAMPAIGN_MANAGER'`,
      [managerId, orgId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'Campaign Manager not found.' });
    }

    const mgr = checkRes.rows[0];

    // Check if manager has created campaigns
    const campaignsRes = await db.query(
      `SELECT id, status FROM campaigns WHERE created_by = $1 AND organisation_id = $2`,
      [managerId, orgId]
    );

    if (campaignsRes.rows.length > 0) {
      // Manager has created consultations; deactivate instead of hard delete to preserve historical integrity
      await db.query(
        `UPDATE users SET account_status = 'INACTIVE', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [managerId]
      );

      await logActivity(
        orgId,
        req.user.userId,
        'MANAGER_DEACTIVATED',
        `Campaign Manager ${mgr.first_name} ${mgr.last_name} (${mgr.email}) was deactivated (historical campaigns preserved).`
      );

      return res.json({
        message: `Manager has ${campaignsRes.rows.length} recorded campaign(s). Account has been deactivated to preserve audit integrity.`,
        deactivated: true
      });
    }

    // No campaigns associated; safe to clean up
    await db.query(`DELETE FROM user_roles WHERE user_id = $1`, [managerId]);
    await db.query(`DELETE FROM users WHERE id = $1`, [managerId]);

    await logActivity(
      orgId,
      req.user.userId,
      'MANAGER_DELETED',
      `Campaign Manager ${mgr.first_name} ${mgr.last_name} (${mgr.email}) was removed from organisation.`
    );

    return res.json({
      message: `Campaign Manager ${mgr.first_name} ${mgr.last_name} deleted successfully.`,
      deleted: true
    });
  } catch (err) {
    console.error('Error deleting manager:', err);
    return res.status(500).json({ error: 'Failed to delete manager.' });
  }
});

// ── 7E. POST /api/members/managers/bulk-delete (ADMIN ONLY) ──
// Supports step 1 (action: 'deactivate_all'), step 2 (action: 'delete_all'), and selected removal
router.post('/managers/bulk-delete', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const { userIds = [], invitationIds = [], deleteAll = false, action = '' } = req.body || {};

    let targetInviteIds = Array.isArray(invitationIds) ? invitationIds.map(id => parseInt(id, 10)).filter(n => !isNaN(n)) : [];
    let targetUserIds = Array.isArray(userIds) ? userIds.map(id => parseInt(id, 10)).filter(n => !isNaN(n) && n !== req.user.userId) : [];

    if (deleteAll || action === 'deactivate_all' || action === 'delete_all') {
      const [allInvRes, allMgrRes] = await Promise.all([
        db.query(`SELECT id FROM manager_invitations WHERE organisation_id = $1`, [orgId]),
        db.query(
          `SELECT u.id FROM users u
           JOIN user_roles ur ON u.id = ur.user_id
           WHERE u.organisation_id = $1 AND ur.role = 'CAMPAIGN_MANAGER' AND u.id != $2`,
          [orgId, req.user.userId]
        ),
      ]);
      targetInviteIds = allInvRes.rows.map(r => r.id);
      targetUserIds = allMgrRes.rows.map(r => r.id);
    }

    if (action === 'deactivate_all') {
      if (targetUserIds.length > 0) {
        const placeholders = targetUserIds.map((_, i) => `$${i + 2}`).join(', ');
        await db.query(
          `UPDATE users SET account_status = 'INACTIVE', updated_at = CURRENT_TIMESTAMP
           WHERE organisation_id = $1 AND id IN (${placeholders})`,
          [orgId, ...targetUserIds]
        );
      }

      await logActivity(
        orgId,
        req.user.userId,
        'MANAGER_DEACTIVATED',
        `Deactivated all ${targetUserIds.length} Campaign Manager account(s).`
      );

      return res.json({
        message: 'All campaign managers have been deactivated successfully.',
        deactivatedCount: targetUserIds.length,
      });
    }

    if (targetInviteIds.length === 0 && targetUserIds.length === 0) {
      return res.status(400).json({ error: 'No Campaign Managers or pending invitations found.' });
    }

    let revokedCount = 0;
    let deletedCount = 0;
    let deactivatedCount = 0;

    if (targetInviteIds.length > 0) {
      const invPlaceholders = targetInviteIds.map((_, i) => `$${i + 2}`).join(', ');
      const invDel = await db.query(
        `DELETE FROM manager_invitations WHERE organisation_id = $1 AND id IN (${invPlaceholders})`,
        [orgId, ...targetInviteIds]
      );
      revokedCount = invDel.rowCount || 0;
    }

    if (targetUserIds.length > 0) {
      if (action === 'delete_all') {
        const placeholders = targetUserIds.map((_, i) => `$${i + 2}`).join(', ');
        const adminId = req.user.userId;

        // Reassign campaign ownership & invitations to Administrator so all campaigns & history stay intact
        await Promise.all([
          db.query(
            `UPDATE campaigns SET created_by = $1 WHERE organisation_id = $2 AND created_by IN (${targetUserIds.map((_, i) => `$${i + 3}`).join(', ')})`,
            [adminId, orgId, ...targetUserIds]
          ),
          db.query(
            `UPDATE campaigns SET deletion_requested_by = $1 WHERE organisation_id = $2 AND deletion_requested_by IN (${targetUserIds.map((_, i) => `$${i + 3}`).join(', ')})`,
            [adminId, orgId, ...targetUserIds]
          ),
          db.query(
            `UPDATE campaigns SET deleted_by = $1 WHERE organisation_id = $2 AND deleted_by IN (${targetUserIds.map((_, i) => `$${i + 3}`).join(', ')})`,
            [adminId, orgId, ...targetUserIds]
          ),
          db.query(
            `UPDATE campaign_analysis_snapshots SET created_by = $1 WHERE organisation_id = $2 AND created_by IN (${targetUserIds.map((_, i) => `$${i + 3}`).join(', ')})`,
            [adminId, orgId, ...targetUserIds]
          ).catch(() => {}),
          db.query(
            `UPDATE activity_logs SET user_id = NULL WHERE organisation_id = $1 AND user_id IN (${placeholders})`,
            [orgId, ...targetUserIds]
          ),
          db.query(
            `UPDATE manager_absence_notices SET preferred_delegate_id = NULL WHERE preferred_delegate_id IN (${targetUserIds.map((_, i) => `$${i + 1}`).join(', ')})`,
            targetUserIds
          ).catch(() => {}),
          db.query(
            `UPDATE manager_absence_notices SET resolved_by = NULL WHERE resolved_by IN (${targetUserIds.map((_, i) => `$${i + 1}`).join(', ')})`,
            targetUserIds
          ).catch(() => {}),
          db.query(
            `UPDATE campaign_edit_permissions SET granted_by = NULL WHERE granted_by IN (${targetUserIds.map((_, i) => `$${i + 1}`).join(', ')})`,
            targetUserIds
          ).catch(() => {}),
        ]);

        const idListPlaceholders = targetUserIds.map((_, i) => `$${i + 1}`).join(', ');
        await Promise.all([
          db.query(`DELETE FROM manager_absence_notices WHERE manager_id IN (${idListPlaceholders})`, targetUserIds).catch(() => {}),
          db.query(`DELETE FROM campaign_edit_permissions WHERE manager_id IN (${idListPlaceholders})`, targetUserIds).catch(() => {}),
          db.query(`DELETE FROM password_reset_tokens WHERE user_id IN (${idListPlaceholders})`, targetUserIds),
          db.query(`DELETE FROM user_roles WHERE user_id IN (${idListPlaceholders})`, targetUserIds),
        ]);

        const delRes = await db.query(
          `DELETE FROM users WHERE organisation_id = $1 AND id IN (${placeholders})`,
          [orgId, ...targetUserIds]
        );
        deletedCount = delRes.rowCount || targetUserIds.length;
      } else {
        // Check which target managers have created campaigns
        const placeholders = targetUserIds.map((_, i) => `$${i + 2}`).join(', ');
        const campRes = await db.query(
          `SELECT DISTINCT created_by FROM campaigns WHERE organisation_id = $1 AND created_by IN (${placeholders})`,
          [orgId, ...targetUserIds]
        );
        const hasCampaignSet = new Set(campRes.rows.map(r => r.created_by));
        const toDeactivate = targetUserIds.filter(id => hasCampaignSet.has(id));
        const toHardDelete = targetUserIds.filter(id => !hasCampaignSet.has(id));

        if (toHardDelete.length > 0) {
          const hdList = toHardDelete.map((_, i) => `$${i + 1}`).join(', ');
          const hdOrgList = toHardDelete.map((_, i) => `$${i + 2}`).join(', ');
          await db.query(`DELETE FROM user_roles WHERE user_id IN (${hdList})`, toHardDelete);
          const delRes = await db.query(
            `DELETE FROM users WHERE organisation_id = $1 AND id IN (${hdOrgList})`,
            [orgId, ...toHardDelete]
          );
          deletedCount = delRes.rowCount || 0;
        }

        if (toDeactivate.length > 0) {
          const deactOrgList = toDeactivate.map((_, i) => `$${i + 2}`).join(', ');
          const deactRes = await db.query(
            `UPDATE users SET account_status = 'INACTIVE', updated_at = CURRENT_TIMESTAMP
             WHERE organisation_id = $1 AND id IN (${deactOrgList})`,
            [orgId, ...toDeactivate]
          );
          deactivatedCount = deactRes.rowCount || 0;
        }
      }
    }

    await logActivity(
      orgId,
      req.user.userId,
      'MANAGER_DELETED',
      `Bulk removal: ${deletedCount} manager(s) deleted, ${revokedCount} invitation(s) revoked${deactivatedCount > 0 ? `, ${deactivatedCount} deactivated (had campaigns)` : ''}.`
    );

    const parts = [];
    if (deletedCount > 0) parts.push(`${deletedCount} manager(s) deleted`);
    if (revokedCount > 0) parts.push(`${revokedCount} invitation(s) revoked`);
    if (deactivatedCount > 0) parts.push(`${deactivatedCount} manager(s) deactivated to preserve existing campaigns`);

    return res.json({
      message: parts.length > 0 ? `Completed: ${parts.join(', ')}.` : 'No matching Campaign Managers removed.',
      deletedCount,
      revokedCount,
      deactivatedCount,
    });
  } catch (err) {
    console.error('Error in bulk manager delete:', err);
    return res.status(500).json({ error: 'Failed to delete selected Campaign Managers.' });
  }
});

// ── 8. POST /api/members/stakeholders (ADMIN ONLY) ──
// Add single stakeholder to Central Directory (defaults to NOT_REGISTERED until email verification)
router.post('/stakeholders', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const {
      fullName,
      firstName,
      lastName,
      email,
      alternateEmail = '',
      contact = '',
      department = 'General',
      designation = '',
      category = 'Employee',
      employeeId = '',
      notes = '',
    } = req.body;
    const orgId = req.user.organisationId;

    const { firstName: fName, lastName: lName } = parseNameFields({ fullName, firstName, lastName });
    const rawEmail = (email || '').toLowerCase().trim();
    const rawAltEmail = (alternateEmail || '').toLowerCase().trim();
    const cleanCategory = (category || 'Employee').trim();
    const isCustomer = cleanCategory.toLowerCase() === 'customer';

    if (!fName) {
      return res.status(400).json({ error: 'Stakeholder name is required.' });
    }
    if (!isCustomer && !rawEmail) {
      return res.status(400).json({ error: 'Name and official work email are required.' });
    }
    if (isCustomer && !rawEmail && !rawAltEmail) {
      return res.status(400).json({ error: 'Please provide at least one email address for the customer.' });
    }

    const cleanEmail = rawEmail || rawAltEmail;
    const cleanAltEmail = rawEmail ? rawAltEmail || null : null;
    const cleanContact = (contact || '').toString().trim();
    const cleanDept = (department || 'General').trim();
    const cleanDesig = (designation || 'Member').trim();
    const cleanEmpId = (employeeId || '').toString().trim();
    const upperEmpId = cleanEmpId.toUpperCase();

    if (!cleanContact) {
      return res.status(400).json({ error: 'Contact number is required.' });
    }
    const cleanPhoneDigits = cleanContact.replace(/[\s\-()+]/g, '');
    const digits10 = cleanPhoneDigits.length === 12 && cleanPhoneDigits.startsWith('91') ? cleanPhoneDigits.slice(2) : cleanPhoneDigits;
    if (!/^\d{10}$/.test(digits10)) {
      return res.status(400).json({ error: 'Contact number must be a valid 10-digit phone number.' });
    }

    if (!cleanEmpId) {
      return res.status(400).json({ error: 'Employee / Stakeholder ID is required.' });
    }

    // Fetch org details & department quota context
    const quotaCtx = await fetchOrgDeptQuotaContext(orgId);
    const orgName = quotaCtx.org?.name || 'your organisation';
    const orgDomain = quotaCtx.org?.domain || '';

    // Validate official work email domain (when provided, or required for non-customers)
    if (rawEmail) {
      const domainCheck = validateOrgEmailDomain(rawEmail, orgDomain, orgName, cleanCategory);
      if (!domainCheck.valid) {
        return res.status(400).json({ error: domainCheck.error });
      }
    }
    if (cleanAltEmail && !isCustomer) {
      const altDomainCheck = validateOrgEmailDomain(cleanAltEmail, orgDomain, orgName);
      if (!altDomainCheck.valid) {
        return res.status(400).json({ error: `Alternate email: ${altDomainCheck.error}` });
      }
    }

    const deptEval = evaluateManualDepartment({
      department: cleanDept,
      category: cleanCategory,
      org: quotaCtx.org,
      managers: quotaCtx.managers,
      pendingInvites: quotaCtx.pendingInvites,
      stakeholders: quotaCtx.stakeholders,
    });
    if (!deptEval.valid) {
      return res.status(400).json({ error: deptEval.error });
    }
    const finalDept = deptEval.canonicalDepartment || cleanDept;

    // Check if stakeholder already exists in this org (matching trimmed Email OR trimmed Stakeholder/Employee ID)
    const existing = await db.query(
      `SELECT id, first_name, last_name, TRIM(LOWER(email)) as email,
              UPPER(TRIM(COALESCE(employee_id, ''))) as employee_id
       FROM stakeholders
       WHERE organisation_id = $1
         AND (TRIM(LOWER(email)) = $2 OR ($3 <> '' AND UPPER(TRIM(COALESCE(employee_id, ''))) = $3))`,
      [orgId, cleanEmail, upperEmpId]
    );

    if (existing.rows.length > 0) {
      const emailDup = existing.rows.find(r => r.email === cleanEmail);
      if (emailDup) {
        const dupName = `${emailDup.first_name || ''} ${emailDup.last_name || ''}`.trim();
        return res.status(409).json({
          error: `A stakeholder${dupName ? ` (${dupName})` : ''} with official email "${cleanEmail}" already exists in your directory.`,
        });
      }
      const idDup = existing.rows[0];
      const dupName = `${idDup.first_name || ''} ${idDup.last_name || ''}`.trim();
      return res.status(409).json({
        error: `Stakeholder ID "${cleanEmpId}" already exists in your directory${dupName ? ` (${dupName})` : ''}.`,
      });
    }

    const insertRes = await db.query(
      `INSERT INTO stakeholders (
         organisation_id, first_name, last_name, email, alternate_email, contact,
         department, designation, category, employee_id, notes, is_active, status, email_delivery_mode
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false, 'NOT_REGISTERED', 'POTENTMAIL') RETURNING id`,
      [
        orgId,
        fName,
        lName,
        cleanEmail,
        cleanAltEmail,
        (contact || '').trim(),
        finalDept,
        cleanDesig,
        cleanCategory,
        cleanEmpId,
        (notes || '').trim(),
      ]
    );

    const newId = insertRes.rows[0].id;
    const assignedUserId = (employeeId || '').trim() || `SH-${1000 + newId}`;
    if (!employeeId || !employeeId.trim()) {
      await db.query('UPDATE stakeholders SET employee_id = $1 WHERE id = $2', [assignedUserId, newId]);
    }

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_ADDED',
      `Stakeholder ${fName} ${lName} (${cleanDept} · ${cleanCategory}) added as Not Registered (awaiting manual invite).`
    );

    return res.status(201).json({
      message: `Stakeholder added as 'Not Registered'. Use "Send Invite" in the Stakeholder Directory when ready.`,
      stakeholder: {
        id: newId,
        firstName: fName,
        lastName: lName,
        full_name: `${fName} ${lName}`.trim(),
        email: cleanEmail,
        alternate_email: cleanAltEmail,
        contact: (contact || '').trim(),
        department: cleanDept,
        designation: cleanDesig,
        category: cleanCategory,
        employee_id: assignedUserId,
        notes: (notes || '').trim(),
        is_active: false,
        status: 'not_registered',
        email_delivery_mode: 'POTENTMAIL',
        invite_sent_at: null,
        invite_potentmail_status: 'PENDING',
        invite_real_email_status: 'NOT_APPLICABLE',
      },
    });
  } catch (err) {
    console.error('Error adding stakeholder:', err);
    return res.status(500).json({ error: 'Failed to add stakeholder.' });
  }
});

// ── 9. POST /api/members/stakeholders/bulk (ADMIN ONLY) ──
// Bulk CSV Import into Central Stakeholder Directory (uploads as Not Registered; invites sent manually from directory)
router.post('/stakeholders/bulk', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const { stakeholders = [], mode = 'ignore_duplicates' } = req.body;
    const orgId = req.user.organisationId;
    const overwriteExisting = mode === 'overwrite';

    if (!Array.isArray(stakeholders) || stakeholders.length === 0) {
      return res.status(400).json({ error: 'No stakeholder records provided for bulk import.' });
    }

    // Pre-fetch org quota context and existing stakeholders in parallel
    const quotaCtx = await fetchOrgDeptQuotaContext(orgId);
    const orgName = quotaCtx.org?.name || 'your organisation';
    const orgDomain = quotaCtx.org?.domain || '';
    const existingRes = { rows: quotaCtx.stakeholders };

    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const errors = [];

    const existingByEmail = new Map();
    const existingByEmpId = new Map();
    for (const r of existingRes.rows) {
      if (r.email) existingByEmail.set(r.email, r.id);
      const empUpper = (r.employee_id || '').toString().trim().toUpperCase();
      if (empUpper) existingByEmpId.set(empUpper, r.id);
    }

    const batchSeenEmails = new Set();
    const batchSeenEmpIds = new Set();
    const validToInsert = [];
    const toOverwrite = [];

    for (let i = 0; i < stakeholders.length; i++) {
      const row = stakeholders[i];
      const { firstName: fName, lastName: lName } = parseNameFields({
        fullName: row.fullName || row.name,
        firstName: row.firstName,
        lastName: row.lastName,
      });

      const rawEmail = (row.email || row.officialEmail || '').toLowerCase().trim();
      if (!fName || !rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        skippedCount++;
        errors.push(`Row ${i + 1}: Missing name or invalid email (${rawEmail || 'empty'}).`);
        continue;
      }

      const domainCheck = validateOrgEmailDomain(rawEmail, orgDomain, orgName);
      if (!domainCheck.valid) {
        skippedCount++;
        errors.push(`Row ${i + 1} (${rawEmail}): ${domainCheck.error}`);
        continue;
      }

      const rawEmpId = (row.employeeId || row.empId || row.stakeholderId || '').toString().trim();
      const upperEmpId = rawEmpId.toUpperCase();

      if (batchSeenEmails.has(rawEmail)) {
        skippedCount++;
        errors.push(`Row ${i + 1} (${rawEmail}): Repeated email inside uploaded file.`);
        continue;
      }
      if (upperEmpId && batchSeenEmpIds.has(upperEmpId)) {
        skippedCount++;
        errors.push(`Row ${i + 1} (${rawEmpId}): Repeated Stakeholder ID inside uploaded file.`);
        continue;
      }

      batchSeenEmails.add(rawEmail);
      if (upperEmpId) batchSeenEmpIds.add(upperEmpId);

      const matchedEmailId = existingByEmail.get(rawEmail);
      const matchedEmpRowId = upperEmpId ? existingByEmpId.get(upperEmpId) : undefined;

      if (matchedEmailId || matchedEmpRowId) {
        if (!overwriteExisting) {
          skippedCount++;
          const conflictLabel = matchedEmailId ? rawEmail : rawEmpId;
          errors.push(`Row ${i + 1} (${conflictLabel}): Duplicate already exists in the system.`);
          continue;
        }
        if (matchedEmailId && matchedEmpRowId && matchedEmailId !== matchedEmpRowId) {
          skippedCount++;
          errors.push(`Row ${i + 1} (${rawEmail} / ${rawEmpId}): Email and Stakeholder ID match two different existing records.`);
          continue;
        }
        const rawRowDept = (row.department || 'General').trim();
        const canonicalRowDept = resolveCanonicalDepartment(rawRowDept, quotaCtx.org).canonical || rawRowDept;
        toOverwrite.push({
          id: matchedEmailId || matchedEmpRowId,
          fName,
          lName,
          rawEmail,
          alternateEmail: row.alternateEmail ? row.alternateEmail.toLowerCase().trim() : null,
          contact: (row.contact || row.phone || '').toString().trim(),
          department: canonicalRowDept,
          designation: (row.designation || 'Member').trim(),
          category: (row.category || 'Employee').trim(),
          employeeId: rawEmpId,
          notes: (row.notes || '').toString().trim(),
        });
        continue;
      }

      const rawInsertDept = (row.department || 'General').trim();
      const canonicalInsertDept = resolveCanonicalDepartment(rawInsertDept, quotaCtx.org).canonical || rawInsertDept;
      validToInsert.push({
        fName,
        lName,
        rawEmail,
        alternateEmail: row.alternateEmail ? row.alternateEmail.toLowerCase().trim() : null,
        contact: (row.contact || row.phone || '').toString().trim(),
        department: canonicalInsertDept,
        designation: (row.designation || 'Member').trim(),
        category: (row.category || 'Employee').trim(),
        employeeId: rawEmpId,
        notes: (row.notes || '').toString().trim(),
      });
    }

    const overwriteStakeholderIds = new Set(toOverwrite.map(item => Number(item.id)));
    const bulkDeptEval = evaluateBulkDepartments({
      rows: [...validToInsert, ...toOverwrite],
      org: quotaCtx.org,
      managers: quotaCtx.managers,
      pendingInvites: quotaCtx.pendingInvites,
      stakeholders: quotaCtx.stakeholders,
      overwriteStakeholderIds,
    });
    if (!bulkDeptEval.valid) {
      return res.status(400).json({ error: bulkDeptEval.error });
    }

    // Batch insert stakeholders in chunks (200 rows per query); invites are sent manually from directory
    const CHUNK_SIZE = 200;
    const insertedMissingIds = [];

    for (let c = 0; c < validToInsert.length; c += CHUNK_SIZE) {
      const chunk = validToInsert.slice(c, c + CHUNK_SIZE);
      const valueClauses = [];
      const params = [];
      let pIdx = 1;

      for (const item of chunk) {
        valueClauses.push(
          `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, false, 'NOT_REGISTERED', 'POTENTMAIL')`
        );
        params.push(
          orgId,
          item.fName,
          item.lName,
          item.rawEmail,
          item.alternateEmail,
          item.contact,
          item.department,
          item.designation,
          item.category,
          item.employeeId,
          item.notes
        );
      }

      const insRes = await db.query(
        `INSERT INTO stakeholders (
           organisation_id, first_name, last_name, email, alternate_email, contact,
           department, designation, category, employee_id, notes, is_active, status, email_delivery_mode
         )
         VALUES ${valueClauses.join(', ')}
         RETURNING id, employee_id`,
        params
      );

      for (const inserted of insRes.rows) {
        const hasEmpId = Boolean(inserted.employee_id && inserted.employee_id.trim());
        if (!hasEmpId) {
          insertedMissingIds.push({ id: inserted.id, employeeId: `SH-${1000 + inserted.id}` });
        }
        importedCount++;
      }

      // Batch update missing employee_ids
      const postInsertQueries = [];
      if (insertedMissingIds.length > 0) {
        const caseParts = [];
        const idList = [];
        const updParams = [];
        let uIdx = 1;
        for (const m of insertedMissingIds.splice(0)) {
          caseParts.push(`WHEN $${uIdx++}::int THEN $${uIdx++}`);
          updParams.push(m.id, m.employeeId);
          idList.push(m.id);
        }
        postInsertQueries.push(
          db.query(
            `UPDATE stakeholders SET employee_id = CASE id ${caseParts.join(' ')} END WHERE id IN (${idList.join(',')})`,
            updParams
          )
        );
      }

      if (c + CHUNK_SIZE >= validToInsert.length && importedCount > 0) {
        postInsertQueries.push(
          logActivity(
            orgId,
            req.user.userId,
            'STAKEHOLDER_ADDED',
            `Bulk CSV import completed: ${importedCount} stakeholder(s) uploaded as Not Registered (awaiting manual invite).`
          )
        );
      }

      if (postInsertQueries.length > 0) {
        await Promise.all(postInsertQueries);
      }
    }

    // Overwrite matched existing stakeholders when explicitly requested (in parallel chunks)
    if (toOverwrite.length > 0) {
      const UPDATE_CHUNK = 25;
      for (let u = 0; u < toOverwrite.length; u += UPDATE_CHUNK) {
        const chunk = toOverwrite.slice(u, u + UPDATE_CHUNK);
        await Promise.all(
          chunk.map(item =>
            db.query(
              `UPDATE stakeholders
               SET first_name = $1, last_name = $2, email = $3, alternate_email = $4,
                   contact = $5, department = $6, designation = $7, category = $8,
                   employee_id = CASE WHEN $9 <> '' THEN $9 ELSE employee_id END,
                   notes = $10, updated_at = CURRENT_TIMESTAMP
               WHERE id = $11 AND organisation_id = $12`,
              [
                item.fName,
                item.lName,
                item.rawEmail,
                item.alternateEmail,
                item.contact,
                item.department,
                item.designation,
                item.category,
                item.employeeId,
                item.notes,
                item.id,
                orgId,
              ]
            )
          )
        );
        updatedCount += chunk.length;
      }
      await logActivity(
        orgId,
        req.user.userId,
        'STAKEHOLDER_UPDATED',
        `Bulk import overwrite: ${updatedCount} existing stakeholder record(s) updated.`
      );
    }

    const msgParts = [];
    if (importedCount > 0) msgParts.push(`${importedCount} new stakeholder${importedCount === 1 ? '' : 's'} imported`);
    if (updatedCount > 0) msgParts.push(`${updatedCount} existing stakeholder${updatedCount === 1 ? '' : 's'} overwritten`);
    if (skippedCount > 0) msgParts.push(`${skippedCount} skipped`);

    return res.status(201).json({
      message: msgParts.length > 0
        ? `Bulk import completed: ${msgParts.join(', ')}.`
        : 'No stakeholder records were imported or updated.',
      importedCount,
      updatedCount,
      skippedCount,
      summary: {
        addedCount: importedCount,
        updatedCount,
        skippedCount,
        totalProcessed: stakeholders.length,
      },
      errors,
    });
  } catch (err) {
    console.error('Error in bulk stakeholder import:', err);
    return res.status(500).json({ error: 'Bulk stakeholder import failed.' });
  }
});

// ── 10. PUT /api/members/stakeholders/:id (ADMIN ONLY) ──
// Edit Stakeholder details while preserving participation records
router.put('/stakeholders/:id', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const stakeholderId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const {
      fullName,
      firstName,
      lastName,
      email,
      alternateEmail = '',
      contact = '',
      department = 'General',
      designation = '',
      category = 'Employee',
      employeeId = '',
      notes = '',
      isActive,
      status: rawStatus,
    } = req.body;

    const { firstName: fName, lastName: lName } = parseNameFields({ fullName, firstName, lastName });
    const rawEmail = (email || '').toLowerCase().trim();
    const rawAltEmail = (alternateEmail || '').toLowerCase().trim();
    const cleanCategory = (category || 'Employee').trim();
    const isCustomer = cleanCategory.toLowerCase() === 'customer';

    if (!fName) {
      return res.status(400).json({ error: 'Stakeholder name is required.' });
    }
    if (!isCustomer && !rawEmail) {
      return res.status(400).json({ error: 'Stakeholder name and official email are required.' });
    }
    if (isCustomer && !rawEmail && !rawAltEmail) {
      return res.status(400).json({ error: 'Please provide at least one email address for the customer.' });
    }

    const cleanEmail = rawEmail || rawAltEmail;
    const cleanAltEmail = rawEmail ? rawAltEmail || null : null;
    const cleanContact = (contact || '').toString().trim();
    const cleanEmpId = (employeeId || '').toString().trim();
    const upperEmpId = cleanEmpId.toUpperCase();

    if (!cleanContact) {
      return res.status(400).json({ error: 'Contact number is required.' });
    }
    const cleanPhoneDigits = cleanContact.replace(/[\s\-()+]/g, '');
    const digits10 = cleanPhoneDigits.length === 12 && cleanPhoneDigits.startsWith('91') ? cleanPhoneDigits.slice(2) : cleanPhoneDigits;
    if (!/^\d{10}$/.test(digits10)) {
      return res.status(400).json({ error: 'Contact number must be a valid 10-digit phone number.' });
    }

    if (!cleanEmpId) {
      return res.status(400).json({ error: 'Employee / Stakeholder ID is required.' });
    }

    const cleanDept = (department || 'General').trim();
    const quotaCtx = await fetchOrgDeptQuotaContext(orgId);
    const orgName = quotaCtx.org?.name || 'your organisation';
    const orgDomain = quotaCtx.org?.domain || '';

    if (rawEmail) {
      const domainCheck = validateOrgEmailDomain(rawEmail, orgDomain, orgName, cleanCategory);
      if (!domainCheck.valid) {
        return res.status(400).json({ error: domainCheck.error });
      }
    }
    if (cleanAltEmail && !isCustomer) {
      const altDomainCheck = validateOrgEmailDomain(cleanAltEmail, orgDomain, orgName);
      if (!altDomainCheck.valid) {
        return res.status(400).json({ error: `Alternate email: ${altDomainCheck.error}` });
      }
    }

    const deptEval = evaluateManualDepartment({
      department: cleanDept,
      category: cleanCategory,
      org: quotaCtx.org,
      managers: quotaCtx.managers,
      pendingInvites: quotaCtx.pendingInvites,
      stakeholders: quotaCtx.stakeholders,
      excludeStakeholderId: stakeholderId,
    });
    if (!deptEval.valid) {
      return res.status(400).json({ error: deptEval.error });
    }
    const finalDept = deptEval.canonicalDepartment || cleanDept;

    const checkRes = await db.query(
      'SELECT id, is_active, status FROM stakeholders WHERE id = $1 AND organisation_id = $2',
      [stakeholderId, orgId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'Stakeholder not found in directory.' });
    }

    // Check duplicate email or Stakeholder/Employee ID against other stakeholders in org
    const dupRes = await db.query(
      `SELECT id, first_name, last_name, TRIM(LOWER(email)) as email
       FROM stakeholders
       WHERE organisation_id = $1 AND id != $2
         AND (TRIM(LOWER(email)) = $3 OR ($4 <> '' AND UPPER(TRIM(COALESCE(employee_id, ''))) = $4))`,
      [orgId, stakeholderId, cleanEmail, upperEmpId]
    );

    if (dupRes.rows.length > 0) {
      const emailDup = dupRes.rows.find(r => r.email === cleanEmail);
      if (emailDup) {
        const dupName = `${emailDup.first_name || ''} ${emailDup.last_name || ''}`.trim();
        return res.status(409).json({
          error: `Another stakeholder${dupName ? ` (${dupName})` : ''} already uses official email "${cleanEmail}".`,
        });
      }
      const idDup = dupRes.rows[0];
      const dupName = `${idDup.first_name || ''} ${idDup.last_name || ''}`.trim();
      return res.status(409).json({
        error: `Another stakeholder${dupName ? ` (${dupName})` : ''} already uses Stakeholder ID "${cleanEmpId}".`,
      });
    }

    let nextStatus = checkRes.rows[0].status || (checkRes.rows[0].is_active ? 'ACTIVE' : 'INACTIVE');
    let nextActive = checkRes.rows[0].is_active;

    if (rawStatus) {
      const upper = rawStatus.toUpperCase().replace(/\s+/g, '_');
      if (upper === 'ACTIVE') {
        nextStatus = 'ACTIVE';
        nextActive = true;
      } else if (upper === 'INACTIVE') {
        nextStatus = 'INACTIVE';
        nextActive = false;
      } else if (upper === 'NOT_REGISTERED') {
        nextStatus = 'NOT_REGISTERED';
        nextActive = false;
      }
    } else if (typeof isActive === 'boolean') {
      nextActive = isActive;
      nextStatus = isActive ? 'ACTIVE' : 'INACTIVE';
    }

    await db.query(
      `UPDATE stakeholders
       SET first_name = $1, last_name = $2, email = $3, alternate_email = $4,
           contact = $5, department = $6, designation = $7, category = $8,
           employee_id = $9, notes = $10, is_active = $11, status = $12, updated_at = CURRENT_TIMESTAMP
       WHERE id = $13`,
      [
        fName,
        lName,
        cleanEmail,
        cleanAltEmail,
        (contact || '').trim(),
        finalDept,
        (designation || 'Member').trim(),
        (category || 'Employee').trim(),
        (employeeId || '').trim(),
        (notes || '').trim(),
        nextActive,
        nextStatus,
        stakeholderId,
      ]
    );

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_UPDATED',
      `Stakeholder ${fName} ${lName} (${finalDept}) details updated.`
    );

    return res.json({ message: 'Stakeholder details updated successfully.' });
  } catch (err) {
    console.error('Error updating stakeholder:', err);
    return res.status(500).json({ error: 'Failed to update stakeholder details.' });
  }
});

// ── 11. PATCH /api/members/stakeholders/:id/status (ADMIN ONLY) ──
// Activate or Deactivate Stakeholder (Admin can only activate if inactive; not registered is blocked)
router.patch('/stakeholders/:id/status', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const stakeholderId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const { isActive, status: rawStatus } = req.body;

    const existing = await db.query(
      'SELECT id, first_name, last_name, is_active, status FROM stakeholders WHERE id = $1 AND organisation_id = $2',
      [stakeholderId, orgId]
    );

    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Stakeholder not found.' });
    }

    const sh = existing.rows[0];

    let nextActive = typeof isActive === 'boolean' ? isActive : !sh.is_active;
    let nextStatus = nextActive ? 'ACTIVE' : 'INACTIVE';

    if (rawStatus) {
      const upper = rawStatus.toUpperCase().replace(/\s+/g, '_');
      if (upper === 'NOT_REGISTERED') {
        nextStatus = 'NOT_REGISTERED';
        nextActive = false;
      } else if (upper === 'ACTIVE') {
        nextStatus = 'ACTIVE';
        nextActive = true;
      } else {
        nextStatus = 'INACTIVE';
        nextActive = false;
      }
    }

    // Admin rule: Can only activate when stakeholder is INACTIVE.
    // For NOT_REGISTERED, activation is forbidden until the stakeholder verifies via email link + org code.
    if (sh.status === 'NOT_REGISTERED' && (nextActive === true || nextStatus === 'ACTIVE')) {
      return res.status(400).json({
        error: 'Cannot activate a stakeholder with "Not Registered" status. The stakeholder must first verify their enrollment using the link sent to their email.'
      });
    }

    await db.query(
      'UPDATE stakeholders SET is_active = $1, status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3 AND organisation_id = $4',
      [nextActive, nextStatus, stakeholderId, orgId]
    );

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_UPDATED',
      `Stakeholder ${sh.first_name} ${sh.last_name} status changed to ${nextStatus} in directory.`
    );

    return res.json({
      message: `Stakeholder status updated to ${nextStatus.replace('_', ' ')} successfully.`,
      isActive: nextActive,
      status: nextStatus.toLowerCase(),
    });
  } catch (err) {
    console.error('Error toggling stakeholder status:', err);
    return res.status(500).json({ error: 'Failed to update stakeholder status.' });
  }
});

// ── 11a. PATCH /api/members/stakeholders/bulk-delivery-mode (ADMIN ONLY) ──
// Updates global email delivery preference ('POTENTMAIL' | 'BOTH') for all or specified stakeholders
router.patch('/stakeholders/bulk-delivery-mode', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const rawMode = String(req.body?.deliveryMode || '').toUpperCase().trim();

    if (rawMode !== 'POTENTMAIL' && rawMode !== 'BOTH') {
      return res.status(400).json({
        error: 'Invalid delivery mode. Only POTENTMAIL or BOTH is allowed.',
      });
    }

    const rawIds = Array.isArray(req.body?.stakeholderIds) ? req.body.stakeholderIds : null;
    const cleanIds = rawIds
      ? Array.from(new Set(rawIds.map(id => parseInt(id, 10)).filter(id => Number.isInteger(id) && id > 0)))
      : null;

    if (rawIds && cleanIds.length === 0) {
      return res.status(400).json({ error: 'No valid stakeholder IDs provided.' });
    }

    let updateRes;
    if (cleanIds) {
      const idPlaceholders = cleanIds.map((_, idx) => `$${idx + 3}`).join(', ');
      updateRes = await db.query(
        `UPDATE stakeholders
         SET email_delivery_mode = $1, updated_at = CURRENT_TIMESTAMP
         WHERE organisation_id = $2 AND id IN (${idPlaceholders})
         RETURNING id`,
        [rawMode, orgId, ...cleanIds]
      );
    } else {
      updateRes = await db.query(
        `UPDATE stakeholders
         SET email_delivery_mode = $1, updated_at = CURRENT_TIMESTAMP
         WHERE organisation_id = $2
         RETURNING id`,
        [rawMode, orgId]
      );
    }

    const updatedCount = updateRes.rowCount ?? updateRes.rows.length;
    const modeLabel = rawMode === 'BOTH' ? 'Both (PotentMail + Real Email)' : 'PotentMail only';

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_UPDATED',
      `Updated email delivery preference to ${modeLabel} for ${updatedCount} stakeholder(s).`
    );

    return res.json({
      message: `Email delivery preference set to ${modeLabel} for ${updatedCount} stakeholder(s).`,
      emailDeliveryMode: rawMode,
      updatedCount,
    });
  } catch (err) {
    console.error('Error bulk updating stakeholder delivery mode:', err);
    return res.status(500).json({ error: 'Failed to update email delivery preference for stakeholders.' });
  }
});

// ── 11b. PATCH /api/members/stakeholders/:id/delivery-mode (ADMIN ONLY) ──
// Updates global email delivery preference ('POTENTMAIL' | 'BOTH') for a single stakeholder
router.patch('/stakeholders/:id/delivery-mode', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const stakeholderId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;
    const rawMode = String(req.body?.deliveryMode || '').toUpperCase().trim();

    if (rawMode !== 'POTENTMAIL' && rawMode !== 'BOTH') {
      return res.status(400).json({
        error: 'Invalid delivery mode. Only POTENTMAIL or BOTH is allowed.',
      });
    }

    const existing = await db.query(
      'SELECT id, first_name, last_name FROM stakeholders WHERE id = $1 AND organisation_id = $2',
      [stakeholderId, orgId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Stakeholder not found.' });
    }

    const sh = existing.rows[0];
    await db.query(
      'UPDATE stakeholders SET email_delivery_mode = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND organisation_id = $3',
      [rawMode, stakeholderId, orgId]
    );

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_UPDATED',
      `Updated email delivery preference to ${rawMode === 'BOTH' ? 'Both (PotentMail + Real Email)' : 'PotentMail only'} for ${sh.first_name} ${sh.last_name}.`
    );

    return res.json({
      message: `Email delivery preference set to ${rawMode === 'BOTH' ? 'Both (PotentMail + Real Email)' : 'PotentMail only'} for ${sh.first_name} ${sh.last_name}.`,
      id: stakeholderId,
      emailDeliveryMode: rawMode,
    });
  } catch (err) {
    console.error('Error updating stakeholder delivery mode:', err);
    return res.status(500).json({ error: 'Failed to update email delivery preference.' });
  }
});

// Shared helper to dispatch STAKEHOLDER_ADDED invite honoring each stakeholder's email_delivery_mode
async function dispatchDirectoryInviteBatch(orgId, adminUserId, stakeholderRows = []) {
  const [orgRes, adminUserRes] = await Promise.all([
    db.query('SELECT name, org_code FROM organisations WHERE id = $1', [orgId]),
    db.query('SELECT first_name, last_name FROM users WHERE id = $1', [adminUserId]),
  ]);
  const orgName = orgRes.rows[0]?.name || 'your organisation';
  const orgCode = orgRes.rows[0]?.org_code || '';
  const adminName = adminUserRes.rows[0]
    ? `${adminUserRes.rows[0].first_name} ${adminUserRes.rows[0].last_name || ''}`.trim()
    : 'your administrator';

  let potentmailSentCount = 0;
  let realEmailTargetCount = 0;
  let realEmailSentCount = 0;
  let realEmailFailedCount = 0;
  let realEmailNotConfiguredCount = 0;
  const results = [];

  const CHUNK_SIZE = 5;
  for (let i = 0; i < stakeholderRows.length; i += CHUNK_SIZE) {
    const chunk = stakeholderRows.slice(i, i + CHUNK_SIZE);
    await Promise.all(
      chunk.map(async sh => {
        const assignedUserId = (sh.employee_id || '').trim() || `SH-${1000 + sh.id}`;
        if (!sh.employee_id || !sh.employee_id.trim()) {
          await db.query('UPDATE stakeholders SET employee_id = $1 WHERE id = $2', [assignedUserId, sh.id]);
        }

        const deliveryMode =
          String(sh.email_delivery_mode || 'POTENTMAIL').toUpperCase().trim() === 'BOTH'
            ? 'BOTH'
            : 'POTENTMAIL';
        if (deliveryMode === 'BOTH') realEmailTargetCount += 1;

        const sendRes = await emailUtils.sendEmailDetailed({
          to: sh.email,
          firstName: sh.first_name,
          template: 'STAKEHOLDER_ADDED',
          deliveryMode,
          data: {
            orgName,
            orgCode,
            adminName,
            userId: assignedUserId,
            verifyUrl: `http://localhost:5173/verify-stakeholder?userId=${encodeURIComponent(assignedUserId)}`,
          },
        });

        if (sendRes.potentmailStatus === 'SENT') potentmailSentCount += 1;
        if (sendRes.realEmailStatus === 'SENT') realEmailSentCount += 1;
        else if (sendRes.realEmailStatus === 'FAILED') realEmailFailedCount += 1;
        else if (sendRes.realEmailStatus === 'NOT_CONFIGURED') realEmailNotConfiguredCount += 1;

        await db.query(
          `UPDATE stakeholders
           SET invite_sent_at = CURRENT_TIMESTAMP,
               invite_potentmail_status = $1,
               invite_real_email_status = $2,
               invite_real_email_error = $3,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $4 AND organisation_id = $5`,
          [
            sendRes.potentmailStatus,
            sendRes.realEmailStatus,
            sendRes.realEmailError,
            sh.id,
            orgId,
          ]
        );

        results.push({
          id: sh.id,
          deliveryMode,
          potentmailStatus: sendRes.potentmailStatus,
          realEmailStatus: sendRes.realEmailStatus,
          realEmailError: sendRes.realEmailError,
        });
      })
    );
  }

  return {
    total: stakeholderRows.length,
    potentmailSentCount,
    realEmailTargetCount,
    realEmailSentCount,
    realEmailFailedCount,
    realEmailNotConfiguredCount,
    results,
  };
}

// ── 11c. POST /api/members/stakeholders/:id/send-invite (ADMIN ONLY) ──
// Manually dispatches verification invitation to an unregistered stakeholder using their chosen delivery preference
router.post('/stakeholders/:id/send-invite', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const stakeholderId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;

    const existing = await db.query(
      `SELECT id, first_name, last_name, email, employee_id, is_active, status,
              COALESCE(email_delivery_mode, 'POTENTMAIL') as email_delivery_mode
       FROM stakeholders
       WHERE id = $1 AND organisation_id = $2`,
      [stakeholderId, orgId]
    );

    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Stakeholder not found.' });
    }

    const sh = existing.rows[0];
    if (sh.is_active || (sh.status || '').toUpperCase() !== 'NOT_REGISTERED') {
      return res.status(400).json({
        error: 'Verification invitations can only be sent to unregistered stakeholders.',
      });
    }

    const summary = await dispatchDirectoryInviteBatch(orgId, req.user.userId, [sh]);
    const item = summary.results[0];

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_INVITE_SENT',
      `Verification invite sent to ${sh.first_name} ${sh.last_name} (${item.deliveryMode === 'BOTH' ? 'PotentMail + Real Email' : 'PotentMail only'}).`
    );

    let msg = `Invite sent to ${sh.first_name} ${sh.last_name} via PotentMail`;
    if (item.deliveryMode === 'BOTH') {
      if (item.realEmailStatus === 'SENT') {
        msg += ` and real email (${sh.email}).`;
      } else if (item.realEmailStatus === 'NOT_CONFIGURED') {
        msg += `; real email skipped (configure Gmail SMTP credentials in server/.env).`;
      } else {
        msg += `; real email failed (${item.realEmailError || 'SMTP error'}).`;
      }
    } else {
      msg += '.';
    }

    return res.json({
      message: msg,
      id: stakeholderId,
      deliveryMode: item.deliveryMode,
      potentmailStatus: item.potentmailStatus,
      realEmailStatus: item.realEmailStatus,
      realEmailError: item.realEmailError,
    });
  } catch (err) {
    console.error('Error sending stakeholder invite:', err);
    return res.status(500).json({ error: 'Failed to send verification invite.' });
  }
});

// ── 11d. POST /api/members/stakeholders/bulk-send-invite (ADMIN ONLY) ──
// Sends verification invitations to multiple unregistered stakeholders honoring each individual's delivery mode
router.post('/stakeholders/bulk-send-invite', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const rawIds = Array.isArray(req.body?.stakeholderIds) ? req.body.stakeholderIds : [];
    const cleanIds = Array.from(new Set(rawIds.map(id => parseInt(id, 10)).filter(Boolean)));

    if (cleanIds.length === 0) {
      return res.status(400).json({ error: 'Select at least one unregistered stakeholder to send invites.' });
    }

    const idPlaceholders = cleanIds.map((_, i) => `$${i + 2}`).join(', ');
    const targetsRes = await db.query(
      `SELECT id, first_name, last_name, email, employee_id, is_active, status,
              COALESCE(email_delivery_mode, 'POTENTMAIL') as email_delivery_mode
       FROM stakeholders
       WHERE organisation_id = $1 AND id IN (${idPlaceholders}) AND is_active = false AND status = 'NOT_REGISTERED'`,
      [orgId, ...cleanIds]
    );

    if (targetsRes.rows.length === 0) {
      return res.status(400).json({ error: 'None of the selected stakeholders are awaiting registration.' });
    }

    const summary = await dispatchDirectoryInviteBatch(orgId, req.user.userId, targetsRes.rows);

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_INVITE_SENT',
      `Dispatched ${summary.potentmailSentCount}/${summary.total} directory verification invite(s)${
        summary.realEmailTargetCount > 0
          ? ` (Real Email: ${summary.realEmailSentCount}/${summary.realEmailTargetCount})`
          : ''
      }.`
    );

    let msg = `PotentMail invites sent to ${summary.potentmailSentCount} of ${summary.total} unregistered stakeholder(s).`;
    if (summary.realEmailTargetCount > 0) {
      msg += ` Real email sent to ${summary.realEmailSentCount}/${summary.realEmailTargetCount}`;
      if (summary.realEmailFailedCount > 0 || summary.realEmailNotConfiguredCount > 0) {
        msg += ` (${summary.realEmailFailedCount + summary.realEmailNotConfiguredCount} failed/not configured).`;
      } else {
        msg += '.';
      }
    }

    return res.json({
      message: msg,
      ...summary,
    });
  } catch (err) {
    console.error('Error sending bulk stakeholder invites:', err);
    return res.status(500).json({ error: 'Failed to send bulk stakeholder invites.' });
  }
});

/**
 * Preserves consultation roster & submitted response snapshots when permanently deleting deactivated stakeholders.
 */
async function snapshotAndDeleteStakeholders(orgId, rows) {
  for (const sh of rows) {
    const firstName = sh.first_name || 'Deleted';
    const lastName = sh.last_name || 'Stakeholder';
    const email = sh.email || '';
    const dept = sh.department || 'General';
    const desig = sh.designation || 'Member';
    const cat = sh.category || 'Stakeholder';
    const empId = sh.employee_id || null;

    await db.query(
      `UPDATE campaign_participants
       SET snapshot_first_name = COALESCE(snapshot_first_name, $1),
           snapshot_last_name = COALESCE(snapshot_last_name, $2),
           snapshot_email = COALESCE(snapshot_email, $3),
           snapshot_department = COALESCE(snapshot_department, $4),
           snapshot_designation = COALESCE(snapshot_designation, $5),
           snapshot_category = COALESCE(snapshot_category, $6),
           snapshot_employee_id = COALESCE(snapshot_employee_id, $7),
           stakeholder_id = NULL
       WHERE stakeholder_id = $8`,
      [firstName, lastName, email, dept, desig, cat, empId, sh.id]
    ).catch(() => {});

    await db.query(
      `UPDATE feedback_submissions
       SET snapshot_first_name = COALESCE(snapshot_first_name, $1),
           snapshot_last_name = COALESCE(snapshot_last_name, $2),
           snapshot_email = COALESCE(snapshot_email, $3),
           snapshot_department = COALESCE(snapshot_department, $4),
           snapshot_designation = COALESCE(snapshot_designation, $5),
           snapshot_category = COALESCE(snapshot_category, $6),
           stakeholder_id = NULL
       WHERE stakeholder_id = $7`,
      [firstName, lastName, email, dept, desig, cat, sh.id]
    ).catch(() => {});

    await db.query(
      `UPDATE comments
       SET snapshot_first_name = COALESCE(snapshot_first_name, $1),
           snapshot_last_name = COALESCE(snapshot_last_name, $2),
           snapshot_email = COALESCE(snapshot_email, $3),
           snapshot_department = COALESCE(snapshot_department, $4),
           snapshot_designation = COALESCE(snapshot_designation, $5),
           snapshot_category = COALESCE(snapshot_category, $6),
           stakeholder_id = NULL
       WHERE stakeholder_id = $7`,
      [firstName, lastName, email, dept, desig, cat, sh.id]
    ).catch(() => {});

    await db.query('DELETE FROM stakeholders WHERE id = $1 AND organisation_id = $2', [sh.id, orgId]);
  }
}

// ── 12. DELETE /api/members/stakeholders/:id (ADMIN ONLY) ──
// Stakeholder must be deactivated (INACTIVE or NOT_REGISTERED) first; consultation records are preserved via snapshots
router.delete('/stakeholders/:id', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const stakeholderId = parseInt(req.params.id, 10);
    const orgId = req.user.organisationId;

    const existing = await db.query(
      'SELECT id, first_name, last_name, email, department, designation, category, employee_id, status, is_active FROM stakeholders WHERE id = $1 AND organisation_id = $2',
      [stakeholderId, orgId]
    );

    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Stakeholder not found.' });
    }

    const sh = existing.rows[0];
    const normStatus = (sh.status || (sh.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();

    if (normStatus === 'ACTIVE' && sh.is_active) {
      return res.status(400).json({
        error: 'Active stakeholders cannot be deleted directly. Please deactivate this stakeholder first, then delete.',
      });
    }

    await snapshotAndDeleteStakeholders(orgId, [sh]);

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_DELETED',
      `Stakeholder ${sh.first_name} ${sh.last_name} was deleted from the directory (consultation history preserved).`
    );

    return res.json({
      message: `Stakeholder ${sh.first_name} ${sh.last_name} deleted from directory (consultation history preserved).`,
      deleted: true,
    });
  } catch (err) {
    console.error('Error removing stakeholder:', err);
    return res.status(500).json({ error: 'Failed to remove stakeholder.' });
  }
});

// ── 12B. POST /api/members/stakeholders/bulk-delete (ADMIN ONLY) ──
// Supports step 1 (action: 'deactivate_all'), step 2 (action: 'delete_all'), and selected deletion
router.post('/stakeholders/bulk-delete', authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const { ids = [], deleteAll = false, action = '' } = req.body || {};

    if (action === 'deactivate_all') {
      const deactRes = await db.query(
        `UPDATE stakeholders
         SET is_active = false,
             status = 'INACTIVE',
             updated_at = CURRENT_TIMESTAMP
         WHERE organisation_id = $1 AND (is_active = true OR UPPER(COALESCE(status, '')) != 'INACTIVE')`,
        [orgId]
      );
      const deactivatedCount = deactRes.rowCount || 0;

      await logActivity(
        orgId,
        req.user.userId,
        'STAKEHOLDER_DEACTIVATED',
        `Deactivated all stakeholders in directory (${deactivatedCount} updated).`
      );

      return res.json({
        message: 'All stakeholders have been deactivated successfully.',
        deactivatedCount,
      });
    }

    let targetIds = [];
    if (deleteAll || action === 'delete_all') {
      const allRes = await db.query(
        'SELECT id FROM stakeholders WHERE organisation_id = $1',
        [orgId]
      );
      targetIds = allRes.rows.map(r => r.id);
    } else if (Array.isArray(ids)) {
      targetIds = ids.map(id => parseInt(id, 10)).filter(n => !isNaN(n));
    }

    if (targetIds.length === 0) {
      return res.status(400).json({ error: 'No stakeholders found or selected for deletion.' });
    }

    const placeholders = targetIds.map((_, i) => `$${i + 2}`).join(', ');
    const statusRes = await db.query(
      `SELECT id, first_name, last_name, email, department, designation, category, employee_id, status, is_active
       FROM stakeholders
       WHERE organisation_id = $1 AND id IN (${placeholders})`,
      [orgId, ...targetIds]
    );

    const toDeleteRows = [];
    const toDeactivateIds = [];

    for (const sh of statusRes.rows) {
      const normStatus = (sh.status || (sh.is_active ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
      if (action !== 'delete_all' && normStatus === 'ACTIVE' && sh.is_active) {
        toDeactivateIds.push(sh.id);
      } else {
        toDeleteRows.push(sh);
      }
    }

    if (toDeleteRows.length > 0) {
      await snapshotAndDeleteStakeholders(orgId, toDeleteRows);
    }

    let deactivatedCount = 0;
    if (toDeactivateIds.length > 0) {
      const deactPlaceholders = toDeactivateIds.map((_, i) => `$${i + 2}`).join(', ');
      const deactRes = await db.query(
        `UPDATE stakeholders SET is_active = false, status = 'INACTIVE', updated_at = CURRENT_TIMESTAMP
         WHERE organisation_id = $1 AND id IN (${deactPlaceholders})`,
        [orgId, ...toDeactivateIds]
      );
      deactivatedCount = deactRes.rowCount || 0;
    }

    const deletedCount = toDeleteRows.length;

    await logActivity(
      orgId,
      req.user.userId,
      'STAKEHOLDER_DELETED',
      `${deleteAll || action === 'delete_all' ? 'Delete All' : 'Bulk delete'}: ${deletedCount} stakeholder(s) deleted (consultation history preserved)${deactivatedCount > 0 ? `, ${deactivatedCount} active stakeholder(s) deactivated first` : ''}.`
    );

    const msgParts = [];
    if (deletedCount > 0) msgParts.push(`${deletedCount} stakeholder(s) deleted (consultation history preserved)`);
    if (deactivatedCount > 0) msgParts.push(`${deactivatedCount} active stakeholder(s) deactivated (select again to delete permanently)`);

    return res.json({
      message: msgParts.length > 0 ? `Successfully processed: ${msgParts.join(', ')}.` : 'No stakeholders removed.',
      deletedCount,
      deactivatedCount,
    });
  } catch (err) {
    console.error('Error in bulk stakeholder delete:', err);
    return res.status(500).json({ error: 'Failed to delete stakeholders.' });
  }
});

export default router;
