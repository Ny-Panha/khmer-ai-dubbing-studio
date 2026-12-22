import React from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Search, X, Play, Pause, RefreshCw, Trash2, Subtitles, AlertCircle, AlertTriangle,
  User, UserCheck, Volume2, Sparkles, CheckCircle2,
  Loader2, MessageSquare, Wrench, Lock
} from 'lucide-react';
import { parseTimeToSeconds } from '../../utils/timestampUtils';
import { formatMinSec } from '../../utils/timestampUtils';
import { cleanKhmerText } from '../../utils/khmerTextSplitter';
import { resolveCanonicalKhmerText } from '../../utils/subtitleImportReplace';
import {
  retranslateSegmentApi,
  startRepairBrokenJobApi,
  fetchJobStatusApi,
  fetchJobsListApi,
} from '../../services/api';
import { subscribeToJobProgress, subscribeToStepProgress } from '../../services/stepProgressStream';
import { getLatestJobQueueSnapshot } from '../../context/jobQueueStore';
import {
  findRepeatedJunkKhmerSet,
  isSegmentTextBroken,
  isSegmentVoiceBroken,
  shouldSkipNonSpeechTts,
  scanEpisodeBrokenSegments,
} from '../../utils/translationQuality';
import { resolveVoiceMeta, resolveSegmentGender } from '../../utils/voiceCatalog';
import {
  isSegmentGenderUncertain,
  resolveSegmentGenderBadgeState,
} from '../../utils/speakerGenderUtils';
import { isGrandparentSpeakerLabel } from '../../utils/pronounUtils';
import {
  resolveSegmentAudioUrl,
  getSegmentRelativePlaybackRateForSegment,
} from '../../utils/audioSyncUtils';
import SpeakerGenderScanBar from './SpeakerGenderScanBar';

function DebouncedScriptTextarea({ value, onChange, onBlur, placeholder, className, style, rows = 2 }) {
  const [localVal, setLocalVal] = React.useState(value || '');
  const timerRef = React.useRef(null);
  const committedRef = React.useRef(value || '');
  const latestValRef = React.useRef(value || '');
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;

  React.useEffect(() => {
    if (value !== committedRef.current) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setLocalVal(value || '');
      latestValRef.current = value || '';
      committedRef.current = value || '';
    }
  }, [value]);

  const commit = React.useCallback((val) => {
    if (val === committedRef.current) return;
    committedRef.current = val;
    onChangeRef.current?.(val);
  }, []);

  React.useEffect(() => () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      commit(latestValRef.current);
    }
  }, [commit]);

  const handleChange = (e) => {
    const next = e.target.value;
    setLocalVal(next);
    latestValRef.current = next;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      commit(next);
    }, 350);
  };

  const handleBlur = (e) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    latestValRef.current = e.target.value;
    commit(e.target.value);
    if (onBlur) onBlur(e);
  };

  return (
    <textarea
      rows={rows}
      value={localVal}
      onChange={handleChange}
      onBlur={handleBlur}
      placeholder={placeholder}
      className={className}
      style={style}
    />
  );
}

/**
 * Memoized single caption card to prevent 666+ items from re-rendering simultaneously
 */
const CaptionItemCard = React.memo(function CaptionItemCard({
  seg,
  idx,
  seriesId = null,
  episodeId = null,
  repeatedJunkSet = null,
  isSelected,
  isPlaying,
  onSelectSegment,
  handleSegmentChange,
  handleSegmentBlur,
  handlePlayLine,
  onRegenerateSegment,
  onTranslateSegment,
  handleDeleteSegment,
  onToggleDeliveryType,
  onToggleSegmentGender,
}) {
  const [isTranslating, setIsTranslating] = React.useState(false);
  const segmentNumber = seg.segmentId ?? seg.id ?? idx + 1;
  const startSec = typeof seg.startSec === 'number' ? seg.startSec : parseTimeToSeconds(seg.start, 0);
  const endSec = typeof seg.endSec === 'number' ? seg.endSec : parseTimeToSeconds(seg.end, startSec + 3.0);
  const segDuration = Math.max(0.1, endSec - startSec);
  const naturalAudioDur = (typeof seg.rawAudioDur === 'number' && seg.rawAudioDur > 0)
    ? seg.rawAudioDur
    : ((typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
      ? seg.finalAudioDuration
      : ((typeof seg.audioDuration === 'number' && seg.audioDuration > 0)
        ? seg.audioDuration
        : seg.audioDurationSec));
  const isOverflow = (typeof naturalAudioDur === 'number' && naturalAudioDur > (segDuration + 0.3)) || Boolean(seg.audioTrimmed);

  const isNonSpeech = shouldSkipNonSpeechTts(seg);
  const isTextEmpty = isSegmentTextBroken(seg, repeatedJunkSet);
  const isVoiceBroken = !isTextEmpty && isSegmentVoiceBroken(seg, { repeatedJunkSet });

  const handleTranslateLine = async (e) => {
    e.stopPropagation();
    if (isTranslating) return;
    const textToTranslate = (seg.chineseText || seg.originalChineseText || seg.originalText || seg.original || '').trim();
    if (!textToTranslate) {
      alert(`Segment #${segmentNumber} មិនមានអត្ថបទចិនដើមសម្រាប់បកប្រែទេ!`);
      return;
    }
    setIsTranslating(true);
    try {
      if (onTranslateSegment) {
        await onTranslateSegment(seg.id ?? idx, idx);
      } else {
        const rawStart = Number(seg.startSec ?? seg.startTime ?? 0);
        const rawEnd = Number(seg.endSec ?? seg.endTime ?? 0);
        const segDurationSec = Number(seg.duration) > 0
          ? Number(seg.duration)
          : (rawEnd > rawStart ? Number((rawEnd - rawStart).toFixed(2)) : undefined);
        const safeSpeaker = isGrandparentSpeakerLabel(seg.speaker) ? undefined : seg.speaker;
        const res = await retranslateSegmentApi(textToTranslate, {
          speaker: safeSpeaker,
          gender: seg.voiceGender || seg.speakerGender || seg.gender,
          durationSec: segDurationSec,
        });
        if (res && Array.isArray(res.options) && res.options.length > 0) {
          const best = cleanKhmerText(res.options[0].text);
          if (best) {
            handleSegmentChange(idx, 'khmer', best);
            if (handleSegmentBlur) {
              handleSegmentBlur(idx, best);
            }
          }
        }
      }
    } catch (err) {
      console.error('[Card] Failed to translate line:', err);
      alert(`បរាជ័យក្នុងការបកប្រែ: ${err.message}`);
    } finally {
      setIsTranslating(false);
    }
  };

  const voiceMeta = resolveVoiceMeta(seg);
  const badge = resolveSegmentGenderBadgeState(seg);
  const isFemaleVoice = badge.gender === 'female';
  const isUncertainVoice = badge.isUncertain;
  const speakerDisplayName = cleanKhmerText(seg.speakerName || seg.speaker || '');
  const badgeBg = isUncertainVoice
    ? 'rgba(245, 158, 11, 0.14)'
    : (isFemaleVoice ? 'rgba(244, 114, 182, 0.12)' : 'rgba(56, 189, 248, 0.12)');
  const badgeColor = isUncertainVoice
    ? '#FCD34D'
    : (isFemaleVoice ? '#F472B6' : '#7DD3FC');
  const badgeBorder = isUncertainVoice
    ? 'rgba(245, 158, 11, 0.42)'
    : (isFemaleVoice ? 'rgba(244, 114, 182, 0.34)' : 'rgba(56, 189, 248, 0.34)');
  const badgeTooltip = [
    speakerDisplayName || null,
    badge.label,
    badge.medianHz !== null ? `${badge.medianHz} Hz` : null,
    badge.confidencePct !== null ? `Confidence ${badge.confidencePct}%` : null,
    badge.isManual ? 'Manual (ចាក់សោ — Scan ម្ដងទៀតមិនជាន់ទេ)' : (badge.genderSource === 'auto' ? 'Auto pitch scan' : null),
    'ចុចដើម្បីប្ដូរភេទ ប្រុស/ស្រី និងចាក់សោ Manual',
  ].filter(Boolean).join(' • ');

  return (
    <div
      onClick={() => {
        if (!onSelectSegment) return;
        const segKey = seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx);
        onSelectSegment(segKey, seg, idx);
      }}
      className={`caption-item-card ${isSelected ? 'selected' : ''}`}
      style={{
        padding: '9px 10px',
        cursor: 'pointer',
        borderLeft: isTextEmpty
          ? '3px solid var(--color-error)'
          : (isVoiceBroken ? '3px solid var(--color-warning)' : undefined),
      }}
    >
      {/* Clean 2-Zone Card Header: Left Metadata | Right Uniform Click Actions */}
      <div className="caption-header" style={{ marginBottom: 7, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', gap: 5, alignItems: 'center', flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 700, color: 'var(--primary-accent)', minWidth: 22 }}>
            #{segmentNumber}
          </span>

          {/* Time Range Pill */}
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 1, background: 'var(--bg-desktop)', padding: '2px 5px', borderRadius: 'var(--radius-xs)', border: '1px solid var(--border-subtle)' }}>
            <input
              type="text"
              value={seg.start || (typeof seg.startSec === 'number' ? formatMinSec(seg.startSec) : '00:00')}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => handleSegmentChange(idx, 'start', e.target.value)}
              style={{ width: 42, padding: 0, fontSize: '11px', fontFamily: 'var(--font-mono)', textAlign: 'center', background: 'transparent', color: 'var(--text-secondary)', border: 'none', outline: 'none' }}
              title="ម៉ោងចាប់ផ្តើម (Start)"
            />
            <span style={{ fontSize: '10px', color: 'var(--text-dim)' }}>–</span>
            <input
              type="text"
              value={seg.end || (typeof seg.endSec === 'number' ? formatMinSec(seg.endSec) : '00:00')}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => handleSegmentChange(idx, 'end', e.target.value)}
              style={{ width: 42, padding: 0, fontSize: '11px', fontFamily: 'var(--font-mono)', textAlign: 'center', background: 'transparent', color: 'var(--text-secondary)', border: 'none', outline: 'none' }}
              title="ម៉ោងបញ្ចប់ (End)"
            />
          </div>

          {/* Clickable Boy/Girl/Uncertain Badge + Median Hz + Confidence + Manual Lock */}
          <button
            type="button"
            data-testid="segment-voice-chip"
            data-gender-badge="true"
            data-gender={badge.gender}
            data-gender-source={badge.isManual ? 'manual' : (badge.genderSource || 'none')}
            onClick={(e) => {
              e.stopPropagation();
              if (onToggleSegmentGender) {
                onToggleSegmentGender(idx, null);
              }
            }}
            style={{
              fontSize: '11.5px',
              padding: '2px 7px',
              borderRadius: 'var(--radius-xs)',
              background: badgeBg,
              color: badgeColor,
              border: `1px solid ${badgeBorder}`,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              maxWidth: '100%',
              cursor: onToggleSegmentGender ? 'pointer' : 'default',
              whiteSpace: 'nowrap',
              transition: 'var(--transition-fast)',
            }}
            title={badgeTooltip}
            aria-label={badgeTooltip}
          >
            {isUncertainVoice ? (
              <AlertTriangle size={10} strokeWidth={2.4} style={{ flexShrink: 0 }} />
            ) : isFemaleVoice ? (
              <UserCheck size={10} strokeWidth={2.4} style={{ flexShrink: 0 }} />
            ) : (
              <User size={10} strokeWidth={2.4} style={{ flexShrink: 0 }} />
            )}
            <span>{badge.hasScanData || isUncertainVoice ? badge.label : voiceMeta.label}</span>
            {badge.medianHz !== null && (
              <span
                data-testid="segment-pitch-hz"
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '10.5px',
                  opacity: 0.92,
                  paddingLeft: 3,
                  borderLeft: `1px solid ${badgeBorder}`,
                }}
              >
                {badge.medianHz}Hz
              </span>
            )}
            {badge.confidencePct !== null && (badge.hasScanData || isUncertainVoice) && (
              <span
                data-testid="segment-pitch-confidence"
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '10px',
                  opacity: 0.85,
                }}
              >
                {badge.confidencePct}%
              </span>
            )}
            {badge.isManual && (
              <Lock
                size={9}
                strokeWidth={2.6}
                data-testid="segment-gender-manual-lock"
                style={{ flexShrink: 0, opacity: 0.9 }}
                aria-label="Manual locked"
              />
            )}
          </button>

          {/* 1-Click Male / Female quick pick for Uncertain (160-175 Hz) segments */}
          {isUncertainVoice && onToggleSegmentGender && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <button
                type="button"
                data-testid="uncertain-pick-male"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSegmentGender(idx, 'male');
                }}
                style={{
                  height: 20,
                  padding: '0 6px',
                  fontSize: '10.5px',
                  fontWeight: 700,
                  borderRadius: 'var(--radius-xs)',
                  border: '1px solid rgba(56, 189, 248, 0.45)',
                  background: 'rgba(56, 189, 248, 0.12)',
                  color: '#7DD3FC',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
                title="កំណត់ជា ប្រុស (Piseth) និងចាក់សោ Manual"
              >
                ប្រុស
              </button>
              <button
                type="button"
                data-testid="uncertain-pick-female"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSegmentGender(idx, 'female');
                }}
                style={{
                  height: 20,
                  padding: '0 6px',
                  fontSize: '10.5px',
                  fontWeight: 700,
                  borderRadius: 'var(--radius-xs)',
                  border: '1px solid rgba(244, 114, 182, 0.45)',
                  background: 'rgba(244, 114, 182, 0.12)',
                  color: '#F472B6',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
                title="កំណត់ជា ស្រី (Sreymom) និងចាក់សោ Manual"
              >
                ស្រី
              </button>
            </span>
          )}

          {/* Essential Status Indicator Only (Broken / Generating / Outdated / Ready Dot) */}
          {isNonSpeech ? (
            <span style={{fontSize: '11px', color: 'var(--text-muted)'}} title="សំឡេងដើម មិនបកប្រែ និងមិនបង្កើត TTS">សំឡេងដើម</span>
          ) : seg.textStatus === 'generating' ? (
            <Loader2 size={11} className="animate-spin" color="var(--primary-accent)" />
          ) : isTextEmpty ? (
            <span
              style={{
                fontSize: '11px',
                color: '#FCA5A5',
                background: 'rgba(239, 68, 68, 0.14)',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                padding: '1px 6px',
                borderRadius: 'var(--radius-xs)',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
              }}
              title="ខ្វះអត្ថបទខ្មែរ"
            >
              <AlertCircle size={10} />
              <span>ខ្វះអត្ថបទ</span>
            </span>
          ) : isVoiceBroken ? (
            <span
              style={{
                fontSize: '11px',
                color: '#FDE68A',
                background: 'rgba(245, 158, 11, 0.14)',
                border: '1px solid rgba(245, 158, 11, 0.35)',
                padding: '1px 6px',
                borderRadius: 'var(--radius-xs)',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
              }}
              title="ខ្វះសំឡេង AI"
            >
              <AlertCircle size={10} />
              <span>ខ្វះសំឡេង</span>
            </span>
          ) : seg.audioOutdated ? (
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#F59E0B', flexShrink: 0 }} title="អត្ថបទបានកែ — ចុច ↻ ដើម្បីបង្កើតសំឡេងថ្មី" />
          ) : (seg.ttsStatus === 'ready' || seg.audioUrl) ? (
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#10B981', flexShrink: 0 }} title="សំឡេង AI រួចរាល់" />
          ) : null}
        </div>

        {/* Right: Clean Click Controls (26px uniform height) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {onToggleDeliveryType && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                const segTarget = seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx);
                onToggleDeliveryType(segTarget, seg.deliveryType === 'inner_thought' ? 'out_loud' : 'inner_thought', true, idx);
              }}
              style={{
                height: 24,
                fontSize: '11px',
                padding: '0 7px',
                fontWeight: 600,
                borderRadius: 'var(--radius-xs)',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                border: seg.deliveryType === 'inner_thought' ? '1px solid rgba(56, 189, 248, 0.45)' : '1px solid var(--border-subtle)',
                background: seg.deliveryType === 'inner_thought' ? 'rgba(56, 189, 248, 0.14)' : 'var(--bg-secondary-panel)',
                color: seg.deliveryType === 'inner_thought' ? 'var(--primary-accent)' : 'var(--text-secondary)',
                whiteSpace: 'nowrap',
                transition: 'var(--transition-fast)',
              }}
              title={seg.deliveryType === 'inner_thought' ? 'ប្តូរទៅ និយាយធម្មតា' : 'ប្តូរទៅ និយាយក្នុងចិត្ត'}
            >
              {seg.deliveryType === 'inner_thought' ? <MessageSquare size={10} /> : <Volume2 size={10} />}
              <span>{seg.deliveryType === 'inner_thought' ? 'ក្នុងចិត្ត' : 'ធម្មតា'}</span>
            </button>
          )}

          {(() => {
            const playAudioUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId) || seg.audioUrl || null;
            if (!playAudioUrl) return null;
            return (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handlePlayLine(
                  playAudioUrl,
                  seg.id ?? idx,
                  getSegmentRelativePlaybackRateForSegment(seg)
                );
              }}
              className="icon-action-btn"
              style={{ width: 24, height: 24, color: isPlaying ? '#10B981' : 'var(--text-secondary)' }}
              title="ស្តាប់សំឡេងឃ្លានេះ"
            >
              {isPlaying ? <Pause size={12} /> : <Play size={12} fill="currentColor" />}
            </button>
            );
          })()}

          {isTextEmpty && (
            <button
              type="button"
              disabled={isTranslating}
              onClick={handleTranslateLine}
              className="btn-primary"
              style={{ height: 24, minHeight: 24, padding: '0 8px', fontSize: '11px', borderRadius: 'var(--radius-xs)' }}
              title="បកប្រែឃ្លានេះដោយ AI"
            >
              {isTranslating ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
              <span>{isTranslating ? 'កំពុងបកប្រែ...' : 'បកប្រែ'}</span>
            </button>
          )}

          {onRegenerateSegment && (
            <button
              type="button"
              disabled={isTextEmpty || isNonSpeech}
              onClick={(e) => {
                e.stopPropagation();
                if (isTextEmpty || isNonSpeech) return;
                onRegenerateSegment(seg.id || idx);
              }}
              className={`icon-action-btn ${isTextEmpty ? 'disabled' : ''}`}
              style={{
                width: 24,
                height: 24,
                color: isTextEmpty ? 'var(--text-muted)' : (seg.audioOutdated ? '#F59E0B' : 'var(--text-secondary)'),
                cursor: isTextEmpty ? 'not-allowed' : 'pointer',
                opacity: isTextEmpty ? 0.35 : 1,
              }}
              title={isNonSpeech ? 'សំឡេងមិនមែនពាក្យនិយាយ — រំលង TTS' : isTextEmpty ? 'គ្មានអត្ថបទខ្មែរ' : 'បង្កើតសំឡេងឃ្លានេះឡើងវិញ'}
            >
              <RefreshCw size={12} />
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleDeleteSegment(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx));
            }}
            className="icon-action-btn danger"
            style={{ width: 24, height: 24 }}
            title="លុបឃ្លានេះ"
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      {/* Original Chinese Line (Clean Flat Row) */}
      {(seg.chineseText || seg.originalChineseText || seg.originalText || seg.original || seg.chinese) && (
        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: 6, display: 'flex', alignItems: 'baseline', gap: 6 }}>
          <span style={{
            fontSize: '10px',
            fontFamily: 'var(--font-mono)',
            background: 'var(--bg-secondary-panel)',
            color: 'var(--text-dim)',
            border: '1px solid var(--border-subtle)',
            padding: '0px 4px',
            borderRadius: 'var(--radius-xs)',
            fontWeight: 700,
            flexShrink: 0,
          }}>
            CN
          </span>
          <span style={{ lineHeight: 1.4 }}>{seg.chineseText || seg.originalChineseText || seg.originalText || seg.original || seg.chinese}</span>
        </div>
      )}

      {/* Khmer Translation Textarea */}
      <DebouncedScriptTextarea
        rows={2}
        value={resolveCanonicalKhmerText(seg)}
        onChange={(val) => handleSegmentChange(idx, 'khmer', val)}
        onBlur={(e) => handleSegmentBlur && handleSegmentBlur(idx, e.target.value)}
        placeholder="វាយអត្ថបទបកប្រែភាសាខ្មែរ..."
        className="caption-textarea"
        style={{ width: '100%', fontSize: 'var(--text-sm)', lineHeight: 1.6, padding: '6px 8px', boxSizing: 'border-box' }}
      />

      {/* Duration Overflow Alert */}
      {isOverflow && (
        <div style={{ fontSize: '11.5px', color: 'var(--color-warning-text)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
          <AlertCircle size={11} />
          <span>សំឡេងវែងជាងចន្លោះ ({(naturalAudioDur || seg.audioDurationSec || 0).toFixed(1)}s / {segDuration.toFixed(1)}s){seg.audioTrimmed ? ' • Trimmed' : ''}</span>
        </div>
      )}
    </div>
  );
});

function resolveOriginalSegmentIndex(segments, seg, fallbackIdx = 0) {
  if (!Array.isArray(segments) || segments.length === 0) return fallbackIdx;
  const found = segments.findIndex((s) =>
    s === seg ||
    (s._uid && seg?._uid && s._uid === seg._uid) ||
    (s.id !== undefined && s.id !== null && seg?.id !== undefined && seg?.id !== null && String(s.id) === String(seg.id))
  );
  return found >= 0 ? found : fallbackIdx;
}

function ScriptReviewTab({
  scriptData,
  activeEpisode = null,
  selectedVideo = null,
  seriesId = null,
  episodeId = null,
  apiKey = null,
  seriesGlossary = null,
  onRefreshSeries = null,
  onApplyGenderScanSegments = null,
  onToggleSegmentGender = null,
  searchQuery,
  setSearchQuery,
  filteredSegments = [],
  selectedSegmentId,
  onSelectSegment,
  onSeek = null,
  handleSegmentChange,
  handleSegmentBlur,
  handlePlayLine,
  playingSegmentId,
  onRegenerateSegment,
  onTranslateSegment = null,
  handleDeleteSegment,
  onToggleDeliveryType = null,
}) {
  const parentRef = React.useRef(null);
  const [filterMode, setFilterMode] = React.useState('all'); // 'all' | 'male' | 'female' | 'missing'
  const [isRepairingEpisode, setIsRepairingEpisode] = React.useState(false);
  const [repairJobId, setRepairJobId] = React.useState(null);
  const [repairProgressText, setRepairProgressText] = React.useState('');
  const [repairStatusBanner, setRepairStatusBanner] = React.useState(null);

  const totalSegments = scriptData?.segments || [];
  const scanOnlyCues = React.useMemo(() => {
    const cues = activeEpisode?.scanOnlySrt?.cues;
    return Array.isArray(cues) ? cues : [];
  }, [activeEpisode?.scanOnlySrt?.cues]);
  const hasScanOnlyPreview = totalSegments.length === 0 && scanOnlyCues.length > 0;
  const repeatedJunkSet = React.useMemo(
    () => findRepeatedJunkKhmerSet(totalSegments),
    [totalSegments]
  );
  const brokenScan = React.useMemo(
    () => scanEpisodeBrokenSegments({ id: episodeId, scriptData }),
    [episodeId, scriptData]
  );

  // Reset status banner & filter mode when switching episodes, then auto-reattach any active repair job
  // P1-FE-4: Read active jobs from shared SSE snapshot without subscribing ScriptReviewTab to every job_update re-render.
  React.useEffect(() => {
    setFilterMode('all');
    setRepairStatusBanner(null);
    setRepairJobId(null);
    setRepairProgressText('');
    setIsRepairingEpisode(false);

    if (!seriesId || !episodeId) return undefined;
    const findActiveRepair = (jobs) => (Array.isArray(jobs) ? jobs : []).find(
      (j) =>
        (j.mode === 'repair_broken' || j.config?.isRepairBroken === true) &&
        String(j.seriesId) === String(seriesId) &&
        String(j.episodeId) === String(episodeId) &&
        ['running', 'queued', 'recovering'].includes(j.status)
    );

    const ctx = getLatestJobQueueSnapshot();
    if (ctx && !ctx.isLoading) {
      const activeRepair = findActiveRepair(ctx.jobs);
      if (activeRepair && (activeRepair.jobId || activeRepair.id)) {
        setRepairJobId(activeRepair.jobId || activeRepair.id);
        setIsRepairingEpisode(true);
        setRepairProgressText(activeRepair.stageMessage || '');
      }
      return undefined;
    }

    let cancelled = false;
    (async () => {
      try {
        const listRes = await fetchJobsListApi({ filter: 'active' });
        if (cancelled) return;
        const activeRepair = findActiveRepair(listRes?.jobs);
        if (activeRepair && (activeRepair.jobId || activeRepair.id)) {
          setRepairJobId(activeRepair.jobId || activeRepair.id);
          setIsRepairingEpisode(true);
          setRepairProgressText(activeRepair.stageMessage || '');
        }
      } catch (_) {}
    })();
    return () => {
      cancelled = true;
    };
  }, [seriesId, episodeId]);

  // Follow repair and TTS progress over the shared jobs stream.
  React.useEffect(() => {
    if (!repairJobId) return undefined;
    let cancelled = false;
    const TERMINAL_STATUSES = new Set(['completed', 'partial', 'failed', 'cancelled']);

    const handleJobStatus = async (st) => {
      if (cancelled || !st) return;
      if (!TERMINAL_STATUSES.has(st.status)) {
        const nextMsg = st.message || st.stageMessage || '';
        if (nextMsg) setRepairProgressText(nextMsg);
        return;
      }

      const fr = st.finalResult || {};
      const fixedCount = Number(fr.fixedCount || 0);
      const remainingCount = Number(fr.remainingCount ?? fr.remainingBroken ?? 0);
      const isQuota = fr.reason === 'quota' || /quota|429/i.test(String(fr.message || st.error || ''));
      setRepairJobId(null);
      setRepairProgressText('');
      setIsRepairingEpisode(false);

      if (typeof onRefreshSeries === 'function') {
        try { await onRefreshSeries(); } catch (_) {}
      }
      if (cancelled) return;

      if (remainingCount > 0) {
        setRepairStatusBanner({
          type: 'partial',
          text: `កែបាន ${fixedCount} • នៅសល់ ${remainingCount}${isQuota ? ' (quota)' : ''} — ចុចម្ដងទៀតដើម្បីបន្ត`,
        });
      } else if (st.status === 'failed' && fixedCount === 0) {
        setRepairStatusBanner({
          type: 'error',
          text: st.error || fr.message || 'ការជួសជុលឃ្លាខូចបរាជ័យ',
        });
      } else {
        setRepairStatusBanner({
          type: 'success',
          text: `✅ ជួសជុលឃ្លាខូច & Generate សំឡេងរួចរាល់ 100% (${fixedCount} ឃ្លា)!`,
        });
      }
    };

    const pollJob = async () => {
      try {
        const result = await fetchJobStatusApi(repairJobId, { seriesId, episodeId });
        return result?.success ? result : null;
      } catch (_) {
        return null;
      }
    };
    const stopJobProgress = subscribeToJobProgress({
      jobId: repairJobId,
      poll: pollJob,
      onProgress: (job) => handleJobStatus({ ...job, message: job.message || job.stageMessage }),
    });
    const stopTtsProgress = seriesId && episodeId
      ? subscribeToStepProgress({
          step: 'tts',
          seriesId,
          episodeId,
          poll: async () => {
            try {
              const response = await fetch(`/api/tts/progress?seriesId=${encodeURIComponent(seriesId)}&episodeId=${encodeURIComponent(episodeId)}`);
              const data = await response.json();
              return data?.success
                ? { ...data, status: data.isDone || data.stage === 'completed' ? 'completed' : (data.isRunning ? 'running' : 'idle') }
                : null;
            } catch (_) {
              return null;
            }
          },
          onProgress: (data) => {
            if (!cancelled && data.stage === 'repair_tts' && data.total > 0) {
              setRepairProgressText(`កំពុងបង្កើតសំឡេង ${data.current || 0}/${data.total} ឃ្លា (${data.progress || 0}%)...`);
            }
          },
        })
      : () => {};

    return () => {
      cancelled = true;
      stopJobProgress();
      stopTtsProgress();
    };
  }, [repairJobId, seriesId, episodeId, onRefreshSeries]);

  const handleRepairEpisodeBroken = async () => {
    if (!seriesId || !episodeId || isRepairingEpisode) return;
    const n1 = brokenScan.textBrokenCount;
    const n2 = brokenScan.voiceBrokenCount;
    if (brokenScan.totalBrokenCount === 0) return;

    const confirmed = window.confirm(
      `🔧 បញ្ជាក់ការជួសជុលឃ្លាខូច & Generate ឡើងវិញ (${brokenScan.totalBrokenCount} ឃ្លា)\n\n` +
      `អត្ថបទខូច: ${n1} ឃ្លា • សំឡេងខ្វះ: ${n2} ឃ្លា\n\n` +
      `នឹងកែប្រែ & បង្កើតសំឡេងតែលើឃ្លាដែលខូចក្នុងភាគនេះប៉ុណ្ណោះ (មិនប៉ះពាល់ឃ្លាល្អឡើយ)។`
    );
    if (!confirmed) return;

    try {
      setIsRepairingEpisode(true);
      setRepairStatusBanner(null);

      const res = await startRepairBrokenJobApi({
        seriesId,
        episodeIds: [episodeId],
        apiKey: apiKey || undefined,
      });

      const job = Array.isArray(res?.jobs) && res.jobs[0] ? res.jobs[0] : null;
      const conflict = Array.isArray(res?.conflicts) && res.conflicts[0] ? res.conflicts[0] : null;
      const jid = job?.jobId || job?.id || conflict?.existingJobId || null;

      if (!jid) {
        setIsRepairingEpisode(false);
        if (typeof onRefreshSeries === 'function') {
          try { await onRefreshSeries(); } catch (_) {}
        }
        setRepairStatusBanner({
          type: 'success',
          text: '✅ គ្រប់ឃ្លារួចរាល់ 100% — គ្មានឃ្លាខូចទេ!',
        });
        return;
      }

      setRepairJobId(jid);
    } catch (err) {
      setIsRepairingEpisode(false);
      setRepairStatusBanner({
        type: 'error',
        text: err.message || 'ការជួសជុលឃ្លាខូចបរាជ័យ',
      });
    }
  };

  const missingTextCount = brokenScan.totalBrokenCount;

  // Separate episode-level script completeness counts (Total / Translated / Untranslated / Review-Needed)
  const scriptCounts = React.useMemo(() => {
    const total = totalSegments.length;
    const untranslated = brokenScan.textBrokenCount;
    const translated = Math.max(0, total - untranslated);
    let reviewNeeded = 0;
    for (const seg of totalSegments) {
      if (
        seg?.reviewNeeded ||
        seg?.speakerReviewNeeded ||
        seg?.uncertainTiming ||
        seg?.uncertainOcr ||
        seg?.ocrDisagreement ||
        seg?.translationStatus === 'review_needed' ||
        isSegmentTextBroken(seg, repeatedJunkSet)
      ) {
        reviewNeeded += 1;
      }
    }
    return { total, translated, untranslated, reviewNeeded };
  }, [totalSegments, brokenScan.textBrokenCount, repeatedJunkSet]);

  // One pass: resolve true gender per visible segment (NEVER count uncertain/unknown gender as male)
  const voiceGenderCounts = React.useMemo(() => {
    let male = 0;
    let female = 0;
    let uncertain = 0;
    let unknown = 0;
    let hasPitchScan = false;
    for (const seg of filteredSegments) {
      if (seg?.genderSource === 'auto' || typeof seg?.medianHz === 'number') {
        hasPitchScan = true;
      }
      if (isSegmentGenderUncertain(seg)) {
        uncertain += 1;
        continue;
      }
      const g = resolveSegmentGender(seg);
      if (g === 'FEMALE') female += 1;
      else if (g === 'MALE') male += 1;
      else unknown += 1;
    }
    return { male, female, uncertain, unknown, hasPitchScan };
  }, [filteredSegments]);

  const displayedSegments = React.useMemo(() => {
    if (filterMode === 'missing') {
      return filteredSegments.filter(
        (seg) =>
          isSegmentTextBroken(seg, repeatedJunkSet) ||
          isSegmentVoiceBroken(seg, { repeatedJunkSet })
      );
    }
    if (filterMode === 'uncertain') {
      return filteredSegments.filter((seg) => isSegmentGenderUncertain(seg));
    }
    if (filterMode === 'review') {
      return filteredSegments.filter(
        (seg) =>
          Boolean(
            seg?.reviewNeeded ||
            seg?.speakerReviewNeeded ||
            seg?.uncertainTiming ||
            seg?.uncertainOcr ||
            seg?.ocrDisagreement ||
            seg?.translationStatus === 'review_needed' ||
            isSegmentTextBroken(seg, repeatedJunkSet)
          )
      );
    }
    if (filterMode === 'male' || filterMode === 'female' || filterMode === 'unknown') {
      const wanted = filterMode === 'female' ? 'FEMALE' : (filterMode === 'male' ? 'MALE' : 'UNKNOWN');
      return filteredSegments.filter((seg) => !isSegmentGenderUncertain(seg) && resolveSegmentGender(seg) === wanted);
    }
    return filteredSegments;
  }, [filteredSegments, filterMode, repeatedJunkSet]);

  const rowVirtualizer = useVirtualizer({
    count: displayedSegments.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 140,
    overscan: 8,
    gap: 8,
    getItemKey: React.useCallback(
      (index) => displayedSegments[index]?._uid || displayedSegments[index]?.id || index,
      [displayedSegments]
    ),
  });

  return (
    <div className="media-tab-content" style={{ overflow: 'hidden', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {/* Mirrored Episode Repair Broken & Regenerate Action in Script/Subs Header */}
      {(brokenScan.totalBrokenCount > 0 || isRepairingEpisode) && seriesId && episodeId && (() => {
        const isVoiceOnlyPending = brokenScan.textBrokenCount === 0 && brokenScan.voiceBrokenCount > 0;
        return (
          <div style={{ marginBottom: 8, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 5 }}>
            <button
              type="button"
              data-testid="btn-script-repair-broken"
              onClick={handleRepairEpisodeBroken}
              disabled={isRepairingEpisode || brokenScan.totalBrokenCount === 0}
              style={{
                width: '100%',
                padding: '7px 10px',
                borderRadius: 8,
                background: isRepairingEpisode || isVoiceOnlyPending
                  ? 'rgba(56, 189, 248, 0.14)'
                  : 'linear-gradient(135deg, rgba(251, 113, 133, 0.2) 0%, rgba(245, 158, 11, 0.28) 100%)',
                border: isRepairingEpisode || isVoiceOnlyPending
                  ? '1px solid rgba(56, 189, 248, 0.5)'
                  : '1px solid rgba(251, 146, 60, 0.65)',
                color: isRepairingEpisode || isVoiceOnlyPending ? '#7DD3FC' : '#FDBA74',
                fontSize: '0.73rem',
                fontWeight: 800,
                cursor: isRepairingEpisode ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
              }}
              title={isVoiceOnlyPending
                ? `អត្ថបទខ្មែររួចរាល់ 100% — ចុចដើម្បីបង្កើតសំឡេង AI (TTS) សម្រាប់ ${brokenScan.voiceBrokenCount} ឃ្លា`
                : `អត្ថបទខូច: ${brokenScan.textBrokenCount} ឃ្លា • សំឡេងខ្វះ: ${brokenScan.voiceBrokenCount} ឃ្លា`}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                {isRepairingEpisode ? (
                  <Loader2 size={13} className="animate-spin" color="#38BDF8" />
                ) : isVoiceOnlyPending ? (
                  <Volume2 size={13} color="#38BDF8" />
                ) : (
                  <Wrench size={13} color="#FB923C" />
                )}
                <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {isRepairingEpisode
                    ? (repairProgressText || (isVoiceOnlyPending ? 'កំពុងបង្កើតសំឡេង AI (TTS)...' : 'កំពុងជួសជុលឃ្លាខូច & បង្កើតសំឡេង...'))
                    : (isVoiceOnlyPending
                      ? `បង្កើតសំឡេង AI (TTS) (${brokenScan.voiceBrokenCount} ឃ្លា)`
                      : `ជួសជុលឃ្លាខូច & បង្កើតឡើងវិញ (${brokenScan.totalBrokenCount})`)}
                </span>
              </span>
              <span style={{
                fontSize: '0.62rem',
                fontWeight: 800,
                padding: '1px 6px',
                borderRadius: 9999,
                background: 'rgba(0, 0, 0, 0.25)',
                flexShrink: 0,
              }}>
                {isVoiceOnlyPending
                  ? `អត្ថបទ OK • រង់ចាំ TTS ${brokenScan.voiceBrokenCount}`
                  : `អត្ថបទ ${brokenScan.textBrokenCount} • សំឡេង ${brokenScan.voiceBrokenCount}`}
              </span>
            </button>
          </div>
        );
      })()}

      {repairStatusBanner && (
        <div
          data-testid="script-repair-status-banner"
          style={{
            marginBottom: 8,
            padding: '6px 9px',
            borderRadius: 7,
            fontSize: '0.71rem',
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            flexShrink: 0,
            background: repairStatusBanner.type === 'success'
              ? 'rgba(16, 185, 129, 0.15)'
              : repairStatusBanner.type === 'partial'
              ? 'rgba(245, 158, 11, 0.16)'
              : 'rgba(239, 68, 68, 0.15)',
            border: repairStatusBanner.type === 'success'
              ? '1px solid rgba(52, 211, 153, 0.45)'
              : repairStatusBanner.type === 'partial'
              ? '1px solid rgba(245, 158, 11, 0.45)'
              : '1px solid rgba(239, 68, 68, 0.45)',
            color: repairStatusBanner.type === 'success'
              ? '#6EE7B7'
              : repairStatusBanner.type === 'partial'
              ? '#FDE68A'
              : '#FCA5A5',
          }}
        >
          <span>{repairStatusBanner.text}</span>
          <button
            type="button"
            onClick={() => setRepairStatusBanner(null)}
            style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 1 }}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* ── Row 0: Honest Total / Visible / Translated / Untranslated / Review-Needed Summary ── */}
      {totalSegments.length > 0 && (
        <div
          data-testid="script-counts-summary"
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '6px 10px',
            padding: '5px 8px',
            marginBottom: 6,
            borderRadius: 'var(--radius-sm)',
            background: 'var(--bg-secondary-panel)',
            border: '1px solid var(--border-subtle)',
            fontSize: '11px',
            color: 'var(--text-secondary)',
            flexShrink: 0,
          }}
        >
          <span data-testid="script-count-total">
            សរុប <strong style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-primary)' }}>{scriptCounts.total}</strong>
          </span>
          <span data-testid="script-count-visible">
            បង្ហាញ <strong style={{ fontFamily: 'var(--font-mono)', color: 'var(--primary-accent)' }}>{displayedSegments.length}</strong>
          </span>
          <span data-testid="script-count-translated">
            បកប្រែរួច <strong style={{ fontFamily: 'var(--font-mono)', color: '#4ADE80' }}>{scriptCounts.translated}</strong>
          </span>
          <span data-testid="script-count-untranslated">
            ខ្វះបកប្រែ <strong style={{ fontFamily: 'var(--font-mono)', color: scriptCounts.untranslated > 0 ? '#FCA5A5' : 'var(--text-dim)' }}>{scriptCounts.untranslated}</strong>
          </span>
          <span data-testid="script-count-review">
            ពិនិត្យ <strong style={{ fontFamily: 'var(--font-mono)', color: scriptCounts.reviewNeeded > 0 ? '#FCD34D' : 'var(--text-dim)' }}>{scriptCounts.reviewNeeded}</strong>
          </span>
        </div>
      )}

      {/* ── User-Triggered Boy/Girl Pitch Scan Bar (Never Auto-Run) ── */}
      {totalSegments.length > 0 && (
        <SpeakerGenderScanBar
          seriesId={seriesId}
          episodeId={episodeId}
          videoPath={selectedVideo?.videoPath || selectedVideo?.videoUrl || selectedVideo?.filePath || null}
          segments={totalSegments}
          onApplyScannedSegments={onApplyGenderScanSegments}
          onSelectUncertainFilter={() => setFilterMode((prev) => (prev === 'uncertain' ? 'all' : 'uncertain'))}
          isUncertainFilterActive={filterMode === 'uncertain'}
        />
      )}

      {/* ── Row 1: Filter Pills (Clean Single-Row Darkroom Bar) ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginBottom: 8, flexShrink: 0 }}>
        <button
          type="button"
          data-testid="script-filter-all"
          onClick={() => setFilterMode('all')}
          style={{
            height: 28,
            padding: '0 9px',
            fontSize: '12px',
            borderRadius: 'var(--radius-sm)',
            border: '1px solid',
            borderColor: filterMode === 'all' ? 'rgba(56, 189, 248, 0.45)' : 'var(--border-subtle)',
            background: filterMode === 'all' ? 'var(--bg-active-card)' : 'var(--bg-secondary-panel)',
            color: filterMode === 'all' ? 'var(--primary-accent)' : 'var(--text-secondary)',
            cursor: 'pointer',
            fontWeight: 600,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <span>ទាំងអស់</span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', opacity: 0.8 }}>{filteredSegments.length}</span>
        </button>

        {[
          { mode: 'male', icon: <User size={11} strokeWidth={2.4} />, label: 'ប្រុស', count: voiceGenderCounts.male, tone: '56, 189, 248', text: '#7DD3FC' },
          { mode: 'female', icon: <UserCheck size={11} strokeWidth={2.4} />, label: 'ស្រី', count: voiceGenderCounts.female, tone: '244, 114, 182', text: '#F472B6' },
          ...((voiceGenderCounts.uncertain > 0 || voiceGenderCounts.hasPitchScan)
            ? [{ mode: 'uncertain', icon: <AlertTriangle size={11} strokeWidth={2.4} />, label: 'សង្ស័យ', count: voiceGenderCounts.uncertain, tone: '245, 158, 11', text: '#FCD34D' }]
            : []),
          ...(voiceGenderCounts.unknown > 0
            ? [{ mode: 'unknown', icon: <AlertTriangle size={11} strokeWidth={2.4} />, label: 'មិនស្គាល់', count: voiceGenderCounts.unknown, tone: '148, 163, 184', text: '#CBD5E1' }]
            : []),
        ].map((pill) => {
          const active = filterMode === pill.mode;
          return (
            <button
              key={pill.mode}
              type="button"
              data-testid={`script-filter-${pill.mode}`}
              aria-pressed={active}
              onClick={() => setFilterMode(active ? 'all' : pill.mode)}
              style={{
                height: 28,
                padding: '0 9px',
                fontSize: '12px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid',
                borderColor: active ? `rgba(${pill.tone}, 0.55)` : 'var(--border-subtle)',
                background: active ? `rgba(${pill.tone}, 0.14)` : 'var(--bg-secondary-panel)',
                color: active ? pill.text : 'var(--text-secondary)',
                cursor: 'pointer',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
              title={`បង្ហាញតែឃ្លាសំឡេង${pill.label}`}
            >
              <span aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center' }}>{pill.icon}</span>
              <span>{pill.label}</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', opacity: 0.8 }}>{pill.count}</span>
            </button>
          );
        })}

        {(() => {
          const isVoiceOnlyMissing = brokenScan.textBrokenCount === 0 && brokenScan.voiceBrokenCount > 0;
          const pillTone = isVoiceOnlyMissing ? '245, 158, 11' : '239, 68, 68';
          const pillTextColor = isVoiceOnlyMissing ? '#FCD34D' : '#FCA5A5';
          return (
            <button
              type="button"
              onClick={() => setFilterMode(filterMode === 'missing' ? 'all' : 'missing')}
              style={{
                height: 28,
                padding: '0 9px',
                fontSize: '12px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid',
                borderColor: filterMode === 'missing'
                  ? `rgba(${pillTone}, 0.6)`
                  : (missingTextCount > 0 ? `rgba(${pillTone}, 0.35)` : 'var(--border-subtle)'),
                background: filterMode === 'missing'
                  ? `rgba(${pillTone}, 0.2)`
                  : (missingTextCount > 0 ? `rgba(${pillTone}, 0.08)` : 'var(--bg-secondary-panel)'),
                color: filterMode === 'missing' || missingTextCount > 0 ? pillTextColor : 'var(--text-secondary)',
                cursor: 'pointer',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
              title={isVoiceOnlyMissing ? 'អត្ថបទពេញលេញ — មិនទាន់បង្កើតសំឡេង AI (TTS)' : 'ឃ្លាខូច/ខ្វះសំឡេង'}
            >
              {isVoiceOnlyMissing ? <Volume2 size={11} /> : <AlertCircle size={11} />}
              <span>{isVoiceOnlyMissing ? 'ខ្វះសំឡេង' : 'ខូច/ខ្វះ'}</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', fontWeight: 700 }}>{missingTextCount}</span>
            </button>
          );
        })()}
      </div>

      {/* Uncertain Segments Guidance Callout */}
      {filterMode === 'uncertain' && (
        <div
          data-testid="uncertain-segments-callout"
          style={{
            marginBottom: 6,
            padding: '4px 8px',
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(245, 158, 11, 0.10)',
            border: '1px solid rgba(245, 158, 11, 0.35)',
            color: '#FDE68A',
            fontSize: '11px',
            lineHeight: 1.4,
            flexShrink: 0,
          }}
        >
          ឃ្លាសង្ស័យ (160–175 Hz / សំឡេងតិច) — មិនទាយលាក់ទេ។ ចុច <strong>ប្រុស</strong> ឬ <strong>ស្រី</strong> ដើម្បីចាក់សោ Manual។
        </div>
      )}

      {/* Search Bar */}
      {scriptData?.segments && scriptData.segments.length > 3 && (
        <div style={{ position: 'relative', marginBottom: 8, flexShrink: 0 }}>
          <Search size={13} color="var(--text-dim)" style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }} />
          <input
            type="text"
            aria-label="Search segments by number, dialogue, or speaker"
            placeholder="ស្វែងរក #37, អត្ថបទ ឬឈ្មោះតួអង្គ..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && displayedSegments.length > 0 && onSelectSegment) {
                e.preventDefault();
                const firstSeg = displayedSegments[0];
                const resolvedIdx = resolveOriginalSegmentIndex(scriptData?.segments, firstSeg, 0);
                const segKey = firstSeg._uid || (firstSeg.id !== undefined && firstSeg.id !== null ? firstSeg.id : resolvedIdx);
                onSelectSegment(segKey, firstSeg, resolvedIdx);
              }
            }}
            className="capcut-input"
            style={{ paddingLeft: 28, paddingRight: searchQuery ? 28 : 10, fontSize: 'var(--text-sm)', height: 32 }}
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              title="Clear search"
              style={{
                position: 'absolute',
                right: 6,
                top: '50%',
                transform: 'translateY(-50%)',
                background: 'transparent',
                border: 'none',
                color: 'var(--text-dim)',
                cursor: 'pointer',
                padding: 2,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      <div
        ref={parentRef}
        className="captions-list-container"
        style={{
          flex: 1,
          overflowY: 'auto',
          overflowX: 'hidden',
          minHeight: 0,
          position: 'relative',
        }}
      >
        {displayedSegments.length > 0 ? (
          <div
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative',
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const seg = displayedSegments[virtualRow.index];
              if (!seg) return null;

              const targetIdx = resolveOriginalSegmentIndex(scriptData?.segments, seg, virtualRow.index);

              const isSelected = Boolean(
                selectedSegmentId !== null && (
                  (seg._uid && String(selectedSegmentId) === String(seg._uid)) ||
                  (seg.id !== undefined && seg.id !== null ? String(selectedSegmentId) === String(seg.id) : Number(selectedSegmentId) === targetIdx)
                )
              );
              const isPlaying = Boolean(playingSegmentId === (seg.id ?? targetIdx));

              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <CaptionItemCard
                    seg={seg}
                    idx={targetIdx}
                    seriesId={seriesId}
                    episodeId={episodeId}
                    repeatedJunkSet={repeatedJunkSet}
                    isSelected={isSelected}
                    isPlaying={isPlaying}
                    onSelectSegment={onSelectSegment}
                    handleSegmentChange={handleSegmentChange}
                    handleSegmentBlur={handleSegmentBlur}
                    handlePlayLine={handlePlayLine}
                    onRegenerateSegment={onRegenerateSegment}
                    onTranslateSegment={onTranslateSegment}
                    handleDeleteSegment={handleDeleteSegment}
                    onToggleDeliveryType={onToggleDeliveryType}
                    onToggleSegmentGender={onToggleSegmentGender}
                  />
                </div>
              );
            })}
          </div>
        ) : filterMode === 'missing' ? (
          <div style={{ textAlign: 'center', padding: '30px 15px', color: 'var(--text-muted)', border: '1px dashed rgba(34, 197, 94, 0.3)', borderRadius: 'var(--radius-sm)', background: 'rgba(34, 197, 94, 0.04)' }}>
            <CheckCircle2 size={28} color="#22c55e" style={{ margin: '0 auto 10px', display: 'block' }} />
            <div style={{ fontSize: '0.84rem', fontWeight: 600, color: '#4ade80', marginBottom: 4 }}>
              គ្មានឃ្លាណាដែលខ្វះអត្ថបទទេ
            </div>
            <p style={{ fontSize: '0.76rem', margin: 0, color: 'var(--text-dim)' }}>
              គ្រប់ឃ្លាទាំងអស់មានអត្ថបទខ្មែររួចរាល់ហើយ! (All segments have Khmer text)
            </p>
          </div>
        ) : (filterMode === 'male' || filterMode === 'female' || filterMode === 'uncertain' || filterMode === 'unknown') ? (
          <div style={{ textAlign: 'center', padding: '24px 15px', color: 'var(--text-dim)', fontSize: '0.78rem', border: '1px dashed var(--border-subtle)', borderRadius: 'var(--radius-sm)' }}>
            {filterMode === 'uncertain'
              ? '✅ គ្មានឃ្លាសង្ស័យ (160–175 Hz) នៅសល់ទេ!'
              : `គ្មានឃ្លា${filterMode === 'female' ? 'សំឡេងស្រី' : (filterMode === 'male' ? 'សំឡេងប្រុស' : 'ភេទមិនស្គាល់')}ទេ`}
          </div>
        ) : hasScanOnlyPreview ? (
          <div
            data-testid="scan-only-zh-preview"
            style={{
              border: '1px solid rgba(45, 212, 191, 0.35)',
              borderRadius: 'var(--radius-sm)',
              background: 'rgba(15, 23, 42, 0.55)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                padding: '9px 12px',
                background: 'rgba(20, 184, 166, 0.14)',
                borderBottom: '1px solid rgba(45, 212, 191, 0.25)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <Subtitles size={14} color="#2DD4BF" style={{ flexShrink: 0 }} />
                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#99F6E4' }}>
                  ZH SRT Preview · {scanOnlyCues.length} ឃ្លា — មិនទាន់បកប្រែខ្មែរ
                </span>
              </div>
              {activeEpisode?.scanOnlySrt?.fileName && (
                <span
                  style={{
                    fontSize: '0.68rem',
                    fontFamily: 'var(--font-mono)',
                    color: '#5EEAD4',
                    padding: '1px 6px',
                    borderRadius: 4,
                    background: 'rgba(20, 184, 166, 0.18)',
                    border: '1px solid rgba(45, 212, 191, 0.35)',
                  }}
                >
                  {activeEpisode.scanOnlySrt.fileName}
                </span>
              )}
            </div>
            <div
              style={{
                padding: '6px 12px',
                fontSize: '0.7rem',
                color: '#94A3B8',
                borderBottom: '1px solid rgba(45, 212, 191, 0.12)',
                background: 'rgba(2, 6, 23, 0.35)',
              }}
            >
              Read-only preview from Scan Only (.zh.srt) — មិនទាន់រាប់ចូលជា Script ខ្មែរទេ
            </div>
            <div
              style={{
                maxHeight: 420,
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              {scanOnlyCues.map((cue, cueIdx) => {
                const startSec = Number(cue?.startSec ?? cue?.start ?? 0);
                const endSec = Number(cue?.endSec ?? cue?.end ?? 0);
                const tsLabel = `${formatMinSec(startSec)} -> ${formatMinSec(endSec)}`;
                const cnText = String(cue?.originalChineseText || cue?.text || '');
                const canSeek = typeof onSeek === 'function';
                return (
                  <div
                    key={`${cue?.id ?? cueIdx}-${startSec}`}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 10,
                      padding: '7px 12px',
                      borderBottom: cueIdx < scanOnlyCues.length - 1 ? '1px solid rgba(45, 212, 191, 0.10)' : 'none',
                      fontSize: '0.78rem',
                    }}
                  >
                    <span
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontSize: '0.68rem',
                        fontWeight: 700,
                        color: '#5EEAD4',
                        minWidth: 28,
                        flexShrink: 0,
                        paddingTop: 2,
                      }}
                    >
                      #{cue?.id ?? cueIdx + 1}
                    </span>
                    {canSeek ? (
                      <button
                        type="button"
                        onClick={() => onSeek(startSec)}
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: '0.68rem',
                          color: '#99F6E4',
                          background: 'rgba(20, 184, 166, 0.12)',
                          border: '1px solid rgba(45, 212, 191, 0.25)',
                          borderRadius: 4,
                          padding: '1px 6px',
                          cursor: 'pointer',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                        }}
                        title={`Seek to ${formatMinSec(startSec)}`}
                      >
                        {tsLabel}
                      </button>
                    ) : (
                      <span
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: '0.68rem',
                          color: '#94A3B8',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                          paddingTop: 2,
                        }}
                      >
                        {tsLabel}
                      </span>
                    )}
                    <span
                      style={{
                        color: '#E2E8F0',
                        lineHeight: 1.45,
                        userSelect: 'text',
                        wordBreak: 'break-word',
                        overflowWrap: 'anywhere',
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      {cnText}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div style={{ textAlign: 'center', padding: '30px 15px', color: 'var(--text-muted)', border: '1px dashed var(--border-subtle)', borderRadius: 'var(--radius-sm)' }}>
            <Subtitles size={28} color="var(--text-dim)" style={{ margin: '0 auto 10px', display: 'block' }} />
            <div style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}>
              No Dialogue Lines
            </div>
            <p style={{ fontSize: '0.76rem', margin: 0 }}>
              Generate a script in the "AI Dubbing" tab or click "Add Line" to create dialogue manually.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

export default React.memo(ScriptReviewTab);
