/** Five offset strata, like the README banner: groundwork's modules layered on Postgres. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
      <rect x="6" y="2" width="16" height="3.2" rx="1" fill="#a5b4fc" />
      <rect x="3" y="6.2" width="19" height="3.2" rx="1" fill="#818cf8" />
      <rect x="7" y="10.4" width="15" height="3.2" rx="1" fill="#6366f1" />
      <rect x="2" y="14.6" width="20" height="3.2" rx="1" fill="#4f46e5" />
      <rect x="5" y="18.8" width="17" height="3.2" rx="1" fill="#4338ca" />
    </svg>
  );
}
