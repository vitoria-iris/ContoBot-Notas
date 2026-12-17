export function Facet({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={`inline-block h-[9px] w-[13px] shrink-0 bg-accent rounded-full ${className}`}
    />
  );
}
