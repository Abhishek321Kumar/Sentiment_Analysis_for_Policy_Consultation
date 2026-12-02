import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  BarChart3,
  Users,
  CheckCircle2,
  TrendingUp,
  Clock,
  ArrowLeft,
  Printer,
  Share2,
  X,
  Mail,
  Check,
  Search,
  Sparkles,
  FolderKanban,
  Building2,
  Star,
  RefreshCw,
  FileText,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Trash2,
  Archive,
  ShieldCheck,
  Eye
} from 'lucide-react';
import api from '../../services/api';
import {
  formatIstDateDisplay,
  formatIstTimeDisplay,
  parseIstToMs,
} from '../../utils/istDateTime';
import PrintBriefingDocument from './PrintBriefingDocument';
import './CampaignAnalysis.css';

const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const QUESTIONS_PER_PAGE = 7;

const GET_ANALYSIS_STEPS = [
  'Gathering consultation responses…',
  'Running NLP sentiment classification…',
  'Evaluating departmental alignment…',
  'Preparing policy briefing…',
];

function renderStars(avg) {
  const num = Number(avg);
  if (Number.isNaN(num) || num <= 0) return '☆☆☆☆☆';
  const filled = Math.max(0, Math.min(5, Math.round(num)));
  return '★'.repeat(filled) + '☆'.repeat(5 - filled);
}

function getQuestionTypeBadgeLabel(qType) {
  const t = String(qType || 'TEXT').toUpperCase();
  if (t === 'RATING') return 'Rating Scale';
  if (t === 'RADIO') return 'Single Choice';
  if (t === 'DROPDOWN') return 'Dropdown Choice';
  if (t === 'CHECKBOX') return 'Multiple Choice (Checkboxes)';
  return 'Open-Ended Stakeholder Feedback';
}

function getConsensusStyles(tone) {
  if (tone === 'positive') {
    return {
      background: 'var(--sentiment-positive-bg)',
      color: 'var(--sentiment-positive)',
      border: '1px solid rgba(16, 185, 129, 0.25)',
      topBorder: 'var(--sentiment-positive)',
    };
  }
  if (tone === 'warning') {
    return {
      background: 'rgba(245, 158, 11, 0.12)',
      color: '#d97706',
      border: '1px solid rgba(245, 158, 11, 0.3)',
      topBorder: '#f59e0b',
    };
  }
  if (tone === 'negative') {
    return {
      background: 'var(--sentiment-negative-bg)',
      color: 'var(--sentiment-negative)',
      border: '1px solid rgba(239, 68, 68, 0.28)',
      topBorder: 'var(--sentiment-negative)',
    };
  }
  return {
    background: 'var(--bg-secondary)',
    color: 'var(--text-secondary)',
    border: '1px solid var(--border-color)',
    topBorder: '#0ea5e9',
  };
}

export default function CampaignAnalysisSkeleton({
  campaigns = [],
  selectedCampaignId = null,
  analysisTrigger = null,
  onAnalysisTriggerConsumed = null,
  onSelectCampaign = null,
  onNavigateToCampaigns = null,
  onAnalysisUpdated = null,
  onNotify = null,
  sharedAnalysis = null,
  sharedMeta = null,
  orgLogoUrl = '',
  orgName = '',
}) {
  const isSharedView = Boolean(sharedAnalysis);

  // Strictly filter for CLOSED (completed) consultation campaigns conducted in the past 5 days (older reports move to Saved Analysis History)
  const closedCampaigns = useMemo(() => {
    if (!Array.isArray(campaigns)) return [];
    const nowMs = Date.now();
    return campaigns.filter(c => {
      if (String(c.status || '').toUpperCase() !== 'CLOSED') return false;
      if (!c.analysis_ran_at) return true;
      const ranMs = parseIstToMs(c.analysis_ran_at, false);
      return Number.isNaN(ranMs) || nowMs - ranMs <= FIVE_DAYS_MS;
    });
  }, [campaigns]);

  const resolvedInitialId = useMemo(() => {
    if (isSharedView) return sharedAnalysis?.campaign?.id ? Number(sharedAnalysis.campaign.id) : null;
    if (selectedCampaignId && closedCampaigns.some(c => String(c.id) === String(selectedCampaignId))) {
      return Number(selectedCampaignId);
    }
    const firstAnalyzed = closedCampaigns.find(c => Boolean(c.analysis_ran_at));
    if (firstAnalyzed?.id) return Number(firstAnalyzed.id);
    return closedCampaigns[0]?.id ? Number(closedCampaigns[0].id) : null;
  }, [isSharedView, sharedAnalysis, closedCampaigns, selectedCampaignId]);

  const [analysisSubTab, setAnalysisSubTab] = useState('report'); // 'report' | 'history'
  const [activeCampId, setActiveCampId] = useState(resolvedInitialId);
  const [questionFilter, setQuestionFilter] = useState('ALL'); // 'ALL' | 'RATING' | 'CHOICE' | 'TEXT'
  const [questionPage, setQuestionPage] = useState(1);
  const [textSentimentFilterByQ, setTextSentimentFilterByQ] = useState({});
  const [analysisData, setAnalysisData] = useState(sharedAnalysis || null);
  const [loadingAnalysis, setLoadingAnalysis] = useState(false);
  const [analysisError, setAnalysisError] = useState('');
  const [generatingAnalysis, setGeneratingAnalysis] = useState(false);
  const [rerunningNlp, setRerunningNlp] = useState(false);
  const [loadingStepIdx, setLoadingStepIdx] = useState(0);
  const [isExporting, setIsExporting] = useState(false);

  // Share Analysis modal state
  const [showShareModal, setShowShareModal] = useState(false);
  const [shareRecipients, setShareRecipients] = useState([]);
  const [loadingRecipients, setLoadingRecipients] = useState(false);
  const [selectedRecipientIds, setSelectedRecipientIds] = useState([]);
  const [sendingShare, setSendingShare] = useState(false);
  const [shareError, setShareError] = useState('');

  // Saved Analysis Snapshots state (strict 5-day separation: <=5d in Consultation Analysis, >5d in Saved Analysis History)
  const [recentSnapshots, setRecentSnapshots] = useState([]);
  const [savedSnapshots, setSavedSnapshots] = useState([]);
  const [loadingSnapshots, setLoadingSnapshots] = useState(false);
  const [activeSnapshot, setActiveSnapshot] = useState(null);
  const [deletingSnapshotId, setDeletingSnapshotId] = useState(null);
  const [deletingReport, setDeletingReport] = useState(false);
  const [historySearch, setHistorySearch] = useState('');

  const lastHandledTriggerNonceRef = useRef(null);
  const prevSelectedCampaignIdRef = useRef(selectedCampaignId);

  const recentDropdownItems = useMemo(() => {
    const items = [];
    const liveCampIdSet = new Set(closedCampaigns.map(c => Number(c.id)));

    for (const c of closedCampaigns) {
      items.push({
        key: `camp:${c.id}`,
        kind: 'campaign',
        campId: Number(c.id),
        title: c.title || 'Consultation Campaign',
        code: c.campaign_code || 'CODE',
        analyzedAt: c.analysis_ran_at || null,
      });
    }

    for (const snap of recentSnapshots) {
      if (snap.isArchived || !liveCampIdSet.has(Number(snap.campaignId))) {
        items.push({
          key: `snap:${snap.id}`,
          kind: 'snapshot',
          snapshot: snap,
          title: snap.campaignTitle || 'Consultation Campaign',
          code: snap.campaignCode || 'CODE',
          analyzedAt: snap.createdAt,
        });
      }
    }

    const codeCounts = new Map();
    for (const it of items) {
      const k = `${it.title}::${it.code}`;
      codeCounts.set(k, (codeCounts.get(k) || 0) + 1);
    }

    return items.map(it => {
      const k = `${it.title}::${it.code}`;
      const hasDup = (codeCounts.get(k) || 0) > 1 && it.analyzedAt;
      const label = hasDup
        ? `${it.title} (${it.code} • ${formatIstDateDisplay(it.analyzedAt)} ${formatIstTimeDisplay(it.analyzedAt)})`
        : `${it.title} (${it.code})`;
      return { ...it, label };
    });
  }, [closedCampaigns, recentSnapshots]);

  const filteredSavedSnapshots = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return savedSnapshots;
    return savedSnapshots.filter(s =>
      `${s.campaignTitle || ''} ${s.campaignCode || ''} ${s.systemDecision || ''}`.toLowerCase().includes(q)
    );
  }, [savedSnapshots, historySearch]);

  const notify = useCallback(
    (msg, type = 'success') => {
      if (onNotify) onNotify(msg, type);
    },
    [onNotify]
  );

  const fetchSavedSnapshots = useCallback(async () => {
    if (isSharedView) return { snapshots: [], recentSnapshots: [] };
    setLoadingSnapshots(true);
    try {
      const res = await api.get('/campaigns/analysis-snapshots/all');
      const nowMs = Date.now();
      const rawHistory = Array.isArray(res?.snapshots) ? res.snapshots : [];
      const rawRecent = Array.isArray(res?.recentSnapshots) ? res.recentSnapshots : [];

      const historyList = rawHistory.filter(s => {
        const ms = parseIstToMs(s.createdAt, false);
        return !Number.isNaN(ms) && nowMs - ms > FIVE_DAYS_MS;
      });
      const recentList = rawRecent.filter(s => {
        const ms = parseIstToMs(s.createdAt, false);
        return Number.isNaN(ms) || nowMs - ms <= FIVE_DAYS_MS;
      });

      setSavedSnapshots(historyList);
      setRecentSnapshots(recentList);
      return { snapshots: historyList, recentSnapshots: recentList };
    } catch {
      return { snapshots: [], recentSnapshots: [] };
    } finally {
      setLoadingSnapshots(false);
    }
  }, [isSharedView]);

  useEffect(() => {
    if (isSharedView) return;
    fetchSavedSnapshots();
  }, [isSharedView, fetchSavedSnapshots]);

  // Keep sharedAnalysis synced when rendered inside SharedAnalysisPage
  useEffect(() => {
    if (isSharedView) {
      setAnalysisData(sharedAnalysis);
      setAnalysisSubTab('report');
      setQuestionFilter('ALL');
      setQuestionPage(1);
      setTextSentimentFilterByQ({});
    }
  }, [isSharedView, sharedAnalysis]);

  // Rotate minimal loading messages only while Get Analysis is running
  useEffect(() => {
    if (!generatingAnalysis) {
      setLoadingStepIdx(0);
      return;
    }
    const timer = setInterval(() => {
      setLoadingStepIdx(prev => (prev + 1) % GET_ANALYSIS_STEPS.length);
    }, 650);
    return () => clearInterval(timer);
  }, [generatingAnalysis]);

  // Sync activeCampId / recent snapshot fallback cleanly when parent selectedCampaignId changes externally or recent lists update
  useEffect(() => {
    if (isSharedView) return;

    if (selectedCampaignId !== prevSelectedCampaignIdRef.current) {
      prevSelectedCampaignIdRef.current = selectedCampaignId;
      if (selectedCampaignId && closedCampaigns.some(c => String(c.id) === String(selectedCampaignId))) {
        const nextId = Number(selectedCampaignId);
        setActiveCampId(nextId);
        setActiveSnapshot(null);
        return;
      }
    }

    if (analysisSubTab === 'report' && activeSnapshot && !recentSnapshots.some(s => s.id === activeSnapshot.id)) {
      setActiveSnapshot(null);
    }
    if (!activeCampId && !activeSnapshot && closedCampaigns.length > 0) {
      const firstAnalyzed = closedCampaigns.find(c => Boolean(c.analysis_ran_at));
      const fallbackId = Number((firstAnalyzed || closedCampaigns[0]).id);
      setActiveCampId(fallbackId);
      if (onSelectCampaign) onSelectCampaign(fallbackId);
    } else if (!activeCampId && !activeSnapshot && closedCampaigns.length === 0 && recentDropdownItems.length > 0) {
      const firstItem = recentDropdownItems[0];
      if (firstItem?.kind === 'snapshot') {
        setActiveSnapshot(firstItem.snapshot);
        setAnalysisData(firstItem.snapshot.analysisPayload);
      }
    } else if (activeCampId && !closedCampaigns.some(c => String(c.id) === String(activeCampId))) {
      const firstAnalyzed = closedCampaigns.find(c => Boolean(c.analysis_ran_at));
      const fallbackId = (firstAnalyzed || closedCampaigns[0])?.id
        ? Number((firstAnalyzed || closedCampaigns[0]).id)
        : null;
      setActiveCampId(fallbackId);
      if (onSelectCampaign) onSelectCampaign(fallbackId);
    }
  }, [isSharedView, analysisSubTab, selectedCampaignId, closedCampaigns, recentSnapshots, recentDropdownItems, activeCampId, activeSnapshot, onSelectCampaign]);

  const fetchCampaignAnalysis = useCallback(async campId => {
    if (isSharedView || !campId) return;
    setLoadingAnalysis(true);
    setAnalysisError('');
    try {
      const res = await api.get(`/campaigns/${campId}/analysis`);
      setAnalysisData(res);
      fetchSavedSnapshots();
    } catch (err) {
      setAnalysisError(err.data?.error || err.message || 'Failed to load consultation analysis.');
    } finally {
      setLoadingAnalysis(false);
    }
  }, [isSharedView, fetchSavedSnapshots]);

  const runGetAnalysisFlow = useCallback(async targetCampId => {
    if (!targetCampId) return;
    setAnalysisSubTab('report');
    setActiveSnapshot(null);
    setActiveCampId(targetCampId);
    setQuestionFilter('ALL');
    setQuestionPage(1);
    setTextSentimentFilterByQ({});
    setAnalysisError('');
    setLoadingStepIdx(0);
    setGeneratingAnalysis(true);

    const minDelayPromise = new Promise(resolve => setTimeout(resolve, 1950));

    try {
      const initialRes = await api.get(`/campaigns/${targetCampId}/analysis`);
      let finalRes = initialRes;
      let ranFreshNlp = false;

      if (!initialRes?.analysisStatus?.isAnalyzed || initialRes?.analysisStatus?.hasPendingAnalysis) {
        finalRes = await api.post(`/campaigns/${targetCampId}/analyze`);
        ranFreshNlp = true;
      }

      await minDelayPromise;
      setAnalysisData(finalRes);
      await fetchSavedSnapshots();
      if (ranFreshNlp) {
        notify(finalRes?.message || 'Consultation analysis generated and saved.', 'success');
        if (onAnalysisUpdated) onAnalysisUpdated();
      }
    } catch (err) {
      await minDelayPromise;
      setAnalysisError(err.data?.error || err.message || 'Failed to generate consultation analysis.');
    } finally {
      setGeneratingAnalysis(false);
    }
  }, [fetchSavedSnapshots, notify, onAnalysisUpdated]);

  // Trigger changing-text loading & NLP analysis ONLY when "Get Analysis" is clicked
  useEffect(() => {
    if (!analysisTrigger?.campaignId || !analysisTrigger?.nonce) return;
    if (lastHandledTriggerNonceRef.current === analysisTrigger.nonce) return;
    lastHandledTriggerNonceRef.current = analysisTrigger.nonce;
    if (onAnalysisTriggerConsumed) onAnalysisTriggerConsumed();
    runGetAnalysisFlow(Number(analysisTrigger.campaignId));
  }, [analysisTrigger, onAnalysisTriggerConsumed, runGetAnalysisFlow]);

  useEffect(() => {
    if (isSharedView || activeSnapshot || generatingAnalysis) return;
    if (activeCampId) {
      fetchCampaignAnalysis(activeCampId, false);
    } else {
      setAnalysisData(null);
    }
  }, [isSharedView, activeCampId, activeSnapshot, generatingAnalysis, fetchCampaignAnalysis]);

  const handleOpenShareModal = async () => {
    if (isSharedView || !isReportReady) return;
    setShowShareModal(true);
    setSelectedRecipientIds([]);
    setShareError('');
    setLoadingRecipients(true);
    try {
      const res = await api.get('/campaigns/share-recipients');
      setShareRecipients(Array.isArray(res?.recipients) ? res.recipients : []);
    } catch (err) {
      setShareError(err.data?.error || err.message || 'Failed to load recipients.');
      setShareRecipients([]);
    } finally {
      setLoadingRecipients(false);
    }
  };

  const handleToggleRecipient = recipientId => {
    setSelectedRecipientIds(prev =>
      prev.includes(recipientId) ? prev.filter(id => id !== recipientId) : [...prev, recipientId]
    );
  };

  const handleSendShareLinks = async () => {
    const targetCampId = Number(activeSnapshot?.campaignId || activeCampId || analysisData?.campaign?.id);
    if (!targetCampId || selectedRecipientIds.length === 0 || sendingShare) return;
    setSendingShare(true);
    setShareError('');
    try {
      const payload = {
        recipientIds: selectedRecipientIds,
        ...(activeSnapshot?.id ? { snapshotId: activeSnapshot.id } : {}),
      };
      const res = await api.post(`/campaigns/${targetCampId}/share-analysis`, payload);
      notify(res.message || 'Analysis share email sent successfully.', 'success');
      setShowShareModal(false);
      setSelectedRecipientIds([]);
    } catch (err) {
      setShareError(err.data?.error || err.message || 'Failed to share analysis report.');
    } finally {
      setSendingShare(false);
    }
  };

  const handleCampaignChange = val => {
    if (!val) return;
    setQuestionFilter('ALL');
    setQuestionPage(1);
    setTextSentimentFilterByQ({});

    if (String(val).startsWith('snap:')) {
      const snapId = Number(String(val).slice(5));
      const matched = recentSnapshots.find(s => Number(s.id) === snapId);
      if (matched) {
        setActiveCampId(null);
        setActiveSnapshot(matched);
        setAnalysisData(matched.analysisPayload);
        prevSelectedCampaignIdRef.current = null;
        if (onSelectCampaign) onSelectCampaign(null);
      }
      return;
    }

    const numId = Number(String(val).startsWith('camp:') ? String(val).slice(5) : val);
    setActiveSnapshot(null);
    setActiveCampId(numId);
    prevSelectedCampaignIdRef.current = numId;
    if (onSelectCampaign) onSelectCampaign(numId);
  };

  const handleOpenSavedSnapshot = snap => {
    if (!snap?.analysisPayload) return;
    setActiveSnapshot(snap);
    setAnalysisData(snap.analysisPayload);
    setQuestionFilter('ALL');
    setQuestionPage(1);
    setTextSentimentFilterByQ({});
    setAnalysisSubTab('history');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleDeleteSnapshot = async snap => {
    if (!snap || deletingSnapshotId) return;
    if (
      !window.confirm(
        `Delete analysis report for "${snap.campaignTitle}" (${snap.campaignCode}) analyzed on ${formatIstDateDisplay(snap.createdAt)}? This action cannot be undone.`
      )
    ) {
      return;
    }
    setDeletingSnapshotId(snap.id);
    try {
      const res = await api.delete(`/campaigns/analysis-snapshots/${snap.id}`);
      notify(res.message || 'Saved analysis report deleted.', 'success');
      setSavedSnapshots(prev => prev.filter(s => s.id !== snap.id));
      setRecentSnapshots(prev => prev.filter(s => s.id !== snap.id));
      if (activeSnapshot && activeSnapshot.id === snap.id) {
        setActiveSnapshot(null);
        setAnalysisData(null);
      }
    } catch (err) {
      notify(err.data?.error || err.message || 'Failed to delete saved analysis report.', 'error');
    } finally {
      setDeletingSnapshotId(null);
    }
  };

  const handleDeleteCurrentReport = async () => {
    if (activeSnapshot) {
      await handleDeleteSnapshot(activeSnapshot);
      return;
    }
    if (!activeCampId || deletingReport || loadingAnalysis || rerunningNlp) return;
    if (
      !window.confirm(
        `Delete the consultation analysis report for "${camp.title}" (${camp.campaignCode})? You can re-run Get Analysis later from My Campaigns.`
      )
    ) {
      return;
    }
    setDeletingReport(true);
    try {
      const res = await api.delete(`/campaigns/${activeCampId}/analysis`);
      notify(res.message || 'Consultation analysis report deleted.', 'success');
      await fetchSavedSnapshots();
      await fetchCampaignAnalysis(activeCampId, false);
      if (onAnalysisUpdated) onAnalysisUpdated();
    } catch (err) {
      notify(err.data?.error || err.message || 'Failed to delete consultation analysis report.', 'error');
    } finally {
      setDeletingReport(false);
    }
  };

  const handleReRunNlpAnalysis = async () => {
    if (generatingAnalysis || rerunningNlp) return;
    if (!activeSnapshot && !activeCampId) return;
    setRerunningNlp(true);
    try {
      if (activeSnapshot) {
        const res = await api.post(`/campaigns/analysis-snapshots/${activeSnapshot.id}/rerun`);
        setAnalysisData(res);
        setActiveSnapshot(prev =>
          prev
            ? {
                ...prev,
                createdAt: res.analysisStatus?.analysisRanAt || new Date().toISOString(),
                positivePct: res.kpis?.sentiment?.positivePct ?? prev.positivePct,
                neutralPct: res.kpis?.sentiment?.neutralPct ?? prev.neutralPct,
                negativePct: res.kpis?.sentiment?.negativePct ?? prev.negativePct,
                consensusVerdict: res.kpis?.consensus?.verdict ?? prev.consensusVerdict,
                systemDecision: res.systemDecision?.decisionTitle ?? prev.systemDecision,
                analysisPayload: res,
              }
            : prev
        );
        await fetchSavedSnapshots();
        notify(res.message || 'NLP Sentiment Analysis re-run completed and saved.', 'success');
        if (onAnalysisUpdated) onAnalysisUpdated();
      } else {
        const res = await api.post(`/campaigns/${activeCampId}/analyze`);
        setAnalysisData(res);
        await fetchSavedSnapshots();
        notify(res.message || 'NLP Sentiment Analysis re-run completed and saved.', 'success');
        if (onAnalysisUpdated) onAnalysisUpdated();
      }
    } catch (err) {
      notify(err.data?.error || err.message || 'Failed to re-run NLP sentiment analysis.', 'error');
    } finally {
      setRerunningNlp(false);
    }
  };

  const handleExportBriefing = () => {
    setIsExporting(true);
    const prevTitle = document.title;
    if (camp?.title) {
      document.title = `${camp.title} - Consultation Analysis Report`;
    }
    setTimeout(() => {
      window.print();
      document.title = prevTitle;
      setIsExporting(false);
    }, 180);
  };

  // Empty state if there are neither recent consultations/snapshots nor history snapshots in DB
  if (!isSharedView && recentDropdownItems.length === 0 && savedSnapshots.length === 0 && !loadingSnapshots) {
    return (
      <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', paddingBottom: '2.5rem' }}>
        <div className="dash-panel" style={{ padding: '2.5rem 1.75rem', textAlign: 'center' }}>
          <div
            style={{
              width: '56px',
              height: '56px',
              borderRadius: '50%',
              background: 'rgba(194, 65, 12, 0.1)',
              color: 'var(--brand-accent)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '1rem',
            }}
          >
            <BarChart3 size={28} />
          </div>
          <h2 style={{ fontSize: '1.25rem', fontWeight: 800, margin: '0 0 0.45rem', color: 'var(--text-primary)' }}>
            No Completed Consultation Campaigns or Saved Analysis Reports Yet
          </h2>
          <p style={{ maxWidth: '540px', margin: '0 auto 1.35rem', fontSize: '0.86rem', color: 'var(--text-muted)', lineHeight: 1.55 }}>
            Policy Consultation Analysis is available for completed (<strong>CLOSED</strong>) campaigns as well as previously saved analysis snapshots from restarted/reverted campaigns. Complete an active consultation to run NLP sentiment analysis.
          </p>
          {onNavigateToCampaigns && (
            <button
              type="button"
              className="dash-btn-primary"
              onClick={onNavigateToCampaigns}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}
            >
              <FolderKanban size={15} /> Go to My Campaigns
            </button>
          )}
        </div>
      </div>
    );
  }

  const listCampMeta = closedCampaigns.find(c => Number(c.id) === Number(activeCampId)) || closedCampaigns[0];
  const camp = analysisData?.campaign || {
    id: listCampMeta?.id,
    title: listCampMeta?.title || 'Consultation Campaign',
    campaignCode: listCampMeta?.campaign_code || '',
    status: listCampMeta?.status || 'CLOSED',
    openingDate: listCampMeta?.opening_date,
    closingDate: listCampMeta?.closing_date,
  };

  const analysisStatus = analysisData?.analysisStatus || {
    isAnalyzed: false,
    hasPendingAnalysis: false,
    totalAnalyzableAnswers: 0,
    analyzedAnswersCount: 0,
    pendingAnswersCount: 0,
    analysisRanAt: null,
  };

  const kpis = analysisData?.kpis || {
    invitedCount: Number(listCampMeta?.participant_count || 0),
    participatedCount: Number(listCampMeta?.participated_count || 0),
    turnoutPct: 0,
    sentiment: {
      positive: 0,
      neutral: 0,
      negative: 0,
      totalClassified: 0,
      positivePct: 0,
      neutralPct: 0,
      negativePct: 0,
    },
    rating: {
      averageRating: null,
      maxScale: 5.0,
      totalRatingsCount: 0,
      ratingQuestionsCount: 0,
    },
    consensus: {
      verdict: 'PENDING NLP ANALYSIS',
      badgeTone: 'pending',
      subtitle: 'Click "Re-run NLP Analysis" to classify responses',
    },
  };

  const questionCounts = analysisData?.questionCounts || { all: 0, rating: 0, choice: 0, text: 0 };
  const departmentBreakdown = analysisData?.departmentBreakdown || [];
  const questions = analysisData?.questions || [];
  const filteredQuestions = questions.filter(q => questionFilter === 'ALL' || q.filterCategory === questionFilter);

  // Pagination: 7 questions per page
  const totalQuestionPages = Math.max(1, Math.ceil(filteredQuestions.length / QUESTIONS_PER_PAGE));
  const safeQuestionPage = Math.min(Math.max(1, questionPage), totalQuestionPages);
  const questionStartIdx = (safeQuestionPage - 1) * QUESTIONS_PER_PAGE;
  const paginatedQuestions = filteredQuestions.slice(questionStartIdx, questionStartIdx + QUESTIONS_PER_PAGE);

  // Build clean, plain-English final decision summary (normalizing both live data and older saved snapshots)
  const simpleDecision = (() => {
    const posPct = kpis.sentiment.positivePct || 0;
    const neuPct = kpis.sentiment.neutralPct || 0;
    const negPct = kpis.sentiment.negativePct || 0;
    const posCnt = kpis.sentiment.positive || 0;
    const neuCnt = kpis.sentiment.neutral || 0;
    const negCnt = kpis.sentiment.negative || 0;
    const totalClass = kpis.sentiment.totalClassified || 0;
    const avgRat = kpis.rating.averageRating;
    const lowDepts = departmentBreakdown.filter(d => d.lowAlignment).map(d => d.department);

    if (kpis.participatedCount === 0) {
      return {
        title: 'No Responses Recorded',
        tone: 'pending',
        summary: 'This consultation closed without any stakeholder submissions.',
      };
    }

    if (totalClass === 0 || analysisStatus.hasPendingAnalysis) {
      return {
        title: 'Re-run NLP Analysis to View Final Decision',
        tone: 'pending',
        summary: 'Click "Re-run NLP Analysis" at the top of the page to classify responses and generate the final consultation decision.',
      };
    }

    let title = 'Approve with Small Changes';
    let tone = 'positive';
    let summary = `${posPct}% of responses support this policy (${posCnt} positive, ${neuCnt} neutral, ${negCnt} critical). Overall sentiment supports moving forward with minor updates to address the concerns raised.`;

    if (posPct >= 75 && (avgRat === null || avgRat >= 3.8) && lowDepts.length === 0) {
      title = 'Ready to Approve';
      tone = 'positive';
      summary = `${posPct}% of responses are positive (${posCnt} positive, ${neuCnt} neutral, ${negCnt} critical)${avgRat !== null ? ` with a ${avgRat}/5.0 average rating` : ''}. There are no major objections across departments, so this policy is ready to roll out.`;
    } else if (posPct >= 60 && (avgRat === null || avgRat >= 3.2)) {
      title = 'Approve with Small Changes';
      tone = 'positive';
    } else if (posPct >= 40) {
      title = 'Revise Before Approving';
      tone = 'warning';
      summary = `Feedback is mixed (${posPct}% positive, ${neuPct} neutral, ${negPct}% critical), which is below the 60% approval target. Revisions are needed before final rollout.`;
    } else {
      title = 'Major Changes Needed';
      tone = 'negative';
      summary = `Many stakeholders raised concerns (${negPct}% critical vs. ${posPct}% positive). Major policy revisions are needed before moving forward.`;
    }

    return {
      title,
      tone,
      summary,
    };
  })();

  const consensusStyles = getConsensusStyles(kpis.consensus?.badgeTone);
  const decisionStyles = getConsensusStyles(simpleDecision.tone);
  const isReportReady = Boolean(activeSnapshot || (analysisData && analysisStatus.isAnalyzed));
  const isViewingHistoryReport = analysisSubTab === 'history' && Boolean(activeSnapshot);
  const dropdownValue = activeSnapshot && recentDropdownItems.some(i => i.kind === 'snapshot' && i.snapshot.id === activeSnapshot.id)
    ? `snap:${activeSnapshot.id}`
    : activeCampId
      ? `camp:${activeCampId}`
      : '';

  return (
    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', paddingBottom: '2.5rem' }}>
      {/* ── Fixed Header & Sub-Tabs (Everything below the tabs swaps per tab) ── */}
      <div className="dash-panel" style={{ padding: '1.25rem 1.5rem 0', margin: 0 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginBottom: '0.35rem', flexWrap: 'wrap' }}>
            {!isSharedView && onNavigateToCampaigns && (
              <button
                type="button"
                className="dash-btn-secondary dash-btn-sm"
                onClick={onNavigateToCampaigns}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.2rem 0.5rem' }}
                title="Back to My Campaigns"
              >
                <ArrowLeft size={14} /> Back
              </button>
            )}
            <h2 style={{ fontSize: '1.35rem', fontWeight: 800, margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--text-primary)' }}>
              <BarChart3 size={24} style={{ color: 'var(--brand-accent)' }} />
              Policy Consultation Analysis
            </h2>
            {isSharedView && (
              <span
                style={{
                  fontSize: '0.72rem',
                  fontWeight: 700,
                  padding: '0.18rem 0.6rem',
                  borderRadius: '999px',
                  background: 'rgba(194, 65, 12, 0.12)',
                  color: 'var(--brand-accent)',
                  border: '1px solid rgba(194, 65, 12, 0.25)',
                }}
              >
                Shared Executive View
              </span>
            )}
          </div>
          <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--text-muted)' }}>
            {isSharedView && sharedMeta
              ? `${sharedMeta.orgName || 'Organisation'} • Shared by ${sharedMeta.sharedByName || 'Campaign Manager'}`
              : 'System policy decision synthesis, question-level breakdowns, and preserved analysis snapshots across consultation cycles.'}
          </p>
        </div>

        {/* Sub-tabs: Consultation Analysis vs Saved Analysis History */}
        {!isSharedView && (
          <div className="dash-subtabs" style={{ marginTop: '1rem', marginBottom: 0, borderBottom: 'none' }}>
            <button
              type="button"
              className={`dash-subtab-btn ${analysisSubTab === 'report' ? 'active' : ''}`}
              onClick={() => {
                setAnalysisSubTab('report');
                setActiveSnapshot(null);
              }}
            >
              <BarChart3 size={15} /> Consultation Analysis
            </button>
            <button
              type="button"
              className={`dash-subtab-btn ${analysisSubTab === 'history' ? 'active' : ''}`}
              onClick={() => {
                setAnalysisSubTab('history');
                setActiveSnapshot(null);
              }}
            >
              <Archive size={15} /> Saved Analysis History ({savedSnapshots.length})
            </button>
          </div>
        )}
        {isSharedView && <div style={{ height: '1.15rem' }} />}
      </div>

      {/* ══════════════════════════════════════════════════════════
          SUB-TAB 2: SAVED ANALYSIS REPORTS HISTORY LIST
         ══════════════════════════════════════════════════════════ */}
      {analysisSubTab === 'history' && !activeSnapshot && (
        <div className="dash-panel animate-fade-in" style={{ padding: '1.4rem', margin: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Archive size={18} style={{ color: 'var(--brand-accent)' }} />
                Saved Analysis Reports History ({savedSnapshots.length})
              </h3>
              <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                Preserves consultation analysis reports performed more than 5 days ago.
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
              <div style={{ position: 'relative', minWidth: '250px' }}>
                <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
                <input
                  type="text"
                  className="dash-input"
                  value={historySearch}
                  onChange={e => setHistorySearch(e.target.value)}
                  placeholder="Search by campaign title or code..."
                  style={{ paddingLeft: '2rem', paddingRight: historySearch ? '2rem' : '0.75rem', fontSize: '0.82rem', minHeight: '36px' }}
                />
                {historySearch && (
                  <button
                    type="button"
                    onClick={() => setHistorySearch('')}
                    aria-label="Clear search"
                    style={{
                      position: 'absolute',
                      right: '8px',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      background: 'none',
                      border: 'none',
                      color: 'var(--text-muted)',
                      cursor: 'pointer',
                      padding: 0,
                      display: 'inline-flex',
                    }}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="dash-btn-secondary dash-btn-sm"
                onClick={fetchSavedSnapshots}
                disabled={loadingSnapshots}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
              >
                <RefreshCw size={13} className={loadingSnapshots ? 'animate-spin' : ''} /> Refresh History
              </button>
            </div>
          </div>

          {loadingSnapshots && savedSnapshots.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
              <Loader2 size={22} className="animate-spin" style={{ color: 'var(--brand-accent)', margin: '0 auto 0.5rem' }} />
              Loading saved analysis reports...
            </div>
          ) : savedSnapshots.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', background: 'var(--bg-secondary)', borderRadius: '8px', border: '1px solid var(--border-color)', fontSize: '0.84rem' }}>
              No saved historical analysis reports yet. Analyses older than 5 days or prior consultation cycles appear here automatically.
            </div>
          ) : filteredSavedSnapshots.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', background: 'var(--bg-secondary)', borderRadius: '8px', border: '1px solid var(--border-color)', fontSize: '0.84rem' }}>
              No saved reports matching "{historySearch}".
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
              {filteredSavedSnapshots.map(snap => (
                <div
                  key={snap.id}
                  style={{
                    padding: '0.95rem 1.15rem',
                    borderRadius: '8px',
                    background: 'var(--bg-secondary)',
                    border: '1px solid var(--border-color)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '0.85rem',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: '0.9rem', color: 'var(--text-primary)' }}>
                        {snap.campaignTitle}
                      </strong>
                      <span style={{ fontFamily: 'monospace', fontSize: '0.75rem', fontWeight: 700, padding: '0.08rem 0.4rem', borderRadius: '4px', background: 'var(--bg-primary)', border: '1px solid var(--border-color)' }}>
                        {snap.campaignCode}
                      </span>
                      <span
                        style={{
                          fontSize: '0.68rem',
                          fontWeight: 700,
                          padding: '0.1rem 0.45rem',
                          borderRadius: '4px',
                          background: 'var(--sentiment-positive-bg)',
                          color: 'var(--sentiment-positive)',
                        }}
                      >
                        COMPLETED
                      </span>
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                      <span>Analyzed: {formatIstDateDisplay(snap.createdAt)} {formatIstTimeDisplay(snap.createdAt)}</span>
                      <span>&bull;</span>
                      <span>Turnout: <strong>{snap.turnoutPct}%</strong> ({snap.participatedCount}/{snap.invitedCount})</span>
                      <span>&bull;</span>
                      <span style={{ color: 'var(--sentiment-positive)', fontWeight: 600 }}>{snap.positivePct}% Positive</span>
                      {snap.averageRating !== null && (
                        <>
                          <span>&bull;</span>
                          <span>Rating: <strong>{snap.averageRating}/5.0</strong></span>
                        </>
                      )}
                      <span>&bull;</span>
                      <span style={{ fontWeight: 700 }}>{snap.systemDecision || snap.consensusVerdict}</span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <button
                      type="button"
                      className="dash-btn-secondary dash-btn-sm"
                      onClick={() => handleOpenSavedSnapshot(snap)}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                    >
                      <Eye size={13} /> View Report
                    </button>
                    <button
                      type="button"
                      className="dash-btn-secondary dash-btn-sm"
                      style={{ color: 'var(--sentiment-negative)' }}
                      disabled={deletingSnapshotId === snap.id}
                      onClick={() => handleDeleteSnapshot(snap)}
                      title="Delete this saved analysis report from the database"
                    >
                      <Trash2 size={13} /> {deletingSnapshotId === snap.id ? 'Deleting...' : 'Delete'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════
          CONSULTATION ANALYSIS REPORT / SAVED HISTORY REPORT VIEW
         ══════════════════════════════════════════════════════════ */}
      {(analysisSubTab === 'report' || isViewingHistoryReport) && (
        <>
          {/* ── Minimal Loading Screen with Changing Text (Only after clicking Get Analysis) ── */}
          {generatingAnalysis ? (
            <div
              className="dash-panel animate-fade-in"
              style={{
                minHeight: '360px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                textAlign: 'center',
                padding: '3rem 1.5rem',
                margin: 0,
              }}
            >
              <div
                style={{
                  width: '52px',
                  height: '52px',
                  borderRadius: '50%',
                  background: 'rgba(194, 65, 12, 0.1)',
                  color: 'var(--brand-accent)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginBottom: '1.1rem',
                }}
              >
                <Loader2 size={26} className="animate-spin" />
              </div>
              <div style={{ fontSize: '1.05rem', fontWeight: 800, color: 'var(--text-primary)', marginBottom: '0.45rem' }}>
                {GET_ANALYSIS_STEPS[loadingStepIdx] || 'Analyzing consultation…'}
              </div>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                {camp.title}
              </div>
              <div style={{ display: 'inline-flex', gap: '6px', marginTop: '1.15rem' }}>
                {GET_ANALYSIS_STEPS.map((_, idx) => (
                  <span
                    key={idx}
                    style={{
                      width: idx === loadingStepIdx ? '20px' : '6px',
                      height: '6px',
                      borderRadius: '999px',
                      background: idx === loadingStepIdx ? 'var(--brand-accent)' : 'var(--border-color)',
                      transition: 'all 0.25s ease',
                    }}
                  />
                ))}
              </div>
            </div>
          ) : (
            <>
              {/* ── Consultation Selector & Action Toolbar (Below Tabs) ── */}
              <div className="dash-panel" style={{ padding: '1rem 1.35rem', margin: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                    {isViewingHistoryReport ? (
                      <button
                        type="button"
                        className="dash-btn-secondary dash-btn-sm"
                        onClick={() => setActiveSnapshot(null)}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontWeight: 600 }}
                      >
                        <ArrowLeft size={14} /> Back to History
                      </button>
                    ) : !isSharedView && (
                      <div style={{ position: 'relative', minWidth: '280px' }}>
                        <select
                          className="dash-input"
                          style={{
                            paddingRight: '2.2rem',
                            fontSize: '0.84rem',
                            fontWeight: 600,
                            cursor: 'pointer',
                            borderColor: 'var(--border-color)',
                            background: 'var(--bg-secondary)',
                            color: 'var(--text-primary)',
                            appearance: 'none',
                            WebkitAppearance: 'none',
                            MozAppearance: 'none',
                          }}
                          value={dropdownValue}
                          disabled={recentDropdownItems.length === 0}
                          onChange={e => handleCampaignChange(e.target.value)}
                        >
                          {recentDropdownItems.length === 0 ? (
                            <option value="">No recent analyses (past 5 days)</option>
                          ) : (
                            recentDropdownItems.map(item => (
                              <option key={item.key} value={item.key}>
                                {item.label}
                              </option>
                            ))
                          )}
                        </select>
                        <ChevronDown size={14} style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', color: 'var(--text-muted)' }} />
                      </div>
                    )}

                    <span
                      style={{
                        fontSize: '0.72rem',
                        background: isReportReady && !analysisStatus.hasPendingAnalysis
                          ? 'var(--sentiment-positive-bg)'
                          : 'rgba(194, 65, 12, 0.1)',
                        color: isReportReady && !analysisStatus.hasPendingAnalysis
                          ? 'var(--sentiment-positive)'
                          : 'var(--brand-accent)',
                        padding: '0.2rem 0.6rem',
                        borderRadius: '4px',
                        fontWeight: 700,
                      }}
                    >
                      {isSharedView
                        ? 'Shared Consultation Report'
                        : isViewingHistoryReport
                          ? 'Completed Consultation'
                          : isReportReady
                            ? 'NLP Verified'
                            : 'Past 5 Days'}
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                    {!isSharedView && !isViewingHistoryReport && isReportReady && (
                      <button
                        type="button"
                        className="dash-btn-secondary dash-btn-sm"
                        onClick={handleReRunNlpAnalysis}
                        disabled={
                          rerunningNlp ||
                          loadingAnalysis ||
                          (analysisStatus.totalAnalyzableAnswers === 0 &&
                            !questions.some(
                              q =>
                                (q.filterCategory === 'TEXT' && (q.responses || []).length > 0) ||
                                (q.filterCategory === 'RATING' && (q.totalResponses || 0) > 0)
                            ))
                        }
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700 }}
                        title={
                          analysisStatus.totalAnalyzableAnswers === 0
                            ? 'No open-text or rating responses available to classify'
                            : 'Re-run NLP sentiment classification and update saved snapshot'
                        }
                      >
                        <RefreshCw size={14} className={rerunningNlp ? 'animate-spin' : ''} />
                        {rerunningNlp ? 'Re-running...' : 'Re-run NLP Analysis'}
                      </button>
                    )}

                    {isReportReady && (
                      <button
                        type="button"
                        className="analysis-btn-print"
                        onClick={handleExportBriefing}
                        disabled={isExporting || loadingAnalysis || rerunningNlp}
                        title="Print or Save Consultation Summary as PDF"
                      >
                        <Printer size={14} /> {isExporting ? 'Preparing...' : 'Print Briefing'}
                      </button>
                    )}

                    {!isSharedView && isReportReady && (
                      <button
                        type="button"
                        className="analysis-btn-share"
                        onClick={handleOpenShareModal}
                        disabled={loadingAnalysis || rerunningNlp}
                        title="Share this analysis report with Admin or Campaign Managers via email"
                      >
                        <Share2 size={14} /> Share
                      </button>
                    )}

                    {!isSharedView && isReportReady && (
                      <button
                        type="button"
                        className="analysis-btn-delete"
                        disabled={deletingReport || (activeSnapshot && deletingSnapshotId === activeSnapshot.id)}
                        onClick={handleDeleteCurrentReport}
                        title="Delete this consultation analysis report from the database"
                      >
                        <Trash2 size={14} />{' '}
                        {deletingReport || (activeSnapshot && deletingSnapshotId === activeSnapshot.id)
                          ? 'Deleting...'
                          : 'Delete'}
                      </button>
                    )}
                  </div>
                </div>

                {!isSharedView && !isViewingHistoryReport && (
                  <div style={{ marginTop: '0.55rem', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                    Showing analyses performed in the past 5 days. Reports older than 5 days move to <strong>Saved Analysis History</strong>.
                  </div>
                )}

                {/* Selected Campaign Metadata Strip (shown when viewing an analyzed report or saved snapshot) */}
                {isReportReady && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.9rem',
                      flexWrap: 'wrap',
                      marginTop: '0.85rem',
                      paddingTop: '0.85rem',
                      borderTop: '1px solid var(--border-color)',
                      fontSize: '0.8rem',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                      <FolderKanban size={14} style={{ color: 'var(--brand-accent)' }} />
                      <strong style={{ color: 'var(--text-primary)' }}>{camp.title}</strong>
                    </span>
                    <span>&bull;</span>
                    <span
                      style={{
                        fontFamily: 'monospace',
                        fontWeight: 700,
                        background: 'var(--bg-secondary)',
                        padding: '0.1rem 0.45rem',
                        borderRadius: '4px',
                        border: '1px solid var(--border-color)',
                      }}
                    >
                      {camp.campaignCode}
                    </span>
                    <span>&bull;</span>
                    <span className="status-pill status-pill--closed" style={{ fontSize: '0.7rem' }}>
                      CLOSED
                    </span>
                    <span>&bull;</span>
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                      <Clock size={13} />
                      Window:{' '}
                      {camp.openingDate
                        ? `${formatIstDateDisplay(camp.openingDate)} ${formatIstTimeDisplay(camp.openingDate)}`
                        : 'Not set'}{' '}
                      &ndash;{' '}
                      {camp.closingDate
                        ? `${formatIstDateDisplay(camp.closingDate)} ${formatIstTimeDisplay(camp.closingDate)}`
                        : 'Not set'}
                    </span>
                    <span>&bull;</span>
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                      <Users size={13} />
                      Cohort: {kpis.invitedCount} Invited ({kpis.participatedCount} Submitted)
                    </span>
                    {(analysisStatus.analysisRanAt || activeSnapshot?.createdAt) && (
                      <>
                        <span>&bull;</span>
                        <span style={{ color: 'var(--sentiment-positive)', fontWeight: 600 }}>
                          Analyzed: {formatIstDateDisplay(analysisStatus.analysisRanAt || activeSnapshot?.createdAt)}{' '}
                          {formatIstTimeDisplay(analysisStatus.analysisRanAt || activeSnapshot?.createdAt)}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* ── Error Banner ── */}
              {analysisError && (
                <div
                  className="dash-panel"
                  style={{
                    padding: '1rem 1.25rem',
                    margin: 0,
                    borderColor: 'rgba(239, 68, 68, 0.35)',
                    background: 'rgba(239, 68, 68, 0.06)',
                    color: 'var(--sentiment-negative)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '1rem',
                  }}
                >
                  <span>{analysisError}</span>
                  <button
                    type="button"
                    className="dash-btn-secondary dash-btn-sm"
                    onClick={() => fetchCampaignAnalysis(activeCampId, false)}
                  >
                    Retry
                  </button>
                </div>
              )}

              {loadingAnalysis && !analysisData ? (
                <div className="dash-panel" style={{ padding: '3rem 1.5rem', textAlign: 'center', color: 'var(--text-muted)' }}>
                  <Loader2 size={26} className="animate-spin" style={{ color: 'var(--brand-accent)', margin: '0 auto 0.75rem' }} />
                  <div style={{ fontWeight: 700, fontSize: '0.95rem', color: 'var(--text-primary)' }}>
                    Checking Consultation Analysis...
                  </div>
                </div>
              ) : !isReportReady ? (
                <div className="dash-panel" style={{ padding: '3rem 1.75rem', textAlign: 'center', margin: 0 }}>
                  <div
                    style={{
                      width: '54px',
                      height: '54px',
                      borderRadius: '50%',
                      background: 'rgba(194, 65, 12, 0.1)',
                      color: 'var(--brand-accent)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      marginBottom: '1rem',
                    }}
                  >
                    <BarChart3 size={26} />
                  </div>
                  <h3 style={{ fontSize: '1.15rem', fontWeight: 800, margin: '0 0 0.45rem', color: 'var(--text-primary)' }}>
                    {recentDropdownItems.length === 0
                      ? 'No Recent Consultation Analyses (Past 5 Days)'
                      : 'Analysis Not Generated for This Consultation Yet'}
                  </h3>
                  <p style={{ maxWidth: '500px', margin: '0 auto 1.35rem', fontSize: '0.85rem', color: 'var(--text-muted)', lineHeight: 1.55 }}>
                    {recentDropdownItems.length === 0
                      ? 'Consultation Analysis shows reports performed within the past 5 days. Older reports are available in Saved Analysis History.'
                      : 'Analysis results are only displayed after clicking Get Analysis on a closed consultation in My Campaigns.'}
                  </p>
                  <div style={{ display: 'inline-flex', gap: '0.65rem', flexWrap: 'wrap', justifyContent: 'center' }}>
                    {onNavigateToCampaigns && (
                      <button
                        type="button"
                        className="dash-btn-primary"
                        onClick={onNavigateToCampaigns}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}
                      >
                        <FolderKanban size={15} /> Go to My Campaigns
                      </button>
                    )}
                    {savedSnapshots.length > 0 && (
                      <button
                        type="button"
                        className="dash-btn-secondary"
                        onClick={() => setAnalysisSubTab('history')}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}
                      >
                        <Archive size={15} /> View Saved History ({savedSnapshots.length})
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {/* ── Top Executive KPI Summary Tiles ── */}
                  <div className="cm-kpi-grid" style={{ margin: 0 }}>
                    {/* KPI 1: Response Rate */}
                    <div className="cm-kpi-card" style={{ borderTop: '3px solid var(--brand-accent)' }}>
                      <div className="cm-kpi-card__top">
                        <span className="cm-kpi-card__label">Turnout &amp; Sample Validity</span>
                        <div className="cm-kpi-card__icon" style={{ background: 'rgba(194, 65, 12, 0.12)', color: 'var(--brand-accent)' }}>
                          <TrendingUp size={18} />
                        </div>
              </div>
              <div className="cm-kpi-card__value">{kpis.turnoutPct}%</div>
              <div>
                <div className="cm-progress-track" style={{ height: '5px', marginBottom: '0.35rem' }}>
                  <div
                    className="cm-progress-fill"
                    style={{
                      width: `${kpis.turnoutPct}%`,
                      background: kpis.turnoutPct >= 70 ? 'var(--sentiment-positive)' : 'var(--brand-accent)',
                    }}
                  />
                </div>
                <div className="cm-kpi-card__meta">
                  <span>
                    {kpis.participatedCount} submitted out of {kpis.invitedCount} invited stakeholder{kpis.invitedCount === 1 ? '' : 's'}
                  </span>
                </div>
              </div>
            </div>

            {/* KPI 2: Overall Polarity Index */}
            <div className="cm-kpi-card" style={{ borderTop: '3px solid var(--sentiment-positive)' }}>
              <div className="cm-kpi-card__top">
                <span className="cm-kpi-card__label">Policy Polarity Index</span>
                <div className="cm-kpi-card__icon" style={{ background: 'var(--sentiment-positive-bg)', color: 'var(--sentiment-positive)' }}>
                  <CheckCircle2 size={18} />
                </div>
              </div>
              {kpis.sentiment.totalClassified > 0 ? (
                <>
                  <div
                    className="cm-kpi-card__value"
                    style={{
                      color:
                        kpis.sentiment.positivePct >= 60
                          ? 'var(--sentiment-positive)'
                          : kpis.sentiment.positivePct >= 40
                            ? '#d97706'
                            : 'var(--sentiment-negative)',
                    }}
                  >
                    {kpis.sentiment.positivePct}% Positive
                  </div>
                  <div className="cm-kpi-card__meta">
                    <span>
                      {kpis.sentiment.positive} Endorsed &bull; {kpis.sentiment.neutral} Neutral &bull; {kpis.sentiment.negative} Critical
                    </span>
                  </div>
                </>
              ) : (
                <>
                  <div className="cm-kpi-card__value" style={{ fontSize: '1.25rem', color: 'var(--text-muted)' }}>
                    Pending NLP
                  </div>
                  <div className="cm-kpi-card__meta">
                    <span>
                      {analysisStatus.pendingAnswersCount > 0
                        ? `${analysisStatus.pendingAnswersCount} response(s) awaiting manual NLP run`
                        : 'No analyzable responses recorded'}
                    </span>
                  </div>
                </>
              )}
            </div>

            {/* KPI 3: Average Satisfaction Rating */}
            <div className="cm-kpi-card" style={{ borderTop: '3px solid #6366f1' }}>
              <div className="cm-kpi-card__top">
                <span className="cm-kpi-card__label">Average Scale Rating</span>
                <div className="cm-kpi-card__icon" style={{ background: 'rgba(99, 102, 241, 0.12)', color: '#6366f1' }}>
                  <Sparkles size={18} />
                </div>
              </div>
              {kpis.rating.averageRating !== null ? (
                <>
                  <div className="cm-kpi-card__value">
                    {kpis.rating.averageRating}{' '}
                    <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>/ {Number(kpis.rating.maxScale || 5).toFixed(1)}</span>
                  </div>
                  <div className="cm-kpi-card__meta">
                    <span style={{ color: '#f59e0b', fontWeight: 600 }}>{renderStars(kpis.rating.averageRating)}</span>
                    <span>
                      {' '}Across {kpis.rating.ratingQuestionsCount} rating question{kpis.rating.ratingQuestionsCount === 1 ? '' : 's'}
                    </span>
                  </div>
                </>
              ) : (
                <>
                  <div className="cm-kpi-card__value" style={{ fontSize: '1.25rem', color: 'var(--text-muted)' }}>
                    N/A
                  </div>
                  <div className="cm-kpi-card__meta">
                    <span>
                      {kpis.rating.ratingQuestionsCount > 0
                        ? 'No rating responses submitted'
                        : 'No rating scale questions configured'}
                    </span>
                  </div>
                </>
              )}
            </div>

            {/* KPI 4: Decision Consensus Verdict */}
            <div className="cm-kpi-card" style={{ borderTop: `3px solid ${consensusStyles.topBorder}` }}>
              <div className="cm-kpi-card__top">
                <span className="cm-kpi-card__label">Consensus Status</span>
                <div className="cm-kpi-card__icon" style={{ background: 'rgba(14, 165, 233, 0.12)', color: '#0ea5e9' }}>
                  <CheckCircle2 size={18} />
                </div>
              </div>
              <div style={{ margin: '0.4rem 0' }}>
                <span
                  style={{
                    display: 'inline-block',
                    padding: '0.35rem 0.65rem',
                    borderRadius: '6px',
                    fontSize: '0.8rem',
                    fontWeight: 800,
                    background: consensusStyles.background,
                    color: consensusStyles.color,
                    border: consensusStyles.border,
                  }}
                >
                  {kpis.consensus?.verdict || 'PENDING NLP ANALYSIS'}
                </span>
              </div>
              <div className="cm-kpi-card__meta">
                <span>{kpis.consensus?.subtitle}</span>
              </div>
            </div>
          </div>

          {/* ── Section 1: Aggregate Consultation Overview (2-Column Grid) ── */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '1.25rem' }}>
            {/* Left: Overall Sentiment Distribution */}
            <div className="dash-panel" style={{ padding: '1.4rem' }}>
              <div className="dash-panel__title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.15rem' }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1rem', fontWeight: 700 }}>
                  <Sparkles size={17} style={{ color: 'var(--brand-accent)' }} />
                  Aggregate Sentiment Distribution
                </span>
                <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                  {kpis.sentiment.totalClassified > 0
                    ? `${kpis.sentiment.totalClassified} NLP Classified`
                    : 'Awaiting Manual NLP Run'}
                </span>
              </div>

              {/* Segmented Progress Bar */}
              <div
                style={{
                  height: '14px',
                  borderRadius: '7px',
                  overflow: 'hidden',
                  display: 'flex',
                  background: 'var(--bg-secondary)',
                  marginBottom: '1rem',
                  border: '1px solid var(--border-color)',
                }}
              >
                {kpis.sentiment.totalClassified > 0 ? (
                  <>
                    <div
                      style={{ width: `${kpis.sentiment.positivePct}%`, background: 'var(--sentiment-positive)' }}
                      title={`${kpis.sentiment.positivePct}% Positive`}
                    />
                    <div
                      style={{ width: `${kpis.sentiment.neutralPct}%`, background: '#f59e0b' }}
                      title={`${kpis.sentiment.neutralPct}% Neutral`}
                    />
                    <div
                      style={{ width: `${kpis.sentiment.negativePct}%`, background: 'var(--sentiment-negative)' }}
                      title={`${kpis.sentiment.negativePct}% Critical`}
                    />
                  </>
                ) : (
                  <div style={{ width: '100%', background: 'var(--border-color)' }} />
                )}
              </div>

              {/* Legend Metrics */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.75rem', textAlign: 'center' }}>
                <div style={{ padding: '0.6rem', borderRadius: '8px', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)' }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Positive</div>
                  <div style={{ fontSize: '1.1rem', fontWeight: 800, color: 'var(--sentiment-positive)' }}>
                    {kpis.sentiment.totalClassified > 0 ? `${kpis.sentiment.positivePct}%` : '—'}
                  </div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                    {kpis.sentiment.positive} response{kpis.sentiment.positive === 1 ? '' : 's'}
                  </div>
                </div>
                <div style={{ padding: '0.6rem', borderRadius: '8px', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)' }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Neutral</div>
                  <div style={{ fontSize: '1.1rem', fontWeight: 800, color: '#f59e0b' }}>
                    {kpis.sentiment.totalClassified > 0 ? `${kpis.sentiment.neutralPct}%` : '—'}
                  </div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                    {kpis.sentiment.neutral} response{kpis.sentiment.neutral === 1 ? '' : 's'}
                  </div>
                </div>
                <div style={{ padding: '0.6rem', borderRadius: '8px', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)' }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Critical</div>
                  <div style={{ fontSize: '1.1rem', fontWeight: 800, color: 'var(--sentiment-negative)' }}>
                    {kpis.sentiment.totalClassified > 0 ? `${kpis.sentiment.negativePct}%` : '—'}
                  </div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                    {kpis.sentiment.negative} response{kpis.sentiment.negative === 1 ? '' : 's'}
                  </div>
                </div>
              </div>
            </div>

            {/* Right: Departmental Turnout & Alignment */}
            <div className="dash-panel" style={{ padding: '1.4rem' }}>
              <div className="dash-panel__title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.15rem' }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1rem', fontWeight: 700 }}>
                  <Building2 size={17} style={{ color: 'var(--brand-accent)' }} />
                  Departmental Turnout &amp; Alignment
                </span>
                <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Cohort Cross-Tab</span>
              </div>

              {departmentBreakdown.length === 0 ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.82rem' }}>
                  No departmental participant records found for this campaign.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', maxHeight: '280px', overflowY: 'auto', paddingRight: '0.25rem' }}>
                  {departmentBreakdown.map(dept => {
                    const barColor =
                      dept.positivePct !== null
                        ? dept.positivePct >= 70
                          ? 'var(--sentiment-positive)'
                          : dept.positivePct >= 50
                            ? '#f59e0b'
                            : 'var(--sentiment-negative)'
                        : 'var(--brand-accent)';
                    return (
                      <div key={dept.department}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', marginBottom: '0.25rem', gap: '0.5rem' }}>
                          <span style={{ fontWeight: 600 }}>{dept.department}</span>
                          <span style={{ color: barColor, fontWeight: 700, textAlign: 'right' }}>
                            {dept.participatedCount}/{dept.invitedCount} Turnout ({dept.turnoutPct}%)
                            {dept.positivePct !== null ? ` • ${dept.positivePct}% Positive` : ''}
                            {dept.lowAlignment ? ' ⚠️' : ''}
                          </span>
                        </div>
                        <div className="cm-progress-track" style={{ height: '6px' }}>
                          <div
                            className="cm-progress-fill"
                            style={{
                              width: `${dept.turnoutPct}%`,
                              background: barColor,
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {departmentBreakdown.some(d => d.lowAlignment) && (
                <div style={{ marginTop: '0.9rem', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                  ⚠️ Low alignment (&lt;60% positive) detected in:{' '}
                  <strong>{departmentBreakdown.filter(d => d.lowAlignment).map(d => d.department).join(', ')}</strong>.
                </div>
              )}
            </div>
          </div>

          {/* ── Section 1B: Final Consultation Decision (Recommendations excluded for Phase 1) ── */}
          <div className="dash-panel" style={{ padding: '1.5rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <ShieldCheck size={19} style={{ color: 'var(--brand-accent)' }} />
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                  Final Consultation Decision
                </h3>
              </div>
              {kpis.sentiment.totalClassified > 0 && (
                <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 600 }}>
                  Based on {kpis.participatedCount} stakeholder submission{kpis.participatedCount === 1 ? '' : 's'} ({kpis.turnoutPct}% turnout)
                </span>
              )}
            </div>

            {/* Clean Verdict Summary Banner */}
            <div
              style={{
                padding: '1.1rem 1.25rem',
                borderRadius: '10px',
                background: decisionStyles.background,
                border: decisionStyles.border,
              }}
            >
              <div style={{ fontSize: '1.05rem', fontWeight: 800, color: decisionStyles.color, marginBottom: '0.3rem' }}>
                {simpleDecision.title}
              </div>
              <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--text-primary)', lineHeight: 1.55 }}>
                {simpleDecision.summary}
              </p>
            </div>
          </div>

          {/* ── Section 1C: Key Consultation Takeaways ── */}
          {(() => {
            const takeawayItems = (camp.suggestedNotes || '')
              .split('\n')
              .map(line => line.trim())
              .filter(line => line && !/^Key Consultation Takeaways/i.test(line));
            if (takeawayItems.length === 0) return null;
            return (
              <div className="dash-panel" style={{ padding: '1.35rem 1.5rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.85rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <Sparkles size={18} style={{ color: 'var(--brand-accent)' }} />
                    <h3 style={{ margin: 0, fontSize: '1.02rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                      Key Consultation Takeaways
                    </h3>
                  </div>
                  <span style={{ fontSize: '0.72rem', background: 'var(--bg-secondary)', padding: '0.18rem 0.55rem', borderRadius: '4px', border: '1px solid var(--border-color)', color: 'var(--text-muted)', fontWeight: 600 }}>
                    Executive Summary
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                  {takeawayItems.map((line, idx) => {
                    const stripped = line.replace(/^\d+\.\s*/, '');
                    const colonIdx = stripped.indexOf(':');
                    const heading = colonIdx > 0 ? stripped.slice(0, colonIdx).trim() : '';
                    const detail = colonIdx > 0 ? stripped.slice(colonIdx + 1).trim() : stripped;
                    return (
                      <div
                        key={idx}
                        style={{
                          padding: '0.7rem 0.9rem',
                          borderRadius: '8px',
                          background: 'var(--bg-secondary)',
                          border: '1px solid var(--border-color)',
                          fontSize: '0.84rem',
                          lineHeight: 1.5,
                          color: 'var(--text-secondary)',
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: '0.6rem',
                        }}
                      >
                        <span
                          style={{
                            width: '20px',
                            height: '20px',
                            borderRadius: '50%',
                            background: 'rgba(194, 65, 12, 0.12)',
                            color: 'var(--brand-accent)',
                            fontSize: '0.72rem',
                            fontWeight: 700,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                            marginTop: '1px',
                          }}
                        >
                          {idx + 1}
                        </span>
                        <div>
                          {heading ? (
                            <>
                              <strong style={{ color: 'var(--text-primary)' }}>{heading}: </strong>
                              <span>{detail}</span>
                            </>
                          ) : (
                            <span>{detail}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}

          {/* ── Section 2: Question-by-Question Deep Dive (Paginated: 7 per page) ── */}
          <div className="dash-panel" style={{ padding: '1.4rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1.25rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <FileText size={18} style={{ color: 'var(--brand-accent)' }} />
                  Question-by-Question Consultation Results
                </h3>
                <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  Showing {filteredQuestions.length === 0 ? 0 : questionStartIdx + 1}&ndash;{Math.min(questionStartIdx + QUESTIONS_PER_PAGE, filteredQuestions.length)} of {filteredQuestions.length} question{filteredQuestions.length === 1 ? '' : 's'} ({QUESTIONS_PER_PAGE} per page).
                </p>
              </div>

              {/* Question Type Filter Pills */}
              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                {[
                  { id: 'ALL', label: `All Questions (${questionCounts.all})` },
                  { id: 'RATING', label: `Rating & Scale (${questionCounts.rating})` },
                  { id: 'CHOICE', label: `Choice / Options (${questionCounts.choice})` },
                  { id: 'TEXT', label: `Open Feedback (${questionCounts.text})` },
                ].map(tab => (
                  <button
                    key={tab.id}
                    type="button"
                    className={`dash-btn-sm ${questionFilter === tab.id ? 'dash-btn-primary' : 'dash-btn-secondary'}`}
                    style={{ fontSize: '0.76rem', padding: '0.25rem 0.65rem' }}
                    onClick={() => {
                      setQuestionFilter(tab.id);
                      setQuestionPage(1);
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {paginatedQuestions.length === 0 ? (
              <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', background: 'var(--bg-secondary)', borderRadius: '8px', border: '1px solid var(--border-color)' }}>
                No questions match the selected filter in this consultation campaign.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
                {paginatedQuestions.map((q, idx) => {
                  const qNum = q.questionOrder || questionStartIdx + idx + 1;

                  if (q.filterCategory === 'RATING') {
                    return (
                      <div
                        key={q.id}
                        style={{
                          padding: '1.15rem',
                          borderRadius: '8px',
                          background: 'var(--bg-secondary)',
                          border: '1px solid var(--border-color)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.75rem' }}>
                          <div>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--brand-accent)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                              Question {qNum} &bull; Rating Scale ({q.minValue} to {q.maxValue} Stars)
                            </span>
                            <h4 style={{ margin: '0.2rem 0', fontSize: '0.95rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                              {q.questionText}
                            </h4>
                          </div>
                          <div style={{ textAlign: 'right' }}>
                            <div style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                              {q.totalResponses > 0 ? q.average : '—'}{' '}
                              <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>/ {Number(q.maxValue || 5).toFixed(1)}</span>
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              {q.totalResponses} rating{q.totalResponses === 1 ? '' : 's'} recorded
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginTop: '0.75rem' }}>
                          {(q.distribution || []).map(item => {
                            const span = Math.max(1, (q.maxValue || 5) - (q.minValue || 1));
                            const ratio = (item.star - (q.minValue || 1)) / span;
                            const barBg =
                              ratio >= 0.65
                                ? 'var(--sentiment-positive)'
                                : ratio <= 0.35
                                  ? 'var(--sentiment-negative)'
                                  : '#f59e0b';
                            return (
                              <div key={item.star} style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', fontSize: '0.78rem' }}>
                                <span style={{ width: '48px', fontWeight: 600, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '3px' }}>
                                  {item.star} <Star size={11} fill="#f59e0b" color="#f59e0b" />
                                </span>
                                <div style={{ flex: 1, height: '7px', background: 'var(--bg-primary)', borderRadius: '4px', overflow: 'hidden' }}>
                                  <div
                                    style={{
                                      width: `${item.pct}%`,
                                      height: '100%',
                                      background: barBg,
                                      borderRadius: '4px',
                                    }}
                                  />
                                </div>
                                <span style={{ width: '85px', textAlign: 'right', color: 'var(--text-muted)' }}>
                                  {item.pct}% ({item.count})
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }

                  if (q.filterCategory === 'CHOICE') {
                    return (
                      <div
                        key={q.id}
                        style={{
                          padding: '1.15rem',
                          borderRadius: '8px',
                          background: 'var(--bg-secondary)',
                          border: '1px solid var(--border-color)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.75rem' }}>
                          <div>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--brand-accent)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                              Question {qNum} &bull; {getQuestionTypeBadgeLabel(q.questionType)}
                            </span>
                            <h4 style={{ margin: '0.2rem 0', fontSize: '0.95rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                              {q.questionText}
                            </h4>
                          </div>
                          <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: 600 }}>
                            {q.totalResponses} response{q.totalResponses === 1 ? '' : 's'}
                          </span>
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                          {(q.optionsBreakdown || []).length === 0 ? (
                            <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>No option votes recorded yet.</div>
                          ) : (
                            q.optionsBreakdown.map((opt, oIdx) => (
                              <div key={oIdx} style={{ padding: '0.6rem 0.8rem', borderRadius: '6px', background: 'var(--bg-primary)', border: '1px solid var(--border-color)' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', marginBottom: '0.35rem', gap: '0.5rem' }}>
                                  <span style={{ fontWeight: 600 }}>{opt.label}</span>
                                  <strong style={{ color: 'var(--brand-accent)' }}>
                                    {opt.pct}% ({opt.votes} vote{opt.votes === 1 ? '' : 's'})
                                  </strong>
                                </div>
                                <div className="cm-progress-track" style={{ height: '5px' }}>
                                  <div className="cm-progress-fill" style={{ width: `${opt.pct}%`, background: 'var(--brand-accent)' }} />
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    );
                  }

                  // Open-Ended Qualitative Feedback (TEXT)
                  const activeSentFilter = textSentimentFilterByQ[q.id] || 'ALL';
                  const visibleResponses = (q.responses || []).filter(r =>
                    activeSentFilter === 'ALL' ? true : r.sentiment === activeSentFilter
                  );

                  return (
                    <div
                      key={q.id}
                      style={{
                        padding: '1.15rem',
                        borderRadius: '8px',
                        background: 'var(--bg-secondary)',
                        border: '1px solid var(--border-color)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.6rem', marginBottom: '0.85rem' }}>
                        <div>
                          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--brand-accent)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                            Question {qNum} &bull; Open-Ended Stakeholder Feedback
                          </span>
                          <h4 style={{ margin: '0.2rem 0', fontSize: '0.95rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                            {q.questionText}
                          </h4>
                        </div>

                        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            onClick={() => setTextSentimentFilterByQ(p => ({ ...p, [q.id]: 'ALL' }))}
                            style={{
                              fontSize: '0.72rem',
                              padding: '0.18rem 0.55rem',
                              borderRadius: '4px',
                              border: activeSentFilter === 'ALL' ? '1px solid var(--brand-accent)' : '1px solid var(--border-color)',
                              background: activeSentFilter === 'ALL' ? 'rgba(194, 65, 12, 0.12)' : 'var(--bg-primary)',
                              color: activeSentFilter === 'ALL' ? 'var(--brand-accent)' : 'var(--text-secondary)',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            All ({q.totalResponses})
                          </button>
                          <button
                            type="button"
                            onClick={() => setTextSentimentFilterByQ(p => ({ ...p, [q.id]: 'POSITIVE' }))}
                            style={{
                              fontSize: '0.72rem',
                              padding: '0.18rem 0.55rem',
                              borderRadius: '4px',
                              border: activeSentFilter === 'POSITIVE' ? '1px solid var(--sentiment-positive)' : '1px solid transparent',
                              background: 'var(--sentiment-positive-bg)',
                              color: 'var(--sentiment-positive)',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            {q.sentimentCounts?.positive || 0} Positive
                          </button>
                          <button
                            type="button"
                            onClick={() => setTextSentimentFilterByQ(p => ({ ...p, [q.id]: 'NEUTRAL' }))}
                            style={{
                              fontSize: '0.72rem',
                              padding: '0.18rem 0.55rem',
                              borderRadius: '4px',
                              border: activeSentFilter === 'NEUTRAL' ? '1px solid #f59e0b' : '1px solid transparent',
                              background: 'rgba(245, 158, 11, 0.12)',
                              color: '#d97706',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            {q.sentimentCounts?.neutral || 0} Neutral
                          </button>
                          <button
                            type="button"
                            onClick={() => setTextSentimentFilterByQ(p => ({ ...p, [q.id]: 'NEGATIVE' }))}
                            style={{
                              fontSize: '0.72rem',
                              padding: '0.18rem 0.55rem',
                              borderRadius: '4px',
                              border: activeSentFilter === 'NEGATIVE' ? '1px solid var(--sentiment-negative)' : '1px solid transparent',
                              background: 'var(--sentiment-negative-bg)',
                              color: 'var(--sentiment-negative)',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            {q.sentimentCounts?.negative || 0} Critical
                          </button>
                          {(q.sentimentCounts?.pending || 0) > 0 && (
                            <button
                              type="button"
                              onClick={() => setTextSentimentFilterByQ(p => ({ ...p, [q.id]: 'PENDING' }))}
                              style={{
                                fontSize: '0.72rem',
                                padding: '0.18rem 0.55rem',
                                borderRadius: '4px',
                                border: activeSentFilter === 'PENDING' ? '1px solid var(--text-muted)' : '1px solid var(--border-color)',
                                background: 'var(--bg-primary)',
                                color: 'var(--text-muted)',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              {q.sentimentCounts.pending} Pending NLP
                            </button>
                          )}
                        </div>
                      </div>

                      {visibleResponses.length === 0 ? (
                        <div style={{ padding: '1.15rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.82rem', background: 'var(--bg-primary)', borderRadius: '6px', border: '1px solid var(--border-color)' }}>
                          {(q.responses || []).length === 0
                            ? 'No stakeholder text responses were submitted for this question.'
                            : 'No responses match the selected sentiment filter.'}
                        </div>
                      ) : (
                        <div>
                          {visibleResponses.length > 5 && (
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                marginBottom: '0.5rem',
                                fontSize: '0.73rem',
                                color: 'var(--text-muted)',
                                fontWeight: 600,
                              }}
                            >
                              <span>Showing {visibleResponses.length} responses</span>
                              <span style={{ color: 'var(--brand-accent)' }}>Scroll below to view all</span>
                            </div>
                          )}
                          <div
                            className={visibleResponses.length > 5 ? 'analysis-responses-scroll' : undefined}
                            style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}
                          >
                            {visibleResponses.map(resp => {
                            const isPos = resp.sentiment === 'POSITIVE';
                            const isNeg = resp.sentiment === 'NEGATIVE';
                            const isNeu = resp.sentiment === 'NEUTRAL';
                            const leftBorderColor = isPos
                              ? 'var(--sentiment-positive)'
                              : isNeg
                                ? 'var(--sentiment-negative)'
                                : isNeu
                                  ? '#f59e0b'
                                  : 'var(--border-color)';
                            const badgeColor = isPos
                              ? 'var(--sentiment-positive)'
                              : isNeg
                                ? 'var(--sentiment-negative)'
                                : isNeu
                                  ? '#d97706'
                                  : 'var(--text-muted)';
                            const badgeText = isPos
                              ? '🟢 Positive Endorsement'
                              : isNeg
                                ? '🔴 Critical Concern / Friction'
                                : isNeu
                                  ? '🟡 Constructive Suggestion / Neutral'
                                  : '⏳ Pending NLP Analysis';

                            return (
                              <div
                                key={resp.id}
                                style={{
                                  padding: '0.8rem 0.9rem',
                                  borderRadius: '6px',
                                  background: 'var(--bg-primary)',
                                  borderLeft: `3px solid ${leftBorderColor}`,
                                  borderTop: '1px solid var(--border-color)',
                                  borderRight: '1px solid var(--border-color)',
                                  borderBottom: '1px solid var(--border-color)',
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.35rem', fontSize: '0.75rem' }}>
                                  <span style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
                                    {resp.stakeholderName} &bull; <span style={{ color: 'var(--brand-accent)' }}>{resp.department}</span>
                                    {resp.designation ? (
                                      <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}>
                                        {' '}({resp.designation}{resp.category ? ` · ${resp.category}` : ''})
                                      </span>
                                    ) : null}
                                  </span>
                                  <span style={{ color: badgeColor, fontWeight: 700 }}>{badgeText}</span>
                                </div>
                                <p style={{ margin: 0, fontSize: '0.83rem', color: 'var(--text-secondary)', lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>
                                  "{resp.text}"
                                </p>
                              </div>
                            );
                          })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* ── Question Numbered Pagination Bar (7 Questions per Page) ── */}
            {filteredQuestions.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.75rem',
                  marginTop: '1.25rem',
                  paddingTop: '1rem',
                  borderTop: '1px solid var(--border-color)',
                }}
              >
                <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: 600 }}>
                  Page {safeQuestionPage} of {totalQuestionPages} &bull; Showing {questionStartIdx + 1}&ndash;{Math.min(questionStartIdx + QUESTIONS_PER_PAGE, filteredQuestions.length)} of {filteredQuestions.length} questions
                </span>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary dash-btn-sm"
                    disabled={safeQuestionPage <= 1}
                    onClick={() => setQuestionPage(p => Math.max(1, p - 1))}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', padding: '0.28rem 0.6rem' }}
                  >
                    <ChevronLeft size={14} /> Prev
                  </button>

                  {Array.from({ length: totalQuestionPages }, (_, i) => i + 1).map(pageNum => (
                    <button
                      key={pageNum}
                      type="button"
                      className={`dash-btn-sm ${safeQuestionPage === pageNum ? 'dash-btn-primary' : 'dash-btn-secondary'}`}
                      onClick={() => setQuestionPage(pageNum)}
                      style={{
                        minWidth: '32px',
                        padding: '0.28rem 0.55rem',
                        fontSize: '0.78rem',
                        fontWeight: 700,
                      }}
                    >
                      {pageNum}
                    </button>
                  ))}

                  <button
                    type="button"
                    className="dash-btn-secondary dash-btn-sm"
                    disabled={safeQuestionPage >= totalQuestionPages}
                    onClick={() => setQuestionPage(p => Math.min(totalQuestionPages, p + 1))}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', padding: '0.28rem 0.6rem' }}
                  >
                    Next <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            )}
          </div>
                </>
              )}
            </>
          )}
        </>
      )}

      {/* ── Share Analysis Modal ── */}
      {showShareModal &&
        !isSharedView &&
        createPortal(
          <div className="dash-modal-backdrop" style={{ zIndex: 100000 }} onClick={() => !sendingShare && setShowShareModal(false)}>
            <div
              className="dash-modal animate-fade-in"
              style={{ maxWidth: '500px', width: '92%' }}
              onClick={e => e.stopPropagation()}
            >
              <div className="dash-modal-header" style={{ marginBottom: '0.9rem', paddingBottom: '0.65rem' }}>
                <h3 className="dash-modal-title" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.05rem', fontWeight: 800 }}>
                  <Share2 size={18} style={{ color: 'var(--brand-accent)' }} />
                  Share Analysis Report
                </h3>
                <button
                  type="button"
                  onClick={() => !sendingShare && setShowShareModal(false)}
                  style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
                >
                  <X size={18} />
                </button>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
                <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                  Select Admin or Campaign Managers to email a secure link for <strong>{camp.title}</strong>. Recipients verify using Organisation Code and their account password.
                </p>

                {shareError && (
                  <div
                    style={{
                      padding: '0.65rem 0.85rem',
                      borderRadius: '8px',
                      background: 'var(--sentiment-negative-bg)',
                      color: 'var(--sentiment-negative)',
                      fontSize: '0.82rem',
                      fontWeight: 600,
                    }}
                  >
                    {shareError}
                  </div>
                )}

                {loadingRecipients ? (
                  <div style={{ padding: '1.75rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
                    <Loader2 size={20} className="animate-spin" style={{ margin: '0 auto 0.4rem', color: 'var(--brand-accent)' }} />
                    Loading recipients...
                  </div>
                ) : shareRecipients.length === 0 ? (
                  <div
                    style={{
                      padding: '1.25rem',
                      textAlign: 'center',
                      borderRadius: '8px',
                      background: 'var(--bg-secondary)',
                      border: '1px solid var(--border-color)',
                      fontSize: '0.84rem',
                      color: 'var(--text-muted)',
                    }}
                  >
                    No Admin or other Campaign Managers available to share with.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', maxHeight: '260px', overflowY: 'auto', paddingRight: '2px' }}>
                    {shareRecipients.map(rec => {
                      const isSelected = selectedRecipientIds.includes(rec.id);
                      const roleText = Array.isArray(rec.roles) && rec.roles.includes('ADMIN') ? 'Admin' : 'Campaign Manager';
                      return (
                        <button
                          key={rec.id}
                          type="button"
                          onClick={() => handleToggleRecipient(rec.id)}
                          style={{
                            width: '100%',
                            textAlign: 'left',
                            padding: '0.65rem 0.85rem',
                            borderRadius: '8px',
                            border: isSelected ? '1.5px solid var(--brand-accent)' : '1px solid var(--border-color)',
                            background: isSelected ? 'rgba(194, 65, 12, 0.06)' : 'var(--bg-secondary)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '0.75rem',
                            cursor: 'pointer',
                            transition: 'border-color 0.15s ease, background 0.15s ease',
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                              <strong style={{ fontSize: '0.86rem', color: 'var(--text-primary)' }}>
                                {rec.fullName}
                              </strong>
                              <span
                                style={{
                                  fontSize: '0.68rem',
                                  fontWeight: 700,
                                  padding: '0.1rem 0.45rem',
                                  borderRadius: '4px',
                                  background: roleText === 'Admin' ? 'rgba(37, 99, 235, 0.12)' : 'var(--bg-primary)',
                                  color: roleText === 'Admin' ? '#2563eb' : 'var(--text-secondary)',
                                  border: '1px solid var(--border-color)',
                                }}
                              >
                                {roleText}
                              </span>
                            </div>
                            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginTop: '0.15rem', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {rec.email}{rec.department ? ` • ${rec.department}` : ''}
                            </div>
                          </div>
                          <span
                            style={{
                              width: '21px',
                              height: '21px',
                              borderRadius: '6px',
                              flexShrink: 0,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              border: isSelected ? '2px solid #c2410c' : '2px solid var(--text-secondary)',
                              background: isSelected ? '#c2410c' : 'var(--bg-card)',
                              color: '#ffffff',
                              boxShadow: isSelected ? 'none' : 'inset 0 0 0 1px rgba(0, 0, 0, 0.04)',
                            }}
                          >
                            {isSelected && <Check size={14} strokeWidth={3} />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '1.15rem', paddingTop: '0.85rem', borderTop: '1px solid var(--border-color)' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  disabled={sendingShare}
                  onClick={() => setShowShareModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="analysis-btn-share"
                  disabled={sendingShare || loadingRecipients || selectedRecipientIds.length === 0}
                  onClick={handleSendShareLinks}
                >
                  <Mail size={14} />
                  {sendingShare
                    ? 'Sending...'
                    : `Send Share Link${selectedRecipientIds.length > 0 ? ` (${selectedRecipientIds.length})` : ''}`}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ── Dedicated Formatted Print Briefing Portal (Visible ONLY on Print / Save as PDF) ── */}
      {(isSharedView || analysisSubTab === 'report' || isViewingHistoryReport) && isReportReady && analysisData && (
        <PrintBriefingDocument
          camp={camp}
          kpis={kpis}
          simpleDecision={simpleDecision}
          analysisStatus={analysisStatus}
          activeSnapshot={activeSnapshot}
          departmentBreakdown={departmentBreakdown}
          questions={questions}
          orgLogoUrl={orgLogoUrl || sharedMeta?.orgLogoUrl || ''}
          orgName={orgName || sharedMeta?.orgName || ''}
        />
      )}
    </div>
  );
}
