/** Customer Ops' existing layered mark, usable by both React and the social-image renderer. */
export function BrandMark({ size = 64 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect width="64" height="64" rx="16" fill="#153e39" />
      <g stroke="#c1e3a9" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
        <path d="m32 14 19 10-19 10-19-10 19-10Z" />
        <path d="m13 32 19 10 19-10M13 40l19 10 19-10" />
      </g>
    </svg>
  );
}
