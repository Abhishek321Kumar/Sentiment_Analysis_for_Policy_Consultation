import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Clock } from 'lucide-react';

function parse24h(val) {
  if (!val || typeof val !== 'string') {
    return { hour12: '', minute: '', period: 'AM', hasValue: false };
  }
  const m = val.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) {
    return { hour12: '', minute: '', period: 'AM', hasValue: false };
  }
  const h24 = Number(m[1]);
  const min = Number(m[2]);
  if (h24 < 0 || h24 > 23 || min < 0 || min > 59) {
    return { hour12: '', minute: '', period: 'AM', hasValue: false };
  }
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return {
    hour12: String(h12).padStart(2, '0'),
    minute: String(min).padStart(2, '0'),
    period,
    hasValue: true,
  };
}

function to24h(hour12Num, minuteNum, period) {
  const h = Math.max(1, Math.min(12, Number(hour12Num) || 12));
  const m = Math.max(0, Math.min(59, Number(minuteNum) || 0));
  let h24 = h % 12;
  if (period === 'PM') h24 += 12;
  return `${String(h24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function toTotalMinutes(val) {
  if (!val || typeof val !== 'string') return null;
  const match = val.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

const HOURS_12 = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const QUICK_MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];

export default function IstTimePicker({
  value = '',
  onChange,
  minTime = undefined,
  required = false,
  disabled = false,
}) {
  const containerRef = useRef(null);
  const popoverRef = useRef(null);
  const hourInputRef = useRef(null);
  const minInputRef = useRef(null);

  const [isOpen, setIsOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState({ top: 0, left: 0, openUp: false });
  const [editingField, setEditingField] = useState(null); // 'hour' | 'min' | null
  const [draftHour, setDraftHour] = useState('');
  const [draftMin, setDraftMin] = useState('');
  const [draftPeriod, setDraftPeriod] = useState(null);

  const parsed = parse24h(value);
  const minTotal = toTotalMinutes(minTime);
  const minForcesPm = minTotal !== null && minTotal >= 12 * 60;
  const effectivePeriod = parsed.hasValue
    ? parsed.period
    : (minForcesPm ? 'PM' : (draftPeriod || 'AM'));

  const updatePopoverPosition = () => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popWidth = 264;
    const popHeight = 310;
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < popHeight && rect.top > popHeight;
    const left = Math.min(
      Math.max(8, rect.left),
      Math.max(8, window.innerWidth - popWidth - 8)
    );
    const top = openUp ? Math.max(8, rect.top - popHeight - 6) : rect.bottom + 6;
    setPopoverPos({ top, left, openUp });
  };

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (e) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target) &&
        popoverRef.current &&
        !popoverRef.current.contains(e.target)
      ) {
        setIsOpen(false);
      }
    };
    const handleEsc = (e) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    const handleReposition = () => updatePopoverPosition();

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    window.addEventListener('scroll', handleReposition, true);
    window.addEventListener('resize', handleReposition);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
      window.removeEventListener('scroll', handleReposition, true);
      window.removeEventListener('resize', handleReposition);
    };
  }, [isOpen]);

  const commitTime = (h12Num, mNum, per) => {
    if (onChange) {
      onChange(to24h(h12Num, mNum, per));
    }
  };

  const handleToggleOpen = () => {
    if (disabled) return;
    if (!isOpen) {
      updatePopoverPosition();
    }
    setIsOpen(o => !o);
  };

  const handlePeriodClick = (nextPeriod) => {
    if (disabled) return;
    setDraftPeriod(nextPeriod);
    if (parsed.hasValue) {
      commitTime(Number(parsed.hour12), Number(parsed.minute), nextPeriod);
    }
  };

  const handleHourInputChange = (e) => {
    const raw = e.target.value.replace(/\D/g, '').slice(0, 2);
    setDraftHour(raw);
    if (raw.length === 2) {
      const n = Number(raw);
      if (n >= 1 && n <= 12) {
        const minToUse = parsed.hasValue ? Number(parsed.minute) : 0;
        commitTime(n, minToUse, effectivePeriod);
        minInputRef.current?.focus();
        minInputRef.current?.select();
      }
    }
  };

  const handleHourBlur = () => {
    setEditingField(null);
    if (!draftHour) return;
    let n = Number(draftHour);
    if (Number.isNaN(n) || n < 1) n = 12;
    if (n > 12) n = n % 12 || 12;
    const minToUse = parsed.hasValue ? Number(parsed.minute) : 0;
    commitTime(n, minToUse, effectivePeriod);
    setDraftHour('');
  };

  const handleMinInputChange = (e) => {
    const raw = e.target.value.replace(/\D/g, '').slice(0, 2);
    setDraftMin(raw);
    if (raw.length === 2) {
      const m = Number(raw);
      if (m >= 0 && m <= 59) {
        const hToUse = parsed.hasValue ? Number(parsed.hour12) : 12;
        commitTime(hToUse, m, effectivePeriod);
      }
    }
  };

  const handleMinBlur = () => {
    setEditingField(null);
    if (!draftMin) return;
    let m = Number(draftMin);
    if (Number.isNaN(m) || m < 0) m = 0;
    if (m > 59) m = 59;
    const hToUse = parsed.hasValue ? Number(parsed.hour12) : 12;
    commitTime(hToUse, m, effectivePeriod);
    setDraftMin('');
  };

  const isHourDisabled = (h12) => {
    if (minTotal === null) return false;
    let h24 = h12 % 12;
    if (effectivePeriod === 'PM') h24 += 12;
    return h24 * 60 + 59 < minTotal;
  };

  const isMinuteDisabled = (m) => {
    if (minTotal === null) return false;
    if (parsed.hasValue) {
      const currentH12 = Number(parsed.hour12);
      let h24 = currentH12 % 12;
      if (effectivePeriod === 'PM') h24 += 12;
      return h24 * 60 + m < minTotal;
    }
    // Before an hour is selected, a minute is valid if any hour in effectivePeriod can reach >= minTotal.
    const maxH24InPeriod = effectivePeriod === 'PM' ? 23 : 11;
    return maxH24InPeriod * 60 + m < minTotal;
  };

  const handleGridHourSelect = (h12) => {
    let nextMin = parsed.hasValue ? Number(parsed.minute) : 0;
    if (minTotal !== null) {
      let h24 = h12 % 12;
      if (effectivePeriod === 'PM') h24 += 12;
      if (h24 * 60 + nextMin < minTotal) {
        nextMin = Math.min(59, Math.max(0, minTotal - h24 * 60));
      }
    }
    commitTime(h12, nextMin, effectivePeriod);
  };

  const handleGridMinSelect = (m) => {
    let h12 = parsed.hasValue ? Number(parsed.hour12) : null;
    let per = effectivePeriod;
    if (h12 === null) {
      if (minTotal !== null) {
        const startH = per === 'PM' ? 12 : 0;
        const endH = per === 'PM' ? 23 : 11;
        let chosenH24 = Math.floor(minTotal / 60);
        for (let h = startH; h <= endH; h += 1) {
          if (h * 60 + m >= minTotal) {
            chosenH24 = h;
            break;
          }
        }
        per = chosenH24 >= 12 ? 'PM' : 'AM';
        h12 = chosenH24 % 12 === 0 ? 12 : chosenH24 % 12;
        setDraftPeriod(per);
      } else {
        h12 = 12;
      }
    }
    commitTime(h12, m, per);
  };

  const adjustMinuteBy = (delta) => {
    let h12 = parsed.hasValue ? Number(parsed.hour12) : 12;
    let per = effectivePeriod;
    let currentTotal;
    if (parsed.hasValue) {
      let h24 = h12 % 12;
      if (per === 'PM') h24 += 12;
      currentTotal = h24 * 60 + Number(parsed.minute);
    } else if (minTotal !== null) {
      currentTotal = minTotal;
    } else {
      currentTotal = (per === 'PM' ? 12 : 0) * 60;
    }
    let nextTotal = currentTotal + delta;
    if (minTotal !== null && nextTotal < minTotal) {
      nextTotal = minTotal;
    }
    if (nextTotal > 23 * 60 + 59) nextTotal = 23 * 60 + 59;
    if (nextTotal < 0) nextTotal = 0;
    const nextH24 = Math.floor(nextTotal / 60);
    const nextMin = nextTotal % 60;
    per = nextH24 >= 12 ? 'PM' : 'AM';
    h12 = nextH24 % 12 === 0 ? 12 : nextH24 % 12;
    setDraftPeriod(per);
    commitTime(h12, nextMin, per);
  };

  const displayedHour = editingField === 'hour' ? draftHour : parsed.hour12;
  const displayedMin = editingField === 'min' ? draftMin : parsed.minute;

  return (
    <div ref={containerRef} style={{ position: 'relative', width: '100%' }}>
      <div
        className="dash-input"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.25rem',
          padding: '0.4rem 0.55rem',
          minHeight: '39px',
          cursor: disabled ? 'not-allowed' : 'text',
          opacity: disabled ? 0.65 : 1,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.15rem' }}>
          <input
            ref={hourInputRef}
            type="text"
            inputMode="numeric"
            aria-label="Hour"
            disabled={disabled}
            required={required && !parsed.hasValue}
            placeholder="--"
            value={displayedHour}
            onFocus={e => {
              setEditingField('hour');
              setDraftHour(parsed.hour12);
              e.target.select();
            }}
            onChange={handleHourInputChange}
            onBlur={handleHourBlur}
            style={{
              width: '26px',
              border: 'none',
              outline: 'none',
              background: 'transparent',
              textAlign: 'center',
              fontSize: '0.86rem',
              fontWeight: 500,
              color: 'var(--text-primary)',
              fontFamily: 'inherit',
              padding: '2px 0',
              fontVariantNumeric: 'tabular-nums',
            }}
          />
          <span style={{ color: 'var(--text-muted)', fontWeight: 700, fontSize: '0.86rem', userSelect: 'none' }}>:</span>
          <input
            ref={minInputRef}
            type="text"
            inputMode="numeric"
            aria-label="Minute"
            disabled={disabled}
            placeholder="--"
            value={displayedMin}
            onFocus={e => {
              setEditingField('min');
              setDraftMin(parsed.minute);
              e.target.select();
            }}
            onChange={handleMinInputChange}
            onBlur={handleMinBlur}
            style={{
              width: '26px',
              border: 'none',
              outline: 'none',
              background: 'transparent',
              textAlign: 'center',
              fontSize: '0.86rem',
              fontWeight: 500,
              color: 'var(--text-primary)',
              fontFamily: 'inherit',
              padding: '2px 0',
              fontVariantNumeric: 'tabular-nums',
            }}
          />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', flexShrink: 0 }}>
          <button
            type="button"
            disabled={disabled || minForcesPm}
            onClick={() => handlePeriodClick(effectivePeriod === 'AM' ? 'PM' : 'AM')}
            title={minForcesPm ? 'Only PM is available after 12:00 PM' : 'Toggle AM / PM'}
            style={{
              border: '1px solid var(--border-color)',
              background: 'var(--bg-secondary)',
              color: 'var(--text-primary)',
              borderRadius: '5px',
              padding: '2px 7px',
              fontSize: '0.72rem',
              fontWeight: 700,
              cursor: disabled || minForcesPm ? 'not-allowed' : 'pointer',
              opacity: minForcesPm ? 0.75 : 1,
              lineHeight: 1.35,
            }}
          >
            {effectivePeriod}
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={handleToggleOpen}
            title="Choose time"
            aria-label="Open time grid"
            style={{
              border: 'none',
              background: 'transparent',
              color: isOpen ? 'var(--brand-accent)' : 'var(--text-secondary)',
              padding: '3px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: disabled ? 'not-allowed' : 'pointer',
              borderRadius: '4px',
            }}
          >
            <Clock size={15} />
          </button>
        </div>
      </div>

      {isOpen && createPortal(
        <div
          ref={popoverRef}
          style={{
            position: 'fixed',
            top: `${popoverPos.top}px`,
            left: `${popoverPos.left}px`,
            width: '264px',
            zIndex: 120000,
            background: 'var(--bg-card, #ffffff)',
            border: '1px solid var(--border-color)',
            borderRadius: '10px',
            boxShadow: '0 12px 32px rgba(15, 23, 42, 0.16)',
            padding: '0.75rem',
            boxSizing: 'border-box',
          }}
        >
          {/* Period Toggle */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.65rem' }}>
            <span style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Pick Time
            </span>
            <div style={{ display: 'inline-flex', background: 'var(--bg-secondary)', borderRadius: '6px', padding: '2px', border: '1px solid var(--border-color)' }}>
              {['AM', 'PM'].map(per => {
                const active = effectivePeriod === per;
                const periodBlocked = per === 'AM' && minForcesPm;
                return (
                  <button
                    key={per}
                    type="button"
                    disabled={periodBlocked}
                    onClick={() => handlePeriodClick(per)}
                    style={{
                      border: 'none',
                      borderRadius: '4px',
                      padding: '3px 10px',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      cursor: periodBlocked ? 'not-allowed' : 'pointer',
                      opacity: periodBlocked ? 0.35 : 1,
                      background: active ? 'var(--brand-accent)' : 'transparent',
                      color: active ? '#ffffff' : 'var(--text-secondary)',
                    }}
                  >
                    {per}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Hour Grid */}
          <div style={{ marginBottom: '0.65rem' }}>
            <div style={{ fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.35rem' }}>
              Hour
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: '0.3rem' }}>
              {HOURS_12.map(h => {
                const selected = parsed.hasValue && Number(parsed.hour12) === h;
                const blocked = isHourDisabled(h);
                return (
                  <button
                    key={h}
                    type="button"
                    disabled={blocked}
                    onClick={() => handleGridHourSelect(h)}
                    style={{
                      height: '28px',
                      borderRadius: '6px',
                      border: selected
                        ? '1px solid var(--brand-accent)'
                        : blocked
                          ? '1px dashed var(--border-color)'
                          : '1px solid var(--border-color)',
                      background: selected
                        ? 'var(--brand-accent)'
                        : blocked
                          ? 'transparent'
                          : 'var(--bg-card, #ffffff)',
                      color: selected
                        ? '#ffffff'
                        : blocked
                          ? 'var(--text-muted)'
                          : 'var(--text-primary)',
                      fontSize: '0.76rem',
                      fontWeight: selected ? 700 : blocked ? 400 : 600,
                      cursor: blocked ? 'not-allowed' : 'pointer',
                      opacity: blocked ? 0.35 : 1,
                    }}
                  >
                    {h}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Minute Grid */}
          <div style={{ marginBottom: '0.7rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
              <span style={{ fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)' }}>
                Minute
              </span>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                <button
                  type="button"
                  onClick={() => adjustMinuteBy(-1)}
                  title="Decrease 1 minute"
                  style={{
                    width: '20px',
                    height: '20px',
                    borderRadius: '4px',
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-secondary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    lineHeight: 1,
                  }}
                >
                  -
                </button>
                <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-primary)', minWidth: '22px', textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>
                  :{parsed.hasValue ? parsed.minute : '--'}
                </span>
                <button
                  type="button"
                  onClick={() => adjustMinuteBy(1)}
                  title="Increase 1 minute"
                  style={{
                    width: '20px',
                    height: '20px',
                    borderRadius: '4px',
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-secondary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    lineHeight: 1,
                  }}
                >
                  +
                </button>
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: '0.3rem' }}>
              {QUICK_MINUTES.map(m => {
                const selected = parsed.hasValue && Number(parsed.minute) === m;
                const blocked = isMinuteDisabled(m);
                return (
                  <button
                    key={m}
                    type="button"
                    disabled={blocked}
                    onClick={() => handleGridMinSelect(m)}
                    style={{
                      height: '26px',
                      borderRadius: '6px',
                      border: selected
                        ? '1px solid var(--brand-accent)'
                        : blocked
                          ? '1px dashed var(--border-color)'
                          : '1px solid var(--border-color)',
                      background: selected
                        ? 'var(--brand-accent)'
                        : blocked
                          ? 'transparent'
                          : 'var(--bg-card, #ffffff)',
                      color: selected
                        ? '#ffffff'
                        : blocked
                          ? 'var(--text-muted)'
                          : 'var(--text-primary)',
                      fontSize: '0.73rem',
                      fontWeight: selected ? 700 : blocked ? 400 : 600,
                      cursor: blocked ? 'not-allowed' : 'pointer',
                      opacity: blocked ? 0.35 : 1,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    :{String(m).padStart(2, '0')}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Footer */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '0.45rem', borderTop: '1px solid var(--border-color)' }}>
            {!required && parsed.hasValue ? (
              <button
                type="button"
                onClick={() => {
                  onChange('');
                  setIsOpen(false);
                }}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--text-muted)',
                  fontSize: '0.74rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  padding: '2px 4px',
                }}
              >
                Clear
              </button>
            ) : (
              <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                Type or click
              </span>
            )}
            <button
              type="button"
              onClick={() => setIsOpen(false)}
              style={{
                border: 'none',
                borderRadius: '6px',
                background: 'var(--text-primary)',
                color: 'var(--bg-card, #ffffff)',
                fontSize: '0.74rem',
                fontWeight: 600,
                padding: '4px 12px',
                cursor: 'pointer',
              }}
            >
              Done
            </button>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
