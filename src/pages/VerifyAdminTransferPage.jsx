import { useState, useEffect } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { ShieldCheck, CheckCircle2, AlertCircle, Lock, ArrowRight, Clock, Eye, EyeOff, Check } from 'lucide-react';
import api from '../services/api';

const PASSWORD_RULES = [
  { id: 'len', label: 'At least 8 characters', test: v => v.length >= 8 },
  { id: 'upper', label: 'At least 1 uppercase letter (A–Z)', test: v => /[A-Z]/.test(v) },
  { id: 'num', label: 'At least 1 number (0–9)', test: v => /\d/.test(v) },
  { id: 'spec', label: 'At least 1 special character (!@#$%^&*)', test: v => /[!@#$%^&*]/.test(v) },
];

function formatRemainingDuration(ms) {
  if (ms <= 0) return 'Expired';
  const totalSec = Math.floor(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m remaining`;
  return `${mins}m ${secs}s remaining`;
}

export default function VerifyAdminTransferPage() {
  const [searchParams] = useSearchParams();
  const token = (searchParams.get('token') || '').trim();

  const [checkingToken, setCheckingToken] = useState(true);
  const [tokenInfo, setTokenInfo] = useState(null);
  const [tokenError, setTokenError] = useState('');
  const [step, setStep] = useState('VERIFY_OTP'); // 'VERIFY_OTP' | 'CREATE_PASSWORD'

  const [orgCode, setOrgCode] = useState('');
  const [otp, setOtp] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState('');
  const [infoMessage, setInfoMessage] = useState('');
  const [verifiedData, setVerifiedData] = useState(null);
  const [remainingText, setRemainingText] = useState('');

  useEffect(() => {
    if (!tokenInfo?.expiresAt || verifiedData) return;
    const updateRemaining = () => {
      const diff = new Date(tokenInfo.expiresAt).getTime() - Date.now();
      setRemainingText(formatRemainingDuration(diff));
      if (diff <= 0) {
        setTokenError('This verification link has expired (24-hour time limit exceeded). Please ask the current administrator to send a new request.');
      }
    };
    updateRemaining();
    const timer = setInterval(updateRemaining, 1000);
    return () => clearInterval(timer);
  }, [tokenInfo, verifiedData]);

  useEffect(() => {
    let active = true;
    async function checkLink() {
      if (!token) {
        setTokenError('Missing administrator verification token.');
        setCheckingToken(false);
        return;
      }
      try {
        const res = await api.get(`/auth/verify-admin-transfer/${encodeURIComponent(token)}`);
        if (!active) return;
        setTokenInfo(res);
        if (res.step === 'CREATE_PASSWORD') {
          setStep('CREATE_PASSWORD');
        }
      } catch (err) {
        if (!active) return;
        setTokenError(err.message || 'Invalid or expired verification link.');
      } finally {
        if (active) setCheckingToken(false);
      }
    }
    checkLink();
    return () => {
      active = false;
    };
  }, [token]);

  const handleResendOtp = async () => {
    setError('');
    setInfoMessage('');
    if (!orgCode.trim()) {
      setError('Enter your Organisation Code first to resend OTP.');
      return;
    }
    setResending(true);
    try {
      const res = await api.post('/auth/verify-admin-transfer/resend-otp', {
        token,
        orgCode: orgCode.trim().toUpperCase(),
      });
      setInfoMessage(res.message || 'A fresh 6-digit OTP has been sent to your email.');
    } catch (err) {
      setError(err.message || 'Failed to resend OTP.');
    } finally {
      setResending(false);
    }
  };

  const handleVerifyOtp = async e => {
    e.preventDefault();
    setError('');
    setInfoMessage('');
    if (!orgCode.trim() || !otp.trim()) {
      setError('Please enter both Organisation Code and the 6-digit OTP sent to your email.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.post('/auth/verify-admin-transfer/verify-otp', {
        token,
        orgCode: orgCode.trim().toUpperCase(),
        otp: otp.trim(),
      });
      setInfoMessage(res.message || 'Organisation Code and OTP verified. Please create your password.');
      setStep('CREATE_PASSWORD');
    } catch (err) {
      setError(err.message || 'Verification failed. Please check your Organisation Code and OTP.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreatePasswordAndActivate = async e => {
    e.preventDefault();
    setError('');
    setInfoMessage('');
    const failedRule = PASSWORD_RULES.find(r => !r.test(newPassword));
    if (failedRule) {
      setError('Password must be at least 8 characters and include 1 uppercase letter, 1 number, and 1 special character (!@#$%^&*).');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New password and confirm password do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.post('/auth/verify-admin-transfer', {
        token,
        newPassword,
        confirmPassword,
      });
      setVerifiedData(res);
    } catch (err) {
      setError(err.message || 'Failed to create password and activate account.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--bg-primary)',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        alignItems: 'center',
        padding: '2.5rem 1.5rem',
        fontFamily: 'Inter, sans-serif',
      }}
    >
      <div
        style={{
          maxWidth: '480px',
          width: '100%',
          background: 'var(--bg-card)',
          border: '1px solid var(--border-color)',
          borderRadius: '16px',
          padding: '2.25rem',
          boxShadow: 'var(--shadow-lg)',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: '1.75rem',
          }}
        >
          <Link
            to="/"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.6rem',
              textDecoration: 'none',
              color: 'var(--text-primary)',
              fontWeight: '700',
              fontFamily: 'Outfit, sans-serif',
            }}
          >
            <svg width="22" height="22" viewBox="0 0 32 32" fill="none">
              <rect width="32" height="32" rx="7" fill="var(--brand-accent)" />
              <path d="M8 10h10a6 6 0 0 1 0 12H8V10z" fill="white" opacity="0.9" />
              <rect x="8" y="14" width="7" height="4" rx="1" fill="var(--brand-accent)" />
            </svg>
            <span>PotentPolicy</span>
          </Link>
          <span
            style={{
              fontSize: '0.78rem',
              color: 'var(--text-muted)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.35rem',
            }}
          >
            <Lock size={13} /> Admin Verification
          </span>
        </div>

        {checkingToken ? (
          <div style={{ textAlign: 'center', padding: '1.5rem 0', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
            Validating verification link...
          </div>
        ) : tokenError ? (
          <div className="animate-fade-in">
            <div
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: '0.6rem',
                padding: '0.9rem 1rem',
                borderRadius: '10px',
                background: 'rgba(239, 68, 68, 0.08)',
                border: '1px solid rgba(239, 68, 68, 0.3)',
                color: '#b91c1c',
                fontSize: '0.88rem',
                marginBottom: '1.25rem',
              }}
            >
              <AlertCircle size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{tokenError}</span>
            </div>
            <Link to="/login" className="btn btn-secondary" style={{ width: '100%', justifyContent: 'center' }}>
              Go to Login
            </Link>
          </div>
        ) : verifiedData ? (
          <div className="animate-fade-in">
            <div
              style={{
                width: '48px',
                height: '48px',
                borderRadius: '12px',
                background: 'rgba(22, 163, 74, 0.1)',
                color: '#16a34a',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: '1rem',
              }}
            >
              <CheckCircle2 size={26} />
            </div>
            <h1
              style={{
                fontSize: '1.35rem',
                fontWeight: '800',
                color: 'var(--text-primary)',
                fontFamily: 'Outfit, sans-serif',
                marginBottom: '0.45rem',
              }}
            >
              Administrator Account Activated
            </h1>
            <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', lineHeight: 1.5, marginBottom: '1.5rem' }}>
              Your password has been created and your Administrator account for <strong>{verifiedData.orgName}</strong> ({verifiedData.email}) is now active.
            </p>
            <Link
              to="/login"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.45rem',
                width: '100%',
                padding: '0.7rem 1.1rem',
                borderRadius: '8px',
                background: '#23272A',
                color: '#ffffff',
                fontWeight: 600,
                fontSize: '0.9rem',
                textDecoration: 'none',
              }}
            >
              Sign in as Administrator <ArrowRight size={16} />
            </Link>
          </div>
        ) : (
          <div className="animate-fade-in">
            <div style={{ marginBottom: '1.35rem' }}>
              <h1
                style={{
                  fontSize: '1.4rem',
                  fontWeight: '800',
                  color: 'var(--text-primary)',
                  fontFamily: 'Outfit, sans-serif',
                  marginBottom: '0.35rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                }}
              >
                <ShieldCheck size={22} style={{ color: 'var(--brand-accent)' }} />
                {step === 'VERIFY_OTP' ? 'Verify Administrator Access' : 'Create Administrator Password'}
              </h1>
              <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                {step === 'VERIFY_OTP' ? (
                  <>
                    Confirm ownership of <strong>{tokenInfo?.orgName}</strong> for <strong>{tokenInfo?.email}</strong> using your Organisation Code and the 6-digit OTP sent to your email.
                  </>
                ) : (
                  <>
                    Set a password for your Administrator account (<strong>{tokenInfo?.email}</strong>) under <strong>{tokenInfo?.orgName}</strong>.
                  </>
                )}
              </p>
              {remainingText && (
                <div
                  style={{
                    marginTop: '0.6rem',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                    fontSize: '0.76rem',
                    fontWeight: 600,
                    color: '#c2410c',
                    background: 'rgba(194, 65, 12, 0.08)',
                    padding: '0.28rem 0.65rem',
                    borderRadius: '6px',
                  }}
                >
                  <Clock size={12} /> {remainingText}
                </div>
              )}
            </div>

            {error && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '0.5rem',
                  padding: '0.7rem 0.85rem',
                  borderRadius: '8px',
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                  color: '#b91c1c',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  marginBottom: '1rem',
                }}
              >
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>{error}</span>
              </div>
            )}

            {infoMessage && (
              <div
                style={{
                  padding: '0.7rem 0.85rem',
                  borderRadius: '8px',
                  background: 'rgba(22, 163, 74, 0.08)',
                  border: '1px solid rgba(22, 163, 74, 0.25)',
                  color: '#15803d',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  marginBottom: '1rem',
                }}
              >
                {infoMessage}
              </div>
            )}

            {step === 'VERIFY_OTP' ? (
              <form onSubmit={handleVerifyOtp}>
                <div style={{ marginBottom: '0.9rem' }}>
                  <label className="form-label" style={{ display: 'block', marginBottom: '0.35rem', fontSize: '0.84rem', fontWeight: 600 }}>
                    Organisation Code *
                  </label>
                  <input
                    type="text"
                    required
                    className="form-input"
                    placeholder="Enter Organisation Code"
                    value={orgCode}
                    onChange={e => setOrgCode(e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>

                <div style={{ marginBottom: '1.25rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                    <label className="form-label" style={{ fontSize: '0.84rem', fontWeight: 600 }}>
                      6-Digit Email OTP *
                    </label>
                    <button
                      type="button"
                      disabled={resending}
                      onClick={handleResendOtp}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: 'var(--brand-accent)',
                        fontSize: '0.78rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        fontFamily: 'inherit',
                      }}
                    >
                      {resending ? 'Sending...' : 'Resend OTP'}
                    </button>
                  </div>
                  <input
                    type="text"
                    required
                    maxLength={6}
                    className="form-input"
                    placeholder="Enter 6-digit OTP"
                    value={otp}
                    onChange={e => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    style={{ width: '100%' }}
                  />
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  style={{
                    width: '100%',
                    padding: '0.7rem 1rem',
                    borderRadius: '8px',
                    border: 'none',
                    background: '#23272A',
                    color: '#ffffff',
                    fontSize: '0.9rem',
                    fontWeight: 600,
                    cursor: submitting ? 'not-allowed' : 'pointer',
                    fontFamily: 'inherit',
                  }}
                >
                  {submitting ? 'Verifying...' : 'Verify Organisation Code & OTP'}
                </button>
              </form>
            ) : (
              <form onSubmit={handleCreatePasswordAndActivate}>
                <div style={{ marginBottom: '0.9rem' }}>
                  <label className="form-label" style={{ display: 'block', marginBottom: '0.35rem', fontSize: '0.84rem', fontWeight: 600 }}>
                    Create Password *
                  </label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type={showNewPassword ? 'text' : 'password'}
                      required
                      minLength={8}
                      className="form-input"
                      placeholder="Create a strong password"
                      value={newPassword}
                      onChange={e => setNewPassword(e.target.value)}
                      style={{ width: '100%', paddingRight: '2.5rem' }}
                    />
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowNewPassword(v => !v)}
                      style={{
                        position: 'absolute',
                        right: '0.65rem',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'none',
                        border: 'none',
                        padding: '0.2rem',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: 'var(--text-tertiary, #6b7280)',
                        cursor: 'pointer',
                      }}
                    >
                      {showNewPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                  <div
                    style={{
                      marginTop: '0.55rem',
                      display: 'grid',
                      gridTemplateColumns: '1fr 1fr',
                      gap: '0.3rem 0.75rem',
                    }}
                  >
                    {PASSWORD_RULES.map(rule => {
                      const passed = rule.test(newPassword);
                      return (
                        <div
                          key={rule.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.35rem',
                            fontSize: '0.73rem',
                            fontWeight: 500,
                            color: passed ? '#16a34a' : 'var(--text-tertiary, #6b7280)',
                          }}
                        >
                          <Check size={12} style={{ opacity: passed ? 1 : 0.35 }} />
                          <span>{rule.label}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div style={{ marginBottom: '1.25rem' }}>
                  <label className="form-label" style={{ display: 'block', marginBottom: '0.35rem', fontSize: '0.84rem', fontWeight: 600 }}>
                    Confirm Password *
                  </label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type={showConfirmPassword ? 'text' : 'password'}
                      required
                      minLength={8}
                      className="form-input"
                      placeholder="Re-enter password"
                      value={confirmPassword}
                      onChange={e => setConfirmPassword(e.target.value)}
                      style={{ width: '100%', paddingRight: '2.5rem' }}
                    />
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                      onClick={() => setShowConfirmPassword(v => !v)}
                      style={{
                        position: 'absolute',
                        right: '0.65rem',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'none',
                        border: 'none',
                        padding: '0.2rem',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: 'var(--text-tertiary, #6b7280)',
                        cursor: 'pointer',
                      }}
                    >
                      {showConfirmPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                  {confirmPassword && (
                    <span
                      style={{
                        display: 'block',
                        marginTop: '0.35rem',
                        fontSize: '0.74rem',
                        fontWeight: 600,
                        color: newPassword === confirmPassword ? '#16a34a' : '#dc2626',
                      }}
                    >
                      {newPassword === confirmPassword ? 'Passwords match' : 'Passwords do not match'}
                    </span>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  style={{
                    width: '100%',
                    padding: '0.7rem 1rem',
                    borderRadius: '8px',
                    border: 'none',
                    background: '#23272A',
                    color: '#ffffff',
                    fontSize: '0.9rem',
                    fontWeight: 600,
                    cursor: submitting ? 'not-allowed' : 'pointer',
                    fontFamily: 'inherit',
                  }}
                >
                  {submitting ? 'Activating Account...' : 'Create Password & Activate Account'}
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
