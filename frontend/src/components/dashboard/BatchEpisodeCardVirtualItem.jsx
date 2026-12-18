import React from 'react';
import { useInView } from '../../hooks/usePerformanceVisibility';
import BatchEpisodeCard from './BatchEpisodeCard';

/**
 * BatchEpisodeCardVirtualItem
 *
 * Lightweight viewport virtualization wrapper for the episode queue grid.
 * Renders a compact placeholder until the card is (or is about to be) visible,
 * then mounts the real BatchEpisodeCard. Once mounted, the card stays in the
 * React tree so selection state and any in-flight progress UI are preserved.
 */
function BatchEpisodeCardVirtualItem(props) {
  const { ep, cardStageView, root = null } = props;
  const { ref, inView } = useInView({ root, rootMargin: '500px 0px 500px 0px' });
  const [wasVisible, setWasVisible] = React.useState(false);

  React.useEffect(() => {
    if (inView && !wasVisible) {
      setWasVisible(true);
    }
  }, [inView, wasVisible]);

  const shouldRender = wasVisible || inView;

  const placeholderHeight = cardStageView !== 'all' ? 120 : 220;

  return (
    <div
      ref={ref}
      data-testid={`ep-card-virtual-${ep.id}`}
      style={
        shouldRender
          ? { display: 'flex', flexDirection: 'column' }
          : {
              minHeight: placeholderHeight,
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-primary-panel)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: cardStageView !== 'all' ? '9px 10px' : '12px',
            }
      }
    >
      {shouldRender ? (
        <BatchEpisodeCard {...props} isVisible={inView || wasVisible} />
      ) : (
        <div
          style={{
            height: placeholderHeight,
            background: 'var(--bg-secondary-panel)',
            borderRadius: 'var(--radius-sm)',
          }}
        />
      )}
    </div>
  );
}

export default React.memo(BatchEpisodeCardVirtualItem);
