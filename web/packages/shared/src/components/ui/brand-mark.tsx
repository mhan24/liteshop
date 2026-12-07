/** 家族标志：与 LitePay 同构的圆角方块，用 currentColor 着色，右下角薄荷青点。 */
export function BrandMark({ className = "w-7 h-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 36 36" fill="none" className={className} aria-hidden="true">
      <rect width="36" height="36" rx="10" fill="currentColor" />
      <path fill="#ffffff" d="M10.5 10h3.3v12.2h6.4v3.3h-9.7V10Z" />
      <rect x="17.2" y="10" width="8.8" height="3.3" rx="1" fill="#ffffff" />
      <rect x="17.2" y="16.2" width="8.8" height="3.3" rx="1" fill="#ffffff" />
      <rect x="22.7" y="22.2" width="3.3" height="3.3" rx="1" fill="#00D4B6" />
    </svg>
  );
}
