import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { Film, Sparkles, Subtitles, Layers } from 'lucide-react';
import { uploadVideoFile } from '../../services/api';
import { parseTimeToSeconds, parseTimestampToSeconds, formatMinSec } from '../../utils/timestampUtils';
import { deleteSegment as deleteSegmentOp } from '../../utils/timelineOps';
import { filterScriptSegments } from '../../utils/scriptSearchUtils';
import { shouldApplyRealtimeInnerThoughtReverb } from '../../utils/voiceCacheUtils';
import { createInnerThoughtEffectChain } from '../../utils/webAudioScheduler';
import { resolveMediaUrl } from '../../utils/mediaUrls';
import { getSegmentRelativePlaybackRateForSegment } from '../../utils/audioSyncUtils';

import MediaUploadTab from './MediaUploadTab';
import DubbingModeTab from './DubbingModeTab';
import ScriptReviewTab from './ScriptReviewTab';
import EpisodesTab from './EpisodesTab';
import './MediaLibrary.css';

const EMPTY_SEGMENTS = Object.freeze([]);

function MediaLibrary({
  selectedVideo,
  videoMetadata,
  onVideoSelected,
  scriptData,
  onUpdateScript,
  onGenerateScript,
  isGeneratingScript,
  generatingEpisodeId = null,
  scriptProgress = 0,
  scriptStage = '',
  scriptLogs = [],
  scriptError,
  activeTab = 'media',
  onTabChange,
  onNavigateToVoice,
  isGeneratingAudio = false,
  generatingAudioEpisodeId = null,
  audioProgress = 0,
  audioStage = '',
  onRegenerateSegment,
  onTranslateSegment = null,
  onUpdateSegmentText = null,
  speakerRegistry = {},
  selectedSegmentId = null,
  onSelectSegment = null,
  onDeleteSegment = null,
  onUpdateSegments = null,
  onToggleDeliveryType = null,
  videoClips = [],
  mediaAssets = [],
  currentTime = 0,
  duration = 0,
  onAddClipToTimeline = null,
  onRemoveVideo = null,
  seriesList = [],
  activeSeries = null,
  activeEpisode = null,
  seriesId = null,
  episodeId = null,
  seriesGlossary = null,
  onSaveGlossaryRelationships = null,
  onSwitchSeries = null,
  onSwitchEpisode = null,
  onCreateEpisode = null,
  onDeleteEpisode = null,
  onRenameEpisode = null,
  onRenameSeries = null,
  onDeleteSeries = null,
  onRefreshSeries = null,
  onApplyGenderScanSegments = null,
  onToggleSegmentGender = null,
  apiKey = null,
}) {
  const [dubbingMode, setDubbingMode] = useState('dialogue');
  const [recapStyle, setRecapStyle] = useState('story_recap');
  const [promptInput, setPromptInput] = useState('');
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState(null);
  const [playingSegmentId, setPlayingSegmentId] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showImportModal, setShowImportModal] = useState(false);
  const [pendingUploadFile, setPendingUploadFile] = useState(null);
  const audioRef = useRef(null);
  const audioEffectRef = useRef({ ctx: null, source: null, chain: null });

  const releaseLineAudioEffect = useCallback(() => {
    const eff = audioEffectRef.current;
    if (!eff) return;
    try { eff.source?.disconnect(); } catch (_) {}
    try { eff.chain?.disconnect(); } catch (_) {}
    if (eff.ctx && typeof eff.ctx.close === 'function' && eff.ctx.state !== 'closed') {
      eff.ctx.close().catch(() => {});
    }
    audioEffectRef.current = { ctx: null, source: null, chain: null };
  }, []);

  useEffect(() => {
    return () => {
      releaseLineAudioEffect();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
      }
    };
  }, [releaseLineAudioEffect]);

  const executeUpload = async (file, targetEpId) => {
    setIsUploading(true);
    setUploadError(null);

    try {
      const vidObj = await uploadVideoFile(file, { seriesId, episodeId: targetEpId });
      onVideoSelected(vidObj);
      if (onTabChange) onTabChange('script');
    } catch (err) {
      console.error(err);
      setUploadError(err.message || 'Upload failed');
    } finally {
      setIsUploading(false);
      setPendingUploadFile(null);
      setShowImportModal(false);
    }
  };

  const handleFileUpload = async (e, explicitEpisodeId = null) => {
    const file = e?.target?.files?.[0] || (e instanceof File ? e : null);
    if (!file) return;

    if (explicitEpisodeId) {
      if (explicitEpisodeId !== episodeId && onSwitchEpisode) {
        onSwitchEpisode(explicitEpisodeId);
      }
      await executeUpload(file, explicitEpisodeId);
      return;
    }

    // If current episode already has a video loaded, prompt user to avoid accidental overwrite
    if (selectedVideo?.videoId) {
      setPendingUploadFile(file);
      setShowImportModal(true);
      return;
    }

    // Otherwise, upload directly to current episode
    await executeUpload(file, episodeId);
  };

  const handleConfirmCreateNewEpisode = async () => {
    if (!pendingUploadFile) return;
    const newEp = onCreateEpisode ? onCreateEpisode() : null;
    const targetEpId = newEp ? newEp.id : episodeId;
    await executeUpload(pendingUploadFile, targetEpId);
  };

  const handleConfirmReplaceCurrentVideo = async () => {
    if (!pendingUploadFile) return;
    await executeUpload(pendingUploadFile, episodeId);
  };

  const handleTriggerScript = (options = {}) => {
    if (!selectedVideo?.videoId) return;
    const targetGenMode = options?.generationMode || (dubbingMode === 'fast_ocr' ? 'fast_ocr' : 'standard');
    const isOcrOnly = Boolean(options?.ocrOnly || targetGenMode === 'ocr_only');
    onGenerateScript({
      videoId: selectedVideo.videoId,
      mode: targetGenMode === 'fast_ocr' ? 'fast_ocr' : dubbingMode,
      generationMode: targetGenMode,
      ocrOnly: isOcrOnly,
      recapStyle: dubbingMode === 'dialogue' ? 'standard' : (recapStyle || 'story_recap'),
      narratorGender: options?.narratorGender || 'male',
      genre: options?.genre || 'auto',
      customPrompt: options?.customPrompt !== undefined ? String(options.customPrompt).trim() : promptInput.trim(),
      force: Boolean(options?.force),
      confirmed: Boolean(options?.confirmed),
      overwriteEditedClips: Boolean(
        options?.overwriteEditedClips !== undefined
          ? options.overwriteEditedClips
          : (options?.force || options?.confirmed)
      ),
    });
  };

  const handleSegmentChange = useCallback((index, field, value) => {
    const updated = [...(scriptData?.segments || [])];
    const item = { ...updated[index], [field]: value };
    if (field === 'start') {
      const parsed = parseTimestampToSeconds(value);
      if (parsed.valid && parsed.value !== null) {
        item.startSec = parsed.value;
        item.audioStartSec = parsed.value;
        item.audioStart = value;
        item.userShifted = true;
      }
    } else if (field === 'end') {
      const parsed = parseTimestampToSeconds(value);
      if (parsed.valid && parsed.value !== null) {
        item.endSec = parsed.value;
        item.audioEndSec = parsed.value;
        item.audioEnd = value;
      }
    } else if (field === 'khmer') {
      item.audioOutdated = true;
      item.khmer = value;
      item.khmerText = value;
      item.khmerTranslatedText = value;
      item.textKh = value;
      if (onUpdateSegmentText) {
        onUpdateSegmentText(item.id || index, value, false, index);
        return;
      }
    }
    updated[index] = item;
    if (onUpdateSegments) {
      onUpdateSegments(updated, false, true);
    } else if (onUpdateScript) {
      onUpdateScript({
        ...scriptData,
        segments: updated,
      });
    }
  }, [scriptData, onUpdateSegmentText, onUpdateSegments, onUpdateScript]);

  const handleSegmentBlur = useCallback(async (idx, explicitText = null) => {
    const targetSeg = scriptData?.segments?.[idx];
    if (!targetSeg) return;
    const cleanText = explicitText !== null ? String(explicitText).trim() : (targetSeg.khmer || targetSeg.khmerText || '').trim();
    if (!cleanText) return;
    if (onUpdateSegmentText) {
      await onUpdateSegmentText(targetSeg.id || idx, cleanText, false, idx);
    }
  }, [scriptData, onUpdateSegmentText]);

  const handleBridgeGaps = useCallback(() => {
    if (!scriptData?.segments || scriptData.segments.length <= 1) return;
    const updated = scriptData.segments.map((seg, idx, arr) => {
      if (idx < arr.length - 1) {
        const next = arr[idx + 1];
        const currEndSec = typeof seg.endSec === 'number' ? seg.endSec : parseTimeToSeconds(seg.end, 0);
        const nextStartSec = typeof next.startSec === 'number' ? next.startSec : parseTimeToSeconds(next.start, 0);
        if (nextStartSec > currEndSec && (nextStartSec - currEndSec) <= 6) {
          return {
            ...seg,
            end: next.start,
            endSec: nextStartSec,
          };
        }
      }
      return seg;
    });
    onUpdateScript({
      ...scriptData,
      segments: updated,
    });
  }, [scriptData, onUpdateScript]);

  const handleAddSegment = useCallback(() => {
    const last = scriptData?.segments?.[scriptData.segments.length - 1];
    const newId = (scriptData?.segments?.length || 0) + 1;
    const startSec = last
      ? (typeof last.endSec === 'number' ? last.endSec : parseTimeToSeconds(last.end, 0))
      : 0;
    const endSec = parseFloat((startSec + 4.0).toFixed(2));
    const newSegment = {
      id: newId,
      start: formatMinSec(startSec),
      end: formatMinSec(endSec),
      startSec,
      endSec,
      khmer: '',
      original: '',
      speaker: 'Speaker',
      status: 'pending',
    };
    onUpdateScript({
      ...scriptData,
      segments: [...(scriptData?.segments || []), newSegment],
    });
  }, [scriptData, onUpdateScript]);

  const handleDeleteSegment = useCallback((segIdOrIdx) => {
    if (onDeleteSegment) {
      onDeleteSegment(segIdOrIdx);
      return;
    }
    const opResult = deleteSegmentOp(
      { videoClips: videoClips || [], segments: scriptData?.segments || [] },
      { segKey: segIdOrIdx }
    );
    if (!opResult.applied) return;
    const updated = opResult.state.segments;
    if (onUpdateSegments) {
      onUpdateSegments(updated);
    } else if (onUpdateScript) {
      onUpdateScript({
        ...scriptData,
        segments: updated,
      });
    }
  }, [onDeleteSegment, videoClips, scriptData, onUpdateSegments, onUpdateScript]);

  const handlePlayLine = useCallback((url, segId, playbackRate = null) => {
    if (!url) return;
    if (playingSegmentId === segId && audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
      releaseLineAudioEffect();
      setPlayingSegmentId(null);
      return;
    }
    releaseLineAudioEffect();
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
    }
    const resolvedUrl = resolveMediaUrl(url);
    const matchedSeg = Array.isArray(scriptData?.segments)
      ? scriptData.segments.find((s) => String(s?.id) === String(segId) || String(s?._uid) === String(segId) || s?.audioUrl === url)
      : null;
    const effectiveRate = Number.isFinite(Number(playbackRate)) && Number(playbackRate) > 0
      ? Number(playbackRate)
      : (matchedSeg ? getSegmentRelativePlaybackRateForSegment(matchedSeg) : 1.0);
    const a = new Audio();
    a.crossOrigin = 'anonymous';
    if ('preservesPitch' in a) a.preservesPitch = true;
    if ('mozPreservesPitch' in a) a.mozPreservesPitch = true;
    if ('webkitPreservesPitch' in a) a.webkitPreservesPitch = true;
    a.playbackRate = Math.min(4.0, Math.max(0.25, effectiveRate));
    a.src = resolvedUrl;
    audioRef.current = a;
    setPlayingSegmentId(segId);

    if (shouldApplyRealtimeInnerThoughtReverb(matchedSeg, resolvedUrl) && typeof window !== 'undefined') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        try {
          const ctx = new AudioCtx();
          const attachChain = () => {
            if (audioRef.current !== a || audioEffectRef.current.source || ctx.state !== 'running') return;
            try {
              const source = ctx.createMediaElementSource(a);
              const chain = createInnerThoughtEffectChain(ctx, ctx.destination, matchedSeg?.effectConfig || null);
              if (chain) {
                source.connect(chain.input);
                audioEffectRef.current = { ctx, source, chain };
              } else {
                source.connect(ctx.destination);
                audioEffectRef.current = { ctx, source, chain: null };
              }
            } catch (_err) {}
          };
          audioEffectRef.current = { ctx, source: null, chain: null };
          if (ctx.state === 'running') {
            attachChain();
          } else if (typeof ctx.resume === 'function') {
            ctx.resume().then(attachChain).catch(() => {});
          }
        } catch (_err) {}
      }
    }

    a.play().catch((err) => {
      if (err.name !== 'AbortError') console.warn('Line play error:', err);
      releaseLineAudioEffect();
      setPlayingSegmentId(null);
    });
    a.onended = () => {
      releaseLineAudioEffect();
      setPlayingSegmentId(null);
    };
    a.onerror = () => {
      releaseLineAudioEffect();
      setPlayingSegmentId(null);
    };
  }, [playingSegmentId, releaseLineAudioEffect, scriptData?.segments]);

  const filteredSegments = useMemo(() => {
    if (!scriptData?.segments) return EMPTY_SEGMENTS;
    return filterScriptSegments(scriptData.segments, searchQuery);
  }, [scriptData?.segments, searchQuery]);

  const isMediaOrEpisodesTab = activeTab === 'episodes' || activeTab === 'media';
  const mediaSubTab = activeTab === 'media' ? 'media' : 'episodes';

  return (
    <div className="capcut-media-panel">
      {/* Navigation Tabs: 3 Clean Workflow Steps (Media & EPs | AI Dub | Script) */}
      <div className="media-tabs-header" role="tablist" aria-label="Studio Workflow Panels">
        <button
          type="button"
          role="tab"
          aria-selected={isMediaOrEpisodesTab}
          onClick={() => onTabChange && onTabChange(isMediaOrEpisodesTab ? (mediaSubTab === 'episodes' ? 'media' : 'episodes') : 'episodes')}
          className={`media-tab-btn ${isMediaOrEpisodesTab ? 'active' : ''}`}
          title="គ្រប់គ្រងភាគ និងបង្ហោះវីដេអូ (Episodes & Media)"
        >
          <Layers size={14} />
          <span>ភាគ</span>
          {activeSeries?.episodes?.length > 0 && (
            <span className="tab-badge">{activeSeries.episodes.length}</span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'script'}
          onClick={() => onTabChange && onTabChange('script')}
          className={`media-tab-btn ${activeTab === 'script' ? 'active' : ''}`}
          title="បកប្រែ និងផលិតសំឡេង AI (AI Dubbing)"
        >
          <Sparkles size={14} />
          <span>AI ផលិត</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'subtitles'}
          onClick={() => onTabChange && onTabChange('subtitles')}
          className={`media-tab-btn ${activeTab === 'subtitles' ? 'active' : ''}`}
          title="កែសម្រួលអត្ថបទបកប្រែខ្មែរ (Script Editor)"
        >
          <Subtitles size={14} />
          <span>អត្ថបទ</span>
          {scriptData?.segments?.length > 0 && (
            <span className="tab-badge">{scriptData.segments.length}</span>
          )}
        </button>
      </div>

      {/* Sub-Switch inside Tab 1 (Episodes List vs Upload/Split Media) */}
      {isMediaOrEpisodesTab && (
        <div className="media-subtab-bar" role="tablist" aria-label="Media and Episodes Subview">
          <button
            type="button"
            role="tab"
            aria-selected={mediaSubTab === 'episodes'}
            className={`media-subtab-pill ${mediaSubTab === 'episodes' ? 'active' : ''}`}
            onClick={() => onTabChange && onTabChange('episodes')}
          >
            <Layers size={13} />
            <span>បញ្ជីភាគ ({activeSeries?.episodes?.length || 0})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mediaSubTab === 'media'}
            className={`media-subtab-pill ${mediaSubTab === 'media' ? 'active' : ''}`}
            onClick={() => onTabChange && onTabChange('media')}
          >
            <Film size={13} />
            <span>បង្ហោះ / កាត់ភាគ</span>
            {selectedVideo && <span className="media-ready-dot" aria-hidden="true" />}
          </button>
        </div>
      )}

      {activeTab === 'episodes' && (
        <EpisodesTab
          seriesList={seriesList}
          activeSeries={activeSeries}
          activeEpisode={activeEpisode}
          selectedVideo={selectedVideo}
          videoMetadata={videoMetadata}
          duration={duration}
          seriesId={seriesId}
          episodeId={episodeId}
          seriesGlossary={seriesGlossary}
          onSaveGlossaryRelationships={onSaveGlossaryRelationships}
          onSwitchSeries={onSwitchSeries}
          onSwitchEpisode={onSwitchEpisode}
          onCreateEpisode={onCreateEpisode}
          onDeleteEpisode={onDeleteEpisode}
          onRenameEpisode={onRenameEpisode}
          onRenameSeries={onRenameSeries}
          onDeleteSeries={onDeleteSeries}
          onFileUpload={(file, targetEpId) => handleFileUpload(file, targetEpId)}
          isUploading={isUploading}
          onTabChange={onTabChange}
          onRefreshSeries={onRefreshSeries}
        />
      )}

      {activeTab === 'media' && (
        <MediaUploadTab
          isUploading={isUploading}
          handleFileUpload={handleFileUpload}
          uploadError={uploadError}
          selectedVideo={selectedVideo}
          videoMetadata={videoMetadata}
          videoClips={videoClips}
          mediaAssets={mediaAssets}
          currentTime={currentTime}
          duration={duration}
          onAddClipToTimeline={onAddClipToTimeline}
          onRemoveVideo={onRemoveVideo}
          onTabChange={onTabChange}
          seriesList={seriesList}
          activeSeries={activeSeries}
          activeEpisode={activeEpisode}
          seriesId={seriesId}
          episodeId={episodeId}
          onSwitchSeries={onSwitchSeries}
        />
      )}

      {activeTab === 'script' && (
        <DubbingModeTab
          selectedVideo={selectedVideo}
          dubbingMode={dubbingMode}
          setDubbingMode={setDubbingMode}
          recapStyle={recapStyle}
          setRecapStyle={setRecapStyle}
          promptInput={promptInput}
          setPromptInput={setPromptInput}
          handleTriggerScript={handleTriggerScript}
          isGeneratingScript={isGeneratingScript}
          generatingEpisodeId={generatingEpisodeId}
          scriptProgress={scriptProgress}
          scriptStage={scriptStage}
          scriptLogs={scriptLogs}
          scriptError={scriptError}
          scriptData={scriptData}
          onTabChange={onTabChange}
          onNavigateToVoice={onNavigateToVoice}
          isGeneratingAudio={isGeneratingAudio}
          generatingAudioEpisodeId={generatingAudioEpisodeId}
          audioProgress={audioProgress}
          audioStage={audioStage}
          episodeId={episodeId}
          activeSeries={activeSeries}
          activeEpisode={activeEpisode}
        />
      )}

      {activeTab === 'subtitles' && (
        <ScriptReviewTab
          scriptData={scriptData}
          activeSeries={activeSeries}
          activeEpisode={activeEpisode}
          selectedVideo={selectedVideo}
          seriesId={seriesId}
          episodeId={episodeId}
          apiKey={apiKey}
          seriesGlossary={seriesGlossary}
          onRefreshSeries={onRefreshSeries}
          onApplyGenderScanSegments={onApplyGenderScanSegments}
          onToggleSegmentGender={onToggleSegmentGender}
          handleBridgeGaps={handleBridgeGaps}
          handleAddSegment={handleAddSegment}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          speakerRegistry={speakerRegistry}
          filteredSegments={filteredSegments}
          selectedSegmentId={selectedSegmentId}
          onSelectSegment={onSelectSegment}
          handleSegmentChange={handleSegmentChange}
          handleSegmentBlur={handleSegmentBlur}
          handlePlayLine={handlePlayLine}
          playingSegmentId={playingSegmentId}
          onRegenerateSegment={onRegenerateSegment}
          onTranslateSegment={onTranslateSegment}
          handleDeleteSegment={handleDeleteSegment}
          onToggleDeliveryType={onToggleDeliveryType}
        />
      )}

      {/* Import Video Decision Modal (Requirement 6: Never silently replace current episode video) */}
      {showImportModal && (
        <div 
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(0, 0, 0, 0.75)',
            backdropFilter: 'blur(4px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 9999,
          }}
        >
          <div
            style={{
              background: '#181b22',
              border: '1px solid #334155',
              borderRadius: 10,
              padding: '20px 24px',
              maxWidth: 460,
              width: '90%',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
              boxShadow: '0 20px 40px rgba(0,0,0,0.6)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#38bdf8' }}>
              <Layers size={20} />
              <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700, color: '#f1f5f9' }}>
                Import Video for Series
              </h3>
            </div>

            <p style={{ margin: 0, fontSize: '0.84rem', color: '#94a3b8', lineHeight: 1.5 }}>
              ភាគបច្ចុប្បន្ន (<strong style={{ color: '#fff' }}>{activeEpisode?.title || 'Episode 1'}</strong>) មានវីដេអូរួចហើយ៖ <br />
              <code style={{ color: '#38bdf8', fontSize: '0.78rem' }}>{selectedVideo?.fileName}</code>
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                onClick={handleConfirmCreateNewEpisode}
                className="btn-primary"
                style={{
                  padding: '10px 14px',
                  fontSize: '0.84rem',
                  fontWeight: 700,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  background: 'linear-gradient(135deg, #0284c7, #0369a1)',
                  borderColor: '#38bdf8',
                  cursor: 'pointer',
                }}
              >
                <span>✨ បង្កើតភាគថ្មី (Create New Episode)</span>
                <span style={{ fontSize: '0.72rem', background: 'rgba(255,255,255,0.2)', padding: '2px 6px', borderRadius: 4 }}>Recommended</span>
              </button>

              <button
                type="button"
                onClick={handleConfirmReplaceCurrentVideo}
                className="btn-ghost"
                style={{
                  padding: '8px 14px',
                  fontSize: '0.80rem',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#f87171',
                  border: '1px solid rgba(248, 113, 113, 0.3)',
                  cursor: 'pointer',
                }}
              >
                <span>⚠️ ជំនួសវីដេអូក្នុងភាគនេះ (Replace Video for this Episode)</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowImportModal(false);
                  setPendingUploadFile(null);
                }}
                className="btn-ghost"
                style={{
                  padding: '6px 14px',
                  fontSize: '0.78rem',
                  color: '#64748b',
                  textAlign: 'center',
                  cursor: 'pointer',
                }}
              >
                បោះបង់ (Cancel)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default React.memo(MediaLibrary);
