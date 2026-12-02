import db from '../db.js';
import cryptoUtils from './crypto.js';
import emailUtils from './email.js';

const IST_TIMEZONE = 'Asia/Kolkata';

function getIstParts(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);

  const map = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour,
    minute: map.minute,
  };
}

/**
 * Returns current Indian Standard Time calendar date as YYYY-MM-DD.
 */
export function getTodayDateStr() {
  const p = getIstParts(new Date());
  return p ? `${p.year}-${p.month}-${p.day}` : '';
}

/**
 * Extracts IST calendar date as YYYY-MM-DD from a Date or date/datetime string.
 */
export function extractDateStr(val) {
  if (!val) return '';
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
    return val.trim();
  }
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(val.trim()) && !/[zZ]|[+-]\d{2}:\d{2}$/.test(val.trim())) {
    return val.trim().slice(0, 10);
  }
  const p = getIstParts(val);
  return p ? `${p.year}-${p.month}-${p.day}` : '';
}

/**
 * Parses a date, datetime-local string (interpreted as IST UTC+05:30), or ISO timestamp into a Date.
 */
export function parseIstDateTime(val, isEnd = false) {
  if (!val) return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val;
  }
  if (typeof val === 'string') {
    const clean = val.trim();
    if (!clean) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      const d = new Date(`${clean}T${isEnd ? '23:59:59.999' : '00:00:00'}+05:30`);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(clean)) {
      const normalized = clean.length === 16 ? `${clean}:00` : clean;
      const d = new Date(`${normalized}+05:30`);
      return Number.isNaN(d.getTime()) ? null : d;
    }
  }
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Formats a date/time value in Indian Standard Time (IST).
 */
export function formatIstDateTime(val) {
  const d = parseIstDateTime(val, false);
  if (!d) return '';
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
    .format(d)
    .replace(/\b(am|pm)\b/gi, m => m.toUpperCase());
  return `${formatted} IST`;
}

const autoCompleteCooldownByOrg = new Map();
const AUTO_COMPLETE_COOLDOWN_MS = 5000;

export function normalizeDeliveryMode(mode) {
  return String(mode || 'POTENTMAIL').toUpperCase().trim() === 'BOTH' ? 'BOTH' : 'POTENTMAIL';
}

export async function dispatchCampaignInviteBatch(participantsRows, campaign, orgName, formattedClosingDate) {
  let potentmailSentCount = 0;
  let realEmailTargetCount = 0;
  let realEmailSentCount = 0;
  let realEmailFailedCount = 0;
  let realEmailNotConfiguredCount = 0;

  const CHUNK_SIZE = 5;
  for (let i = 0; i < participantsRows.length; i += CHUNK_SIZE) {
    const chunk = participantsRows.slice(i, i + CHUNK_SIZE);
    await Promise.all(
      chunk.map(async p => {
        const deliveryMode = normalizeDeliveryMode(p.delivery_mode);
        if (deliveryMode === 'BOTH') realEmailTargetCount += 1;

        const result = await emailUtils.sendEmailDetailed({
          to: p.email,
          firstName: p.first_name,
          template: 'CAMPAIGN_INVITE',
          deliveryMode,
          data: {
            title: campaign.title,
            campaignCode: campaign.campaign_code,
            orgName,
            closingDate: formattedClosingDate,
            participateUrl: `http://localhost:5173/participate?code=${campaign.campaign_code}&token=${p.invitation_token}`,
          },
        });

        const potentSent = result.potentmailStatus === 'SENT';
        if (potentSent) potentmailSentCount += 1;
        if (result.realEmailStatus === 'SENT') realEmailSentCount += 1;
        else if (result.realEmailStatus === 'FAILED') realEmailFailedCount += 1;
        else if (result.realEmailStatus === 'NOT_CONFIGURED') realEmailNotConfiguredCount += 1;

        const updateSql = p.participation_id
          ? `UPDATE campaign_participants
             SET invitation_status = $1,
                 potentmail_status = $2,
                 real_email_status = $3,
                 real_email_error = $4,
                 invited_at = CASE WHEN $5 THEN CURRENT_TIMESTAMP ELSE invited_at END
             WHERE id = $6`
          : `UPDATE campaign_participants
             SET invitation_status = $1,
                 potentmail_status = $2,
                 real_email_status = $3,
                 real_email_error = $4,
                 invited_at = CASE WHEN $5 THEN CURRENT_TIMESTAMP ELSE invited_at END
             WHERE campaign_id = $6 AND invitation_token = $7`;

        const updateParams = p.participation_id
          ? [
              potentSent ? 'SENT' : 'NOT_SENT',
              result.potentmailStatus,
              result.realEmailStatus,
              result.realEmailError,
              Boolean(potentSent),
              p.participation_id,
            ]
          : [
              potentSent ? 'SENT' : 'NOT_SENT',
              result.potentmailStatus,
              result.realEmailStatus,
              result.realEmailError,
              Boolean(potentSent),
              campaign.id,
              p.invitation_token,
            ];

        await db.query(updateSql, updateParams);
      })
    );
  }

  return {
    total: participantsRows.length,
    potentmailSentCount,
    realEmailTargetCount,
    realEmailSentCount,
    realEmailFailedCount,
    realEmailNotConfiguredCount,
  };
}

async function activateScheduledDrafts(organisationId = null, nowMs = Date.now()) {
  const queryText = organisationId
    ? `SELECT id, organisation_id, campaign_code, title, opening_date, closing_date
       FROM campaigns
       WHERE organisation_id = $1
         AND status = 'DRAFT'
         AND COALESCE(scheduled_launch, FALSE) = TRUE
         AND opening_date IS NOT NULL`
    : `SELECT id, organisation_id, campaign_code, title, opening_date, closing_date
       FROM campaigns
       WHERE status = 'DRAFT'
         AND COALESCE(scheduled_launch, FALSE) = TRUE
         AND opening_date IS NOT NULL`;
  const params = organisationId ? [organisationId] : [];
  const scheduledRes = await db.query(queryText, params);

  let openedCount = 0;

  for (const c of scheduledRes.rows) {
    const openDate = parseIstDateTime(c.opening_date, false);
    const closeDate = parseIstDateTime(c.closing_date, true);
    if (!openDate || nowMs < openDate.getTime()) continue;

    // If closing window already expired before server woke up, clear schedule without dispatching stale invites
    if (closeDate && nowMs > closeDate.getTime()) {
      await db.query(
        `UPDATE campaigns
         SET scheduled_launch = FALSE, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'DRAFT'`,
        [c.id]
      );
      continue;
    }

    const upd = await db.query(
      `UPDATE campaigns
       SET status = 'OPEN',
           previous_status = 'DRAFT',
           scheduled_launch = FALSE,
           review_completed = TRUE,
           published_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'DRAFT' AND COALESCE(scheduled_launch, FALSE) = TRUE`,
      [c.id]
    );

    if ((upd.rowCount ?? 1) > 0) {
      openedCount += 1;

      await db.query(
        `UPDATE campaign_participants
         SET invitation_status = 'SENT'
         WHERE campaign_id = $1 AND invitation_status = 'PENDING'`,
        [c.id]
      );

      try {
        const orgRes = await db.query('SELECT name FROM organisations WHERE id = $1', [c.organisation_id]);
        const orgName = orgRes.rows[0]?.name || 'PotentPolicy';
        const participantsRes = await db.query(
          `SELECT cp.id as participation_id, s.first_name, s.email, cp.invitation_token,
                  COALESCE(cp.delivery_mode, s.email_delivery_mode, 'POTENTMAIL') as delivery_mode
           FROM campaign_participants cp
           JOIN stakeholders s ON cp.stakeholder_id = s.id
           WHERE cp.campaign_id = $1 AND s.is_active = TRUE`,
          [c.id]
        );
        for (const p of participantsRes.rows) {
          if (!p.invitation_token) {
            p.invitation_token = cryptoUtils.generateInvitationToken();
            await db.query('UPDATE campaign_participants SET invitation_token = $1 WHERE id = $2', [
              p.invitation_token,
              p.participation_id,
            ]);
          }
        }
        const formattedClosingDate = formatIstDateTime(closeDate || c.closing_date);
        const dispatchStats = await dispatchCampaignInviteBatch(participantsRes.rows, c, orgName, formattedClosingDate);

        await db.query(
          `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
           VALUES ($1, NULL, 'CAMPAIGN_OPENED', $2)`,
          [
            c.organisation_id,
            `Scheduled consultation "${c.title}" (${c.campaign_code}) automatically activated at start time (${formatIstDateTime(openDate)}): PotentMail sent to ${dispatchStats.potentmailSentCount}/${dispatchStats.total}.`,
          ]
        ).catch(() => {});
      } catch (emailErr) {
        console.warn('Scheduled campaign invite dispatch warning:', emailErr.message);
      }
    }
  }

  return openedCount;
}

/**
 * Automatically activates scheduled DRAFT consultations whose start time has arrived,
 * and completes any OPEN consultation whose IST closing date & time has passed.
 * Coalesced per organisation for 5s so concurrent dashboard requests do not issue redundant round-trips.
 */
export async function autoCompleteExpiredCampaigns(organisationId = null, { force = false } = {}) {
  try {
    const cacheKey = organisationId ? String(organisationId) : '__ALL__';
    const now = Date.now();
    if (!force) {
      const lastRun = autoCompleteCooldownByOrg.get(cacheKey) || 0;
      if (now - lastRun < AUTO_COMPLETE_COOLDOWN_MS) {
        return 0;
      }
    }
    autoCompleteCooldownByOrg.set(cacheKey, now);

    const nowMs = Date.now();
    const openedCount = await activateScheduledDrafts(organisationId, nowMs);

    const queryText = organisationId
      ? `SELECT id, organisation_id, campaign_code, title, closing_date
         FROM campaigns
         WHERE organisation_id = $1 AND status = 'OPEN' AND closing_date IS NOT NULL`
      : `SELECT id, organisation_id, campaign_code, title, closing_date
         FROM campaigns
         WHERE status = 'OPEN' AND closing_date IS NOT NULL`;
    const params = organisationId ? [organisationId] : [];
    const openRes = await db.query(queryText, params);

    let closedCount = 0;

    for (const c of openRes.rows) {
      const closeDate = parseIstDateTime(c.closing_date, true);
      if (!closeDate || nowMs <= closeDate.getTime()) continue;

      const upd = await db.query(
        `UPDATE campaigns
         SET status = 'CLOSED',
             previous_status = 'OPEN',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'OPEN'`,
        [c.id]
      );

      if ((upd.rowCount ?? 1) > 0) {
        closedCount += 1;
        await db.query(
          `INSERT INTO activity_logs (organisation_id, user_id, action_type, description)
           VALUES ($1, NULL, 'CAMPAIGN_COMPLETED', $2)`,
          [
            c.organisation_id,
            `Consultation "${c.title}" (${c.campaign_code}) automatically completed upon reaching its end time (${formatIstDateTime(closeDate)}).`,
          ]
        ).catch(() => {});
      }
    }

    return openedCount + closedCount;
  } catch (err) {
    console.warn('Auto-complete expired campaigns check warning:', err.message);
    return 0;
  }
}
