import type { NavIcon } from "@/lib/nav";

const PATHS: Record<NavIcon, string> = {
  cockpit: "M4 14a8 8 0 0 1 16 0M12 14l4-5M4 18h16",
  board: "M3 4h5v16H3zM10 4h5v10h-5zM17 4h4v13h-4z",
  queue: "M4 6h16M4 12h16M4 18h10",
  archive: "M3 4h18v4H3zM5 8v11h14V8M10 12h4",
  send: "M22 2 11 13M22 2l-7 20-4-9-9-4z",
  projects: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  plugins: "M9 2v4M15 2v4M6 6h12v5a6 6 0 0 1-12 0zM12 17v5",
  settings: "M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4",
};

/** Kleine Symbole (Inline-SVG, keine Bibliothek); nur Zierde, der Text steht daneben. */
export function NavIconSvg({ icon, className }: { icon: NavIcon; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" className={className}>
      <path d={PATHS[icon]} />
    </svg>
  );
}

/** Logo: ein Quadrat mit Q. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width={28} height={28} aria-hidden="true" focusable="false" className={className}>
      <rect width="24" height="24" rx="6" fill="#1D4ED8" />
      <circle cx="11.5" cy="11.5" r="5" fill="none" stroke="#fff" strokeWidth="2" />
      <path d="M14.5 14.5 18 18" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
