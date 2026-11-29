export function BrandMark({ className = "size-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={className} fill="none">
      <path fill="currentColor" d="m9 3 19 4-2 7-18-4z" opacity=".55" />
      <path fill="currentColor" d="m5 8 22 3-1 7-22-3z" opacity=".8" />
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M2 14h26v5a3 3 0 0 0 0 6v4H2v-4a3 3 0 0 0 0-6zm17 3v2h1v-2zm0 4v2h1v-2zm0 4v2h1v-2z"
      />
    </svg>
  );
}
