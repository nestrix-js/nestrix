/** The Nestrix mark, an "n" with a call nested in it (D-122): text colour, blue inside. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden className={className}>
      <path
        d="M5.5 28V15.5a10.5 10.5 0 0 1 21 0V28"
        fill="none"
        stroke="currentColor"
        strokeWidth="5"
      />
      <path
        d="M11.5 28V16a4.5 4.5 0 0 1 9 0v12z"
        className="fill-[#1d6fe0] dark:fill-[#5aa2ff]"
      />
    </svg>
  );
}
