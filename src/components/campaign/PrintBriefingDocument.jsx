import React from 'react';
import { createPortal } from 'react-dom';
import { formatIstDateDisplay, formatIstTimeDisplay } from '../../utils/istDateTime';

function clampPct(val) {
  const n = Number(val);
  if (Number.isNaN(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function RingGaugeSvg({ pct, color, centerText, subText }) {
  const safePct = clampPct(pct);
  const r = 34;
  const c = 2 * Math.PI * r;
  const dash = (safePct / 100) * c;

  return (
    <svg width="88" height="88" viewBox="0 0 88 88" style={{ display: 'block', margin: '0 auto 6px' }}>
      <circle cx="44" cy="44" r={r} fill="none" stroke="rgba(255,255,255,0.14)" strokeWidth="7" />
      <circle
        cx="44"
        cy="44"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="7"
        strokeDasharray={`${dash} ${c}`}
        strokeLinecap="round"
        transform="rotate(-90 44 44)"
      />
      <text
        x="44"
        y="43"
        textAnchor="middle"
        fill="#FDFBF7"
        fontSize="16"
        fontWeight="800"
        fontFamily="Outfit, sans-serif"
      >
        {centerText}
      </text>
      <text
        x="44"
        y="57"
        textAnchor="middle"
        fill="#CBD5E1"
        fontSize="8.5"
        fontWeight="600"
        fontFamily="Inter, sans-serif"
      >
        {subText}
      </text>
    </svg>
  );
}

function getDecisionAccent(tone) {
  if (tone === 'positive') return '#4A7C59';
  if (tone === 'warning') return '#D97706';
  if (tone === 'negative') return '#C2410C';
  return '#64748B';
}

function getOrgInitials(name) {
  const words = String(name || 'ORG').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return (words[0] || 'OR').slice(0, 2).toUpperCase();
}

export default function PrintBriefingDocument({
  camp,
  kpis,
  simpleDecision,
  analysisStatus,
  activeSnapshot,
  departmentBreakdown = [],
  questions = [],
  orgLogoUrl = '',
  orgName = '',
}) {
  if (!camp || !kpis) return null;

  const analyzedTimestamp = analysisStatus?.analysisRanAt || activeSnapshot?.createdAt;
  const sent = kpis.sentiment || {
    positive: 0,
    neutral: 0,
    negative: 0,
    positivePct: 0,
    neutralPct: 0,
    negativePct: 0,
    totalClassified: 0,
  };
  const avgRatingVal =
    kpis.rating?.averageRating !== null && kpis.rating?.averageRating !== undefined
      ? Number(kpis.rating.averageRating).toFixed(1)
      : null;
  const maxScale = Number(kpis.rating?.maxScale || 5);
  const ratingPct = avgRatingVal !== null ? (Number(avgRatingVal) / maxScale) * 100 : sent.neutralPct;

  const takeawayItems = (camp.suggestedNotes || '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^Key Consultation Takeaways/i.test(line));

  const windowStr = `${
    camp.openingDate ? `${formatIstDateDisplay(camp.openingDate)} ${formatIstTimeDisplay(camp.openingDate)}` : 'Not set'
  } – ${
    camp.closingDate ? `${formatIstDateDisplay(camp.closingDate)} ${formatIstTimeDisplay(camp.closingDate)}` : 'Not set'
  }`;

  const totalBarWidth = 540;
  const posW = sent.totalClassified > 0 ? Math.round((sent.positivePct / 100) * totalBarWidth) : 0;
  const neuW = sent.totalClassified > 0 ? Math.round((sent.neutralPct / 100) * totalBarWidth) : 0;
  const negW = sent.totalClassified > 0 ? Math.max(0, totalBarWidth - posW - neuW) : 0;

  return createPortal(
    <div className="analysis-print-portal" aria-hidden="true">
      {/* ════════════════════════════════════════════════════════════════
          PAGE 1: DUAL BRAND HEADER + EXECUTIVE BRIEFING & PICTORIAL METRICS
         ════════════════════════════════════════════════════════════════ */}
      <div className="apb-brand-row">
        {/* PotentPolicy System Logo */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <svg width="28" height="28" viewBox="0 0 32 32" fill="none">
            <rect width="32" height="32" rx="7" fill="#C2410C" />
            <path d="M8 10h10a6 6 0 0 1 0 12H8V10z" fill="white" opacity="0.95" />
            <rect x="8" y="14" width="7" height="4" rx="1" fill="#C2410C" />
          </svg>
          <span style={{ fontFamily: 'Outfit, sans-serif', fontWeight: 800, fontSize: '15px', color: '#23272A', letterSpacing: '-0.01em' }}>
            PotentPolicy
          </span>
        </div>

        {/* Organisation Logo (Custom uploaded logo or clean monogram) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div className="apb-org-logo-box">
            {orgLogoUrl ? (
              <img src={orgLogoUrl} alt={orgName || 'Organisation Logo'} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
            ) : (
              getOrgInitials(orgName)
            )}
          </div>
        </div>
      </div>

      <div className="apb-page-one">
        <div className="apb-hero-band">
          <div style={{ flex: 1, minWidth: 0 }}>
            <h1 className="apb-hero-title">{camp.title}</h1>
            <div className="apb-hero-meta">
              {camp.campaignCode && <span className="apb-hero-pill">{camp.campaignCode}</span>}
              <span className="apb-hero-pill">CLOSED</span>
              <span className="apb-hero-pill">Window: {windowStr}</span>
              {analyzedTimestamp && (
                <span className="apb-hero-pill">
                  Analyzed: {formatIstDateDisplay(analyzedTimestamp)} {formatIstTimeDisplay(analyzedTimestamp)}
                </span>
              )}
            </div>
          </div>

          {/* Vector Seal Medallion */}
          <svg width="66" height="66" viewBox="0 0 66 66" style={{ flexShrink: 0 }}>
            <circle cx="33" cy="33" r="30" fill="#23272A" stroke="#FDBA74" strokeWidth="2.5" />
            <circle cx="33" cy="33" r="22" fill={getDecisionAccent(simpleDecision?.tone)} />
            <polygon
              points="33,19 37,27 46,28.5 39.5,34.8 41,43.8 33,39.5 25,43.8 26.5,34.8 20,28.5 29,27"
              fill="#FDFBF7"
            />
          </svg>
        </div>

        <div className="apb-body-pad">
          <div className="apb-eyebrow">Consultation Decision &amp; Verdict</div>
          <h2 className="apb-verdict-title">{simpleDecision?.title || 'Consultation Summary'}</h2>
          <p className="apb-verdict-desc">{simpleDecision?.summary || ''}</p>

          <div className="apb-section-kicker">Consultation Performance &amp; Sentiment Metrics</div>
          <p className="apb-section-sub">
            Cohort Turnout: {kpis.participatedCount} submitted of {kpis.invitedCount} invited stakeholders ({kpis.turnoutPct}% turnout)
          </p>

          <div className="apb-rings-row">
            <div className="apb-ring-card">
              <RingGaugeSvg
                pct={kpis.turnoutPct}
                color="#EA580C"
                centerText={`${kpis.turnoutPct}%`}
                subText="TURNOUT"
              />
              <div style={{ fontSize: '11px', fontWeight: 700, color: '#FDFBF7' }}>
                {kpis.participatedCount} / {kpis.invitedCount} Responses
              </div>
              <div style={{ fontSize: '9.5px', color: '#CBD5E1', marginTop: '2px' }}>Stakeholder Participation</div>
            </div>

            <div className="apb-ring-card">
              <RingGaugeSvg
                pct={sent.positivePct}
                color="#4A7C59"
                centerText={`${sent.positivePct}%`}
                subText="ENDORSED"
              />
              <div style={{ fontSize: '11px', fontWeight: 700, color: '#FDFBF7' }}>
                {sent.positive} Positive
              </div>
              <div style={{ fontSize: '9.5px', color: '#CBD5E1', marginTop: '2px' }}>
                {sent.totalClassified} NLP Classified
              </div>
            </div>

            <div className="apb-ring-card">
              <RingGaugeSvg
                pct={ratingPct}
                color="#F59E0B"
                centerText={avgRatingVal !== null ? `${avgRatingVal}/${maxScale}` : `${sent.negativePct}%`}
                subText={avgRatingVal !== null ? 'RATING' : 'CRITICAL'}
              />
              <div style={{ fontSize: '11px', fontWeight: 700, color: '#FDFBF7' }}>
                {avgRatingVal !== null ? `${kpis.rating?.totalRatingsCount || 0} Ratings` : `${sent.negative} Critical`}
              </div>
              <div style={{ fontSize: '9.5px', color: '#CBD5E1', marginTop: '2px' }}>
                {avgRatingVal !== null ? 'Average Quantitative Scale' : `${sent.neutral} Neutral Responses`}
              </div>
            </div>
          </div>

          {/* Pictorial Stacked Sentiment Polarity Chart */}
          <div
            style={{
              background: 'rgba(255,255,255,0.05)',
              border: '1px solid rgba(255,255,255,0.12)',
              borderRadius: '10px',
              padding: '12px 14px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: '#FDFBF7' }}>
                Aggregate Sentiment Polarity Distribution
              </span>
              <span style={{ fontSize: '10px', color: '#CBD5E1' }}>
                {kpis.consensus?.verdict || 'ANALYZED'}
              </span>
            </div>

            <svg width="100%" height="26" viewBox={`0 0 ${totalBarWidth} 26`} preserveAspectRatio="none">
              <rect x="0" y="3" width={totalBarWidth} height="20" rx="6" fill="rgba(255,255,255,0.1)" />
              {posW > 0 && <rect x="0" y="3" width={posW} height="20" rx="4" fill="#4A7C59" />}
              {neuW > 0 && <rect x={posW} y="3" width={neuW} height="20" fill="#78716C" />}
              {negW > 0 && <rect x={posW + neuW} y="3" width={negW} height="20" rx="4" fill="#C2410C" />}
            </svg>

            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '8px', fontSize: '10.5px', color: '#E2E8F0' }}>
              <span>
                <strong style={{ color: '#86EFAC' }}>● Positive:</strong> {sent.positivePct}% ({sent.positive})
              </span>
              <span>
                <strong style={{ color: '#D6D3D1' }}>● Neutral:</strong> {sent.neutralPct}% ({sent.neutral})
              </span>
              <span>
                <strong style={{ color: '#FDBA74' }}>● Critical:</strong> {sent.negativePct}% ({sent.negative})
              </span>
            </div>
          </div>
        </div>

        {/* Bottom Highlighted Callout Box */}
        {takeawayItems.length > 0 && (
          <div className="apb-callout-box">
            <svg width="34" height="34" viewBox="0 0 34 34" style={{ flexShrink: 0, marginTop: '2px' }}>
              <rect x="0" y="0" width="34" height="34" rx="8" fill="#FEF0E8" />
              <path d="M17 7L20 14L27 15L22 20L23 27L17 23.5L11 27L12 20L7 15L14 14L17 7Z" fill="#C2410C" />
            </svg>
            <div style={{ flex: 1 }}>
              <div style={{ fontFamily: 'Outfit, sans-serif', fontWeight: 800, fontSize: '12px', color: '#23272A', marginBottom: '4px' }}>
                KEY CONSULTATION TAKEAWAYS
              </div>
              {takeawayItems.map((line, i) => (
                <div key={i} style={{ fontSize: '11px', lineHeight: 1.48, color: '#4A5568', marginBottom: i < takeawayItems.length - 1 ? '3px' : 0 }}>
                  {line}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ════════════════════════════════════════════════════════════════
          PAGE 2+: DEPARTMENTAL CARDS + COMPLETE QUESTION & USER FEEDBACK
         ════════════════════════════════════════════════════════════════ */}
      <div className="apb-page-break">
        {departmentBreakdown.length > 0 && (
          <>
            <div className="apb-band-header">Departmental Turnout &amp; Policy Alignment</div>
            <div className="apb-dept-grid">
              {departmentBreakdown.map(dept => {
                const topBg =
                  dept.positivePct !== null
                    ? dept.positivePct >= 70
                      ? '#4A7C59'
                      : dept.positivePct >= 50
                        ? '#D97706'
                        : '#C2410C'
                    : '#23272A';
                return (
                  <div key={dept.department} className="apb-dept-card">
                    <div style={{ background: topBg, color: '#FFFFFF', padding: '10px 12px' }}>
                      <div style={{ fontSize: '11px', fontWeight: 700, opacity: 0.94 }}>{dept.department}</div>
                      <div style={{ fontFamily: 'Outfit, sans-serif', fontSize: '19px', fontWeight: 800, marginTop: '3px' }}>
                        {dept.positivePct !== null ? `${dept.positivePct}% Positive` : `${dept.turnoutPct}% Turnout`}
                      </div>
                    </div>
                    <div style={{ padding: '9px 12px', background: '#F4F1EC', fontSize: '10.5px', color: '#23272A' }}>
                      <div style={{ fontWeight: 700, marginBottom: '4px' }}>
                        Turnout: {dept.participatedCount} / {dept.invitedCount} ({dept.turnoutPct}%)
                      </div>
                      <div style={{ width: '100%', height: '6px', background: '#E2E8F0', borderRadius: '4px', overflow: 'hidden' }}>
                        <div style={{ width: `${clampPct(dept.turnoutPct)}%`, height: '100%', background: topBg }} />
                      </div>
                      {dept.lowAlignment && (
                        <div style={{ marginTop: '5px', color: '#C2410C', fontWeight: 700, fontSize: '10px' }}>
                          Attention needed (&lt;60% endorsement)
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        <div className="apb-band-header">
          Question-by-Question Analysis &amp; Complete Stakeholder Feedback ({questions.length} Question{questions.length === 1 ? '' : 's'})
        </div>

        {questions.map((q, idx) => {
          const qNum = q.questionOrder || idx + 1;

          if (q.filterCategory === 'RATING') {
            return (
              <div key={q.id} className="apb-q-card" style={{ breakInside: 'avoid' }}>
                <div className="apb-q-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', marginBottom: '10px' }}>
                  <div>
                    <div style={{ fontSize: '10px', fontWeight: 800, color: '#C2410C', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Question {qNum} &bull; Rating Scale ({q.minValue} to {q.maxValue} Stars)
                    </div>
                    <h4 style={{ margin: '3px 0 0', fontFamily: 'Outfit, sans-serif', fontSize: '13.5px', fontWeight: 700, color: '#23272A' }}>
                      {q.questionText}
                    </h4>
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                    <div style={{ fontFamily: 'Outfit, sans-serif', fontSize: '18px', fontWeight: 800, color: '#23272A' }}>
                      {q.totalResponses > 0 ? q.average : '—'} <span style={{ fontSize: '11px', color: '#718096' }}>/ {Number(q.maxValue || 5).toFixed(1)}</span>
                    </div>
                    <div style={{ fontSize: '10px', color: '#718096' }}>{q.totalResponses} ratings</div>
                  </div>
                </div>

                {(q.distribution || []).map(item => {
                  const span = Math.max(1, (q.maxValue || 5) - (q.minValue || 1));
                  const ratio = (item.star - (q.minValue || 1)) / span;
                  const barBg = ratio >= 0.65 ? '#4A7C59' : ratio <= 0.35 ? '#C2410C' : '#D97706';
                  return (
                    <div key={item.star} style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px', fontSize: '10.5px' }}>
                      <span style={{ width: '44px', fontWeight: 700 }}>{item.star} ★</span>
                      <div style={{ flex: 1, height: '7px', background: '#F4F1EC', borderRadius: '4px', overflow: 'hidden' }}>
                        <div style={{ width: `${clampPct(item.pct)}%`, height: '100%', background: barBg }} />
                      </div>
                      <span style={{ width: '76px', textAlign: 'right', color: '#4A5568', fontWeight: 600 }}>
                        {item.pct}% ({item.count})
                      </span>
                    </div>
                  );
                })}
              </div>
            );
          }

          if (q.filterCategory === 'CHOICE') {
            return (
              <div key={q.id} className="apb-q-card" style={{ breakInside: 'avoid' }}>
                <div className="apb-q-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', marginBottom: '10px' }}>
                  <div>
                    <div style={{ fontSize: '10px', fontWeight: 800, color: '#C2410C', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Question {qNum} &bull; {q.questionType || 'Choice'}
                    </div>
                    <h4 style={{ margin: '3px 0 0', fontFamily: 'Outfit, sans-serif', fontSize: '13.5px', fontWeight: 700, color: '#23272A' }}>
                      {q.questionText}
                    </h4>
                  </div>
                  <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#718096' }}>
                    {q.totalResponses} response{q.totalResponses === 1 ? '' : 's'}
                  </span>
                </div>

                {(q.optionsBreakdown || []).map((opt, oIdx) => (
                  <div key={oIdx} style={{ marginBottom: '6px', padding: '6px 9px', background: '#F4F1EC', borderRadius: '6px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', fontWeight: 600, marginBottom: '3px' }}>
                      <span>{opt.label}</span>
                      <strong style={{ color: '#C2410C' }}>{opt.pct}% ({opt.votes} votes)</strong>
                    </div>
                    <div style={{ width: '100%', height: '6px', background: '#E2E8F0', borderRadius: '4px', overflow: 'hidden' }}>
                      <div style={{ width: `${clampPct(opt.pct)}%`, height: '100%', background: '#C2410C' }} />
                    </div>
                  </div>
                ))}
              </div>
            );
          }

          const allResponses = q.responses || [];
          return (
            <div key={q.id} className="apb-q-card">
              <div className="apb-q-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
                <div>
                  <div style={{ fontSize: '10px', fontWeight: 800, color: '#C2410C', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    Question {qNum} &bull; Open-Ended Stakeholder Feedback ({allResponses.length} Response{allResponses.length === 1 ? '' : 's'})
                  </div>
                  <h4 style={{ margin: '3px 0 0', fontFamily: 'Outfit, sans-serif', fontSize: '13.5px', fontWeight: 700, color: '#23272A' }}>
                    {q.questionText}
                  </h4>
                </div>
                <div style={{ display: 'flex', gap: '6px', fontSize: '10px', fontWeight: 700 }}>
                  <span style={{ background: '#EBF4EE', color: '#4A7C59', padding: '2px 7px', borderRadius: '4px' }}>
                    {q.sentimentCounts?.positive || 0} Positive
                  </span>
                  <span style={{ background: '#F5F4F2', color: '#78716C', padding: '2px 7px', borderRadius: '4px' }}>
                    {q.sentimentCounts?.neutral || 0} Neutral
                  </span>
                  <span style={{ background: '#FEF0E8', color: '#C2410C', padding: '2px 7px', borderRadius: '4px' }}>
                    {q.sentimentCounts?.negative || 0} Critical
                  </span>
                </div>
              </div>

              {allResponses.length === 0 ? (
                <div style={{ fontSize: '11px', color: '#718096' }}>No written feedback recorded for this question.</div>
              ) : (
                allResponses.map((resp, rIdx) => {
                  const badgeBg =
                    resp.sentiment === 'POSITIVE'
                      ? '#EBF4EE'
                      : resp.sentiment === 'NEGATIVE'
                        ? '#FEF0E8'
                        : '#F5F4F2';
                  const badgeColor =
                    resp.sentiment === 'POSITIVE'
                      ? '#4A7C59'
                      : resp.sentiment === 'NEGATIVE'
                        ? '#C2410C'
                        : '#78716C';
                  const badgeLabel =
                    resp.sentiment === 'POSITIVE'
                      ? 'Positive Endorsement'
                      : resp.sentiment === 'NEGATIVE'
                        ? 'Critical Concern'
                        : 'Neutral / Constructive';

                  return (
                    <div key={rIdx} className="apb-response-card" style={{ borderLeft: `3.5px solid ${badgeColor}` }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px', gap: '8px' }}>
                        <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#23272A' }}>
                          {resp.stakeholderName} &bull; <span style={{ color: '#C2410C' }}>{resp.department}</span>
                          {resp.designation ? (
                            <span style={{ fontWeight: 500, color: '#718096' }}>
                              {' '}({resp.designation}{resp.category ? ` · ${resp.category}` : ''})
                            </span>
                          ) : null}
                        </div>
                        <span style={{ fontSize: '9.5px', fontWeight: 700, background: badgeBg, color: badgeColor, padding: '2px 6px', borderRadius: '4px', flexShrink: 0 }}>
                          {badgeLabel}
                        </span>
                      </div>
                      <p style={{ margin: 0, fontSize: '11px', color: '#4A5568', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                        "{resp.text}"
                      </p>
                    </div>
                  );
                })
              )}
            </div>
          );
        })}
      </div>

      {/* Repeating Footer Watermark Across Print Pages */}
      <div className="apb-print-footer">
        <svg width="13" height="13" viewBox="0 0 32 32" fill="none">
          <rect width="32" height="32" rx="7" fill="#C2410C" />
          <path d="M8 10h10a6 6 0 0 1 0 12H8V10z" fill="white" opacity="0.95" />
          <rect x="8" y="14" width="7" height="4" rx="1" fill="#C2410C" />
        </svg>
        <span>Powered by PotentPolicy</span>
      </div>
    </div>,
    document.body
  );
}
