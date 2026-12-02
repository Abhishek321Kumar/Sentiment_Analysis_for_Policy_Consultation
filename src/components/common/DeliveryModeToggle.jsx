export default function DeliveryModeToggle({
  value = 'POTENTMAIL',
  onChange,
  disabled = false,
  title = '',
  compact = false,
}) {
  const upper = value ? String(value).toUpperCase() : '';
  const normalized = upper === 'BOTH' ? 'BOTH' : upper === 'POTENTMAIL' ? 'POTENTMAIL' : null;

  const handleSelect = (e, mode) => {
    e.stopPropagation();
    if (disabled || mode === normalized) return;
    if (onChange) onChange(mode);
  };

  return (
    <div
      role="group"
      aria-label="Email delivery preference"
      title={
        title ||
        (normalized === 'BOTH'
          ? 'Delivers via PotentMail and real email'
          : normalized === 'POTENTMAIL'
            ? 'Delivers exclusively via PotentMail'
            : 'Click PotentMail or Both to apply to all')
      }
      onClick={e => e.stopPropagation()}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border-color)',
        borderRadius: compact ? '6px' : '7px',
        padding: '2px',
        gap: '2px',
        opacity: disabled ? 0.6 : 1,
        whiteSpace: 'nowrap',
        textTransform: 'none',
        letterSpacing: 'normal',
      }}
    >
      {[
        { id: 'POTENTMAIL', label: 'PotentMail' },
        { id: 'BOTH', label: 'Both' },
      ].map(opt => {
        const active = normalized === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            disabled={disabled}
            onClick={e => handleSelect(e, opt.id)}
            style={{
              border: 'none',
              borderRadius: compact ? '4px' : '5px',
              padding: compact ? '2px 7px' : '3px 9px',
              fontSize: compact ? '0.66rem' : '0.72rem',
              fontWeight: active ? 700 : 500,
              lineHeight: 1.35,
              cursor: disabled ? 'not-allowed' : 'pointer',
              background: active
                ? opt.id === 'BOTH'
                  ? 'var(--brand-accent)'
                  : 'var(--text-primary)'
                : 'transparent',
              color: active
                ? opt.id === 'BOTH'
                  ? '#ffffff'
                  : 'var(--bg-card, #ffffff)'
                : 'var(--text-secondary)',
              transition: 'all 0.15s ease',
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
