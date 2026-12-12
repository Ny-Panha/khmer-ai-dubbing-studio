import React, { useEffect, useState } from 'react';
import { getLivePagedSubtitle } from '../../utils/khmerTextSplitter';
import { parseTimeToSeconds } from '../../utils/timestampUtils';

function LiveSubtitleOverlay({
  activeSegment,
  findActiveSegmentAt = null,
  subscribePlayhead = null,
  isPlaying = false,
  voiceSettings = {},
  renderedVideo = null,
  isAdActive = false,
  currentTime = 0,
  aspectRatio = 'auto',
  verticalStyle = 'pad',
  videoMeta = null,
}) {
  const isDisabled = voiceSettings.burnSubtitles === false || Boolean(renderedVideo) || Boolean(isAdActive);
  const [liveSubText, setLiveSubText] = useState(null);

  // P1-FE-2: Isolate subtitle transitions inside this tiny leaf component via subscribePlayhead
  // so VideoPlayerPreview + its 6 sibling overlays don't re-render on every subtitle cue change.
  useEffect(() => {
    if (isDisabled || !isPlaying || typeof subscribePlayhead !== 'function' || typeof findActiveSegmentAt !== 'function') {
      setLiveSubText(null);
      return undefined;
    }
    let lastCheckMs = 0;
    return subscribePlayhead((liveTime) => {
      if (!Number.isFinite(liveTime)) return;
      const nowMs = performance.now();
      if (nowMs - lastCheckMs < 100) return;
      lastCheckMs = nowMs;
      const seg = findActiveSegmentAt(liveTime);
      const nextText = seg ? (getLivePagedSubtitle(seg, liveTime, parseTimeToSeconds) || '') : '';
      setLiveSubText((prev) => (prev === nextText ? prev : nextText));
    });
  }, [isDisabled, isPlaying, subscribePlayhead, findActiveSegmentAt]);

  if (isDisabled) {
    return null;
  }

  const text = (isPlaying && liveSubText !== null)
    ? liveSubText
    : (activeSegment ? getLivePagedSubtitle(activeSegment, currentTime, parseTimeToSeconds) : '');
  if (!text) return null;

  const color = voiceSettings.subtitleColor === 'white' ? '#ffffff' : '#ffe600';
  const sizeClass = voiceSettings.subtitleSize === 'large'
    ? 'size-large'
    : voiceSettings.subtitleSize === 'small'
      ? 'size-small'
      : 'size-medium';

  // Default to 'banner' (clean background title card requested by Nha)
  const effectiveStyle = voiceSettings.subtitleStyle === 'pill'
    ? 'pill'
    : (voiceSettings.subtitleStyle === 'cinema' ? 'cinema' : 'banner');
  const styleClass = `style-${effectiveStyle}`;

  const isLandscapeInVertical = aspectRatio === '9:16' && verticalStyle !== 'crop' && (!videoMeta?.ratio || videoMeta.ratio > 1.2);
  const aspectClass = isLandscapeInVertical
    ? 'aspect-9-16-letterbox'
    : (aspectRatio === '9:16'
      ? 'aspect-9-16-vertical'
      : (aspectRatio === '1:1' ? 'aspect-1-1' : 'aspect-16-9'));

  return (
    <div
      className={`live-subtitle-overlay ${styleClass} ${sizeClass} ${aspectClass}`}
      data-testid="live-subtitle-overlay"
      data-subtitle-style={effectiveStyle}
      data-subtitle-color={voiceSettings.subtitleColor === 'white' ? 'white' : 'yellow'}
      data-subtitle-size={voiceSettings.subtitleSize === 'large' ? 'large' : (voiceSettings.subtitleSize === 'small' ? 'small' : 'medium')}
      style={{
        color,
      }}
    >
      <span>{text}</span>
    </div>
  );
}

export default React.memo(LiveSubtitleOverlay);
