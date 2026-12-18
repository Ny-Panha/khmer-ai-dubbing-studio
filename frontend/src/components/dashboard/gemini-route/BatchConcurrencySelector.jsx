import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Lock, SlidersHorizontal } from 'lucide-react';
import {
  DEFAULT_STEP_CONCURRENCIES,
  STEP_CONCURRENCY_CONFIG,
} from '../../../features/dubbing-runner/dubbingExecutionAdapter';

const ORDERED_STEPS = ['translate', 'voice', 'autofit', 'clean_bgm'];

const STEP_ACCENTS = {
  translate: {
    dot: '#34D399',
    activeBg: 'rgba(16, 185, 129, 0.18)',
    activeBorder: 'rgba(52, 211, 153, 0.55)',
    activeText: '#6EE7B7',
  },
  voice: {
    dot: '#F472B6',
    activeBg: 'rgba(244, 114, 182, 0.18)',
    activeBorder: 'rgba(244, 114, 182, 0.55)',
    activeText: '#F9A8D4',
  },
  autofit: {
    dot: '#FBBF24',
    activeBg: 'rgba(245, 158, 11, 0.18)',
    activeBorder: 'rgba(251, 191, 36, 0.55)',
    activeText: '#FDE68A',
  },
  clean_bgm: {
    dot: '#38BDF8',
    activeBg: 'rgba(56, 189, 248, 0.16)',
    activeBorder: 'rgba(56, 189, 248, 0.45)',
    activeText: '#7DD3FC',
  },
};

function renderStepButtons({ stepType, currentValue, onSelect, compact = false }) {
  const cfg = STEP_CONCURRENCY_CONFIG[stepType];
  const accent = STEP_ACCENTS[stepType] || STEP_ACCENTS.voice;
  if (!cfg) return null;

  if (cfg.locked) {
    return (
      <span
        data-testid={`step-concurrency-btn-${stepType}-1`}
        title="GPU Safe: ដំណើរការ Clean BGM ម្ដង 1 ភាគ ដើម្បីការពារ Laptop កុំឱ្យក្តៅ ឬគាំង"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          height: compact ? 24 : 26,
          padding: '0 8px',
          borderRadius: 'var(--radius-xs)',
          background: accent.activeBg,
          border: `1px solid ${accent.activeBorder}`,
          color: accent.activeText,
          fontSize: '12px',
          fontFamily: 'var(--font-mono)',
          fontWeight: 700,
          userSelect: 'none',
        }}
      >
        <span>1</span>
        <Lock size={10} />
      </span>
    );
  }

  return cfg.options.map((countOption) => {
    const isSelected = Number(currentValue) === countOption;
    return (
      <button
        key={countOption}
        type="button"
        data-testid={
          stepType === 'voice' && compact
            ? `voice-concurrency-btn-${countOption}`
            : `step-concurrency-btn-${stepType}-${countOption}`
        }
        aria-pressed={isSelected}
        onClick={() => onSelect?.(stepType, countOption)}
        style={{
          minWidth: compact ? 24 : 26,
          height: compact ? 24 : 26,
          padding: '0 6px',
          borderRadius: 'var(--radius-xs)',
          fontSize: '12px',
          fontFamily: 'var(--font-mono)',
          fontVariantNumeric: 'tabular-nums',
          fontWeight: 700,
          cursor: 'pointer',
          background: isSelected ? accent.activeBg : 'transparent',
          border: isSelected ? `1px solid ${accent.activeBorder}` : '1px solid transparent',
          color: isSelected ? accent.activeText : 'var(--text-secondary)',
          transition: 'var(--transition-fast)',
        }}
        title={`ដំណើរការ ${cfg.label} ស្របគ្នា ${countOption} ភាគម្ដង`}
      >
        {countOption}
      </button>
    );
  });
}

export default function BatchConcurrencySelector({
  cardStageView = 'all',
  stepConcurrencies = DEFAULT_STEP_CONCURRENCIES,
  onSelectStepConcurrency = null,
}) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef(null);

  const values = {
    translate: Number(stepConcurrencies?.translate) || DEFAULT_STEP_CONCURRENCIES.translate,
    voice: Number(stepConcurrencies?.voice) || DEFAULT_STEP_CONCURRENCIES.voice,
    autofit: Number(stepConcurrencies?.autofit) || DEFAULT_STEP_CONCURRENCIES.autofit,
    clean_bgm: 1,
  };

  const focusedStep = ORDERED_STEPS.includes(cardStageView) ? cardStageView : null;
  const focusedCfg = focusedStep ? STEP_CONCURRENCY_CONFIG[focusedStep] : null;
  const focusedAccent = focusedStep ? STEP_ACCENTS[focusedStep] : null;

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleClickOutside = (event) => {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setIsOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  return (
    <div
      ref={containerRef}
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}
    >
      <div
        data-testid="voice-concurrency-selector"
        role="group"
        aria-label="Per-step episode queue concurrency"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '2px 6px',
          borderRadius: 'var(--radius-xs)',
          background: 'var(--bg-secondary-panel)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        {focusedStep && focusedCfg ? (
          <>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: '12px',
                fontWeight: 600,
                color: 'var(--text-secondary)',
                whiteSpace: 'nowrap',
                paddingRight: 2,
              }}
              title={`${focusedCfg.label} — ជ្រើសប៉ុន្មាន ដំណើរការស្របគ្នាប៉ុណ្ណឹង (ប្តូរភ្លាមបានពេលកំពុងរត់)`}
            >
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  background: focusedAccent.dot,
                  flexShrink: 0,
                }}
              />
              <span>ស្របគ្នា ({focusedCfg.shortLabel}):</span>
            </span>
            {renderStepButtons({
              stepType: focusedStep,
              currentValue: values[focusedStep],
              onSelect: onSelectStepConcurrency,
              compact: true,
            })}
            <span
              style={{
                width: 1,
                height: 16,
                background: 'var(--border-subtle)',
                margin: '0 2px',
              }}
            />
            <button
              type="button"
              data-testid="step-concurrency-popover-toggle"
              aria-expanded={isOpen}
              onClick={() => setIsOpen((prev) => !prev)}
              title="មើល ឬកំណត់ចំនួនភាគស្របគ្នាទាំង 4 ជំហាន (1–4)"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                height: 24,
                padding: '0 6px',
                borderRadius: 'var(--radius-xs)',
                background: isOpen ? 'var(--bg-active-card)' : 'transparent',
                border: isOpen ? '1px solid var(--border-strong, var(--border-subtle))' : '1px solid transparent',
                color: isOpen ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontSize: '11px',
                fontWeight: 600,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              <span>1-4</span>
              <ChevronDown
                size={12}
                style={{
                  transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: 'transform 140ms ease',
                }}
              />
            </button>
          </>
        ) : (
          <button
            type="button"
            data-testid="step-concurrency-popover-toggle"
            aria-expanded={isOpen}
            onClick={() => setIsOpen((prev) => !prev)}
            title="កំណត់ចំនួនភាគដំណើរការស្របគ្នា តាមជំហាន 1–4"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 26,
              padding: '0 4px',
              background: 'transparent',
              border: 'none',
              color: 'var(--text-secondary)',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            <SlidersHorizontal size={12} color="var(--primary-accent)" />
            <span>ស្របគ្នា (1-4):</span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontFamily: 'var(--font-mono)',
                fontSize: '12px',
                fontWeight: 700,
              }}
            >
              {ORDERED_STEPS.map((st, idx) => (
                <React.Fragment key={st}>
                  <span style={{ color: STEP_ACCENTS[st].activeText }} title={`${STEP_CONCURRENCY_CONFIG[st].label}: ${values[st]} ភាគ`}>
                    {values[st]}
                  </span>
                  {idx < ORDERED_STEPS.length - 1 && (
                    <span style={{ color: 'var(--text-muted, rgba(255,255,255,0.28))' }}>·</span>
                  )}
                </React.Fragment>
              ))}
            </span>
            <ChevronDown
              size={12}
              style={{
                transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                transition: 'transform 140ms ease',
              }}
            />
          </button>
        )}
      </div>

      {isOpen && (
        <div
          data-testid="step-concurrency-popover"
          role="dialog"
          aria-label="Concurrency settings for steps 1 to 4"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            right: 0,
            zIndex: 60,
            minWidth: 320,
            padding: '10px 12px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--bg-elevated-panel, #111827)',
            border: '1px solid var(--border-subtle)',
            boxShadow: '0 14px 36px rgba(0, 0, 0, 0.45)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingBottom: 6,
              borderBottom: '1px solid var(--border-subtle)',
            }}
          >
            <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-primary)' }}>
              ចំនួនភាគដំណើរការស្របគ្នា (1–4)
            </span>
            <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
              យកប៉ុន្មាន រត់ប៉ុណ្ណឹង
            </span>
          </div>

          {ORDERED_STEPS.map((st) => {
            const cfg = STEP_CONCURRENCY_CONFIG[st];
            const accent = STEP_ACCENTS[st];
            const isCurrentFocus = focusedStep === st;
            return (
              <div
                key={st}
                data-testid={`step-concurrency-row-${st}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '5px 7px',
                  borderRadius: 'var(--radius-xs)',
                  background: isCurrentFocus ? 'rgba(255, 255, 255, 0.04)' : 'transparent',
                  border: isCurrentFocus ? `1px solid ${accent.activeBorder}` : '1px solid transparent',
                }}
              >
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: '12px',
                    fontWeight: 600,
                    color: 'var(--text-primary)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <span
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: '50%',
                      background: accent.dot,
                      flexShrink: 0,
                    }}
                  />
                  <span>{cfg.label}</span>
                </span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  {renderStepButtons({
                    stepType: st,
                    currentValue: values[st],
                    onSelect: onSelectStepConcurrency,
                    compact: false,
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
