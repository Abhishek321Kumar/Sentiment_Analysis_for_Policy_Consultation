import express from 'express';
import db from '../db.js';
import cryptoUtils from '../utils/crypto.js';
import emailUtils from '../utils/email.js';
import authMiddleware from '../middleware/auth.js';
import {
  normalizePrimaryDepartments,
  evaluateManualDepartment,
  validateOrgEmailDomain,
} from '../utils/departmentQuota.js';

const router = express.Router();

const PUBLIC_EMAIL_DOMAINS = ['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com'];

// Helper to get roles for a user
async function getUserRoles(userId) {
  const result = await db.query('SELECT role FROM user_roles WHERE user_id = $1', [userId]);
  return result.rows.map(r => r.role);
}

// Verify a 6-digit OTP stored in email_otps and consume it on success
async function verifyAndConsumeEmailOtp(cleanEmail, cleanOtp) {
  const otpRes = await db.query(
    'SELECT id, otp_hash, attempts, expires_at FROM email_otps WHERE LOWER(email) = $1 ORDER BY id DESC LIMIT 1',
    [cleanEmail]
  );
  if (otpRes.rows.length === 0) {
    return { ok: false, status: 400, error: 'No OTP verification request found for this email address.' };
  }
  const record = otpRes.rows[0];
  if (new Date() > new Date(record.expires_at)) {
    return { ok: false, status: 400, error: 'Verification code has expired. Please request a new OTP.' };
  }
  if (record.attempts >= 5) {
    return { ok: false, status: 429, error: 'Too many incorrect OTP attempts. Please request a new code.' };
  }
  const isValid = await cryptoUtils.compareOtp(cleanOtp, record.otp_hash);
  if (!isValid) {
    await db.query('UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1', [record.id]);
    const remaining = 5 - (record.attempts + 1);
    return {
      ok: false,
      status: 400,
      error: `Invalid verification code. ${remaining > 0 ? `${remaining} attempts remaining.` : 'Code locked.'}`,
    };
  }
  await db.query('DELETE FROM email_otps WHERE LOWER(email) = $1', [cleanEmail]);
  return { ok: true };
}

// Detach foreign-key references and delete a user account while preserving all organisation data
async function safelyDetachAndDeleteUser(userId, replacementUserId = null) {
  await Promise.all([
    db.query('UPDATE campaigns SET created_by = $1 WHERE created_by = $2', [replacementUserId, userId]),
    db.query('UPDATE campaigns SET deletion_requested_by = $1 WHERE deletion_requested_by = $2', [replacementUserId, userId]),
    db.query('UPDATE campaigns SET deleted_by = $1 WHERE deleted_by = $2', [replacementUserId, userId]),
    db.query('UPDATE manager_invitations SET invited_by = $1 WHERE invited_by = $2', [replacementUserId, userId]),
    db.query('UPDATE activity_logs SET user_id = NULL WHERE user_id = $1', [userId]),
    db.query('UPDATE campaign_analysis_snapshots SET created_by = $1 WHERE created_by = $2', [replacementUserId, userId]).catch(() => {}),
    db.query('UPDATE manager_absence_notices SET preferred_delegate_id = NULL WHERE preferred_delegate_id = $1', [userId]).catch(() => {}),
    db.query('UPDATE manager_absence_notices SET resolved_by = NULL WHERE resolved_by = $1', [userId]).catch(() => {}),
    db.query('UPDATE campaign_edit_permissions SET granted_by = NULL WHERE granted_by = $1', [userId]).catch(() => {}),
    db.query('UPDATE admin_transfer_verifications SET initiated_by = NULL WHERE initiated_by = $1', [userId]).catch(() => {}),
  ]);
  await Promise.all([
    db.query('DELETE FROM admin_transfer_verifications WHERE user_id = $1', [userId]).catch(() => {}),
    db.query('DELETE FROM manager_absence_notices WHERE manager_id = $1', [userId]).catch(() => {}),
    db.query('DELETE FROM campaign_edit_permissions WHERE manager_id = $1', [userId]).catch(() => {}),
    db.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]),
    db.query('DELETE FROM user_roles WHERE user_id = $1', [userId]),
  ]);
  await db.query('DELETE FROM users WHERE id = $1', [userId]);
}

// ── 0A. POST /api/auth/request-registration-otp (Pre-Organisation Admin Email Verification) ──
router.post('/request-registration-otp', async (req, res) => {
  try {
    const cleanEmail = (req.body?.email || '').toLowerCase().trim();
    const cleanFirstName = (req.body?.firstName || 'Administrator').trim() || 'Administrator';

    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid work email address.' });
    }

    const existingUser = await db.query('SELECT id FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (existingUser.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email address already exists.' });
    }

    const lastOtp = await db.query(
      'SELECT created_at FROM email_otps WHERE LOWER(email) = $1 ORDER BY id DESC LIMIT 1',
      [cleanEmail]
    );
    if (lastOtp.rows.length > 0) {
      const diffSec = (Date.now() - new Date(lastOtp.rows[0].created_at).getTime()) / 1000;
      if (diffSec < 15) {
        return res.status(429).json({
          error: `Please wait ${Math.ceil(15 - diffSec)} seconds before requesting a new OTP.`,
        });
      }
    }

    const otp = cryptoUtils.generateOtp();
    const otpHash = await cryptoUtils.hashOtp(otp);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await db.query(
      'INSERT INTO email_otps (email, otp_hash, attempts, expires_at) VALUES ($1, $2, 0, $3)',
      [cleanEmail, otpHash, expiresAt]
    );

    const delivery = await emailUtils.sendEmailDetailed({
      to: cleanEmail,
      firstName: cleanFirstName,
      template: 'OTP',
      deliveryMode: 'BOTH',
      data: { otp },
    });

    return res.json({
      message: `A 6-digit verification OTP has been sent to ${cleanEmail}.`,
      email: cleanEmail,
      delivery,
    });
  } catch (err) {
    console.error('Error in request-registration-otp:', err);
    return res.status(500).json({ error: 'Failed to send verification OTP.' });
  }
});

// ── 0B. POST /api/auth/verify-registration-otp (Verify Email OTP Before Org Wizard) ──
router.post('/verify-registration-otp', async (req, res) => {
  try {
    const cleanEmail = (req.body?.email || '').toLowerCase().trim();
    const cleanOtp = (req.body?.otp || '').toString().trim();

    if (!cleanEmail || !cleanOtp) {
      return res.status(400).json({ error: 'Email and 6-digit OTP are required.' });
    }

    const otpCheck = await verifyAndConsumeEmailOtp(cleanEmail, cleanOtp);
    if (!otpCheck.ok) {
      return res.status(otpCheck.status).json({ error: otpCheck.error });
    }

    const verificationToken = authMiddleware.generateToken({
      purpose: 'ADMIN_REGISTRATION_EMAIL',
      email: cleanEmail,
    });

    return res.json({
      verified: true,
      verificationToken,
      email: cleanEmail,
      message: 'Work email verified successfully. Complete your organisation profile to finish registration.',
    });
  } catch (err) {
    console.error('Error in verify-registration-otp:', err);
    return res.status(500).json({ error: 'Failed to verify email OTP.' });
  }
});

// ── 1. POST /api/auth/register-admin ──
router.post('/register-admin', async (req, res) => {
  try {
    const { orgName, firstName, lastName, email, phone, password, designation } = req.body;

    if (!orgName || !firstName || !lastName || !email || !phone || !password) {
      return res.status(400).json({ error: 'All fields are required.' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const cleanPhone = String(phone).replace(/\D/g, '');
    const tenPhone = cleanPhone.length === 12 && cleanPhone.startsWith('91') ? cleanPhone.slice(2) : cleanPhone;
    const cleanOrgName = orgName.trim();
    const cleanDesignation = (designation || 'Organisation Administrator').trim();

    if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address with @ and domain name.' });
    }
    if (tenPhone.length !== 10) {
      return res.status(400).json({ error: 'Contact number must be exactly 10 digits.' });
    }

    // Check public email domain flag
    const allowPublicDomains = process.env.ALLOW_PUBLIC_EMAIL_DOMAINS !== 'false';
    const domain = cleanEmail.split('@')[1];
    if (!allowPublicDomains && PUBLIC_EMAIL_DOMAINS.includes(domain)) {
      return res.status(400).json({
        error: 'Please use a valid organisation or corporate work email address (public domains are not allowed).',
      });
    }

    // Check if an active/completed organisation with the exact same name already exists
    const existingOrg = await db.query(
      'SELECT id FROM organisations WHERE LOWER(name) = LOWER($1) AND profile_completed = true',
      [cleanOrgName]
    );
    if (existingOrg.rows.length > 0) {
      return res.status(409).json({
        error: 'An organisation with this name is already registered on PotentPolicy.',
      });
    }

    // Check if user already exists
    const existing = await db.query('SELECT id, email_verified FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (existing.rows.length > 0 && existing.rows[0].email_verified) {
      return res.status(409).json({ error: 'An account with this email address already exists. Please sign in.' });
    }

    let orgId;
    let userId;

    if (existing.rows.length > 0) {
      // Re-use unverified user and update details
      userId = existing.rows[0].id;
      const userRes = await db.query('SELECT organisation_id FROM users WHERE id = $1', [userId]);
      orgId = userRes.rows[0].organisation_id;

      await db.query('UPDATE organisations SET name = $1 WHERE id = $2', [cleanOrgName, orgId]);
      const hashedPass = await cryptoUtils.hashPassword(password);
      await db.query(
        'UPDATE users SET first_name = $1, last_name = $2, phone = $3, designation = $4, password_hash = $5 WHERE id = $6',
        [firstName.trim(), lastName.trim(), phone.trim(), cleanDesignation, hashedPass, userId]
      );
    } else {
      // Create new organisation
      const orgRes = await db.query(
        'INSERT INTO organisations (name) VALUES ($1) RETURNING id',
        [cleanOrgName]
      );
      orgId = orgRes.rows[0].id;

      // Hash password and create user
      const hashedPass = await cryptoUtils.hashPassword(password);
      const userRes = await db.query(
        `INSERT INTO users (organisation_id, first_name, last_name, email, phone, department, designation, password_hash, email_verified)
         VALUES ($1, $2, $3, $4, $5, '', $6, $7, false) RETURNING id`,
        [orgId, firstName.trim(), lastName.trim(), cleanEmail, tenPhone, cleanDesignation, hashedPass]
      );
      userId = userRes.rows[0].id;

      // Add ADMIN role
      await db.query('INSERT INTO user_roles (user_id, role) VALUES ($1, $2)', [userId, 'ADMIN']);
    }

    // Generate 6-digit OTP
    const otp = cryptoUtils.generateOtp();
    const otpHash = await cryptoUtils.hashOtp(otp);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Store in email_otps
    await db.query(
      'INSERT INTO email_otps (email, otp_hash, attempts, expires_at) VALUES ($1, $2, 0, $3)',
      [cleanEmail, otpHash, expiresAt]
    );

    // Send email in background
    emailUtils.sendEmail({
      to: cleanEmail,
      firstName: firstName.trim(),
      template: 'OTP',
      data: { otp },
    });

    return res.status(201).json({
      message: 'Registration initiated. Verification OTP sent to your email.',
      email: cleanEmail,
    });
  } catch (err) {
    console.error('Error in register-admin:', err);
    return res.status(500).json({ error: 'Failed to register organisation administrator.' });
  }
});

// ── 2. POST /api/auth/verify-otp ──
router.post('/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;

    if (!email || !otp) {
      return res.status(400).json({ error: 'Email and OTP are required.' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const cleanOtp = otp.toString().trim();

    // Fetch the latest OTP record for this email
    const otpRes = await db.query(
      'SELECT id, otp_hash, attempts, expires_at FROM email_otps WHERE email = $1 ORDER BY id DESC LIMIT 1',
      [cleanEmail]
    );

    if (otpRes.rows.length === 0) {
      return res.status(400).json({ error: 'No verification request found for this email.' });
    }

    const record = otpRes.rows[0];

    // Check expiration
    if (new Date() > new Date(record.expires_at)) {
      return res.status(400).json({ error: 'Verification code has expired. Please request a new code.' });
    }

    // Check max attempts
    if (record.attempts >= 5) {
      return res.status(429).json({ error: 'Too many incorrect attempts. Please request a new verification code.' });
    }

    // Verify OTP hash
    const isValid = await cryptoUtils.compareOtp(cleanOtp, record.otp_hash);
    if (!isValid) {
      await db.query('UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1', [record.id]);
      const remaining = 5 - (record.attempts + 1);
      return res.status(400).json({
        error: `Invalid verification code. ${remaining > 0 ? `${remaining} attempts remaining.` : 'Code locked.'}`,
      });
    }

    // Mark user as verified
    await db.query('UPDATE users SET email_verified = true WHERE LOWER(email) = $1', [cleanEmail]);

    // Clean up OTPs
    await db.query('DELETE FROM email_otps WHERE email = $1', [cleanEmail]);

    // Fetch user and org details
    const userRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.phone, u.designation, u.organisation_id,
              o.name as org_name, o.profile_completed, o.org_code
       FROM users u
       JOIN organisations o ON u.organisation_id = o.id
       WHERE LOWER(u.email) = $1`,
      [cleanEmail]
    );

    const user = userRes.rows[0];
    const roles = await getUserRoles(user.id);

    const token = authMiddleware.generateToken({
      userId: user.id,
      organisation_id: user.organisation_id,
      roles,
      email: user.email,
    });

    return res.json({
      token,
      user: {
        id: user.id,
        firstName: user.first_name,
        lastName: user.last_name,
        email: user.email,
        phone: user.phone,
        designation: user.designation,
        organisationId: user.organisation_id,
        orgName: user.org_name,
        orgCode: user.org_code,
        roles,
        profileCompleted: user.profile_completed,
      },
      requiresProfile: !user.profile_completed,
      message: 'Email successfully verified.',
    });
  } catch (err) {
    console.error('Error in verify-otp:', err);
    return res.status(500).json({ error: 'Verification failed. Please try again.' });
  }
});

// ── 3. POST /api/auth/resend-otp ──
router.post('/resend-otp', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email is required.' });
    }

    const cleanEmail = email.toLowerCase().trim();

    const userRes = await db.query('SELECT id, first_name FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    // Check 60-second cooldown
    const lastOtp = await db.query(
      'SELECT created_at FROM email_otps WHERE email = $1 ORDER BY id DESC LIMIT 1',
      [cleanEmail]
    );

    if (lastOtp.rows.length > 0) {
      const diffSeconds = (Date.now() - new Date(lastOtp.rows[0].created_at).getTime()) / 1000;
      if (diffSeconds < 60) {
        const waitTime = Math.ceil(60 - diffSeconds);
        return res.status(429).json({ error: `Please wait ${waitTime} seconds before requesting a new code.` });
      }
    }

    const otp = cryptoUtils.generateOtp();
    const otpHash = await cryptoUtils.hashOtp(otp);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await db.query(
      'INSERT INTO email_otps (email, otp_hash, attempts, expires_at) VALUES ($1, $2, 0, $3)',
      [cleanEmail, otpHash, expiresAt]
    );

    emailUtils.sendEmail({
      to: cleanEmail,
      firstName: userRes.rows[0].first_name,
      template: 'OTP',
      data: { otp },
    });

    return res.json({ message: 'A new verification code has been sent to your email.' });
  } catch (err) {
    console.error('Error in resend-otp:', err);
    return res.status(500).json({ error: 'Failed to resend verification code.' });
  }
});

// ── 4. POST /api/auth/login ──
router.post('/login', async (req, res) => {
  try {
    const { email, password, portalRole, role } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const rawPortal = (portalRole || role || '').toString().toUpperCase().trim();
    const expectedPortalRole =
      rawPortal === 'ADMIN' || rawPortal === 'ADMINISTRATOR'
        ? 'ADMIN'
        : rawPortal === 'CAMPAIGN_MANAGER' || rawPortal === 'MANAGER'
          ? 'CAMPAIGN_MANAGER'
          : null;

    if (rawPortal && !expectedPortalRole) {
      return res.status(400).json({ error: 'Invalid login portal role specified.' });
    }

    const cleanEmail = email.toLowerCase().trim();

    const userRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.phone, u.department, u.designation, u.account_status,
              u.password_hash, u.email_verified,
              u.organisation_id, o.name as org_name, o.display_name, o.profile_completed, o.org_code,
              o.industry, o.size, o.org_type, o.city, o.state, o.country, o.website, o.domain,
              o.logo_url, o.description, o.year_established, o.department_count, o.employee_count,
              o.branch_count, o.primary_departments, o.primary_department_count, o.organisation_structure,
              o.created_at as org_created_at,
              ur.role as user_role
       FROM users u
       JOIN organisations o ON u.organisation_id = o.id
       LEFT JOIN user_roles ur ON u.id = ur.user_id
       WHERE LOWER(u.email) = $1`,
      [cleanEmail]
    );

    if (userRes.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = userRes.rows[0];
    const roles = Array.from(new Set(userRes.rows.map(r => r.user_role).filter(Boolean)));

    // Rejection of deactivated or unverified/transferred accounts
    if (user.account_status === 'INACTIVE') {
      return res.status(403).json({
        error: 'Your account has been deactivated by your organisation administrator.',
      });
    }
    if (user.account_status === 'TRANSFER_OUT') {
      const replacementRes = await db.query(
        `SELECT u.id FROM users u
         JOIN user_roles ur ON u.id = ur.user_id
         WHERE u.organisation_id = $1 AND ur.role = 'ADMIN' AND u.id != $2 AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'
         LIMIT 1`,
        [user.organisation_id, user.id]
      );
      await safelyDetachAndDeleteUser(user.id, replacementRes.rows[0]?.id || null).catch(() => {});
      return res.status(403).json({
        error: 'Administrator ownership has been transferred. This account has been closed.',
      });
    }
    if (user.account_status === 'PENDING_VERIFICATION') {
      return res.status(403).json({
        error: 'Your Administrator account is pending verification. Please open the verification link sent to your email and verify with your Organisation Code and OTP.',
      });
    }

    // Rejection of unverified emails
    if (!user.email_verified) {
      return res.status(403).json({
        error: 'Your email address is not verified. Please verify your email before signing in.',
        needsVerification: true,
        email: cleanEmail,
      });
    }

    // Verify password
    const valid = await cryptoUtils.comparePassword(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    // Strict portal role isolation: Admin only via Admin portal, Campaign Manager only via Campaign Manager portal
    if (expectedPortalRole === 'ADMIN') {
      if (!roles.includes('ADMIN')) {
        return res.status(403).json({
          error: 'Access denied: Campaign Manager accounts cannot sign in through the Administrator portal. Please use the Campaign Manager login portal.',
        });
      }
    } else if (expectedPortalRole === 'CAMPAIGN_MANAGER') {
      if (roles.includes('ADMIN') || !roles.includes('CAMPAIGN_MANAGER')) {
        return res.status(403).json({
          error: roles.includes('ADMIN')
            ? 'Access denied: Administrator accounts can only sign in through the Administrator portal, not the Campaign Manager portal.'
            : 'Access denied: This account does not have Campaign Manager permissions.',
        });
      }
    }

    const token = authMiddleware.generateToken({
      userId: user.id,
      organisation_id: user.organisation_id,
      roles,
      email: user.email,
    });

    return res.json({
      token,
      user: {
        id: user.id,
        firstName: user.first_name,
        lastName: user.last_name,
        email: user.email,
        phone: user.phone,
        department: user.department || '',
        designation: user.designation || '',
        accountStatus: user.account_status || 'ACTIVE',
        organisationId: user.organisation_id,
        orgName: user.org_name,
        displayName: user.display_name || '',
        orgCode: user.org_code,
        roles,
        profileCompleted: user.profile_completed,
        industry: user.industry,
        size: user.size,
        orgType: user.org_type,
        city: user.city,
        state: user.state,
        country: user.country,
        website: user.website,
        domain: user.domain,
        logoUrl: user.logo_url || '',
        description: user.description,
        yearEstablished: user.year_established,
        departmentCount: user.department_count,
        primaryDepartmentCount:
          normalizePrimaryDepartments(user.primary_departments).length > 0
            ? normalizePrimaryDepartments(user.primary_departments).length
            : (user.primary_department_count || 0),
        primaryDepartments: normalizePrimaryDepartments(user.primary_departments),
        employeeCount: user.employee_count,
        branchCount: user.branch_count,
        organisationStructure: user.organisation_structure,
        orgCreatedAt: user.org_created_at,
      },
      message: 'Signed in successfully.',
    });
  } catch (err) {
    console.error('Error in login:', err);
    return res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

// ── 5. POST /api/auth/register-manager ──
router.post('/register-manager', async (req, res) => {
  // Product rule: Return one generic error for any failure
  const GENERIC_ERROR = 'Invalid registration details or invitation has expired.';

  try {
    const { firstName, lastName, email, phone, password, orgCode } = req.body;

    if (!firstName || !lastName || !email || !phone || !password || !orgCode) {
      return res.status(400).json({ error: GENERIC_ERROR });
    }

    const cleanEmail = email.toLowerCase().trim();
    const cleanOrgCode = orgCode.toUpperCase().trim();

    // 1. Find organisation by org code (case-insensitive)
    const orgRes = await db.query(
      'SELECT id, name FROM organisations WHERE UPPER(org_code) = $1',
      [cleanOrgCode]
    );

    if (orgRes.rows.length === 0) {
      return res.status(400).json({ error: GENERIC_ERROR });
    }

    const org = orgRes.rows[0];

    // 2. Check for PENDING, unexpired invitation for this exact email in this org
    const inviteRes = await db.query(
      `SELECT id, department, designation FROM manager_invitations
       WHERE organisation_id = $1
         AND LOWER(email) = $2
         AND status = 'PENDING'
         AND expires_at > $3`,
      [org.id, cleanEmail, new Date()]
    );

    if (inviteRes.rows.length === 0) {
      return res.status(400).json({ error: GENERIC_ERROR });
    }

    const invitation = inviteRes.rows[0];
    const mgrDepartment = invitation.department || 'General';
    const mgrDesignation = invitation.designation || 'Campaign Manager';

    // 3. Create or update user account
    let userId;
    const existingUser = await db.query(
      'SELECT id FROM users WHERE organisation_id = $1 AND LOWER(email) = $2',
      [org.id, cleanEmail]
    );

    if (existingUser.rows.length > 0) {
      userId = existingUser.rows[0].id;
      // Add CAMPAIGN_MANAGER role if not already present
      await db.query(
        `INSERT INTO user_roles (user_id, role) VALUES ($1, 'CAMPAIGN_MANAGER')
         ON CONFLICT DO NOTHING`,
        [userId]
      );
    } else {
      const passwordHash = await cryptoUtils.hashPassword(password);
      const newUser = await db.query(
        `INSERT INTO users (organisation_id, first_name, last_name, email, phone, department, designation, account_status, password_hash, email_verified)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8, true) RETURNING id`,
        [org.id, firstName.trim(), lastName.trim(), cleanEmail, phone.trim(), mgrDepartment, mgrDesignation, passwordHash]
      );
      userId = newUser.rows[0].id;

      await db.query(
        `INSERT INTO user_roles (user_id, role) VALUES ($1, 'CAMPAIGN_MANAGER')`,
        [userId]
      );
    }

    // 4. Mark invitation as ACCEPTED (single-use)
    await db.query(
      `UPDATE manager_invitations SET status = 'ACCEPTED' WHERE id = $1`,
      [invitation.id]
    );

    // 5. Log activity
    await db.query(
      `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
       VALUES ($1, $2, 'MANAGER_ADDED', $3)`,
      [org.id, userId, `Campaign Manager ${firstName.trim()} ${lastName.trim()} (${mgrDepartment}) activated their account.`]
    );

    const roles = await getUserRoles(userId);

    const token = authMiddleware.generateToken({
      userId,
      organisation_id: org.id,
      roles,
      email: cleanEmail,
    });

    return res.status(201).json({
      token,
      user: {
        id: userId,
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: cleanEmail,
        phone: phone.trim(),
        department: mgrDepartment,
        designation: mgrDesignation,
        accountStatus: 'ACTIVE',
        organisationId: org.id,
        orgName: org.name,
        roles,
        profileCompleted: true,
      },
      message: 'Campaign Manager account successfully created.',
    });
  } catch (err) {
    console.error('Error in register-manager:', err);
    return res.status(400).json({ error: GENERIC_ERROR });
  }
});

// ── 6. GET /api/auth/me ──
router.get('/me', authMiddleware.authenticate, async (req, res) => {
  try {
    const userRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.phone, u.department, u.designation, u.account_status,
              u.organisation_id,
              o.name as org_name, o.display_name, o.profile_completed, o.org_code, o.industry, o.size, o.org_type,
              o.city, o.state, o.country, o.website, o.domain, o.logo_url, o.description,
              o.year_established, o.department_count, o.primary_department_count, o.employee_count, o.branch_count,
              o.primary_departments, o.organisation_structure, o.created_at as org_created_at,
              ur.role
       FROM users u
       JOIN organisations o ON u.organisation_id = o.id
       LEFT JOIN user_roles ur ON u.id = ur.user_id
       WHERE u.id = $1`,
      [req.user.userId]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const user = userRes.rows[0];
    const roles = [...new Set(userRes.rows.map((r) => r.role).filter(Boolean))];

    return res.json({
      user: {
        id: user.id,
        firstName: user.first_name,
        lastName: user.last_name,
        email: user.email,
        phone: user.phone,
        department: user.department || '',
        designation: user.designation || '',
        accountStatus: user.account_status || 'ACTIVE',
        organisationId: user.organisation_id,
        orgName: user.org_name,
        displayName: user.display_name || '',
        orgCode: user.org_code,
        roles,
        profileCompleted: user.profile_completed,
        industry: user.industry,
        size: user.size,
        orgType: user.org_type,
        city: user.city,
        state: user.state,
        country: user.country,
        website: user.website,
        domain: user.domain,
        logoUrl: user.logo_url || '',
        description: user.description,
        yearEstablished: user.year_established,
        departmentCount: user.department_count,
        primaryDepartmentCount:
          normalizePrimaryDepartments(user.primary_departments).length > 0
            ? normalizePrimaryDepartments(user.primary_departments).length
            : (user.primary_department_count || 0),
        primaryDepartments: normalizePrimaryDepartments(user.primary_departments),
        employeeCount: user.employee_count,
        branchCount: user.branch_count,
        organisationStructure: user.organisation_structure,
        orgCreatedAt: user.org_created_at,
        transferCompleted: user.account_status === 'TRANSFER_OUT' ? { message: 'Admin changed successfully.' } : null,
      },
    });
  } catch (err) {
    console.error('Error in /auth/me:', err);
    return res.status(500).json({ error: 'Failed to fetch user details.' });
  }
});

// ── 7. PUT /api/auth/profile ──
router.put('/profile', authMiddleware.authenticate, async (req, res) => {
  try {
    const { firstName, lastName, phone, department, designation } = req.body;
    if (!firstName || !lastName) {
      return res.status(400).json({ error: 'First name and last name are required.' });
    }

    const cleanPhone = (phone || '').toString().trim();
    if (cleanPhone && !/^\d{10}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Contact number must be a valid 10-digit number.' });
    }

    const rawDept = (department || '').trim();
    const orgRes = await db.query(
      'SELECT department_count, primary_departments FROM organisations WHERE id = $1',
      [req.user.organisationId]
    );
    const deptEval = evaluateManualDepartment({
      department: rawDept,
      org: orgRes.rows[0] || {},
    });
    if (!deptEval.valid) {
      return res.status(400).json({ error: deptEval.error });
    }
    const finalDept = deptEval.canonicalDepartment || rawDept;

    await db.query(
      `UPDATE users
       SET first_name = $1, last_name = $2, phone = $3, department = $4, designation = $5, updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [
        firstName.trim(),
        lastName.trim(),
        cleanPhone,
        finalDept,
        (designation || '').trim(),
        req.user.userId,
      ]
    );

    return res.json({
      message: 'Profile updated successfully.',
      department: finalDept,
    });
  } catch (err) {
    console.error('Error updating profile:', err);
    return res.status(500).json({ error: 'Failed to update profile.' });
  }
});

// ── 7B. POST /api/auth/profile/request-email-otp (ADMIN ONLY) ──
// Sends a 6-digit OTP to a newly edited Administrator email address before committing the change
router.post('/profile/request-email-otp', authMiddleware.authenticate, authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const { newEmail } = req.body;
    const cleanNewEmail = (newEmail || '').toLowerCase().trim();

    if (!cleanNewEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanNewEmail)) {
      return res.status(400).json({ error: 'Please enter a valid official email address.' });
    }

    const userRes = await db.query(
      'SELECT id, first_name, email, organisation_id FROM users WHERE id = $1',
      [req.user.userId]
    );
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'Administrator account not found.' });
    }
    const currentUser = userRes.rows[0];

    if (cleanNewEmail === currentUser.email.toLowerCase().trim()) {
      return res.status(400).json({ error: 'New email address must differ from your current email address.' });
    }

    // Ensure the new email does not conflict with any existing user
    const dupRes = await db.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2',
      [cleanNewEmail, req.user.userId]
    );
    if (dupRes.rows.length > 0) {
      return res.status(409).json({ error: 'Another account already uses this email address.' });
    }

    const newEmailDomain = (cleanNewEmail.split('@')[1] || '').toLowerCase().trim();
    if (newEmailDomain) {
      const dupOrgDomainRes = await db.query(
        `SELECT id FROM organisations
         WHERE id != $1 AND profile_completed = true AND LOWER(COALESCE(domain, '')) = LOWER($2)`,
        [currentUser.organisation_id, newEmailDomain]
      );
      if (dupOrgDomainRes.rows.length > 0) {
        return res.status(409).json({
          error: `The email domain "@${newEmailDomain}" is already registered by another institution.`,
        });
      }
    }

    // Generate 6-digit OTP and store against cleanNewEmail
    const otp = cryptoUtils.generateOtp();
    const otpHash = await cryptoUtils.hashOtp(otp);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await db.query(
      'INSERT INTO email_otps (email, otp_hash, attempts, expires_at) VALUES ($1, $2, 0, $3)',
      [cleanNewEmail, otpHash, expiresAt]
    );

    await emailUtils.sendEmail({
      to: cleanNewEmail,
      firstName: currentUser.first_name,
      template: 'OTP',
      data: { otp },
    });

    return res.json({
      message: `A 6-digit verification OTP has been sent to ${cleanNewEmail}. Please enter it to confirm your email change.`,
      newEmail: cleanNewEmail,
    });
  } catch (err) {
    console.error('Error requesting email change OTP:', err);
    return res.status(500).json({ error: 'Failed to send OTP to the new email address.' });
  }
});

// ── 7C. POST /api/auth/profile/verify-email-change (ADMIN ONLY) ──
// Verifies the 6-digit OTP sent to newEmail, updates Administrator email + profile, and issues a fresh JWT
router.post('/profile/verify-email-change', authMiddleware.authenticate, authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const { newEmail, otp, firstName, lastName, phone, department, designation } = req.body;
    const cleanNewEmail = (newEmail || '').toLowerCase().trim();
    const cleanOtp = (otp || '').toString().trim();

    if (!cleanNewEmail || !cleanOtp) {
      return res.status(400).json({ error: 'New email address and 6-digit OTP are required.' });
    }

    const otpRes = await db.query(
      'SELECT id, otp_hash, attempts, expires_at FROM email_otps WHERE LOWER(email) = $1 ORDER BY id DESC LIMIT 1',
      [cleanNewEmail]
    );

    if (otpRes.rows.length === 0) {
      return res.status(400).json({ error: 'No OTP verification request found for this email address.' });
    }

    const record = otpRes.rows[0];
    if (new Date() > new Date(record.expires_at)) {
      return res.status(400).json({ error: 'Verification code has expired. Please request a new OTP.' });
    }
    if (record.attempts >= 5) {
      return res.status(429).json({ error: 'Too many incorrect OTP attempts. Please request a new code.' });
    }

    const isValid = await cryptoUtils.compareOtp(cleanOtp, record.otp_hash);
    if (!isValid) {
      await db.query('UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1', [record.id]);
      const remaining = 5 - (record.attempts + 1);
      return res.status(400).json({
        error: `Invalid verification code. ${remaining > 0 ? `${remaining} attempts remaining.` : 'Code locked.'}`,
      });
    }

    const dupRes = await db.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2',
      [cleanNewEmail, req.user.userId]
    );
    if (dupRes.rows.length > 0) {
      return res.status(409).json({ error: 'Another account already uses this email address.' });
    }

    // Fetch existing values as fallback if optional profile fields weren't passed
    const curRes = await db.query(
      'SELECT organisation_id, first_name, last_name, phone, department, designation, email FROM users WHERE id = $1',
      [req.user.userId]
    );
    const cur = curRes.rows[0];
    const oldEmail = cur.email;
    const cleanPhone = phone !== undefined ? (phone || '').toString().trim() : (cur.phone || '');
    if (phone !== undefined && cleanPhone && !/^\d{10}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Contact number must be a valid 10-digit number.' });
    }

    let finalDept = cur.department || '';
    if (department !== undefined) {
      const rawDept = (department || '').trim();
      const orgRes = await db.query(
        'SELECT department_count, primary_departments FROM organisations WHERE id = $1',
        [cur.organisation_id]
      );
      const deptEval = evaluateManualDepartment({
        department: rawDept,
        org: orgRes.rows[0] || {},
      });
      if (!deptEval.valid) {
        return res.status(400).json({ error: deptEval.error });
      }
      finalDept = deptEval.canonicalDepartment || rawDept;
    }

    const newEmailDomain = (cleanNewEmail.split('@')[1] || '').toLowerCase().trim();
    const curOrgRes = await db.query(
      'SELECT domain, contact_email FROM organisations WHERE id = $1',
      [cur.organisation_id]
    );
    const curOrg = curOrgRes.rows[0] || {};
    const prevOrgDomain = (curOrg.domain || '').toLowerCase().trim();
    const domainChanged = Boolean(newEmailDomain && newEmailDomain !== prevOrgDomain);

    if (domainChanged) {
      const dupOrgDomainRes = await db.query(
        `SELECT id FROM organisations
         WHERE id != $1 AND profile_completed = true AND LOWER(COALESCE(domain, '')) = LOWER($2)`,
        [cur.organisation_id, newEmailDomain]
      );
      if (dupOrgDomainRes.rows.length > 0) {
        return res.status(409).json({
          error: `The email domain "@${newEmailDomain}" is already registered by another institution.`,
        });
      }
    }

    await db.query(
      `UPDATE users
       SET email = $1, email_verified = true, first_name = $2, last_name = $3, phone = $4,
           department = $5, designation = $6, updated_at = CURRENT_TIMESTAMP
       WHERE id = $7`,
      [
        cleanNewEmail,
        (firstName || cur.first_name).trim(),
        (lastName || cur.last_name).trim(),
        cleanPhone,
        finalDept,
        designation !== undefined ? (designation || '').trim() : (cur.designation || ''),
        req.user.userId,
      ]
    );

    await db.query('DELETE FROM email_otps WHERE LOWER(email) = $1', [cleanNewEmail]);

    if (domainChanged) {
      await db.query(
        `UPDATE organisations
         SET domain = $1,
             contact_email = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [newEmailDomain, cleanNewEmail, cur.organisation_id]
      );
    } else {
      await db.query(
        `UPDATE organisations
         SET contact_email = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND (LOWER(COALESCE(contact_email, '')) = LOWER($3) OR COALESCE(contact_email, '') = '')`,
        [cleanNewEmail, cur.organisation_id, oldEmail || '']
      );
    }

    const userRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.phone, u.department, u.designation, u.account_status,
              u.organisation_id,
              o.name as org_name, o.display_name, o.profile_completed, o.org_code, o.industry, o.size, o.org_type,
              o.city, o.state, o.country, o.website, o.domain, o.contact_email as org_contact_email, o.logo_url, o.description,
              o.year_established, o.department_count, o.employee_count, o.branch_count,
              o.primary_departments, o.organisation_structure, o.created_at as org_created_at
       FROM users u
       JOIN organisations o ON u.organisation_id = o.id
       WHERE u.id = $1`,
      [req.user.userId]
    );
    const u = userRes.rows[0];
    const roles = await getUserRoles(u.id);

    try {
      const domainNote = domainChanged
        ? ` Organisation domain updated from @${prevOrgDomain || 'unset'} to @${newEmailDomain}.`
        : '';
      await db.query(
        `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
         VALUES ($1, $2, 'ADMIN_EMAIL_UPDATED', $3)`,
        [u.organisation_id, u.id, `Administrator updated and verified official email from ${oldEmail} to ${cleanNewEmail}.${domainNote}`]
      );
    } catch {}

    const token = authMiddleware.generateToken({
      userId: u.id,
      organisation_id: u.organisation_id,
      roles,
      email: u.email,
    });

    return res.json({
      token,
      domainChanged,
      organisation: {
        domain: u.domain,
        contactEmail: u.org_contact_email || cleanNewEmail,
      },
      user: {
        id: u.id,
        firstName: u.first_name,
        lastName: u.last_name,
        email: u.email,
        phone: u.phone,
        department: u.department || '',
        designation: u.designation || '',
        accountStatus: u.account_status || 'ACTIVE',
        organisationId: u.organisation_id,
        orgName: u.org_name,
        displayName: u.display_name || '',
        orgCode: u.org_code,
        roles,
        profileCompleted: u.profile_completed,
        industry: u.industry,
        size: u.size,
        orgType: u.org_type,
        city: u.city,
        state: u.state,
        country: u.country,
        website: u.website,
        domain: u.domain,
        logoUrl: u.logo_url || '',
        description: u.description,
        yearEstablished: u.year_established,
        departmentCount: u.department_count,
        primaryDepartmentCount:
          normalizePrimaryDepartments(u.primary_departments).length > 0
            ? normalizePrimaryDepartments(u.primary_departments).length
            : (u.primary_department_count || 0),
        primaryDepartments: normalizePrimaryDepartments(u.primary_departments),
        employeeCount: u.employee_count,
        branchCount: u.branch_count,
        organisationStructure: u.organisation_structure,
        orgCreatedAt: u.org_created_at,
      },
      message: `Official email verified and updated to ${u.email}!`,
    });
  } catch (err) {
    console.error('Error verifying email change OTP:', err);
    return res.status(500).json({ error: 'Failed to verify OTP and update email.' });
  }
});

// ── 8. POST /api/auth/forgot-password ──
router.post('/forgot-password', async (req, res) => {
  try {
    const { email, role } = req.body;
    if (!email || !email.trim()) {
      return res.status(400).json({ error: 'Email address is required.' });
    }

    const cleanEmail = email.toLowerCase().trim();

    // Query user and their organisation
    const userRes = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.email, u.organisation_id, o.name as org_name
       FROM users u
       LEFT JOIN organisations o ON u.organisation_id = o.id
       WHERE LOWER(u.email) = $1`,
      [cleanEmail]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({
        error: `No registered account found with email "${cleanEmail}". Please check your email or register your organisation.`
      });
    }

    const user = userRes.rows[0];
    const roles = await getUserRoles(user.id);

    // If role was explicitly specified in request (e.g. 'ADMIN' or 'CAMPAIGN_MANAGER'), verify strict role match
    if (role) {
      const upperRole = role.toUpperCase();
      const roleMismatch =
        upperRole === 'ADMIN'
          ? !roles.includes('ADMIN')
          : upperRole === 'CAMPAIGN_MANAGER'
            ? (roles.includes('ADMIN') || !roles.includes('CAMPAIGN_MANAGER'))
            : !roles.includes(upperRole);
      if (roleMismatch) {
        const roleName = upperRole === 'ADMIN' ? 'Administrator' : 'Campaign Manager';
        return res.status(400).json({
          error: `The account associated with "${cleanEmail}" is not eligible for the ${roleName} portal. Please check your login portal.`
        });
      }
    }

    // Generate unique token
    const token = 'rst_' + cryptoUtils.generateInvitationToken();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Invalidate any existing unused reset tokens for this user
    await db.query(
      'UPDATE password_reset_tokens SET used = true WHERE user_id = $1 AND used = false',
      [user.id]
    );

    // Insert new token
    await db.query(
      `INSERT INTO password_reset_tokens (user_id, email, token, role, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [user.id, cleanEmail, token, role || roles[0], expiresAt]
    );

    const resetUrl = `http://localhost:5173/reset-password?token=${token}`;
    const primaryRole = roles.includes('ADMIN') ? 'Administrator' : 'Campaign Manager';

    const isCampaignManager = !roles.includes('ADMIN') && roles.includes('CAMPAIGN_MANAGER');

    // Dispatch email (Campaign Managers default to BOTH: PotentMail + real email)
    if (isCampaignManager) {
      await emailUtils.sendEmailDetailed({
        to: cleanEmail,
        firstName: user.first_name,
        template: 'PASSWORD_RESET',
        deliveryMode: 'BOTH',
        data: {
          email: cleanEmail,
          roleName: primaryRole,
          orgName: user.org_name || 'PotentPolicy',
          resetUrl,
        },
      });
    } else {
      await emailUtils.sendEmail({
        to: cleanEmail,
        firstName: user.first_name,
        template: 'PASSWORD_RESET',
        data: {
          email: cleanEmail,
          roleName: primaryRole,
          orgName: user.org_name || 'PotentPolicy',
          resetUrl,
        },
      });
    }

    return res.json({
      message: `Password reset instructions have been dispatched to ${cleanEmail}. Check PotentMail outbox to view your reset link.`,
      resetUrl,
      token,
    });
  } catch (err) {
    console.error('Error in forgot-password:', err);
    return res.status(500).json({ error: 'Failed to process password reset request.' });
  }
});

// ── 9. GET /api/auth/verify-reset-token/:token ──
router.get('/verify-reset-token/:token', async (req, res) => {
  try {
    const { token } = req.params;
    if (!token) {
      return res.status(400).json({ error: 'Reset token is required.' });
    }

    const tokenRes = await db.query(
      `SELECT prt.*, u.first_name, u.last_name, o.name as org_name
       FROM password_reset_tokens prt
       JOIN users u ON prt.user_id = u.id
       LEFT JOIN organisations o ON u.organisation_id = o.id
       WHERE prt.token = $1`,
      [token.trim()]
    );

    if (tokenRes.rows.length === 0) {
      return res.status(404).json({ error: 'This password reset link is invalid or does not exist.' });
    }

    const row = tokenRes.rows[0];

    if (row.used) {
      return res.status(400).json({ error: 'This password reset link has already been used. Please request a new one if needed.' });
    }

    if (new Date() > new Date(row.expires_at)) {
      return res.status(400).json({ error: 'This password reset link has expired (links expire after 1 hour). Please request a new reset link.' });
    }

    return res.json({
      valid: true,
      email: row.email,
      firstName: row.first_name,
      lastName: row.last_name,
      orgName: row.org_name,
      role: row.role,
    });
  } catch (err) {
    console.error('Error verifying reset token:', err);
    return res.status(500).json({ error: 'Failed to verify reset token.' });
  }
});

// ── 10. POST /api/auth/reset-password ──
router.post('/reset-password', async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token) {
      return res.status(400).json({ error: 'Reset token is required.' });
    }
    if (!newPassword || newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }

    const tokenRes = await db.query(
      `SELECT prt.*, u.id as user_id, u.organisation_id, u.first_name, u.last_name
       FROM password_reset_tokens prt
       JOIN users u ON prt.user_id = u.id
       WHERE prt.token = $1`,
      [token.trim()]
    );

    if (tokenRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid password reset token.' });
    }

    const row = tokenRes.rows[0];

    if (row.used) {
      return res.status(400).json({ error: 'This password reset link has already been used.' });
    }

    if (new Date() > new Date(row.expires_at)) {
      return res.status(400).json({ error: 'This password reset link has expired.' });
    }

    // Hash new password
    const hashedPassword = await cryptoUtils.hashPassword(newPassword);

    // Update user's password in database
    await db.query(
      `UPDATE users
       SET password_hash = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [hashedPassword, row.user_id]
    );

    // Mark token as used
    await db.query(
      `UPDATE password_reset_tokens SET used = true WHERE id = $1`,
      [row.id]
    );

    // Log activity
    await db.query(
      `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
       VALUES ($1, $2, 'PASSWORD_RESET', $3)`,
      [row.organisation_id, row.user_id, `Password was successfully reset for user ${row.first_name} ${row.last_name} (${row.email}).`]
    );

    return res.json({
      message: 'Your password has been successfully reset. You can now log in with your new password.',
      email: row.email,
      role: row.role,
    });
  } catch (err) {
    console.error('Error resetting password:', err);
    return res.status(500).json({ error: 'Failed to reset password.' });
  }
});

// ── 11. POST /api/auth/change-password (ADMIN & CAMPAIGN_MANAGER) ──
router.post('/change-password', authMiddleware.authenticate, async (req, res) => {
  try {
    const { newPassword, confirmPassword } = req.body;
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
    }
    if (!/[A-Z]/.test(newPassword) || !/\d/.test(newPassword) || !/[!@#$%^&*]/.test(newPassword)) {
      return res.status(400).json({
        error: 'Password must contain at least 1 uppercase letter, 1 number, and 1 special character (!@#$%^&*).',
      });
    }
    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'New password and confirm password do not match.' });
    }

    const userRes = await db.query(
      'SELECT id, first_name, last_name, email, organisation_id FROM users WHERE id = $1',
      [req.user.userId]
    );
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User account not found.' });
    }
    const currentUser = userRes.rows[0];

    const hashedPassword = await cryptoUtils.hashPassword(newPassword);
    await db.query(
      'UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [hashedPassword, req.user.userId]
    );

    try {
      await db.query(
        `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
         VALUES ($1, $2, 'PASSWORD_CHANGED', $3)`,
        [
          currentUser.organisation_id,
          currentUser.id,
          `${currentUser.first_name} ${currentUser.last_name || ''} (${currentUser.email}) updated their account password.`.trim(),
        ]
      );
    } catch {}

    return res.json({ message: 'Password updated successfully.' });
  } catch (err) {
    console.error('Error changing password:', err);
    return res.status(500).json({ error: 'Failed to change password.' });
  }
});

// ── 12. DELETE /api/auth/account/manager (CAMPAIGN_MANAGER SELF-DELETE) ──
// Deletes the manager's personal account while preserving all organisation data & notifying Admin by email
router.delete('/account/manager', authMiddleware.authenticate, async (req, res) => {
  try {
    const managerId = req.user.userId;
    const orgId = req.user.organisationId;

    const roles = await getUserRoles(managerId);
    if (roles.includes('ADMIN') || !roles.includes('CAMPAIGN_MANAGER')) {
      return res.status(403).json({ error: 'Only Campaign Managers can use this account deletion flow.' });
    }

    const [mgrRes, orgRes, adminsRes] = await Promise.all([
      db.query('SELECT id, first_name, last_name, email FROM users WHERE id = $1 AND organisation_id = $2', [managerId, orgId]),
      db.query('SELECT name FROM organisations WHERE id = $1', [orgId]),
      db.query(
        `SELECT u.id, u.first_name, u.last_name, u.email
         FROM users u
         JOIN user_roles ur ON u.id = ur.user_id
         WHERE u.organisation_id = $1 AND ur.role = 'ADMIN' AND u.id != $2`,
        [orgId, managerId]
      ),
    ]);

    if (mgrRes.rows.length === 0) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const mgr = mgrRes.rows[0];
    const mgrName = `${mgr.first_name} ${mgr.last_name || ''}`.trim();
    const orgName = orgRes.rows[0]?.name || 'your organisation';
    const primaryAdminId = adminsRes.rows[0]?.id || null;

    await safelyDetachAndDeleteUser(managerId, primaryAdminId);

    await db.query(
      `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
       VALUES ($1, NULL, 'MANAGER_SELF_DELETED', $2)`,
      [orgId, `Campaign Manager ${mgrName} (${mgr.email}) deleted their account. All organisation campaigns and data remain preserved.`]
    );

    // Notify all organisation Admins via PotentMail + real email (if configured)
    await Promise.all(
      adminsRes.rows.map(admin =>
        emailUtils.sendEmailDetailed({
          to: admin.email,
          firstName: admin.first_name,
          template: 'MANAGER_ACCOUNT_DELETED',
          deliveryMode: 'BOTH',
          data: {
            orgName,
            managerName: mgrName,
            managerEmail: mgr.email,
          },
        })
      )
    );

    return res.json({
      message: 'Your account has been deleted and the organisation Administrator has been notified.',
    });
  } catch (err) {
    console.error('Error deleting campaign manager account:', err);
    return res.status(500).json({ error: 'Failed to delete Campaign Manager account.' });
  }
});

// ── 13. POST /api/auth/admin/transfer-and-delete (ADMIN OPTION 1) ──
// Transfers Admin ownership to an active Campaign Manager and deletes the previous Admin account
router.post('/admin/transfer-and-delete', authMiddleware.authenticate, authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const oldAdminId = req.user.userId;
    const orgId = req.user.organisationId;
    const targetManagerId = parseInt(req.body?.targetManagerId, 10);

    if (!targetManagerId || targetManagerId === oldAdminId) {
      return res.status(400).json({ error: 'Please select an active Campaign Manager to transfer ownership to.' });
    }

    const [oldAdminRes, orgRes, targetRes] = await Promise.all([
      db.query('SELECT id, first_name, last_name, email FROM users WHERE id = $1 AND organisation_id = $2', [oldAdminId, orgId]),
      db.query('SELECT name, org_code FROM organisations WHERE id = $1', [orgId]),
      db.query(
        `SELECT u.id, u.first_name, u.last_name, u.email, COALESCE(u.account_status, 'ACTIVE') as account_status
         FROM users u
         JOIN user_roles ur ON u.id = ur.user_id
         WHERE u.id = $1 AND u.organisation_id = $2 AND ur.role = 'CAMPAIGN_MANAGER'`,
        [targetManagerId, orgId]
      ),
    ]);

    if (oldAdminRes.rows.length === 0) {
      return res.status(404).json({ error: 'Administrator account not found.' });
    }
    if (targetRes.rows.length === 0) {
      return res.status(404).json({ error: 'Selected Campaign Manager not found in this organisation.' });
    }
    const targetMgr = targetRes.rows[0];
    if (targetMgr.account_status !== 'ACTIVE') {
      return res.status(400).json({ error: 'Selected Campaign Manager must be active before transferring ownership.' });
    }

    const oldAdmin = oldAdminRes.rows[0];
    const oldAdminName = `${oldAdmin.first_name} ${oldAdmin.last_name || ''}`.trim();
    const newAdminName = `${targetMgr.first_name} ${targetMgr.last_name || ''}`.trim();
    const orgName = orgRes.rows[0]?.name || 'your organisation';
    const orgCode = orgRes.rows[0]?.org_code || '';

    // Promote Campaign Manager -> Organisation Administrator (strict role separation)
    await cleanupPendingAdminTransfers(orgId);
    await db.query('DELETE FROM user_roles WHERE user_id = $1', [targetManagerId]);
    await db.query(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'ADMIN')`, [targetManagerId]);

    // Update organisation's official contact email to the new Administrator's email
    await db.query(
      `UPDATE organisations SET contact_email = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [targetMgr.email, orgId]
    );

    // Preserve all organisation data & delete previous Admin account
    await safelyDetachAndDeleteUser(oldAdminId, targetManagerId);

    const logDescription = `Administrator changed successfully: ${oldAdminName} (${oldAdmin.email}) transferred ownership to ${newAdminName} (${targetMgr.email}) and deleted previous admin account.`;
    await db.query(
      `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
       VALUES ($1, $2, 'ADMIN_OWNERSHIP_TRANSFERRED', $3)`,
      [orgId, targetManagerId, logDescription]
    );

    await Promise.all([
      emailUtils.sendEmailDetailed({
        to: oldAdmin.email,
        firstName: oldAdmin.first_name,
        template: 'OWNERSHIP_TRANSFER_PREV_ADMIN',
        deliveryMode: 'BOTH',
        data: {
          orgName,
          newAdminName,
          newAdminEmail: targetMgr.email,
        },
      }),
      emailUtils.sendEmailDetailed({
        to: targetMgr.email,
        firstName: targetMgr.first_name,
        template: 'OWNERSHIP_TRANSFER_NEW_ADMIN',
        deliveryMode: 'BOTH',
        data: {
          orgName,
          orgCode,
          prevAdminName: oldAdminName,
          prevAdminEmail: oldAdmin.email,
          newAdminEmail: targetMgr.email,
        },
      }),
    ]);

    return res.json({
      message: 'Admin changed successfully.',
      newAdmin: { id: targetMgr.id, name: newAdminName, email: targetMgr.email },
      activityLog: {
        action_type: 'ADMIN_OWNERSHIP_TRANSFERRED',
        description: logDescription,
        created_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('Error transferring admin ownership:', err);
    return res.status(500).json({ error: 'Failed to transfer ownership and delete account.' });
  }
});

// Helper: remove any unverified PENDING_VERIFICATION admin transfer placeholder users for an org
async function cleanupPendingAdminTransfers(orgId) {
  const pendingRows = await db.query(
    `SELECT id, user_id FROM admin_transfer_verifications WHERE organisation_id = $1 AND verified = false`,
    [orgId]
  );
  for (const r of pendingRows.rows) {
    await db.query(`DELETE FROM admin_transfer_verifications WHERE id = $1`, [r.id]).catch(() => {});
    if (r.user_id) {
      const checkU = await db.query(
        `SELECT id, account_status FROM users WHERE id = $1 AND account_status = 'PENDING_VERIFICATION'`,
        [r.user_id]
      );
      if (checkU.rows.length > 0) {
        await safelyDetachAndDeleteUser(r.user_id, null).catch(() => {});
      }
    }
  }
}

// ── 14. POST /api/auth/admin/create-and-transfer (ADMIN OPTION 2) ──
// Initiates new Admin verification via email link (with 24h time limit). Old Admin stays active until verified.
router.post('/admin/create-and-transfer', authMiddleware.authenticate, authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const oldAdminId = req.user.userId;
    const orgId = req.user.organisationId;
    const {
      firstName,
      lastName,
      email,
      phone,
      department,
      designation,
    } = req.body;

    const cleanFirst = (firstName || '').trim();
    const cleanLast = (lastName || '').trim();
    const cleanEmail = (email || '').toLowerCase().trim();
    const cleanPhone = (phone || '').toString().trim();
    const cleanDept = (department || '').trim();

    if (!cleanFirst || !cleanLast || !cleanEmail || !cleanDept) {
      return res.status(400).json({ error: 'First name, last name, official email, and department are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid official email address.' });
    }
    if (cleanPhone && !/^\d{10}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Contact number must be a valid 10-digit number.' });
    }

    // Clear any prior unverified transfer attempts before checking duplicate emails
    await cleanupPendingAdminTransfers(orgId);

    const [orgRes, dupRes, oldAdminRes] = await Promise.all([
      db.query('SELECT name, domain, department_count, primary_departments FROM organisations WHERE id = $1', [orgId]),
      db.query('SELECT id FROM users WHERE LOWER(email) = $1', [cleanEmail]),
      db.query('SELECT id, first_name, last_name, email FROM users WHERE id = $1 AND organisation_id = $2', [oldAdminId, orgId]),
    ]);

    const orgRecord = orgRes.rows[0] || {};
    const domainCheck = validateOrgEmailDomain(cleanEmail, orgRecord.domain, orgRecord.name, 'Admin');
    if (!domainCheck.valid) {
      return res.status(400).json({ error: domainCheck.error });
    }

    const deptEval = evaluateManualDepartment({
      department: cleanDept,
      org: orgRecord,
    });
    if (!deptEval.valid) {
      return res.status(400).json({ error: deptEval.error });
    }
    const finalDept = deptEval.canonicalDepartment || cleanDept;

    if (dupRes.rows.length > 0) {
      return res.status(409).json({ error: 'This email address is already registered to an account.' });
    }
    if (oldAdminRes.rows.length === 0) {
      return res.status(404).json({ error: 'Current administrator account not found.' });
    }

    // Store an unguessable temporary placeholder hash; the new admin sets their real password upon verification
    const placeholderPasswordHash = await cryptoUtils.hashPassword(cryptoUtils.generateInvitationToken());
    const insertRes = await db.query(
      `INSERT INTO users (
         organisation_id, first_name, last_name, email, phone,
         department, designation, account_status, password_hash, email_verified
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING_VERIFICATION', $8, false)
       RETURNING id`,
      [
        orgId,
        cleanFirst,
        cleanLast,
        cleanEmail,
        cleanPhone,
        finalDept,
        (designation || 'Organisation Administrator').trim(),
        placeholderPasswordHash,
      ]
    );
    const newAdminId = insertRes.rows[0].id;

    await db.query(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'ADMIN')`, [newAdminId]);

    const verifyToken = 'adm_' + cryptoUtils.generateInvitationToken();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24-hour time limit
    await db.query(
      `INSERT INTO admin_transfer_verifications (organisation_id, user_id, initiated_by, email, token, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'PENDING', $6)`,
      [orgId, newAdminId, oldAdminId, cleanEmail, verifyToken, expiresAt]
    );

    const otp = cryptoUtils.generateOtp();
    const otpHash = await cryptoUtils.hashOtp(otp);
    await db.query(
      'INSERT INTO email_otps (email, otp_hash, attempts, expires_at) VALUES ($1, $2, 0, $3)',
      [cleanEmail, otpHash, expiresAt]
    );

    const oldAdmin = oldAdminRes.rows[0];
    const oldAdminName = `${oldAdmin.first_name} ${oldAdmin.last_name || ''}`.trim();
    const newAdminName = `${cleanFirst} ${cleanLast}`.trim();
    const orgName = orgRes.rows[0]?.name || 'your organisation';
    const verifyUrl = `${process.env.CLIENT_URL || 'http://localhost:5173'}/verify-admin-transfer?token=${verifyToken}`;
    const expiresAtText = `${expiresAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`;

    // Note: DO NOT delete oldAdminId here. Keep oldAdmin active until newAdmin verifies within the time limit.
    const logDescription = `Ownership transfer initiated by ${oldAdminName} (${oldAdmin.email}) for ${newAdminName} (${cleanEmail}). Current administrator remains active until email verification completes (valid 24 hours).`;
    await db.query(
      `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
       VALUES ($1, $2, 'ADMIN_TRANSFER_INITIATED', $3)`,
      [orgId, oldAdminId, logDescription]
    );

    await emailUtils.sendEmailDetailed({
      to: cleanEmail,
      firstName: cleanFirst,
      template: 'OWNERSHIP_TRANSFER_NEW_ADMIN_VERIFY',
      deliveryMode: 'BOTH',
      data: {
        orgName,
        prevAdminName: oldAdminName,
        prevAdminEmail: oldAdmin.email,
        newAdminEmail: cleanEmail,
        verifyUrl,
        otp,
        expiresAtText,
      },
    });

    return res.json({
      pending: true,
      message: `Verification link sent to ${cleanEmail}. Your account will remain active until they verify within 24 hours.`,
      pendingTransfer: {
        token: verifyToken,
        email: cleanEmail,
        name: newAdminName,
        expiresAt: expiresAt.toISOString(),
      },
      verifyUrl,
      activityLog: {
        action_type: 'ADMIN_TRANSFER_INITIATED',
        description: logDescription,
        created_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('Error initiating new admin transfer:', err);
    return res.status(500).json({ error: 'Failed to initiate new administrator verification.' });
  }
});

// ── 14B. GET /api/auth/admin/pending-transfer (ADMIN CHECK) ──
router.get('/admin/pending-transfer', authMiddleware.authenticate, authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const orgId = req.user.organisationId;
    const rowsRes = await db.query(
      `SELECT atv.id, atv.token, atv.email, atv.expires_at, atv.verified, atv.user_id,
              u.first_name, u.last_name
       FROM admin_transfer_verifications atv
       JOIN users u ON atv.user_id = u.id
       WHERE atv.organisation_id = $1 AND atv.verified = false
       ORDER BY atv.id DESC LIMIT 1`,
      [orgId]
    );
    if (rowsRes.rows.length === 0) {
      return res.json({ pendingTransfer: null });
    }
    const rec = rowsRes.rows[0];
    if (new Date() > new Date(rec.expires_at)) {
      await cleanupPendingAdminTransfers(orgId);
      return res.json({ pendingTransfer: null });
    }
    return res.json({
      pendingTransfer: {
        token: rec.token,
        email: rec.email,
        name: `${rec.first_name} ${rec.last_name || ''}`.trim(),
        expiresAt: rec.expires_at,
      },
    });
  } catch (err) {
    console.error('Error fetching pending admin transfer:', err);
    return res.status(500).json({ error: 'Failed to check pending transfer.' });
  }
});

// ── 14C. DELETE /api/auth/admin/pending-transfer (ADMIN CANCEL) ──
router.delete('/admin/pending-transfer', authMiddleware.authenticate, authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    await cleanupPendingAdminTransfers(req.user.organisationId);
    return res.json({ message: 'Pending administrator transfer cancelled.' });
  } catch (err) {
    console.error('Error cancelling pending admin transfer:', err);
    return res.status(500).json({ error: 'Failed to cancel pending transfer.' });
  }
});

// ── 14D. GET /api/auth/admin/transfer-status/:token (POLL TRANSFER COMPLETION) ──
router.get('/admin/transfer-status/:token', async (req, res) => {
  try {
    const cleanToken = (req.params.token || '').trim();
    if (!cleanToken) return res.status(400).json({ error: 'Token required.' });

    const rowRes = await db.query(
      `SELECT organisation_id, verified, status, expires_at, email FROM admin_transfer_verifications WHERE token = $1`,
      [cleanToken]
    );
    if (rowRes.rows.length === 0) {
      return res.json({ status: 'CANCELLED', verified: false, expired: false });
    }
    const rec = rowRes.rows[0];
    const expired = !rec.verified && new Date() > new Date(rec.expires_at);
    let activityLog = null;
    if (rec.verified) {
      try {
        const logRes = await db.query(
          `SELECT action_type, description, created_at FROM activity_logs
           WHERE organisation_id = $1 AND action_type = 'ADMIN_OWNERSHIP_TRANSFERRED'
           ORDER BY id DESC LIMIT 1`,
          [rec.organisation_id]
        );
        activityLog = logRes.rows[0] || null;
      } catch {}
    }
    return res.json({
      status: rec.verified ? 'VERIFIED' : expired ? 'EXPIRED' : (rec.status || 'PENDING'),
      verified: Boolean(rec.verified),
      expired,
      email: rec.email,
      expiresAt: rec.expires_at,
      activityLog,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to check transfer status.' });
  }
});

// ── 14E. POST /api/auth/admin/finalize-transfer-logout (CALLED AFTER 5S COUNTDOWN ON OLD ADMIN) ──
// Deletes the outgoing Admin account once the 5-second logout prompt completes (idempotent)
router.post('/admin/finalize-transfer-logout', authMiddleware.authenticate, async (req, res) => {
  try {
    const oldAdminId = req.user.userId;
    const orgId = req.user.organisationId;

    const uRes = await db.query(
      'SELECT id, account_status FROM users WHERE id = $1 AND organisation_id = $2',
      [oldAdminId, orgId]
    );
    if (uRes.rows.length === 0) {
      return res.json({ message: 'Account already removed.', deleted: true });
    }
    if (uRes.rows[0].account_status !== 'TRANSFER_OUT') {
      return res.status(400).json({ error: 'Account transfer is not yet verified by the new administrator.' });
    }

    const replacementRes = await db.query(
      `SELECT u.id FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       WHERE u.organisation_id = $1 AND ur.role = 'ADMIN' AND u.id != $2 AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'
       LIMIT 1`,
      [orgId, oldAdminId]
    );
    const replacementAdminId = replacementRes.rows[0]?.id || null;

    await safelyDetachAndDeleteUser(oldAdminId, replacementAdminId);
    return res.json({ message: 'Previous administrator account deleted.', deleted: true });
  } catch (err) {
    console.error('Error finalizing admin transfer logout:', err);
    return res.status(500).json({ error: 'Failed to finalize account deletion.' });
  }
});

// ── 15A. GET /api/auth/verify-admin-transfer/:token (PUBLIC LINK VALIDATION) ──
router.get('/verify-admin-transfer/:token', async (req, res) => {
  try {
    const cleanToken = (req.params.token || '').trim();
    if (!cleanToken) {
      return res.status(400).json({ error: 'Verification token is required.' });
    }

    const rowRes = await db.query(
      `SELECT atv.id, atv.organisation_id, atv.user_id, atv.initiated_by, atv.email, atv.status, atv.expires_at, atv.verified,
              u.first_name, u.last_name, o.name as org_name
       FROM admin_transfer_verifications atv
       JOIN users u ON atv.user_id = u.id
       JOIN organisations o ON atv.organisation_id = o.id
       WHERE atv.token = $1`,
      [cleanToken]
    );

    if (rowRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid, cancelled, or expired administrator verification link.' });
    }

    const rec = rowRes.rows[0];
    if (rec.verified) {
      return res.status(400).json({ error: 'This administrator account has already been verified. You can sign in now.' });
    }
    if (new Date() > new Date(rec.expires_at)) {
      await cleanupPendingAdminTransfers(rec.organisation_id);
      return res.status(400).json({
        error: 'This verification link has expired (24-hour time limit exceeded). Please ask the current administrator to send a new request.',
      });
    }

    return res.json({
      valid: true,
      email: rec.email,
      firstName: rec.first_name,
      lastName: rec.last_name,
      orgName: rec.org_name,
      expiresAt: rec.expires_at,
      step: rec.status === 'OTP_VERIFIED' ? 'CREATE_PASSWORD' : 'VERIFY_OTP',
    });
  } catch (err) {
    console.error('Error validating admin transfer link:', err);
    return res.status(500).json({ error: 'Failed to validate verification link.' });
  }
});

// ── 15B. POST /api/auth/verify-admin-transfer/resend-otp (PUBLIC) ──
router.post('/verify-admin-transfer/resend-otp', async (req, res) => {
  try {
    const cleanToken = (req.body?.token || '').trim();
    const cleanOrgCode = (req.body?.orgCode || '').trim().toUpperCase();

    if (!cleanToken || !cleanOrgCode) {
      return res.status(400).json({ error: 'Verification token and Organisation Code are required.' });
    }

    const rowRes = await db.query(
      `SELECT atv.id, atv.organisation_id, atv.email, atv.expires_at, atv.verified,
              u.first_name, o.org_code
       FROM admin_transfer_verifications atv
       JOIN users u ON atv.user_id = u.id
       JOIN organisations o ON atv.organisation_id = o.id
       WHERE atv.token = $1`,
      [cleanToken]
    );

    if (rowRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid verification link.' });
    }
    const rec = rowRes.rows[0];
    if (rec.verified) {
      return res.status(400).json({ error: 'This account is already verified.' });
    }
    if (new Date() > new Date(rec.expires_at)) {
      await cleanupPendingAdminTransfers(rec.organisation_id);
      return res.status(400).json({ error: 'This verification link has expired (24-hour time limit exceeded).' });
    }
    if (!rec.org_code || cleanOrgCode !== rec.org_code.trim().toUpperCase()) {
      return res.status(400).json({ error: 'Invalid Organisation Code.' });
    }

    const otp = cryptoUtils.generateOtp();
    const otpHash = await cryptoUtils.hashOtp(otp);
    await db.query(
      'INSERT INTO email_otps (email, otp_hash, attempts, expires_at) VALUES ($1, $2, 0, $3)',
      [rec.email.toLowerCase().trim(), otpHash, new Date(rec.expires_at)]
    );

    await emailUtils.sendEmailDetailed({
      to: rec.email,
      firstName: rec.first_name,
      template: 'OTP',
      deliveryMode: 'BOTH',
      data: { otp },
    });

    return res.json({ message: `A new 6-digit OTP has been sent to ${rec.email}.` });
  } catch (err) {
    console.error('Error resending admin transfer OTP:', err);
    return res.status(500).json({ error: 'Failed to resend OTP.' });
  }
});

// ── 15C. POST /api/auth/verify-admin-transfer/verify-otp (STEP 1: ORG CODE + OTP) ──
router.post('/verify-admin-transfer/verify-otp', async (req, res) => {
  try {
    const cleanToken = (req.body?.token || '').trim();
    const cleanOrgCode = (req.body?.orgCode || '').trim().toUpperCase();
    const cleanOtp = (req.body?.otp || '').toString().trim();

    if (!cleanToken || !cleanOrgCode || !cleanOtp) {
      return res.status(400).json({ error: 'Verification token, Organisation Code, and 6-digit OTP are required.' });
    }

    const rowRes = await db.query(
      `SELECT atv.id, atv.organisation_id, atv.email, atv.status, atv.expires_at, atv.verified,
              o.org_code
       FROM admin_transfer_verifications atv
       JOIN organisations o ON atv.organisation_id = o.id
       WHERE atv.token = $1`,
      [cleanToken]
    );

    if (rowRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid, cancelled, or expired administrator verification link.' });
    }

    const rec = rowRes.rows[0];
    if (rec.verified) {
      return res.status(400).json({ error: 'This administrator account has already been verified.' });
    }
    if (new Date() > new Date(rec.expires_at)) {
      await cleanupPendingAdminTransfers(rec.organisation_id);
      return res.status(400).json({ error: 'This verification link has expired (24-hour time limit exceeded).' });
    }
    if (!rec.org_code || cleanOrgCode !== rec.org_code.trim().toUpperCase()) {
      return res.status(400).json({ error: 'Invalid Organisation Code.' });
    }

    const otpCheck = await verifyAndConsumeEmailOtp(rec.email.toLowerCase().trim(), cleanOtp);
    if (!otpCheck.ok) {
      return res.status(otpCheck.status).json({ error: otpCheck.error });
    }

    await db.query(`UPDATE admin_transfer_verifications SET status = 'OTP_VERIFIED' WHERE id = $1`, [rec.id]);

    return res.json({
      verifiedOtp: true,
      step: 'CREATE_PASSWORD',
      message: 'Organisation Code and OTP verified. Please create a password for your Administrator account.',
    });
  } catch (err) {
    console.error('Error verifying admin transfer OTP:', err);
    return res.status(500).json({ error: 'Failed to verify Organisation Code and OTP.' });
  }
});

// ── 15D. POST /api/auth/verify-admin-transfer (STEP 2: CREATE PASSWORD & ACTIVATE) ──
// After OTP verification, sets the new Administrator's password, activates them,
// and marks previous Administrator as TRANSFER_OUT so their countdown/logout/deletion proceeds.
router.post('/verify-admin-transfer', async (req, res) => {
  try {
    const cleanToken = (req.body?.token || '').trim();
    const newPassword = req.body?.newPassword;
    const confirmPassword = req.body?.confirmPassword;

    if (!cleanToken) {
      return res.status(400).json({ error: 'Verification token is required.' });
    }
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }
    if (!/[A-Z]/.test(newPassword) || !/\d/.test(newPassword) || !/[!@#$%^&*]/.test(newPassword)) {
      return res.status(400).json({
        error: 'Password must contain at least 1 uppercase letter, 1 number, and 1 special character (!@#$%^&*).',
      });
    }
    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'Password and confirm password do not match.' });
    }

    const rowRes = await db.query(
      `SELECT atv.id, atv.organisation_id, atv.user_id, atv.initiated_by, atv.email, atv.status, atv.expires_at, atv.verified,
              u.first_name, u.last_name, o.name as org_name, o.org_code
       FROM admin_transfer_verifications atv
       JOIN users u ON atv.user_id = u.id
       JOIN organisations o ON atv.organisation_id = o.id
       WHERE atv.token = $1`,
      [cleanToken]
    );

    if (rowRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid, cancelled, or expired administrator verification link.' });
    }

    const rec = rowRes.rows[0];
    if (rec.verified) {
      return res.status(400).json({ error: 'This administrator account has already been verified.' });
    }
    if (new Date() > new Date(rec.expires_at)) {
      await cleanupPendingAdminTransfers(rec.organisation_id);
      return res.status(400).json({ error: 'This verification link has expired (24-hour time limit exceeded).' });
    }
    if (rec.status !== 'OTP_VERIFIED') {
      return res.status(400).json({ error: 'Please verify your Organisation Code and 6-digit OTP first.' });
    }

    // Fetch outgoing Admin details before marking TRANSFER_OUT
    let oldAdmin = null;
    if (rec.initiated_by) {
      const oldAdminRes = await db.query(
        'SELECT id, first_name, last_name, email FROM users WHERE id = $1 AND organisation_id = $2',
        [rec.initiated_by, rec.organisation_id]
      );
      oldAdmin = oldAdminRes.rows[0] || null;
    }

    const passwordHash = await cryptoUtils.hashPassword(newPassword);

    // Activate New Admin with chosen password, mark transfer verified, update org contact email, & mark outgoing Admin as TRANSFER_OUT
    await Promise.all([
      db.query(
        `UPDATE users SET password_hash = $1, account_status = 'ACTIVE', email_verified = true, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [passwordHash, rec.user_id]
      ),
      db.query(`UPDATE admin_transfer_verifications SET verified = true, status = 'VERIFIED' WHERE id = $1`, [rec.id]),
      db.query(
        `UPDATE organisations SET contact_email = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [rec.email, rec.organisation_id]
      ),
      oldAdmin
        ? db.query(
            `UPDATE users SET account_status = 'TRANSFER_OUT', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND organisation_id = $2`,
            [oldAdmin.id, rec.organisation_id]
          )
        : Promise.resolve(),
    ]);

    const newAdminName = `${rec.first_name} ${rec.last_name || ''}`.trim();
    const oldAdminName = oldAdmin ? `${oldAdmin.first_name} ${oldAdmin.last_name || ''}`.trim() : 'Previous Administrator';
    const logDescription = oldAdmin
      ? `Administrator changed successfully: ${oldAdminName} (${oldAdmin.email}) transferred ownership to ${newAdminName} (${rec.email}) after email verification.`
      : `New Administrator ${newAdminName} (${rec.email}) verified ownership via Organisation Code and OTP.`;

    try {
      await db.query(
        `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
         VALUES ($1, $2, 'ADMIN_OWNERSHIP_TRANSFERRED', $3)`,
        [rec.organisation_id, rec.user_id, logDescription]
      );
    } catch {}

    // Safety fallback: delete outgoing Admin automatically after 30s if their browser tab is closed
    if (oldAdmin) {
      const cleanupTimer = setTimeout(() => {
        safelyDetachAndDeleteUser(oldAdmin.id, rec.user_id).catch(() => {});
      }, 30000);
      if (typeof cleanupTimer.unref === 'function') {
        cleanupTimer.unref();
      }
    }

    // Dispatch confirmation emails to BOTH previous Admin and newly verified Admin
    const emailPromises = [
      emailUtils.sendEmailDetailed({
        to: rec.email,
        firstName: rec.first_name,
        template: 'OWNERSHIP_TRANSFER_NEW_ADMIN',
        deliveryMode: 'BOTH',
        data: {
          orgName: rec.org_name,
          orgCode: rec.org_code,
          prevAdminName: oldAdminName,
          prevAdminEmail: oldAdmin?.email || '',
          newAdminEmail: rec.email,
        },
      }),
    ];
    if (oldAdmin?.email) {
      emailPromises.push(
        emailUtils.sendEmailDetailed({
          to: oldAdmin.email,
          firstName: oldAdmin.first_name,
          template: 'OWNERSHIP_TRANSFER_PREV_ADMIN',
          deliveryMode: 'BOTH',
          data: {
            orgName: rec.org_name,
            newAdminName,
            newAdminEmail: rec.email,
          },
        })
      );
    }
    await Promise.all(emailPromises);

    return res.json({
      message: 'Administrator account verified and activated successfully. You can now log in.',
      email: rec.email,
      orgName: rec.org_name,
    });
  } catch (err) {
    console.error('Error verifying admin transfer:', err);
    return res.status(500).json({ error: 'Failed to verify administrator account.' });
  }
});

// ── 16. DELETE /api/auth/admin/delete-organisation (ADMIN OPTION 3) ──
// Permanently deletes the Administrator account along with the Organisation and all its records
router.delete('/admin/delete-organisation', authMiddleware.authenticate, authMiddleware.requireRole('ADMIN'), async (req, res) => {
  try {
    const orgId = req.user.organisationId;

    const orgRes = await db.query('SELECT id, name FROM organisations WHERE id = $1', [orgId]);
    if (orgRes.rows.length === 0) {
      return res.status(404).json({ error: 'Organisation not found.' });
    }

    // Clear non-cascading FKs to users before cascading organisation deletion
    await Promise.all([
      db.query('DELETE FROM admin_transfer_verifications WHERE organisation_id = $1', [orgId]).catch(() => {}),
      db.query('UPDATE campaigns SET created_by = NULL, deletion_requested_by = NULL, deleted_by = NULL WHERE organisation_id = $1', [orgId]),
      db.query('UPDATE manager_invitations SET invited_by = NULL WHERE organisation_id = $1', [orgId]),
      db.query('DELETE FROM campaign_analysis_snapshots WHERE organisation_id = $1', [orgId]).catch(() => {}),
      db.query('DELETE FROM password_reset_tokens WHERE user_id IN (SELECT id FROM users WHERE organisation_id = $1)', [orgId]),
    ]);

    await db.query('DELETE FROM organisations WHERE id = $1', [orgId]);

    return res.json({
      message: `Organisation "${orgRes.rows[0].name}" and your administrator account have been permanently deleted.`,
    });
  } catch (err) {
    console.error('Error deleting organisation and admin account:', err);
    return res.status(500).json({ error: 'Failed to delete account and organisation.' });
  }
});

export default router;
