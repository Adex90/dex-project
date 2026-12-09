import type { Config } from "tailwindcss";

// Solid and flat, in the manner of a professional trading venue: a midnight-plum page, deep-purple cards, and no
// gradients or ambient glows anywhere. Every surface is one solid colour edged by a 1px white hairline (`line`, 8 %;
// `line-strong`, 14 % on hover and focus). Colour is spent on intent only:
// * strawberry #FF2E63: the primary action and the active tab, solid, with an outer glow (the only glows in the app);
// * deep purple (plum-500): accented secondary controls (flip, MAX, refresh, an open toggle), solid, with a purple glow;
// * mint and berry: gains and losses; blush: cautions.
// Labels on strawberry are plum-950 (5.7:1; white would be 3.6:1, below WCAG AA). Contrast on a plum-850 card: ink 17.0,
// lavender 8.5, haze 5.0, mint 14.3, berry-soft 6.5, blush 9.2, strawberry 5.3; ink on plum-500 10.4.
const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        plum: {
          950: "#080214", // page
          900: "#0f0520", // inset wells, menus
          850: "#14072a", // card
          800: "#1b0a36", // raised controls
          700: "#26104a", // hover
          600: "#35165f",
          500: "#4a1f80", // accent control fill
          400: "#6b33ad", // accent control hover, accent glow
        },
        strawberry: { DEFAULT: "#ff2e63", hover: "#ff4877", soft: "#ff6b8f" },
        line: { DEFAULT: "rgba(255, 255, 255, 0.08)", strong: "rgba(255, 255, 255, 0.14)" },
        berry: { DEFAULT: "#ff1a53", deep: "#e0003d", soft: "#ff5c85" },
        fuchsia: { DEFAULT: "#ff2a85", deep: "#c8006a", soft: "#ff6fae" },
        mint: { DEFAULT: "#00ff88", deep: "#00c46a" },
        blush: "#ff8fc8", // warning pink (slippage, cautions)
        ink: "#f7eefe", // primary text
        lavender: "#b9a3d9", // secondary text
        haze: "#8f78b3", // tertiary text, placeholders
      },
      fontFamily: {
        // Inter with its tabular figures as the default digits (scripts/build-tabular-font.py), self-hosted: every figure
        // lines up, the canvas chart included, and the export never reaches a font CDN (scripts/verify-static.mjs).
        sans: ['"Inter Tabular"', "Inter", "system-ui", "-apple-system", "Segoe UI", "Roboto", "sans-serif"],
        // No monospace face: addresses and hashes are Inter too (tabular digits, plain zero). `mono` points at the same
        // stack so that `font-mono` or a <code> element can never bring back a slashed or dotted zero.
        mono: ['"Inter Tabular"', "Inter", "system-ui", "-apple-system", "Segoe UI", "Roboto", "sans-serif"],
      },
      boxShadow: {
        // The outer glow of solid actions, at rest and on hover. Nothing else in the app casts a shadow.
        cta: "0 0 0 1px rgba(255, 46, 99, 0.4), 0 6px 20px -6px rgba(255, 46, 99, 0.65)",
        "cta-hover": "0 0 0 1px rgba(255, 72, 119, 0.55), 0 8px 28px -6px rgba(255, 72, 119, 0.85)",
        accent: "0 0 0 1px rgba(107, 51, 173, 0.5), 0 6px 18px -6px rgba(107, 51, 173, 0.75)",
        "accent-hover": "0 0 0 1px rgba(139, 77, 212, 0.6), 0 8px 24px -6px rgba(139, 77, 212, 0.85)",
      },
      keyframes: {
        "sheet-up": { from: { transform: "translateY(16px)", opacity: "0" }, to: { transform: "translateY(0)", opacity: "1" } },
        "fade-in": { from: { opacity: "0" }, to: { opacity: "1" } },
        indeterminate: { from: { transform: "translateX(-100%)" }, to: { transform: "translateX(250%)" } },
        // The hero mascot drifts 6px either side of its place.
        float: { "0%, 100%": { transform: "translateY(-6px)" }, "50%": { transform: "translateY(6px)" } },
        // Skeletons: a flat fill that breathes between two plum surfaces (no gradient sweep).
        breathe: { "0%, 100%": { backgroundColor: "#1b0a36" }, "50%": { backgroundColor: "#26104a" } },
      },
      animation: {
        "fade-in": "fade-in 200ms ease-out both",
        "sheet-up": "sheet-up 220ms cubic-bezier(0.2, 0.8, 0.2, 1) both",
        indeterminate: "indeterminate 1.4s ease-in-out infinite",
        float: "float 3.2s ease-in-out infinite",
        breathe: "breathe 1.6s ease-in-out infinite",
      },
    },
  },
  plugins: [],
};
export default config;
