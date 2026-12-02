import nodemailer from 'nodemailer';
import db from '../db.js';

let transporter = null;
let cachedSmtpSig = '';

function isSmtpConfigured() {
  return Boolean(
    process.env.SMTP_USER &&
    process.env.SMTP_USER.trim() &&
    process.env.SMTP_PASS &&
    process.env.SMTP_PASS.trim()
  );
}

function getTransporter({ forceIfCredentials = false } = {}) {
  const emailMode = process.env.EMAIL_MODE || 'capture';
  if (!forceIfCredentials && emailMode !== 'smtp') {
    return null;
  }
  if (!isSmtpConfigured()) {
    return null;
  }

  const host = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const secure = process.env.SMTP_SECURE === 'true';
  const user = process.env.SMTP_USER.trim();
  const pass = process.env.SMTP_PASS.trim();
  const sig = `${host}:${port}:${secure}:${user}:${pass}`;

  if (!transporter || cachedSmtpSig !== sig) {
    transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      pool: true,
      maxConnections: 3,
      maxMessages: 50,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
      auth: {
        user,
        pass,
      },
    });
    cachedSmtpSig = sig;
  }
  return transporter;
}

export function buildEmailContent(template, data) {
  const firstName = data.firstName || 'there';
  let subject = '';
  let body = '';

  switch (template) {
    case 'OTP':
      subject = 'Your PotentPolicy Verification Code';
      body = `Hello ${firstName},\n\nYour 6-digit verification code is:\n\n${data.otp}\n\nThis code will expire in 10 minutes. If you did not request this verification, please ignore this email.\n\n— The PotentPolicy Team`;
      break;

    case 'ORG_CODE':
      subject = `Account Created Successfully: ${data.orgName} on PotentPolicy`;
      body = `Hello ${firstName},\n\nCongratulations! Your Administrator account and organisation "${data.orgName}" have been successfully created on PotentPolicy.\n\nConfidential Organisation Code: ${data.orgCode}\nKeep this code safe and confidential. Your invited Campaign Managers and stakeholders will need this code when verifying their accounts.\n\nAdministrator Email: ${data.email || 'Your registered email'}\nGo to Dashboard: ${data.dashboardUrl || 'http://localhost:5173/dashboard'}\nLogin URL: ${data.loginUrl || 'http://localhost:5173/login'}\n\n— The PotentPolicy Team`;
      break;

    case 'MANAGER_INVITE': {
      const adminPart = data.adminName ? ` by your administrator ${data.adminName}` : '';
      subject = `You have been invited as a Campaign Manager for ${data.orgName}`;
      body = `Hello ${firstName},\n\nYou have been added as a Campaign Manager to the PotentPolicy platform${adminPart} for "${data.orgName}".\n\nPlease find your institutional details and account activation link below:\n\nOrganisation: ${data.orgName}\nOrganisation Code: ${data.orgCode}\nRole: Campaign Manager\nActivation Link: ${data.activationUrl || `http://localhost:5173/activate-manager?token=${data.token}`}\nInvitation Expiry: 7 days\n\nPlease click the activation link above to review your profile and set your secure password to complete your account activation. Once completed, you will be able to log in directly to your Campaign Manager dashboard.\n\n— The PotentPolicy Team`;
      break;
    }

    case 'STAKEHOLDER_ADDED': {
      const adminPart = data.adminName ? ` by your administrator ${data.adminName}` : '';
      subject = `You have been added to Potent policy system${adminPart}`;
      body = `Hello ${firstName},\n\nYou have been added to Potent policy system${adminPart} for "${data.orgName}".\n\nPlease find your stakeholder verification credentials below:\nStakeholder ID: ${data.userId}\nOrganisation Code: ${data.orgCode}\nVerification Link: ${data.verifyUrl || `http://localhost:5173/verify-stakeholder?userId=${encodeURIComponent(data.userId || '')}`}\n\nPlease click the verification link above (your Stakeholder ID will be automatically pre-filled) and enter your Organisation Code to confirm your enrollment as an Active stakeholder. Once submitted, you will receive confirmation that you are successfully registered and can close the tab.\n\nNote: If not confirmed within 4 days, unregistered records will be automatically discarded.\n\n— The PotentPolicy Team`;
      break;
    }

    case 'CAMPAIGN_INVITE':
      subject = `Consultation Invitation: ${data.title}`;
      body = `Hello ${firstName},\n\nYou are invited to share your perspectives in an active consultation campaign: "${data.title}".\n\nCampaign Code: ${data.campaignCode}\nClosing Date: ${data.closingDate}\nParticipation Link: ${data.participateUrl || `http://localhost:5173/participate?code=${data.campaignCode}`}\n\nYour responses are confidential and will help shape upcoming institutional policy.\n\n— The PotentPolicy Team`;
      break;

    case 'PASSWORD_RESET':
      subject = 'Reset Your PotentPolicy Password';
      body = `Hello ${firstName},\n\nWe received a request to reset your password for your PotentPolicy account (${data.email}).\n\nPlease find your password reset credentials and link below:\n\nRole: ${data.roleName || 'Member'}\nReset Link: ${data.resetUrl}\nLink Expiry: 1 hour\n\nPlease click the reset link above or open it in your browser to choose a new, secure password. Once saved, you can log in immediately with your new credentials.\n\nIf you did not make this request, you can safely disregard this email. Your existing password will remain secure and unchanged.\n\n— The PotentPolicy Team`;
      break;

    case 'CAMPAIGN_DELETION_REQUEST': {
      const reasonLine = data.reason && data.reason.trim() ? data.reason.trim() : 'No reason provided.';
      const statusLabel = (data.status || 'OPEN').toUpperCase();
      const statusWord = statusLabel === 'CLOSED' ? 'completed' : 'active';
      subject = `Campaign Deletion Request: ${data.title}`;
      const introLine = data.isMultiManager
        ? `Campaign Manager ${data.requesterName} has requested deletion of the shared ${statusWord} consultation campaign "${data.title}" (${data.orgName}).`
        : `Campaign Manager ${data.requesterName} has requested deletion of a ${statusWord} consultation campaign.`;
      body = `Hello ${firstName},\n\n${introLine}\n\nCampaign Title: ${data.title}\nCampaign Code: ${data.campaignCode}\nCurrent Status: ${statusLabel} (${data.responseCount || 0} response(s) recorded)\nReason for Deletion: ${reasonLine}\n\nOnly the Organisation Administrator can delete ${statusWord} consultations. Please review Campaign Code "${data.campaignCode}" under the All Campaigns tab if you wish to proceed.\n\n— The PotentPolicy Team`;
      break;
    }

    case 'CAMPAIGN_REVERTED_TO_DRAFT': {
      const handlingLine = data.clearHistorical
        ? 'Historical responses were cleared for fresh feedback submissions (any saved analysis snapshot remains preserved in Analysis History).'
        : 'Historical stakeholder responses and participant submission statuses were preserved.';
      subject = `Consultation Restarted (Reverted to Draft): ${data.title}`;
      body = `Hello ${firstName},\n\nCampaign Manager ${data.managerName}${data.managerEmail ? ` (${data.managerEmail})` : ''} has restarted a completed consultation campaign for "${data.orgName}" and reverted it back to DRAFT status.\n\nCampaign Title: ${data.title}\nCampaign Code: ${data.campaignCode}\nPrevious Status: ${data.previousStatus || 'CLOSED'}\nNew Status: DRAFT\nHistorical Feedback Handling: ${handlingLine}\nTimestamp: ${data.timestamp || `${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`}\n\nYou can review this campaign under the All Campaigns tab in your Administrator Portal.\n\n— The PotentPolicy Team`;
      break;
    }

    case 'OWNERSHIP_TRANSFER_PREV_ADMIN': {
      subject = `Administrator Ownership Transferred: ${data.orgName}`;
      body = `Hello ${firstName},\n\nOwnership of "${data.orgName}" on PotentPolicy has been transferred to ${data.newAdminName} (${data.newAdminEmail}).\n\nYour previous administrator account has been deleted as requested. All existing organisation records, campaigns, stakeholders, and activity history have been preserved.\n\n— The PotentPolicy Team`;
      break;
    }

    case 'OWNERSHIP_TRANSFER_NEW_ADMIN': {
      subject = `You Are Now the Organisation Administrator for ${data.orgName}`;
      body = `Hello ${firstName},\n\n${data.prevAdminName} (${data.prevAdminEmail}) has transferred Organisation Administrator ownership of "${data.orgName}"${data.orgCode ? ` (Organisation Code: ${data.orgCode})` : ''} to your account.\n\nYou can now sign in via the Administrator Portal using your email (${data.newAdminEmail}). All existing organisation details, campaigns, stakeholders, and recent activity remain intact.\n\nLogin URL: ${data.loginUrl || 'http://localhost:5173/login'}\n\n— The PotentPolicy Team`;
      break;
    }

    case 'OWNERSHIP_TRANSFER_NEW_ADMIN_VERIFY': {
      subject = `Verify Your Administrator Ownership for ${data.orgName}`;
      body = `Hello ${firstName},\n\n${data.prevAdminName} (${data.prevAdminEmail}) has assigned you as the new Organisation Administrator for "${data.orgName}" on PotentPolicy.\n\nTo verify your email and activate your Administrator account, please open the verification link below and enter your Organisation Code along with this 6-digit OTP:\n\nVerification Link: ${data.verifyUrl}\n6-Digit Verification OTP: ${data.otp}\nTime Limit: Valid for 24 hours${data.expiresAtText ? ` (until ${data.expiresAtText})` : ''}\n\nNote: Ownership transfer and removal of the previous administrator account will only complete after you finish this verification within the time limit. All existing organisation details, campaigns, stakeholders, and activity history will be preserved.\n\n— The PotentPolicy Team`;
      break;
    }

    case 'MANAGER_ACCOUNT_DELETED': {
      subject = `Campaign Manager Account Deleted: ${data.managerName}`;
      body = `Hello ${firstName},\n\nCampaign Manager ${data.managerName} (${data.managerEmail}) has deleted their account from "${data.orgName}".\n\nAll existing company data, campaigns, stakeholders, and activity history remain preserved in your organisation workspace.\n\n— The PotentPolicy Team`;
      break;
    }

    case 'ANALYSIS_SHARED': {
      subject = `Analysis Report Shared: ${data.campaignTitle} (${data.campaignCode})`;
      body = `Hello ${firstName},\n\n${data.sharedByName} has shared the consultation analysis report for "${data.campaignTitle}" (${data.campaignCode}) under "${data.orgName}".\n\nView Analysis Link: ${data.shareUrl}\nLink Validity: ${data.expiresAtText || '7 days'}\n\nTo access the report, open the link above and enter your Organisation Code along with your account password.\n\n— The PotentPolicy Team`;
      break;
    }

    default:
      subject = data.subject || 'PotentPolicy Notification';
      body = `Hello ${firstName},\n\n${data.message || ''}\n\n— The PotentPolicy Team`;
  }

  return { subject, body };
}

/**
 * Dispatches an email according to a per-recipient deliveryMode ('POTENTMAIL' | 'BOTH')
 * and returns separate delivery statuses for PotentMail and real SMTP delivery.
 */
export async function sendEmailDetailed({ to, firstName, template, data = {}, deliveryMode = 'POTENTMAIL' }) {
  const mode = String(deliveryMode || 'POTENTMAIL').toUpperCase() === 'BOTH' ? 'BOTH' : 'POTENTMAIL';
  const emailData = { ...data, firstName: firstName || data.firstName };
  const { subject, body } = buildEmailContent(template, emailData);

  let potentmailStatus = 'FAILED';
  try {
    await db.query(
      'INSERT INTO dev_emails (to_email, subject, body, template) VALUES ($1, $2, $3, $4)',
      [to, subject, body, template]
    );
    potentmailStatus = 'SENT';
    console.log(`[Email Captured in PotentMail] To: ${to} | Subject: ${subject} | Template: ${template}`);
  } catch (err) {
    console.error('[PotentMail Capture Error]', err.message);
  }

  let realEmailStatus = mode === 'BOTH' ? 'PENDING' : 'NOT_APPLICABLE';
  let realEmailError = null;

  if (mode === 'BOTH') {
    const mailer = getTransporter({ forceIfCredentials: true });
    if (!mailer) {
      realEmailStatus = 'NOT_CONFIGURED';
      realEmailError = 'Gmail SMTP credentials (SMTP_USER / SMTP_PASS) are not configured in server/.env.';
      console.warn(`[Real Email Not Configured] To: ${to} | ${realEmailError}`);
    } else {
      try {
        const senderAddr = (process.env.EMAIL_FROM || '').trim() || `"PotentPolicy" <${process.env.SMTP_USER.trim()}>`;
        await mailer.sendMail({
          from: senderAddr,
          to,
          subject,
          text: body,
        });
        realEmailStatus = 'SENT';
        console.log(`[Real Email Sent via SMTP] To: ${to} | Subject: ${subject}`);
      } catch (smtpErr) {
        realEmailStatus = 'FAILED';
        realEmailError = smtpErr.message || 'SMTP delivery failed.';
        console.error(`[Real Email Send Failed] To: ${to} |`, realEmailError);
      }
    }
  }

  return {
    deliveryMode: mode,
    potentmailStatus,
    realEmailStatus,
    realEmailError,
  };
}

/**
 * Sends an email asynchronously. Email failures NEVER fail the main request.
 */
export async function sendEmail({ to, firstName, template, data = {} }) {
  try {
    const emailData = { ...data, firstName: firstName || data.firstName };
    const { subject, body } = buildEmailContent(template, emailData);
    const emailMode = process.env.EMAIL_MODE || 'capture';

    if (emailMode === 'smtp') {
      const mailer = getTransporter();
      if (mailer) {
        await mailer.sendMail({
          from: process.env.EMAIL_FROM || '"PotentPolicy" <noreply@potentpolicy.com>',
          to,
          subject,
          text: body,
        });
        console.log(`[Email Sent via SMTP] To: ${to} | Subject: ${subject}`);
        return true;
      }
    }

    // Default 'capture' mode: save to dev_emails table
    await db.query(
      'INSERT INTO dev_emails (to_email, subject, body, template) VALUES ($1, $2, $3, $4)',
      [to, subject, body, template]
    );
    console.log(`[Email Captured in Outbox] To: ${to} | Subject: ${subject} | Template: ${template}`);
    return true;
  } catch (err) {
    console.error('[Email Send Error (Ignored)]', err.message);
    return false;
  }
}

export default {
  sendEmail,
  sendEmailDetailed,
  buildEmailContent,
};
