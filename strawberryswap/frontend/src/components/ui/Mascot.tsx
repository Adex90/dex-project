/**
 * "Berri", the Cyber-Strawberry: an original mascot drawn as inline SVG (no image request, so it ships inside the
 * static export). A flat strawberry with a dark visor, mint "happy" eyes, circuit-trace seeds and an antenna. Solid
 * fills only, like the rest of the interface.
 */
export function Mascot({ className = "h-10 w-10", title, float = false }: { className?: string; title?: string; float?: boolean }) {
  // `float`: a slow 6px drift up and down (3.2 s, ease-in-out), for the landing hero; still under reduced motion.
  const motion = float ? " animate-float motion-reduce:animate-none" : "";
  return (
    <svg
      viewBox="0 0 120 124"
      className={`${className}${motion}`}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable={false}
    >
      {/* antenna */}
      <path d="M60 22 V11" stroke="#00c46a" strokeWidth="2.6" strokeLinecap="round" />
      <circle cx="60" cy="8" r="3.8" fill="#ff2e63" />

      {/* body */}
      <path d="M60 34C79 29 101 37 101 59C101 82 81 106 60 114C39 106 19 82 19 59C19 37 41 29 60 34Z" fill="#ff2e63" />

      {/* calyx */}
      <g fill="#00c46a">
        <path d="M60 38C50 26 36 25 28 33C39 37 49 40 60 41Z" />
        <path d="M60 38C70 26 84 25 92 33C81 37 71 40 60 41Z" />
        <path d="M60 39C47 33 41 39 39 45C47 43 53 42 60 40Z" />
        <path d="M60 39C73 33 79 39 81 45C73 43 67 42 60 40Z" />
        <path d="M60 40C53 30 53 22 60 16C67 22 67 30 60 40Z" />
      </g>

      {/* visor + eyes */}
      <rect x="32" y="54" width="56" height="21" rx="10.5" fill="#14072a" />
      <g stroke="#00ff88" strokeWidth="3" strokeLinecap="round" fill="none">
        <path d="M42.5 68Q47.5 61.5 52.5 68" />
        <path d="M67.5 68Q72.5 61.5 77.5 68" />
      </g>

      {/* cheeks + smile */}
      <ellipse cx="37" cy="82" rx="5.5" ry="3.2" fill="#ff8fb0" />
      <ellipse cx="83" cy="82" rx="5.5" ry="3.2" fill="#ff8fb0" />
      <path d="M54 84Q60 90 66 84" stroke="#5a0420" strokeWidth="2.6" strokeLinecap="round" fill="none" />

      {/* circuit-trace seeds */}
      <g stroke="#ffd6e1" strokeWidth="1" fill="none">
        <path d="M40 95L46 99L52 103" />
        <path d="M80 95L74 99L68 103" />
      </g>
      <g fill="#ffd6e1">
        <circle cx="40" cy="95" r="1.9" />
        <circle cx="52" cy="103" r="1.9" />
        <circle cx="68" cy="103" r="1.9" />
        <circle cx="80" cy="95" r="1.9" />
        <circle cx="60" cy="99" r="1.6" />
        <circle cx="79" cy="46.5" r="1.5" />
        <circle cx="88" cy="54" r="1.5" />
      </g>
    </svg>
  );
}

/** Wordmark + mascot, the header's brand slot. */
export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <Mascot className="h-9 w-9 shrink-0" />
      <span className={`text-lg font-semibold tracking-tight ${compact ? "hidden sm:inline" : ""}`}>
        <span className="text-strawberry">Strawberry</span>
        <span className="text-ink">Swap</span>
      </span>
    </span>
  );
}
