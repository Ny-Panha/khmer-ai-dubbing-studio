import { useEffect, useRef, useState, useCallback, useSyncExternalStore } from 'react';

/**
 * usePageVisibility
 * Returns true when the document is visible. Cheap external-store subscription
 * so every component reads the same boolean without extra listeners.
 */
function subscribeVisibility(callback) {
  document.addEventListener('visibilitychange', callback);
  return () => document.removeEventListener('visibilitychange', callback);
}

function getVisibilitySnapshot() {
  return document.visibilityState === 'visible';
}

export function usePageVisibility() {
  return useSyncExternalStore(subscribeVisibility, getVisibilitySnapshot, () => true);
}

/**
 * useInView
 * IntersectionObserver hook. Returns true when `ref.current` is at least
 * `threshold` visible inside `root` (or the viewport when root is null).
 * `margin` controls how far outside the viewport we pre-trigger (default 600px).
 */
export function useInView({ root = null, rootMargin = '600px 0px 600px 0px', threshold = 0 } = {}) {
  const ref = useRef(null);
  const [inView, setInView] = useState(false);

  const reset = useCallback(() => {
    setInView(false);
  }, []);

  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;

    const observer = new IntersectionObserver(
      ([entry]) => {
        setInView(entry.isIntersecting);
      },
      { root, rootMargin, threshold }
    );

    observer.observe(element);
    return () => observer.disconnect();
  }, [root, rootMargin, threshold]);

  return { ref, inView, reset };
}

/**
 * useElementSize
 * Lightweight ResizeObserver hook to know an element's width/height.
 */
export function useElementSize() {
  const ref = useRef(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;

    const update = () => {
      const rect = element.getBoundingClientRect();
      setSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return { ref, ...size };
}
