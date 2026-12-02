import { useState, useEffect } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import {
  ShieldCheck,
  AlertCircle,
  Lock,
  Eye,
  EyeOff,
  BarChart3,
  ArrowRight,
  Building2,
} from 'lucide-react';
import api from '../services/api';
import CampaignAnalysisSkeleton from '../components/campaign/CampaignAnalysisSkeleton';

export default function SharedAnalysisPage() {
  const [searchParams] = useSearchParams();
  const token = (searchParams.get('token') || '').trim();

  const [checkingToken, setCheckingToken] = useState(true);
  const [shareInfo, setShareInfo] = useState(null);
  const [tokenError, setTokenError] = useState('');

  const [orgCode, setOrgCode] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState('');

  const [verifiedData, setVerifiedData] = useState(null);

  useEffect(() => {
    let active = true;
    async function inspectLink() {
      if (!token) {
        setTokenError('Missing shared analysis token.');
        setCheckingToken(false);
        return;
      }
      try {
        const res = await api.get(`/campaigns/shared-analysis/${encodeURIComponent(token)}`);
        if (!active) return;
        setShareInfo(res);
      } catch (err) {
        if (!active) return;
        setTokenError(err.message || 'Shared analysis link is invalid or expired.');
      } finally {
        if (active) setCheckingToken(false);
      }
    }
    inspectLink();
    return () => {
      active = false;
    };
  }, [token]);

  const handleVerifySubmit = async e => {
    e.preventDefault();
    setVerifyError('');

    if (!orgCode.trim()) {
      setVerifyError('Organisation Code is required.');
      return;
    }
    if (!password) {
      setVerifyError('Your account password is required.');
      return;
    }

    setVerifying(true);
    try {
      const res = await api.post(`/campaigns/shared-analysis/${encodeURIComponent(token)}/verify`, {
        orgCode: orgCode.trim().toUpperCase(),
        password,
      });
      setVerifiedData(res);
    } catch (err) {
      setVerifyError(err.message || 'Verification failed. Check your Organisation Code and password.');
    } finally {
      setVerifying(false);
    }
  };

  if (verifiedData?.analysis) {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--bg-primary)', padding: '1.75rem 1.25rem' }}>
        <div style={{ maxWidth: '1260px', margin: '0 auto' }}>
          <CampaignAnalysisSkeleton
            sharedAnalysis={verifiedData.analysis}
            sharedMeta={verifiedData.sharedMeta}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--bg-primary)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '2rem 1rem',
      }}
    >
      <div
        className="dash-panel animate-fade-in"
        style={{
          width: '100%',
          maxWidth: '470px',
          padding: '2rem',
          borderTop: '4px solid var(--brand-accent)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', marginBottom: '0.75rem' }}>
          <div
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              background: 'rgba(194, 65, 12, 0.12)',
              color: 'var(--brand-accent)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <BarChart3 size={20} />
          </div>
          <div>
            <h2 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 800, color: 'var(--text-primary)' }}>
              Shared Consultation Analysis
            </h2>
            <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              Verify your credentials to view report
            </p>
          </div>
        </div>

        {checkingToken ? (
          <div style={{ padding: '1.5rem 0', textAlign: 'center', fontSize: '0.88rem', color: 'var(--text-secondary)' }}>
            Validating shared link...
          </div>
        ) : tokenError ? (
          <div>
            <div
              style={{
                background: 'rgba(239, 68, 68, 0.08)',
                border: '1px solid rgba(239, 68, 68, 0.3)',
                borderRadius: '8px',
                padding: '0.9rem',
                color: '#dc2626',
                fontSize: '0.86rem',
                display: 'flex',
                gap: '0.55rem',
                alignItems: 'flex-start',
                margin: '1rem 0 1.25rem',
              }}
            >
              <AlertCircle size={17} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{tokenError}</span>
            </div>
            <Link to="/login" className="dash-btn-primary" style={{ textDecoration: 'none' }}>
              Go to Login
            </Link>
          </div>
        ) : (
          <>
            <div
              style={{
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border-color)',
                borderRadius: '8px',
                padding: '0.85rem 1rem',
                marginBottom: '1.25rem',
                fontSize: '0.82rem',
                lineHeight: 1.5,
                color: 'var(--text-secondary)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                <Building2 size={14} style={{ color: 'var(--brand-accent)' }} />
                {shareInfo?.orgName}
              </div>
              <div style={{ marginTop: '0.2rem' }}>
                <strong>{shareInfo?.campaignTitle}</strong> ({shareInfo?.campaignCode})
              </div>
              <div style={{ marginTop: '0.2rem', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                Shared with {shareInfo?.recipientEmail} by {shareInfo?.sharedByName}
              </div>
            </div>

            {verifyError && (
              <div
                style={{
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                  borderRadius: '8px',
                  padding: '0.7rem 0.85rem',
                  color: '#dc2626',
                  fontSize: '0.82rem',
                  display: 'flex',
                  gap: '0.5rem',
                  alignItems: 'center',
                  marginBottom: '1rem',
                }}
              >
                <AlertCircle size={15} style={{ flexShrink: 0 }} />
                <span>{verifyError}</span>
              </div>
            )}

            <form onSubmit={handleVerifySubmit}>
              <div style={{ marginBottom: '0.95rem' }}>
                <label className="dash-label">Organisation Code *</label>
                <div style={{ position: 'relative' }}>
                  <input
                    type="text"
                    className="dash-input"
                    required
                    placeholder="Enter your Organisation Code"
                    value={orgCode}
                    onChange={e => setOrgCode(e.target.value.toUpperCase())}
                    style={{ fontFamily: 'monospace', letterSpacing: '0.06em', paddingLeft: '2.1rem' }}
                  />
                  <ShieldCheck
                    size={15}
                    style={{
                      position: 'absolute',
                      left: '10px',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: 'var(--text-muted)',
                      pointerEvents: 'none',
                    }}
                  />
                </div>
              </div>

              <div style={{ marginBottom: '1.25rem' }}>
                <label className="dash-label">Account Password *</label>
                <div style={{ position: 'relative' }}>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    className="dash-input"
                    required
                    placeholder="Enter your PotentPolicy password"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    style={{ paddingLeft: '2.1rem', paddingRight: '2.35rem' }}
                  />
                  <Lock
                    size={15}
                    style={{
                      position: 'absolute',
                      left: '10px',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: 'var(--text-muted)',
                      pointerEvents: 'none',
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(v => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    style={{
                      position: 'absolute',
                      right: '8px',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      background: 'none',
                      border: 'none',
                      color: 'var(--text-muted)',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      padding: '0.2rem',
                    }}
                  >
                    {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                className="analysis-btn-share"
                disabled={verifying}
                style={{ width: '100%', justifyContent: 'center', padding: '0.62rem 1rem', fontSize: '0.86rem' }}
              >
                {verifying ? 'Verifying...' : 'Verify & View Analysis Report'} <ArrowRight size={15} />
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
