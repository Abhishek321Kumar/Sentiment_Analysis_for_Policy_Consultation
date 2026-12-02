import React, { useState, useEffect, useRef } from 'react';
import {
  Users,
  CheckCircle2,
  Clock,
  Sparkles,
  Zap,
  Play,
  RotateCcw,
  Settings,
  ChevronRight,
  ShieldCheck,
  AlertCircle,
  FileText,
  Send,
  Eye,
  ExternalLink,
  Bot,
  RefreshCw,
  X,
  Key,
  Search,
} from 'lucide-react';
import {
  fetchEmails,
  fetchStakeholderStatuses,
  fetchLiveCampaignInvites,
  verifyStakeholder,
  verifyStakeholdersBatch,
  fetchTokenDetails,
  submitFeedback,
  deleteEmail,
} from './services/api.js';
import {
  ARCHETYPES,
  SENTIMENT_BIAS_MODES,
  normalizeSentimentBias,
  assignStakeholderPersona,
  generateOfflineAnswer,
  generateAIAnswer,
} from './services/personaEngine.js';

export default function App() {
  const [emails, setEmails] = useState([]);
  const [loadingEmails, setLoadingEmails] = useState(false);
  const [activeTab, setActiveTab] = useState('campaigns'); // 'campaigns' | 'registration' | 'logs'
  const [statusMessage, setStatusMessage] = useState(null);

  // Settings & Sentiment Ratio Bias
  const [geminiApiKey, setGeminiApiKey] = useState(() => localStorage.getItem('potentsim_gemini_key') || '');
  const [useAI, setUseAI] = useState(() => localStorage.getItem('potentsim_use_ai') === 'true');
  const [sentimentBias, setSentimentBias] = useState(() =>
    normalizeSentimentBias(localStorage.getItem('potentsim_sentiment_bias') || 'POSITIVE')
  );
  const [showSettingsModal, setShowSettingsModal] = useState(false);

  // Dismissed Campaign Codes (manually removed from simulation workspace)
  const [dismissedCodes, setDismissedCodes] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('potentsim_dismissed_codes') || '[]');
    } catch {
      return [];
    }
  });

  // Registration State
  const [verifyingMap, setVerifyingMap] = useState({});
  const [verifiedIds, setVerifiedIds] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('potentsim_verified_ids') || '[]');
    } catch {
      return [];
    }
  });
  const [liveStatusMap, setLiveStatusMap] = useState(null); // Live DB status map by email::orgCode & userId::orgCode
  const [liveDbStatuses, setLiveDbStatuses] = useState([]); // Full live stakeholder list from DB directory
  const [orgDirectory, setOrgDirectory] = useState([]); // Organisations list from DB
  const [selectedOrgFilter, setSelectedOrgFilter] = useState('ALL'); // 'ALL' | orgCode
  const [liveDbCampaigns, setLiveDbCampaigns] = useState([]); // Live OPEN campaigns & participant tokens from DB
  const [liveCampaignsLoaded, setLiveCampaignsLoaded] = useState(false);
  const [syncServerOutdated, setSyncServerOutdated] = useState(false);
  const [selectedRegKeys, setSelectedRegKeys] = useState([]); // Array of unique regKeys selected via checkbox
  const [selectedCampTokens, setSelectedCampTokens] = useState({}); // { [campaignCode]: token[] }
  const [regSearch, setRegSearch] = useState('');
  const [regStatusFilter, setRegStatusFilter] = useState('ALL'); // 'ALL' | 'PENDING' | 'VERIFIED'
  const [batchVerifying, setBatchVerifying] = useState(false);
  const [verifyProgress, setVerifyProgress] = useState({ current: 0, total: 0 });

  // Campaign Simulation State
  const [campaignDetailsMap, setCampaignDetailsMap] = useState({});
  const campaignDetailsRef = useRef(campaignDetailsMap);
  useEffect(() => {
    campaignDetailsRef.current = campaignDetailsMap;
  }, [campaignDetailsMap]);
  const [simulatingMap, setSimulatingMap] = useState({});
  const [batchSimulating, setBatchSimulating] = useState(false);
  const [batchProgress, setBatchProgress] = useState({ current: 0, total: 0, campaignCode: null });

  // Inspection / Preview Modal
  const [previewData, setPreviewData] = useState(null);
  const [showPreviewModal, setShowPreviewModal] = useState(false);

  // Activity Logs
  const [activityLogs, setActivityLogs] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('potentsim_activity_logs') || '[]');
    } catch {
      return [];
    }
  });

  const pollIntervalRef = useRef(null);

  // Save state helpers
  const recordLog = (type, title, details = {}) => {
    const entry = {
      id: Date.now() + Math.random(),
      timestamp: new Date().toLocaleTimeString(),
      type,
      title,
      details,
    };
    setActivityLogs(prev => {
      const updated = [entry, ...prev].slice(0, 50);
      try {
        localStorage.setItem('potentsim_activity_logs', JSON.stringify(updated));
      } catch {}
      return updated;
    });
  };

  const markVerified = userId => {
    setVerifiedIds(prev => {
      const updated = Array.from(new Set([...prev, userId]));
      try {
        localStorage.setItem('potentsim_verified_ids', JSON.stringify(updated));
      } catch {}
      return updated;
    });
  };

  // ── 1. Auto-polling emails & live stakeholder DB statuses ──
  const refreshEmails = async (silent = false) => {
    if (!silent) setLoadingEmails(true);
    try {
      const [list, statusRes, liveCampaigns] = await Promise.all([
        fetchEmails(),
        fetchStakeholderStatuses().catch(() => ({ outdated: false, statuses: null })),
        fetchLiveCampaignInvites().catch(() => null),
      ]);
      setEmails(list);
      setSyncServerOutdated(Boolean(statusRes?.outdated));
      if (Array.isArray(liveCampaigns)) {
        setLiveDbCampaigns(liveCampaigns);
        setLiveCampaignsLoaded(true);
      }
      if (Array.isArray(statusRes?.organisations)) {
        setOrgDirectory(statusRes.organisations);
      }
      const statuses = statusRes?.statuses;
      if (Array.isArray(statuses)) {
        setLiveDbStatuses(statuses);
        const nextMap = {};
        for (const s of statuses) {
          const emailKey = `${(s.email || '').toLowerCase()}::${(s.org_code || '').toUpperCase()}`;
          nextMap[emailKey] = s;
          if (s.employee_id) {
            const empKey = `ID:${s.employee_id.toUpperCase()}::${(s.org_code || '').toUpperCase()}`;
            if (!nextMap[empKey]) nextMap[empKey] = s;
          }
        }
        setLiveStatusMap(nextMap);
      }
    } catch (err) {
      console.warn('Failed to poll emails:', err.message);
    } finally {
      if (!silent) setLoadingEmails(false);
    }
  };

  useEffect(() => {
    refreshEmails();
    pollIntervalRef.current = setInterval(() => {
      refreshEmails(true);
    }, 3000);
    return () => clearInterval(pollIntervalRef.current);
  }, []);

  // ── 2. Sync Directory Stakeholder Registrations (Live DB Directory + Email Outbox Fallback) ──
  const parsedRegistrations = React.useMemo(() => {
    const regEmails = emails.filter(e => e.template === 'STAKEHOLDER_ADDED');
    const emailMetaMap = new Map();

    for (const em of regEmails) {
      const body = em.body || '';
      const userIdMatch = body.match(/Stakeholder ID:\s*([^\r\n]+)/i);
      const orgCodeMatch = body.match(/Organisation Code:\s*([^\r\n]+)/i);
      const firstNameMatch = body.match(/Hello\s+([^,]+),/i);
      const orgCode = orgCodeMatch ? orgCodeMatch[1].trim().toUpperCase() : '';
      const emailLower = (em.to_email || '').trim().toLowerCase();
      const userId = userIdMatch ? userIdMatch[1].trim() : '';
      if (orgCode && emailLower && !emailMetaMap.has(`${emailLower}::${orgCode}`)) {
        emailMetaMap.set(`${emailLower}::${orgCode}`, {
          emailId: em.id,
          sentAt: em.sent_at,
          firstName: firstNameMatch ? firstNameMatch[1].trim() : 'Stakeholder',
          userId,
        });
      }
      if (orgCode && userId && !emailMetaMap.has(`ID:${userId.toUpperCase()}::${orgCode}`)) {
        emailMetaMap.set(`ID:${userId.toUpperCase()}::${orgCode}`, {
          emailId: em.id,
          sentAt: em.sent_at,
          firstName: firstNameMatch ? firstNameMatch[1].trim() : 'Stakeholder',
          userId,
        });
      }
    }

    const list = [];
    const seenKeys = new Set();

    // Primary source: live database directory so imported/existing unregistered stakeholders always appear
    for (const s of liveDbStatuses || []) {
      const orgCode = (s.org_code || '').toUpperCase().trim();
      if (!orgCode) continue;
      const toEmail = (s.email || '').trim();
      const userId = (s.employee_id || s.email || String(s.id || '')).trim();
      const regKey = `${(toEmail || userId).toLowerCase()}::${orgCode}`;
      if (seenKeys.has(regKey)) continue;
      seenKeys.add(regKey);

      const emailMeta =
        emailMetaMap.get(`${toEmail.toLowerCase()}::${orgCode}`) ||
        (s.employee_id ? emailMetaMap.get(`ID:${s.employee_id.toUpperCase()}::${orgCode}`) : null);

      const firstName = s.first_name || emailMeta?.firstName || 'Stakeholder';
      const fullName =
        `${s.first_name || ''} ${s.last_name && s.last_name !== '-' ? s.last_name : ''}`.trim() || firstName;
      const isVerified = s.is_active === true || (s.status || '').toUpperCase() === 'ACTIVE';

      list.push({
        regKey,
        emailId: emailMeta?.emailId || `db-sh-${s.id}`,
        toEmail,
        firstName,
        fullName,
        department: s.department || '',
        userId,
        orgCode,
        sentAt: emailMeta?.sentAt || s.created_at || null,
        isVerified,
      });
    }

    // Fallback: include any email-only registration records if DB sync hasn't populated them
    for (const em of regEmails) {
      const body = em.body || '';
      const userIdMatch = body.match(/Stakeholder ID:\s*([^\r\n]+)/i);
      const orgCodeMatch = body.match(/Organisation Code:\s*([^\r\n]+)/i);
      const firstNameMatch = body.match(/Hello\s+([^,]+),/i);

      if (userIdMatch && orgCodeMatch) {
        const userId = userIdMatch[1].trim();
        const orgCode = orgCodeMatch[1].trim().toUpperCase();
        const toEmail = (em.to_email || '').trim();
        const regKey = `${(toEmail || userId).toLowerCase()}::${orgCode}`;

        if (seenKeys.has(regKey)) continue;
        seenKeys.add(regKey);

        const firstName = firstNameMatch ? firstNameMatch[1].trim() : 'Stakeholder';
        const dbRec = liveStatusMap
          ? (liveStatusMap[regKey] || liveStatusMap[`ID:${userId.toUpperCase()}::${orgCode}`])
          : null;

        const fullName = dbRec
          ? `${dbRec.first_name || ''} ${dbRec.last_name && dbRec.last_name !== '-' ? dbRec.last_name : ''}`.trim() || firstName
          : firstName;

        const isVerified = dbRec
          ? (dbRec.is_active === true || (dbRec.status || '').toUpperCase() === 'ACTIVE')
          : verifiedIds.includes(userId);

        list.push({
          regKey,
          emailId: em.id,
          toEmail,
          firstName,
          fullName,
          department: dbRec?.department || '',
          userId,
          orgCode,
          sentAt: em.sent_at,
          isVerified,
        });
      }
    }

    // Always sort unverified/pending stakeholders to the top and verified stakeholders down to the bottom
    return list.sort((a, b) => {
      if (a.isVerified !== b.isVerified) {
        return a.isVerified ? 1 : -1;
      }
      const aTime = a.sentAt ? new Date(a.sentAt).getTime() : 0;
      const bTime = b.sentAt ? new Date(b.sentAt).getTime() : 0;
      return bTime - aTime;
    });
  }, [emails, verifiedIds, liveStatusMap, liveDbStatuses]);

  const orgOptions = React.useMemo(() => {
    const map = new Map();
    for (const o of orgDirectory || []) {
      const code = (o.org_code || '').toUpperCase().trim();
      if (code) map.set(code, o.name || code);
    }
    for (const c of liveDbCampaigns || []) {
      const code = (c.orgCode || '').toUpperCase().trim();
      if (code && !map.has(code)) map.set(code, c.orgName || code);
    }
    for (const r of parsedRegistrations) {
      const code = (r.orgCode || '').toUpperCase().trim();
      if (code && !map.has(code)) map.set(code, code);
    }
    return Array.from(map.entries()).map(([orgCode, orgName]) => ({ orgCode, orgName }));
  }, [orgDirectory, liveDbCampaigns, parsedRegistrations]);

  const orgFilteredRegistrations = React.useMemo(() => {
    if (selectedOrgFilter === 'ALL') return parsedRegistrations;
    return parsedRegistrations.filter(r => r.orgCode === selectedOrgFilter);
  }, [parsedRegistrations, selectedOrgFilter]);

  const pendingRegistrations = React.useMemo(
    () => orgFilteredRegistrations.filter(r => !r.isVerified),
    [orgFilteredRegistrations]
  );

  // Filtered registration list for Tab 2
  const filteredRegistrations = React.useMemo(() => {
    const q = regSearch.trim().toLowerCase();
    return orgFilteredRegistrations.filter(r => {
      if (regStatusFilter === 'PENDING' && r.isVerified) return false;
      if (regStatusFilter === 'VERIFIED' && !r.isVerified) return false;
      if (q) {
        return (
          r.fullName.toLowerCase().includes(q) ||
          r.toEmail.toLowerCase().includes(q) ||
          r.userId.toLowerCase().includes(q) ||
          r.orgCode.toLowerCase().includes(q) ||
          (r.department || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [orgFilteredRegistrations, regSearch, regStatusFilter]);

  const filteredPendingRegistrations = React.useMemo(
    () => filteredRegistrations.filter(r => !r.isVerified),
    [filteredRegistrations]
  );

  const effectiveSelectedRegKeys = React.useMemo(() => {
    const pendingKeySet = new Set(pendingRegistrations.map(r => r.regKey));
    return selectedRegKeys.filter(k => pendingKeySet.has(k));
  }, [selectedRegKeys, pendingRegistrations]);

  // ── 3. Parse Campaign Invitation Emails (CAMPAIGN_INVITE) + Live DB Open Campaigns ──
  const parsedCampaignInvites = React.useMemo(() => {
    const inviteEmails = emails.filter(e => e.template === 'CAMPAIGN_INVITE');
    const campaignsByCode = {};
    const liveCodesSet = new Set((liveDbCampaigns || []).map(c => c.campaignCode).filter(Boolean));

    // Populate from live DB OPEN & non-expired campaigns across all organisations
    for (const liveCamp of liveDbCampaigns || []) {
      const code = liveCamp.campaignCode;
      if (!code) continue;
      campaignsByCode[code] = {
        campaignCode: code,
        title: liveCamp.title || 'Policy Consultation',
        orgCode: (liveCamp.orgCode || '').toUpperCase(),
        orgName: liveCamp.orgName || '',
        closingDate: liveCamp.closingDate || '',
        participants: [],
      };
      for (const p of liveCamp.participants || []) {
        if (p.token && !campaignsByCode[code].participants.some(existing => existing.token === p.token)) {
          campaignsByCode[code].participants.push({
            emailId: p.emailId,
            toEmail: p.toEmail,
            token: p.token,
            firstName: p.firstName,
            sentAt: p.sentAt,
            submissionStatus: p.submissionStatus,
          });
        }
      }
    }

    for (const em of inviteEmails) {
      const body = em.body || '';
      const subject = em.subject || '';
      const campCodeMatch = body.match(/Campaign Code:\s*([A-Z0-9]+)/i);
      const tokenMatch = body.match(/token=([a-f0-9]+)/i);
      const titleMatch = subject.replace('Consultation Invitation: ', '').trim();
      const closingDateMatch = body.match(/Closing Date:\s*([^\r\n]+)/i);
      const nameMatch = body.match(/Hello\s+([^,\r\n]+),/i);
      const parsedFirstName = nameMatch ? nameMatch[1].trim() : '';

      if (campCodeMatch && tokenMatch) {
        const code = campCodeMatch[1].trim();
        // Once live DB open campaigns have loaded, ignore expired/closed/draft email leftovers
        if (liveCampaignsLoaded && !liveCodesSet.has(code)) {
          continue;
        }
        const token = tokenMatch[1].trim();
        const title = titleMatch || 'Policy Consultation';
        const closingDate = closingDateMatch ? closingDateMatch[1].trim() : '';

        if (!campaignsByCode[code]) {
          campaignsByCode[code] = {
            campaignCode: code,
            title,
            closingDate,
            participants: [],
          };
        }

        // Avoid duplicate token entries
        if (!campaignsByCode[code].participants.some(p => p.token === token)) {
          campaignsByCode[code].participants.push({
            emailId: em.id,
            toEmail: em.to_email,
            token,
            firstName: parsedFirstName,
            sentAt: em.sent_at,
          });
        }
      }
    }

    return Object.values(campaignsByCode);
  }, [emails, liveDbCampaigns, liveCampaignsLoaded]);

  // ── Sync / poll token details for consultation participants ──
  // Regularly queries participant tokens so PotentSim immediately detects:
  // 1. When a consultation transitions from DRAFT to OPEN
  // 2. When a stakeholder manually submits their feedback in PotentPolicy
  const syncParticipantTokens = React.useCallback(async (force = false) => {
    if (!parsedCampaignInvites || parsedCampaignInvites.length === 0) return;

    const currentMap = campaignDetailsRef.current || {};
    const pendingParticipants = [];
    for (const camp of parsedCampaignInvites) {
      for (const p of camp.participants) {
        const existing = currentMap[p.token];
        const dbPendingReset = existing && (existing.alreadySubmitted || existing.submission_status === 'SUBMITTED') && p.submissionStatus === 'PENDING';
        if (!force && !dbPendingReset && existing && (existing.alreadySubmitted || existing.submission_status === 'SUBMITTED')) {
          continue;
        }
        pendingParticipants.push(p);
      }
    }

    const CHUNK_SIZE = 8;
    for (let i = 0; i < pendingParticipants.length; i += CHUNK_SIZE) {
      const chunk = pendingParticipants.slice(i, i + CHUNK_SIZE);
      const updates = await Promise.all(
        chunk.map(async p => {
          try {
            const data = await fetchTokenDetails(p.token);
            return [p.token, data];
          } catch (err) {
            const errMsg = (err.message || '').toLowerCase();
            let inferredStatus = err.status || null;
            if (errMsg.includes('draft') || errMsg.includes('not yet been published')) {
              inferredStatus = 'DRAFT';
            } else if (errMsg.includes('deleted') || errMsg.includes('no longer available') || errMsg.includes('invalid or expired')) {
              inferredStatus = 'DELETED';
            } else if (errMsg.includes('closed') || errMsg.includes('expired')) {
              inferredStatus = 'CLOSED';
            }

            const isAlreadySub = errMsg.includes('already submitted') || err.data?.alreadySubmitted;
            const prevEntry = currentMap[p.token];
            return [
              p.token,
              {
                error: isAlreadySub ? null : err.message,
                status: inferredStatus || (isAlreadySub ? 'OPEN' : null),
                alreadySubmitted: isAlreadySub,
                submission_status: isAlreadySub ? 'SUBMITTED' : (prevEntry?.submission_status || 'PENDING'),
                stakeholder: err.data?.stakeholder || prevEntry?.stakeholder || null,
                campaign: err.data?.campaign || prevEntry?.campaign || null,
              },
            ];
          }
        })
      );

      if (updates.length > 0) {
        setCampaignDetailsMap(prev => {
          const next = { ...prev };
          for (const [token, val] of updates) {
            next[token] = val;
          }
          return next;
        });
      }
    }
  }, [parsedCampaignInvites]);

  // Initial and reactive fetch of token details
  useEffect(() => {
    syncParticipantTokens(false);
  }, [parsedCampaignInvites]);

  // Periodic polling interval to detect live manual submissions and campaign status changes
  useEffect(() => {
    const tokenPollTimer = setInterval(() => {
      syncParticipantTokens(false);
    }, 4000);
    return () => clearInterval(tokenPollTimer);
  }, [syncParticipantTokens]);

  const dismissCampaign = (code) => {
    setDismissedCodes(prev => {
      const updated = Array.from(new Set([...prev, code]));
      try {
        localStorage.setItem('potentsim_dismissed_codes', JSON.stringify(updated));
      } catch {}
      return updated;
    });
    setStatusMessage({ type: 'info', text: `Campaign (${code}) dismissed from simulation workspace.` });
  };

  // ── Filter: STRICTLY SHOW ONLY ACTIVE (OPEN) CONSULTATIONS (scoped by selectedOrgFilter) ──
  // Only campaigns verified as OPEN and accepting stakeholder responses appear in the active simulation view
  const activeCampaigns = React.useMemo(() => {
    return parsedCampaignInvites.filter(camp => {
      // 0. Selected organisation filter
      if (selectedOrgFilter !== 'ALL' && camp.orgCode && camp.orgCode !== selectedOrgFilter) {
        return false;
      }
      // 1. Manually dismissed by user (unless it has pending unsubmitted participants in liveDbCampaigns)
      const isLiveOpenInDb = (liveDbCampaigns || []).some(
        lc => lc.campaignCode === camp.campaignCode && (lc.participants || []).some(lp => lp.submissionStatus !== 'SUBMITTED')
      );
      if (dismissedCodes.includes(camp.campaignCode) && !isLiveOpenInDb) return false;

      const participants = camp.participants;
      if (participants.length === 0) return false;

      // If the backend live DB explicitly reports this campaign as OPEN right now, always show it
      if ((liveDbCampaigns || []).some(lc => lc.campaignCode === camp.campaignCode)) {
        return true;
      }

      // 2. Inspect participant token verification states
      let hasConfirmedOpen = false;
      let hasDraft = false;
      let hasClosed = false;
      let hasDeleted = false;
      let loadedCount = 0;

      for (const p of participants) {
        const det = campaignDetailsMap[p.token];
        if (!det) continue;
        loadedCount++;

        const err = (det.error || '').toLowerCase();
        const status = (det.campaign?.status || det.status || '').toUpperCase();

        // If token loaded valid consultation questions/campaign metadata, or alreadySubmitted,
        // or explicitly reports status 'OPEN': it is guaranteed OPEN & ACTIVE!
        const isValidOpenData = !det.error && (det.campaign || det.questions || det.stakeholder);
        if (isValidOpenData || status === 'OPEN' || det.alreadySubmitted) {
          hasConfirmedOpen = true;
          break; // Confirmed open!
        }

        if (status === 'DRAFT' || err.includes('draft') || err.includes('not yet been published')) {
          hasDraft = true;
        } else if (status === 'CLOSED' || (err.includes('closed') && !err.includes('link'))) {
          hasClosed = true;
        } else if (status === 'DELETED') {
          hasDeleted = true;
        }
      }

      // If at least one participant confirms the campaign is OPEN, display it!
      if (hasConfirmedOpen) {
        return true;
      }

      // Only hide if ALL loaded participants confirm it is DRAFT, CLOSED, or DELETED
      if (loadedCount > 0) {
        if (hasDraft || hasClosed || hasDeleted) {
          return false;
        }
      }

      return true;
    });
  }, [parsedCampaignInvites, campaignDetailsMap, dismissedCodes, selectedOrgFilter, liveDbCampaigns]);

  // ── 4. Stakeholder Auto-Registration Handlers (Single, Selected Batch, All Pending) ──
  const toggleRegSelection = regKey => {
    setSelectedRegKeys(prev => {
      const pendingKeySet = new Set(pendingRegistrations.map(r => r.regKey));
      const clean = prev.filter(k => pendingKeySet.has(k));
      return clean.includes(regKey) ? clean.filter(k => k !== regKey) : [...clean, regKey];
    });
  };

  const toggleAllVisiblePending = () => {
    const visibleKeys = filteredPendingRegistrations.map(r => r.regKey);
    if (visibleKeys.length === 0) return;
    const allSelected = visibleKeys.every(k => effectiveSelectedRegKeys.includes(k));
    if (allSelected) {
      setSelectedRegKeys(prev => prev.filter(k => !visibleKeys.includes(k)));
    } else {
      setSelectedRegKeys(prev => Array.from(new Set([...prev, ...visibleKeys])));
    }
  };

  const selectNextPendingBatch = count => {
    setSelectedRegKeys(prev => {
      const pendingKeySet = new Set(pendingRegistrations.map(r => r.regKey));
      const cleanSelected = prev.filter(k => pendingKeySet.has(k));
      const selectedSet = new Set(cleanSelected);
      const picked = filteredPendingRegistrations
        .filter(r => !selectedSet.has(r.regKey))
        .slice(0, count)
        .map(r => r.regKey);
      return picked.length > 0 ? [...cleanSelected, ...picked] : cleanSelected;
    });
  };

  const handleVerifySingle = async reg => {
    setVerifyingMap(prev => ({ ...prev, [reg.regKey]: true }));
    try {
      const res = await verifyStakeholder({ userId: reg.toEmail || reg.userId, orgCode: reg.orgCode });
      markVerified(reg.userId);
      recordLog('VERIFY_SUCCESS', `Verified Stakeholder ${reg.fullName} (${reg.toEmail})`, {
        userId: reg.userId,
        orgCode: reg.orgCode,
        message: res.message,
      });
      await refreshEmails(true);
      setStatusMessage({ type: 'success', text: `Verified ${reg.fullName} successfully!` });
    } catch (err) {
      recordLog('VERIFY_FAILED', `Failed to verify ${reg.toEmail}`, { error: err.message });
      setStatusMessage({ type: 'error', text: err.message });
    } finally {
      setVerifyingMap(prev => ({ ...prev, [reg.regKey]: false }));
    }
  };

  const runBatchVerification = async (targetList, label) => {
    if (!targetList || targetList.length === 0) return;
    setBatchVerifying(true);
    setVerifyProgress({ current: 0, total: targetList.length });
    setStatusMessage({
      type: 'info',
      text: `Verifying ${targetList.length} ${label} stakeholder(s)...`,
    });

    let successCount = 0;
    let failCount = 0;
    const verifiedTargetKeys = [];

    try {
      const batchRes = await verifyStakeholdersBatch(
        targetList.map(reg => ({
          userId: reg.toEmail || reg.userId,
          orgCode: reg.orgCode,
        }))
      );
      successCount = Number(batchRes.verifiedCount || 0);
      failCount = Number(batchRes.failedCount || 0);

      const matchedSet = new Set(
        (batchRes.matchedStakeholders || []).map(
          s => `${(s.email || '').toLowerCase()}::${(s.employeeId || '').toUpperCase()}`
        )
      );
      const verifiedUserIds = [];
      for (const reg of targetList) {
        const emailLower = (reg.toEmail || '').toLowerCase();
        const empUpper = (reg.userId || '').toUpperCase();
        if (
          matchedSet.size === 0 ||
          matchedSet.has(`${emailLower}::${empUpper}`) ||
          (batchRes.matchedStakeholders || []).some(
            s => s.email === emailLower || (empUpper && s.employeeId === empUpper)
          )
        ) {
          verifiedUserIds.push(reg.userId);
          verifiedTargetKeys.push(reg.regKey);
        }
      }
      if (verifiedUserIds.length > 0) {
        setVerifiedIds(prev => {
          const updated = Array.from(new Set([...prev, ...verifiedUserIds]));
          try {
            localStorage.setItem('potentsim_verified_ids', JSON.stringify(updated));
          } catch {}
          return updated;
        });
      }
      setVerifyProgress({ current: targetList.length, total: targetList.length });
      recordLog('VERIFY_SUCCESS', `Batch verified ${successCount} ${label} stakeholder(s)`, {
        totalRequested: targetList.length,
        verifiedCount: successCount,
        failedCount: failCount,
      });
    } catch (batchErr) {
      // Fallback to sequential verification only if dev batch endpoint is unavailable
      if (batchErr?.status === 404) {
        const CONCURRENCY = 5;
        for (let i = 0; i < targetList.length; i += CONCURRENCY) {
          const batch = targetList.slice(i, i + CONCURRENCY);
          await Promise.all(
            batch.map(async reg => {
              setVerifyingMap(prev => ({ ...prev, [reg.regKey]: true }));
              try {
                await verifyStakeholder({ userId: reg.toEmail || reg.userId, orgCode: reg.orgCode });
                markVerified(reg.userId);
                verifiedTargetKeys.push(reg.regKey);
                successCount++;
                recordLog('VERIFY_SUCCESS', `Auto-registered ${reg.fullName} (${reg.toEmail})`, {
                  userId: reg.userId,
                  orgCode: reg.orgCode,
                });
              } catch (err) {
                failCount++;
                recordLog('VERIFY_FAILED', `Failed auto-register for ${reg.toEmail}`, { error: err.message });
              } finally {
                setVerifyingMap(prev => ({ ...prev, [reg.regKey]: false }));
              }
            })
          );
          setVerifyProgress({ current: Math.min(i + CONCURRENCY, targetList.length), total: targetList.length });
        }
      } else {
        failCount = targetList.length;
        recordLog('VERIFY_FAILED', `Batch verification failed`, { error: batchErr.message });
      }
    }

    if (verifiedTargetKeys.length > 0) {
      const doneSet = new Set(verifiedTargetKeys);
      setSelectedRegKeys(prev => prev.filter(k => !doneSet.has(k)));
    }

    await refreshEmails(true);
    setBatchVerifying(false);
    setStatusMessage({
      type: failCount > 0 ? (successCount > 0 ? 'info' : 'error') : 'success',
      text: failCount > 0
        ? `Verified ${successCount} of ${targetList.length} stakeholders (${failCount} failed).`
        : `Successfully verified and activated ${successCount} stakeholder(s)!`,
    });
  };

  const handleVerifySelected = async () => {
    const selectedSet = new Set(effectiveSelectedRegKeys);
    const targets = pendingRegistrations.filter(r => selectedSet.has(r.regKey));
    await runBatchVerification(targets, 'selected');
  };

  const handleVerifyAllPending = async () => {
    await runBatchVerification(pendingRegistrations, 'pending');
  };

  // ── 5. Feedback Simulation Generation & Submission ──
  const prepareAnswersForToken = async (token, details) => {
    const { campaign, stakeholder, questions } = details;
    const enrichedStakeholder = { ...(stakeholder || {}), token };
    const persona = assignStakeholderPersona(enrichedStakeholder);

    const answers = [];
    for (const q of questions) {
      let val;
      if (useAI && geminiApiKey.trim()) {
        val = await generateAIAnswer(geminiApiKey, q, enrichedStakeholder, persona, campaign, sentimentBias);
      } else {
        val = generateOfflineAnswer(q, enrichedStakeholder, persona, campaign, sentimentBias);
      }

      answers.push({
        questionId: q.id,
        questionText: q.questionText,
        questionType: q.questionType,
        value: val,
      });
    }

    return { persona, answers };
  };

  const handleSimulateSingle = async (token, details) => {
    if (!details || details.error) return;
    setSimulatingMap(prev => ({ ...prev, [token]: true }));

    try {
      const { persona, answers } = await prepareAnswersForToken(token, details);

      const res = await submitFeedback(token, answers);

      // Update map to mark submitted
      setCampaignDetailsMap(prev => ({
        ...prev,
        [token]: { ...prev[token], alreadySubmitted: true },
      }));

      const stName = `${details.stakeholder?.first_name || details.stakeholder?.firstName || 'Stakeholder'} ${details.stakeholder?.last_name || details.stakeholder?.lastName || ''}`.trim();
      const stFirst = details.stakeholder?.first_name || details.stakeholder?.firstName || 'Stakeholder';
      const stDesig = details.stakeholder?.designation || 'Member';

      recordLog('SUBMIT_SUCCESS', `Submitted feedback for ${stName}`, {
        campaign: details.campaign.title,
        stakeholder: `${stFirst} (${stDesig})`,
        persona: persona.name,
        answersCount: answers.length,
        answers,
      });

      setStatusMessage({
        type: 'success',
        text: `Feedback recorded for ${stFirst} as '${persona.name}'!`,
      });
    } catch (err) {
      recordLog('SUBMIT_FAILED', `Submission failed for token ${token.slice(0, 8)}...`, { error: err.message });
      setStatusMessage({ type: 'error', text: err.message });
    } finally {
      setSimulatingMap(prev => ({ ...prev, [token]: false }));
    }
  };

  const simulateParticipantsList = async (camp, targetParticipants) => {
    if (!targetParticipants || targetParticipants.length === 0) return;
    setBatchSimulating(true);
    setBatchProgress({ current: 0, total: targetParticipants.length, campaignCode: camp.campaignCode });
    setStatusMessage({
      type: 'info',
      text: `Simulating feedback for ${targetParticipants.length} stakeholder(s) in ${camp.title}...`,
    });

    let completedCount = 0;
    let lastError = '';
    const completedTokens = [];

    for (let i = 0; i < targetParticipants.length; i++) {
      const p = targetParticipants[i];
      const details = campaignDetailsMap[p.token];
      setSimulatingMap(prev => ({ ...prev, [p.token]: true }));

      try {
        const { persona, answers } = await prepareAnswersForToken(p.token, details);
        await submitFeedback(p.token, answers);

        setCampaignDetailsMap(prev => ({
          ...prev,
          [p.token]: { ...prev[p.token], alreadySubmitted: true },
        }));
        completedTokens.push(p.token);
        completedCount++;

        const simName = details.stakeholder?.first_name || details.stakeholder?.firstName || 'Stakeholder';
        const simDesig = details.stakeholder?.designation || 'Member';
        recordLog('SUBMIT_SUCCESS', `Simulated: ${simName} (${simDesig})`, {
          campaign: details.campaign.title,
          persona: persona.name,
          answers,
        });
      } catch (err) {
        lastError = err.message || 'Submission failed';
        recordLog('SUBMIT_FAILED', `Failed for ${p.toEmail}`, { error: lastError });
      } finally {
        setSimulatingMap(prev => ({ ...prev, [p.token]: false }));
      }

      setBatchProgress(prev => ({ ...prev, current: i + 1 }));
      await new Promise(r => setTimeout(r, 80));
    }

    if (completedTokens.length > 0) {
      const doneSet = new Set(completedTokens);
      setSelectedCampTokens(prev => ({
        ...prev,
        [camp.campaignCode]: (prev[camp.campaignCode] || []).filter(t => !doneSet.has(t)),
      }));
    }

    setBatchSimulating(false);
    if (completedCount === 0) {
      setStatusMessage({
        type: 'error',
        text: `Failed to submit simulated feedback (${lastError || 'unknown error'}).`,
      });
    } else if (completedCount < targetParticipants.length) {
      setStatusMessage({
        type: 'info',
        text: `Submitted feedback for ${completedCount} of ${targetParticipants.length} stakeholder(s) in "${camp.title}"${lastError ? ` (${lastError})` : ''}.`,
      });
    } else {
      setStatusMessage({
        type: 'success',
        text: `Successfully simulated and submitted feedback for ${completedCount} of ${targetParticipants.length} stakeholder(s) in "${camp.title}"!`,
      });
    }
  };

  const handleSimulateAllInCampaign = async camp => {
    const validParticipants = camp.participants.filter(p => {
      const det = campaignDetailsMap[p.token];
      return det && !det.error && !det.alreadySubmitted && det.submission_status !== 'SUBMITTED';
    });
    await simulateParticipantsList(camp, validParticipants);
  };

  const handleSimulateSelectedInCampaign = async camp => {
    const selectedSet = new Set(selectedCampTokens[camp.campaignCode] || []);
    const targetParticipants = camp.participants.filter(p => {
      if (!selectedSet.has(p.token)) return false;
      const det = campaignDetailsMap[p.token];
      return det && !det.error && !det.alreadySubmitted && det.submission_status !== 'SUBMITTED';
    });
    await simulateParticipantsList(camp, targetParticipants);
  };

  const toggleCampToken = (campaignCode, token) => {
    setSelectedCampTokens(prev => {
      const cur = prev[campaignCode] || [];
      const next = cur.includes(token) ? cur.filter(t => t !== token) : [...cur, token];
      return { ...prev, [campaignCode]: next };
    });
  };

  const toggleAllReadyInCampaign = (camp, readyParticipants) => {
    const readyTokens = readyParticipants.map(p => p.token);
    setSelectedCampTokens(prev => {
      const cur = prev[camp.campaignCode] || [];
      const allSelected = readyTokens.length > 0 && readyTokens.every(t => cur.includes(t));
      return {
        ...prev,
        [camp.campaignCode]: allSelected ? [] : readyTokens,
      };
    });
  };

  const selectNextReadyInCampaign = (camp, readyParticipants, count) => {
    setSelectedCampTokens(prev => {
      const cur = prev[camp.campaignCode] || [];
      const curSet = new Set(cur);
      const picked = readyParticipants
        .filter(p => !curSet.has(p.token))
        .slice(0, count)
        .map(p => p.token);
      return picked.length > 0
        ? { ...prev, [camp.campaignCode]: [...cur, ...picked] }
        : prev;
    });
  };

  // Preview before submitting
  const handleOpenPreview = async (token, details) => {
    try {
      const { persona, answers } = await prepareAnswersForToken(token, details);
      setPreviewData({
        token,
        details,
        persona,
        answers,
      });
      setShowPreviewModal(true);
    } catch (err) {
      setStatusMessage({ type: 'error', text: 'Failed to prepare preview: ' + err.message });
    }
  };

  const handleSelectSentimentBias = biasId => {
    const nextBias = normalizeSentimentBias(biasId);
    setSentimentBias(nextBias);
    try {
      localStorage.setItem('potentsim_sentiment_bias', nextBias);
    } catch {}
  };

  const activeBiasMeta = SENTIMENT_BIAS_MODES.find(m => m.id === sentimentBias) || SENTIMENT_BIAS_MODES[0];

  const handleSaveSettings = () => {
    localStorage.setItem('potentsim_gemini_key', geminiApiKey.trim());
    localStorage.setItem('potentsim_use_ai', String(useAI));
    localStorage.setItem('potentsim_sentiment_bias', sentimentBias);
    setShowSettingsModal(false);
    setStatusMessage({ type: 'success', text: 'PotentSim settings updated successfully.' });
  };

  return (
    <div className="sim-app">
      {/* ── HEADER ── */}
      <header className="sim-header">
        <div className="sim-brand">
          <div className="sim-logo-icon">
            <Bot size={22} />
          </div>
          <div>
            <div className="sim-brand-title">
              PotentSim <span className="sim-badge-tag">Stakeholder Bot Engine</span>
            </div>
            <div className="sim-brand-desc">
              Automated feedback participation & stakeholder registration for live demonstrations
            </div>
          </div>
        </div>

        <div className="sim-header-actions">
          {/* Mode Pill */}
          <div
            className={`sim-pill ${useAI && geminiApiKey ? 'sim-pill--purple' : 'sim-pill--info'}`}
            title="Toggle generator mode in settings"
          >
            {useAI && geminiApiKey ? <Sparkles size={13} /> : <Zap size={13} />}
            <span>{useAI && geminiApiKey ? 'AI Hybrid (Gemini Active)' : 'Smart Offline Mode'}</span>
          </div>

          <button
            type="button"
            className="sim-btn-secondary sim-btn-sm"
            onClick={() => {
              refreshEmails(false);
              syncParticipantTokens(true);
            }}
            title="Poll dev outbox for new invitations & re-sync consultation statuses"
          >
            <RefreshCw size={13} className={loadingEmails ? 'spin' : ''} /> Refresh Outbox
          </button>

          <button
            type="button"
            className="sim-btn-secondary sim-btn-sm"
            onClick={() => setShowSettingsModal(true)}
            title="Configure AI & Generation Settings"
          >
            <Settings size={13} /> Settings
          </button>

          <a
            href="http://localhost:5173"
            target="_blank"
            rel="noopener noreferrer"
            className="sim-btn-secondary sim-btn-sm"
            style={{ color: 'var(--brand-accent)' }}
            title="Open PotentPolicy Platform in a new tab"
          >
            <ExternalLink size={13} /> Open PotentPolicy
          </a>
        </div>
      </header>

      {/* ── TABS ── */}
      <nav className="sim-tabs-bar">
        <button
          type="button"
          className={`sim-tab-btn ${activeTab === 'campaigns' ? 'active' : ''}`}
          onClick={() => setActiveTab('campaigns')}
        >
          <Send size={15} /> Consultation Feedback Bot
          <span className="sim-tab-pill">{activeCampaigns.length} Active</span>
        </button>

        <button
          type="button"
          className={`sim-tab-btn ${activeTab === 'registration' ? 'active' : ''}`}
          onClick={() => setActiveTab('registration')}
        >
          <ShieldCheck size={15} /> Stakeholder Registration
          <span className="sim-tab-pill">
            {pendingRegistrations.length > 0 ? `${pendingRegistrations.length} Pending` : 'All Verified'}
          </span>
        </button>

        <button
          type="button"
          className={`sim-tab-btn ${activeTab === 'logs' ? 'active' : ''}`}
          onClick={() => setActiveTab('logs')}
        >
          <FileText size={15} /> Live Submission Inspector
          <span className="sim-tab-pill">{activityLogs.length}</span>
        </button>

        {orgOptions.length > 0 && (
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '0.5rem', paddingBottom: '0.35rem' }}>
            <span style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-muted)' }}>Organisation:</span>
            <select
              value={selectedOrgFilter}
              onChange={e => {
                setSelectedOrgFilter(e.target.value);
                setSelectedRegKeys([]);
              }}
              style={{
                background: 'var(--bg-card)',
                border: '1px solid var(--border-color)',
                color: '#fff',
                borderRadius: '6px',
                padding: '0.35rem 0.65rem',
                fontSize: '0.8rem',
                fontWeight: 600,
                cursor: 'pointer',
              }}
              title="Filter PotentSim verification and consultations by organisation"
            >
              <option value="ALL">All Organisations ({orgOptions.length})</option>
              {orgOptions.map(o => (
                <option key={o.orgCode} value={o.orgCode}>
                  {o.orgName} ({o.orgCode})
                </option>
              ))}
            </select>
          </div>
        )}
      </nav>

      {/* ── STATUS BANNER ── */}
      {statusMessage && (
        <div
          style={{
            background:
              statusMessage.type === 'error'
                ? 'rgba(239, 68, 68, 0.15)'
                : statusMessage.type === 'info'
                ? 'rgba(56, 189, 248, 0.15)'
                : 'rgba(16, 185, 129, 0.15)',
            borderBottom: '1px solid var(--border-color)',
            padding: '0.6rem 1.75rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '0.84rem',
            color: '#fff',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            {statusMessage.type === 'error' ? (
              <AlertCircle size={15} color="#ef4444" />
            ) : statusMessage.type === 'info' ? (
              <Sparkles size={15} color="#38bdf8" />
            ) : (
              <CheckCircle2 size={15} color="#10b981" />
            )}
            <span>{statusMessage.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusMessage(null)}
            style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer' }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* ── MAIN CONTENT ── */}
      <main className="sim-main">
        {/* ══════════════════════════════════════════════════════════════
            TAB 1: CONSULTATION FEEDBACK BOT
           ══════════════════════════════════════════════════════════════ */}
        {activeTab === 'campaigns' && (
          <div>
            <div className="sim-panel">
              <div className="sim-panel-header">
                <div>
                  <h2 className="sim-panel-title">
                    <Send size={18} style={{ color: 'var(--brand-accent)' }} />
                    Active Consultation Campaigns for Simulation
                  </h2>
                  <p className="sim-panel-desc">
                    Detected from PotentPolicy consultation invitations. Automatically populates realistic, persona-aligned answers without opening individual links.
                  </p>
                </div>

                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                  {dismissedCodes.length > 0 && (
                    <button
                      type="button"
                      className="sim-btn-secondary sim-btn-sm"
                      onClick={() => {
                        setDismissedCodes([]);
                        localStorage.removeItem('potentsim_dismissed_codes');
                        setStatusMessage({ type: 'info', text: 'Restored dismissed campaigns to simulation workspace.' });
                      }}
                      style={{ fontSize: '0.75rem', padding: '0.2rem 0.6rem', color: 'var(--brand-accent)' }}
                      title="Show campaigns previously dismissed from view"
                    >
                      Restore Dismissed ({dismissedCodes.length})
                    </button>
                  )}
                  <span className="sim-pill sim-pill--info">
                    {useAI && geminiApiKey ? '✨ AI Generative Mode (Unique per persona)' : '⚡ Smart Contextual Synthesis (Offline)'}
                  </span>
                </div>
              </div>

              {/* 3-Option Balanced Sentiment Distribution Bar */}
              <div
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border-color)',
                  borderRadius: '10px',
                  padding: '0.85rem 1rem',
                  marginBottom: '1.25rem',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '0.85rem',
                }}
              >
                <div>
                  <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                    <span>Feedback Sentiment Ratio Control</span>
                    <span
                      style={{
                        fontSize: '0.7rem',
                        fontWeight: 700,
                        padding: '0.12rem 0.5rem',
                        borderRadius: '999px',
                        background: activeBiasMeta.bg,
                        color: activeBiasMeta.color,
                      }}
                    >
                      {activeBiasMeta.ratioLabel}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>
                    {activeBiasMeta.description}
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  {SENTIMENT_BIAS_MODES.map(mode => {
                    const isSelected = sentimentBias === mode.id;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() => handleSelectSentimentBias(mode.id)}
                        disabled={batchSimulating}
                        style={{
                          padding: '0.45rem 0.85rem',
                          borderRadius: '7px',
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          cursor: batchSimulating ? 'not-allowed' : 'pointer',
                          border: isSelected ? `1.5px solid ${mode.color}` : '1px solid var(--border-color)',
                          background: isSelected ? mode.bg : 'var(--bg-surface)',
                          color: isSelected ? mode.color : 'var(--text-secondary)',
                          transition: 'all 0.15s ease',
                        }}
                        title={`${mode.label}: ${mode.ratioLabel}`}
                      >
                        {mode.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Batch progress indicator if running */}
              {batchSimulating && (
                <div style={{ background: 'var(--bg-card)', padding: '1rem', borderRadius: '8px', marginBottom: '1.25rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', fontWeight: 600 }}>
                    <span>Simulating Stakeholder Feedback ({batchProgress.campaignCode})...</span>
                    <span>{batchProgress.current} of {batchProgress.total} Completed</span>
                  </div>
                  <div className="sim-progress-track">
                    <div
                      className="sim-progress-fill"
                      style={{
                        width: `${(batchProgress.current / Math.max(1, batchProgress.total)) * 100}%`,
                      }}
                    />
                  </div>
                </div>
              )}

              {activeCampaigns.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '3.5rem 1rem', color: 'var(--text-muted)' }}>
                  {parsedCampaignInvites.length > 0 ? (
                    <>
                      <CheckCircle2 size={36} style={{ margin: '0 auto 0.75rem', color: '#10b981', opacity: 0.9 }} />
                      <div style={{ fontWeight: 700, color: '#fff', marginBottom: '0.35rem', fontSize: '1.05rem' }}>
                        All Active Campaigns Simulated & Completed!
                      </div>
                      <p style={{ fontSize: '0.84rem', maxWidth: '480px', margin: '0 auto 1.25rem', color: 'var(--text-secondary)' }}>
                        All detected consultation campaigns have been fully submitted or closed. You can inspect aggregate feedback, sentiment charts, and word clouds directly in PotentPolicy.
                      </p>
                      <a
                        href="http://localhost:5173"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="sim-btn-primary"
                        style={{ display: 'inline-flex' }}
                      >
                        <ExternalLink size={14} /> View Analytics in PotentPolicy
                      </a>
                    </>
                  ) : (
                    <>
                      <Send size={36} style={{ margin: '0 auto 0.75rem', opacity: 0.4 }} />
                      <div style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>
                        No Consultation Invitations Detected Yet
                      </div>
                      <p style={{ fontSize: '0.82rem', maxWidth: '480px', margin: '0 auto' }}>
                        Publish a consultation campaign in <strong>PotentPolicy</strong> and select stakeholders. Invitation emails will appear here automatically for one-click simulation.
                      </p>
                    </>
                  )}
                </div>
              ) : (
                <div className="sim-grid">
                  {activeCampaigns.map(camp => {
                    const readyParticipants = camp.participants.filter(p => {
                      const det = campaignDetailsMap[p.token];
                      return det && !det.error && !det.alreadySubmitted && det.submission_status !== 'SUBMITTED';
                    });
                    const readyCount = readyParticipants.length;

                    const submittedCount = camp.participants.filter(p => {
                      const det = campaignDetailsMap[p.token];
                      return det && (det.alreadySubmitted || det.submission_status === 'SUBMITTED');
                    }).length;

                    const readyTokenSet = new Set(readyParticipants.map(p => p.token));
                    const selectedForCamp = (selectedCampTokens[camp.campaignCode] || []).filter(t => readyTokenSet.has(t));
                    const allReadySelected = readyCount > 0 && readyParticipants.every(p => selectedForCamp.includes(p.token));

                    return (
                      <div key={camp.campaignCode} className="sim-campaign-card">
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                            <div>
                              <h3 className="sim-campaign-title">{camp.title}</h3>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                <span className="sim-pill sim-pill--purple font-mono" style={{ fontSize: '0.72rem' }}>
                                  {camp.campaignCode}
                                </span>
                                {camp.orgName && (
                                  <span className="sim-pill sim-pill--info" style={{ fontSize: '0.7rem' }}>
                                    {camp.orgName}
                                  </span>
                                )}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => dismissCampaign(camp.campaignCode)}
                              style={{
                                background: 'none',
                                border: 'none',
                                color: 'var(--text-muted)',
                                cursor: 'pointer',
                                padding: '0.25rem',
                                borderRadius: '4px',
                                display: 'flex',
                                alignItems: 'center',
                                transition: 'color 0.15s ease',
                              }}
                              onMouseEnter={e => e.currentTarget.style.color = '#ef4444'}
                              onMouseLeave={e => e.currentTarget.style.color = 'var(--text-muted)'}
                              title="Dismiss this campaign from simulation workspace"
                            >
                              <X size={16} />
                            </button>
                          </div>

                          <div className="sim-campaign-meta">
                            <span><Clock size={12} /> Closes: {camp.closingDate || 'Open'}</span>
                            <span>&bull;</span>
                            <span>{camp.participants.length} Invited Stakeholders</span>
                          </div>

                          {/* Selection Toolbar inside Campaign Card */}
                          {readyCount > 0 && (
                            <div style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              flexWrap: 'wrap',
                              gap: '0.4rem',
                              padding: '0.45rem 0.65rem',
                              marginBottom: '0.6rem',
                              borderRadius: '6px',
                              background: 'rgba(255, 255, 255, 0.03)',
                              border: '1px solid var(--border-color)',
                              fontSize: '0.74rem',
                            }}>
                              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', cursor: 'pointer', fontWeight: 600, color: 'var(--text-secondary)' }}>
                                <input
                                  type="checkbox"
                                  className="sim-checkbox"
                                  checked={allReadySelected}
                                  onChange={() => toggleAllReadyInCampaign(camp, readyParticipants)}
                                />
                                Select Pending ({selectedForCamp.length}/{readyCount})
                              </label>
                              <div style={{ display: 'inline-flex', gap: '0.3rem', alignItems: 'center' }}>
                                <button
                                  type="button"
                                  className="sim-filter-chip"
                                  style={{ padding: '0.15rem 0.45rem', fontSize: '0.7rem' }}
                                  onClick={() => selectNextReadyInCampaign(camp, readyParticipants, 5)}
                                >
                                  +5
                                </button>
                                <button
                                  type="button"
                                  className="sim-filter-chip"
                                  style={{ padding: '0.15rem 0.45rem', fontSize: '0.7rem' }}
                                  onClick={() => selectNextReadyInCampaign(camp, readyParticipants, 10)}
                                >
                                  +10
                                </button>
                                {selectedForCamp.length > 0 && (
                                  <button
                                    type="button"
                                    className="sim-filter-chip"
                                    style={{ padding: '0.15rem 0.45rem', fontSize: '0.7rem', color: '#ef4444' }}
                                    onClick={() => setSelectedCampTokens(p => ({ ...p, [camp.campaignCode]: [] }))}
                                  >
                                    Clear
                                  </button>
                                )}
                              </div>
                            </div>
                          )}

                          {/* Participant Cards */}
                          <div style={{ maxHeight: '280px', overflowY: 'auto', marginBottom: '1rem', paddingRight: '0.25rem' }}>
                            {camp.participants.map((p, pIdx) => {
                              const details = campaignDetailsMap[p.token];
                              const isSubmitted = details?.alreadySubmitted || details?.submission_status === 'SUBMITTED';
                              const isSimulating = simulatingMap[p.token];
                              const canSelect = Boolean(details && !details.error && !isSubmitted);
                              const isChecked = selectedForCamp.includes(p.token);
                              const persona = details?.stakeholder
                                ? assignStakeholderPersona(details.stakeholder, pIdx)
                                : assignStakeholderPersona({ first_name: p.firstName || 'Stakeholder', department: 'General', designation: 'Participant' }, pIdx);

                              const stFullName = details?.stakeholder
                                ? `${details.stakeholder.first_name || details.stakeholder.firstName || ''} ${details.stakeholder.last_name || details.stakeholder.lastName || ''}`.trim()
                                : '';
                              const displayName = stFullName || p.firstName || p.toEmail;
                              const departmentAndRole = details?.stakeholder
                                ? `${details.stakeholder.designation || 'Member'} • ${details.stakeholder.department || 'General'}`
                                : (p.firstName ? p.toEmail : 'Verified Stakeholder');

                              return (
                                <div key={p.token} className="sim-participant-item">
                                  {!isSubmitted && (
                                    <input
                                      type="checkbox"
                                      className="sim-checkbox"
                                      style={{ marginRight: '0.55rem', flexShrink: 0 }}
                                      disabled={!canSelect || batchSimulating}
                                      checked={isChecked}
                                      onChange={() => toggleCampToken(camp.campaignCode, p.token)}
                                      title="Select stakeholder for targeted simulation"
                                    />
                                  )}
                                  <div style={{ flex: 1, minWidth: 0, paddingRight: '0.5rem' }}>
                                    <div style={{ fontWeight: 600, color: '#fff', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                      {displayName}
                                    </div>
                                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                                      {departmentAndRole}
                                    </div>
                                    {persona && (
                                      <div style={{ marginTop: '0.25rem' }}>
                                        <span
                                          style={{
                                            fontSize: '0.68rem',
                                            padding: '0.1rem 0.4rem',
                                            borderRadius: '4px',
                                            background: persona.bg,
                                            color: persona.color,
                                            fontWeight: 700,
                                          }}
                                          title={persona.description}
                                        >
                                          Persona: {persona.name}
                                        </span>
                                      </div>
                                    )}
                                  </div>

                                  <div style={{ display: 'flex', gap: '0.35rem', alignItems: 'center' }}>
                                    {isSubmitted ? (
                                      <span className="sim-pill sim-pill--success" style={{ fontSize: '0.72rem' }}>
                                        <CheckCircle2 size={11} /> Submitted
                                      </span>
                                    ) : (
                                      <>
                                        <button
                                          type="button"
                                          className="sim-btn-secondary sim-btn-sm"
                                          disabled={!details || details.error || isSimulating || batchSimulating}
                                          onClick={() => handleOpenPreview(p.token, details)}
                                          title="Preview generated answers before sending"
                                        >
                                          <Eye size={12} />
                                        </button>
                                        <button
                                          type="button"
                                          className="sim-btn-primary sim-btn-sm"
                                          disabled={!details || details.error || isSimulating || batchSimulating}
                                          onClick={() => handleSimulateSingle(p.token, details)}
                                          title="Simulate submission for this stakeholder"
                                        >
                                          {isSimulating ? <RefreshCw size={12} className="spin" /> : <Play size={12} />}
                                          Submit
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>

                        {/* Card Footer Actions (Fixed Button Placement) */}
                        <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '0.85rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                          <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                            {submittedCount} / {camp.participants.length} Participated
                          </span>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className={selectedForCamp.length > 0 ? 'sim-btn-primary sim-btn-sm' : 'sim-btn-secondary sim-btn-sm'}
                              disabled={selectedForCamp.length === 0 || batchSimulating}
                              onClick={() => handleSimulateSelectedInCampaign(camp)}
                              style={
                                selectedForCamp.length > 0
                                  ? { background: '#10b981', minWidth: '142px', justifyContent: 'center' }
                                  : { minWidth: '142px', justifyContent: 'center', opacity: 0.65 }
                              }
                            >
                              <CheckCircle2 size={13} />
                              Simulate Selected ({selectedForCamp.length})
                            </button>

                            <button
                              type="button"
                              className="sim-btn-primary sim-btn-sm"
                              disabled={readyCount === 0 || batchSimulating}
                              onClick={() => handleSimulateAllInCampaign(camp)}
                              style={{ minWidth: '132px', justifyContent: 'center' }}
                            >
                              <Sparkles size={13} />
                              {readyCount === 0 ? 'All Completed' : `Simulate All (${readyCount})`}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ══════════════════════════════════════════════════════════════
            TAB 2: STAKEHOLDER AUTO-REGISTRATION
           ══════════════════════════════════════════════════════════════ */}
        {activeTab === 'registration' && (
          <div>
            <div className="sim-panel">
              <div className="sim-panel-header">
                <div className="sim-panel-header__text">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                    <h2 className="sim-panel-title" style={{ margin: 0 }}>
                      <ShieldCheck size={18} style={{ color: 'var(--brand-accent)' }} />
                      Automated Stakeholder Verification & Enrollment
                    </h2>
                    {syncServerOutdated ? (
                      <span
                        className="sim-pill sim-pill--warning"
                        style={{ fontSize: '0.7rem' }}
                        title="Restart your backend server (npm run server) to enable real-time DB verification sync"
                      >
                        Restart Backend Server for Live Sync
                      </span>
                    ) : liveStatusMap ? (
                      <span className="sim-pill sim-pill--success" style={{ fontSize: '0.7rem' }}>
                        Live DB Sync On
                      </span>
                    ) : null}
                  </div>
                  <p className="sim-panel-desc">
                    Live-synced with PotentPolicy directory. Verify stakeholders individually, select a custom subset via checkboxes, or auto-register all pending.
                  </p>
                </div>

                <div className="sim-panel-header__actions">
                  <button
                    type="button"
                    className={effectiveSelectedRegKeys.length > 0 ? 'sim-btn-primary' : 'sim-btn-secondary'}
                    disabled={effectiveSelectedRegKeys.length === 0 || batchVerifying}
                    onClick={handleVerifySelected}
                    style={
                      effectiveSelectedRegKeys.length > 0
                        ? { background: '#10b981', boxShadow: '0 2px 10px rgba(16, 185, 129, 0.3)', minWidth: '170px', justifyContent: 'center' }
                        : { minWidth: '170px', justifyContent: 'center', opacity: 0.65 }
                    }
                    title={
                      effectiveSelectedRegKeys.length > 0
                        ? `Verify ${effectiveSelectedRegKeys.length} selected stakeholder(s)`
                        : 'Select checkboxes below to verify specific stakeholders'
                    }
                  >
                    {batchVerifying && effectiveSelectedRegKeys.length > 0 ? (
                      <RefreshCw size={14} className="spin" />
                    ) : (
                      <CheckCircle2 size={14} />
                    )}
                    Verify Selected ({effectiveSelectedRegKeys.length})
                  </button>

                  <button
                    type="button"
                    className="sim-btn-primary"
                    disabled={pendingRegistrations.length === 0 || batchVerifying}
                    onClick={handleVerifyAllPending}
                    style={{ minWidth: '215px', justifyContent: 'center' }}
                  >
                    <Zap size={14} /> Auto-Register All Pending ({pendingRegistrations.length})
                  </button>
                </div>
              </div>

              {/* Batch Verification Progress Bar */}
              {batchVerifying && (
                <div style={{ background: 'var(--bg-card)', padding: '0.9rem 1rem', borderRadius: '8px', marginBottom: '1rem', border: '1px solid var(--border-color)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', fontWeight: 600 }}>
                    <span>Verifying Stakeholders in PotentPolicy...</span>
                    <span>{verifyProgress.current} of {verifyProgress.total} Completed</span>
                  </div>
                  <div className="sim-progress-track">
                    <div
                      className="sim-progress-fill"
                      style={{ width: `${(verifyProgress.current / Math.max(1, verifyProgress.total)) * 100}%` }}
                    />
                  </div>
                </div>
              )}

              {parsedRegistrations.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '3.5rem 1rem', color: 'var(--text-muted)' }}>
                  <Users size={36} style={{ margin: '0 auto 0.75rem', opacity: 0.4 }} />
                  <div style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>
                    No Pending Stakeholder Enrollments Detected
                  </div>
                  <p style={{ fontSize: '0.82rem', maxWidth: '480px', margin: '0 auto' }}>
                    Add or import stakeholders from the <strong>Company Admin Central Directory</strong> in PotentPolicy. Captured verification emails will appear here instantly.
                  </p>
                </div>
              ) : (
                <>
                  {/* Filter & Multi-Select Quick Controls */}
                  <div className="sim-toolbar">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', flex: 1 }}>
                      <div className="sim-search-wrap">
                        <Search size={14} className="sim-search-icon" />
                        <input
                          type="text"
                          className="sim-search-input"
                          placeholder="Search name, email, ID, department..."
                          value={regSearch}
                          onChange={e => setRegSearch(e.target.value)}
                        />
                      </div>

                      <div className="sim-filter-group">
                        {[
                          { id: 'ALL', label: `All (${parsedRegistrations.length})` },
                          { id: 'PENDING', label: `Pending (${pendingRegistrations.length})` },
                          { id: 'VERIFIED', label: `Verified (${parsedRegistrations.length - pendingRegistrations.length})` },
                        ].map(f => (
                          <button
                            key={f.id}
                            type="button"
                            className={`sim-filter-chip ${regStatusFilter === f.id ? 'active' : ''}`}
                            onClick={() => setRegStatusFilter(f.id)}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="sim-filter-group">
                      {filteredPendingRegistrations.length > 0 && (
                        <>
                          <button
                            type="button"
                            className="sim-filter-chip"
                            onClick={() => selectNextPendingBatch(5)}
                            title="Add next 5 pending stakeholders to selection"
                          >
                            + Select 5
                          </button>
                          <button
                            type="button"
                            className="sim-filter-chip"
                            onClick={() => selectNextPendingBatch(10)}
                            title="Add next 10 pending stakeholders to selection"
                          >
                            + Select 10
                          </button>
                        </>
                      )}
                      {effectiveSelectedRegKeys.length > 0 && (
                        <button
                          type="button"
                          className="sim-filter-chip"
                          onClick={() => setSelectedRegKeys([])}
                          style={{ color: '#ef4444', borderColor: 'rgba(239, 68, 68, 0.35)' }}
                        >
                          Clear ({effectiveSelectedRegKeys.length})
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="sim-table-wrap">
                    <table className="sim-table">
                      <thead>
                        <tr>
                          <th style={{ width: '42px', textAlign: 'center' }}>
                            <input
                              type="checkbox"
                              className="sim-checkbox"
                              title="Select / Deselect all visible pending stakeholders"
                              disabled={filteredPendingRegistrations.length === 0}
                              checked={
                                filteredPendingRegistrations.length > 0 &&
                                filteredPendingRegistrations.every(r => effectiveSelectedRegKeys.includes(r.regKey))
                              }
                              ref={el => {
                                if (el) {
                                  const someSelected = filteredPendingRegistrations.some(r =>
                                    effectiveSelectedRegKeys.includes(r.regKey)
                                  );
                                  const allSelected =
                                    filteredPendingRegistrations.length > 0 &&
                                    filteredPendingRegistrations.every(r => effectiveSelectedRegKeys.includes(r.regKey));
                                  el.indeterminate = someSelected && !allSelected;
                                }
                              }}
                              onChange={toggleAllVisiblePending}
                            />
                          </th>
                          <th>Stakeholder Name</th>
                          <th>Email Address</th>
                          <th>User ID</th>
                          <th>Org Code</th>
                          <th>Received At</th>
                          <th>Status</th>
                          <th style={{ textAlign: 'right' }}>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredRegistrations.length === 0 ? (
                          <tr>
                            <td colSpan={8} style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-muted)' }}>
                              No stakeholders match your current filter.
                            </td>
                          </tr>
                        ) : (
                          filteredRegistrations.map(reg => {
                            const isVerifying = verifyingMap[reg.regKey];
                            const isSelected = !reg.isVerified && effectiveSelectedRegKeys.includes(reg.regKey);
                            return (
                              <tr
                                key={reg.regKey}
                                className={isSelected ? 'sim-row--selected' : ''}
                                onClick={() => {
                                  if (!reg.isVerified && !batchVerifying) toggleRegSelection(reg.regKey);
                                }}
                                style={{ cursor: reg.isVerified ? 'default' : 'pointer' }}
                              >
                                <td
                                  style={{ textAlign: 'center' }}
                                  onClick={e => e.stopPropagation()}
                                >
                                  {reg.isVerified ? (
                                    <CheckCircle2 size={15} color="#10b981" title="Already Verified" />
                                  ) : (
                                    <input
                                      type="checkbox"
                                      className="sim-checkbox"
                                      checked={isSelected}
                                      disabled={batchVerifying}
                                      onChange={() => toggleRegSelection(reg.regKey)}
                                    />
                                  )}
                                </td>
                                <td style={{ fontWeight: 600 }}>
                                  <div>{reg.fullName}</div>
                                  {reg.department && (
                                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 400 }}>
                                      {reg.department}
                                    </div>
                                  )}
                                </td>
                                <td style={{ color: 'var(--text-secondary)' }}>{reg.toEmail}</td>
                                <td className="font-mono" style={{ fontSize: '0.78rem' }}>{reg.userId}</td>
                                <td className="font-mono" style={{ fontSize: '0.78rem', color: 'var(--brand-accent)' }}>
                                  {reg.orgCode}
                                </td>
                                <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                                  {reg.sentAt
                                    ? new Date(reg.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                                    : '—'}
                                </td>
                                <td>
                                  {reg.isVerified ? (
                                    <span className="sim-pill sim-pill--success">
                                      <CheckCircle2 size={11} /> Active / Verified
                                    </span>
                                  ) : (
                                    <span className="sim-pill sim-pill--warning">
                                      <Clock size={11} /> Pending Enrollment
                                    </span>
                                  )}
                                </td>
                                <td style={{ textAlign: 'right' }} onClick={e => e.stopPropagation()}>
                                  {reg.isVerified ? (
                                    <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>Ready</span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="sim-btn-primary sim-btn-sm"
                                      disabled={isVerifying || batchVerifying}
                                      onClick={() => handleVerifySingle(reg)}
                                    >
                                      {isVerifying ? <RefreshCw size={12} className="spin" /> : <Zap size={12} />}
                                      Verify Now
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* ══════════════════════════════════════════════════════════════
            TAB 3: LIVE SUBMISSION INSPECTOR
           ══════════════════════════════════════════════════════════════ */}
        {activeTab === 'logs' && (
          <div>
            <div className="sim-panel">
              <div className="sim-panel-header">
                <div>
                  <h2 className="sim-panel-title">
                    <FileText size={18} style={{ color: 'var(--brand-accent)' }} />
                    Live Activity Stream & Response Audit Log
                  </h2>
                  <p className="sim-panel-desc">
                    Audit trail of all simulated stakeholder responses sent to PotentPolicy. Inspect the exact wording and sentiment generated.
                  </p>
                </div>

                <button
                  type="button"
                  className="sim-btn-secondary sim-btn-sm"
                  onClick={() => {
                    setActivityLogs([]);
                    localStorage.removeItem('potentsim_activity_logs');
                  }}
                  title="Clear session history"
                >
                  <RotateCcw size={12} /> Clear Logs
                </button>
              </div>

              {activityLogs.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '3.5rem 1rem', color: 'var(--text-muted)' }}>
                  <FileText size={36} style={{ margin: '0 auto 0.75rem', opacity: 0.4 }} />
                  <div style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>No Activity Recorded In This Session</div>
                  <p style={{ fontSize: '0.82rem' }}>Submissions and verifications will be logged here in real time.</p>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {activityLogs.map(log => (
                    <div
                      key={log.id}
                      style={{
                        background: 'var(--bg-card)',
                        border: '1px solid var(--border-color)',
                        borderRadius: '8px',
                        padding: '1rem',
                        fontSize: '0.84rem',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600, color: '#fff' }}>
                          {log.type.includes('SUCCESS') ? (
                            <CheckCircle2 size={14} color="#10b981" />
                          ) : (
                            <AlertCircle size={14} color="#ef4444" />
                          )}
                          <span>{log.title}</span>
                          {log.details.persona && (
                            <span className="sim-pill sim-pill--purple" style={{ fontSize: '0.68rem' }}>
                              Persona: {log.details.persona}
                            </span>
                          )}
                        </div>
                        <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{log.timestamp}</span>
                      </div>

                      {log.details.answers && Array.isArray(log.details.answers) && (
                        <div style={{ marginTop: '0.75rem', borderTop: '1px solid var(--border-color)', paddingTop: '0.5rem' }}>
                          {log.details.answers.map((ans, aIdx) => (
                            <div key={aIdx} style={{ marginBottom: '0.5rem', fontSize: '0.8rem' }}>
                              <div style={{ color: 'var(--text-muted)', fontWeight: 600 }}>
                                Q: {ans.questionText}
                              </div>
                              <div style={{ color: 'var(--text-primary)', marginTop: '0.15rem', fontStyle: ans.questionType === 'TEXT' ? 'italic' : 'normal' }}>
                                A: {Array.isArray(ans.value) ? ans.value.join(', ') : String(ans.value)}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      {/* ── PREVIEW & EDIT MODAL ── */}
      {showPreviewModal && previewData && (
        <div className="sim-modal-overlay" onClick={() => setShowPreviewModal(false)}>
          <div className="sim-modal-content" onClick={e => e.stopPropagation()}>
            <div className="sim-modal-header">
              <div>
                <h3 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#fff' }}>
                  Preview Simulated Answers
                </h3>
                <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                  {previewData.details.stakeholder?.first_name || previewData.details.stakeholder?.firstName || 'Stakeholder'} {previewData.details.stakeholder?.last_name || previewData.details.stakeholder?.lastName || ''} &bull; Persona: {previewData.persona.name}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowPreviewModal(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer' }}
              >
                <X size={18} />
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginBottom: '1.5rem' }}>
              {previewData.answers.map((ans, idx) => (
                <div key={idx} style={{ background: 'var(--bg-card)', padding: '0.85rem', borderRadius: '8px' }}>
                  <label style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--text-primary)', display: 'block', marginBottom: '0.4rem' }}>
                    Q{idx + 1}. {ans.questionText}
                  </label>
                  {ans.questionType === 'TEXT' ? (
                    <textarea
                      className="sim-input"
                      rows={3}
                      value={ans.value}
                      onChange={e => {
                        const updated = [...previewData.answers];
                        updated[idx].value = e.target.value;
                        setPreviewData({ ...previewData, answers: updated });
                      }}
                    />
                  ) : (
                    <div style={{ fontSize: '0.84rem', color: 'var(--brand-accent)', fontWeight: 600 }}>
                      Selected: {Array.isArray(ans.value) ? ans.value.join(', ') : String(ans.value)}
                    </div>
                  )}
                </div>
              ))}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem' }}>
              <button
                type="button"
                className="sim-btn-secondary"
                onClick={() => setShowPreviewModal(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="sim-btn-primary"
                onClick={async () => {
                  setShowPreviewModal(false);
                  setSimulatingMap(prev => ({ ...prev, [previewData.token]: true }));
                  try {
                    await submitFeedback(previewData.token, previewData.answers);
                    setCampaignDetailsMap(prev => ({
                      ...prev,
                      [previewData.token]: { ...prev[previewData.token], alreadySubmitted: true },
                    }));
                    const prevFirst = previewData.details.stakeholder?.first_name || previewData.details.stakeholder?.firstName || 'Stakeholder';
                    const prevLast = previewData.details.stakeholder?.last_name || previewData.details.stakeholder?.lastName || '';
                    recordLog('SUBMIT_SUCCESS', `Submitted: ${prevFirst} ${prevLast}`.trim(), {
                      campaign: previewData.details.campaign.title,
                      persona: previewData.persona.name,
                      answers: previewData.answers,
                    });
                    setStatusMessage({ type: 'success', text: `Feedback submitted for ${prevFirst}!` });
                  } catch (err) {
                    setStatusMessage({ type: 'error', text: err.message });
                  } finally {
                    setSimulatingMap(prev => ({ ...prev, [previewData.token]: false }));
                  }
                }}
              >
                <Send size={14} /> Submit Feedback
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── SETTINGS MODAL ── */}
      {showSettingsModal && (
        <div className="sim-modal-overlay" onClick={() => setShowSettingsModal(false)}>
          <div className="sim-modal-content" onClick={e => e.stopPropagation()}>
            <div className="sim-modal-header">
              <h3 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Settings size={18} style={{ color: 'var(--brand-accent)' }} />
                PotentSim Generator Settings
              </h3>
              <button
                type="button"
                onClick={() => setShowSettingsModal(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer' }}
              >
                <X size={18} />
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', marginBottom: '1.5rem' }}>
              <div>
                <label style={{ fontSize: '0.84rem', fontWeight: 700, color: '#fff', display: 'block', marginBottom: '0.4rem' }}>
                  Generation Engine Mode
                </label>
                <div style={{ display: 'flex', gap: '0.75rem' }}>
                  <label
                    style={{
                      flex: 1,
                      background: useAI ? 'rgba(249, 115, 22, 0.15)' : 'var(--bg-card)',
                      border: `1px solid ${useAI ? 'var(--brand-accent)' : 'var(--border-color)'}`,
                      borderRadius: '8px',
                      padding: '0.75rem',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                      fontSize: '0.82rem',
                    }}
                  >
                    <input
                      type="radio"
                      name="engine_mode"
                      checked={useAI}
                      onChange={() => setUseAI(true)}
                    />
                    <div>
                      <div style={{ fontWeight: 700, color: '#fff' }}>🤖 AI Hybrid (Gemini API)</div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                        Highly realistic, human-level distinct answers with automatic offline fallback.
                      </div>
                    </div>
                  </label>

                  <label
                    style={{
                      flex: 1,
                      background: !useAI ? 'rgba(249, 115, 22, 0.15)' : 'var(--bg-card)',
                      border: `1px solid ${!useAI ? 'var(--brand-accent)' : 'var(--border-color)'}`,
                      borderRadius: '8px',
                      padding: '0.75rem',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                      fontSize: '0.82rem',
                    }}
                  >
                    <input
                      type="radio"
                      name="engine_mode"
                      checked={!useAI}
                      onChange={() => setUseAI(false)}
                    />
                    <div>
                      <div style={{ fontWeight: 700, color: '#fff' }}>⚡ Smart Offline Templates</div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                        Instant (0 ms), zero cost, 100% offline, persona-based combinatorial text.
                      </div>
                    </div>
                  </label>
                </div>
              </div>

              {useAI && (
                <div>
                  <label style={{ fontSize: '0.84rem', fontWeight: 700, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.4rem' }}>
                    <Key size={14} style={{ color: 'var(--brand-accent)' }} /> Google Gemini API Key
                  </label>
                  <input
                    type="password"
                    className="sim-input font-mono"
                    placeholder="AIzaSy..."
                    value={geminiApiKey}
                    onChange={e => setGeminiApiKey(e.target.value)}
                  />
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '0.35rem' }}>
                    Stored securely in your local browser storage. If absent, the engine falls back to smart offline templates automatically.
                  </div>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem' }}>
              <button
                type="button"
                className="sim-btn-secondary"
                onClick={() => setShowSettingsModal(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="sim-btn-primary"
                onClick={handleSaveSettings}
              >
                Save Settings
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

