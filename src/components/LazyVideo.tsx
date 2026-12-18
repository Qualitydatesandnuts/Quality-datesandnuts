import { useEffect, useRef, useState } from 'react';

// Autoplaying background video that only starts downloading when it is about
// to scroll into view (big videos otherwise slow down the first page load).
export default function LazyVideo({ src, poster, className, label }: { src: string; poster?: string; className?: string; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!('IntersectionObserver' in window)) { setNear(true); return; }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setNear(true); io.disconnect(); }
    }, { rootMargin: '300px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <video
      ref={ref}
      src={near ? src : undefined}
      poster={poster}
      preload={near ? 'auto' : 'none'}
      autoPlay
      muted
      loop
      playsInline
      className={className}
      aria-label={label}
    />
  );
}
