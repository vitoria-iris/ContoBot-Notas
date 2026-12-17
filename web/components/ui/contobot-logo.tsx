interface LogoProps {
  size?: number;
  className?: string;
}

export function ContoBotLogo({ size = 24, className }: LogoProps) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- Local SVGs need no image optimization.
    <img
      src={size < 24 ? "/brand-contobot/favicon.svg" : "/brand-contobot/contobot.svg"}
      width={size}
      height={size < 24 ? size : Math.round(size * 0.84)}
      className={className}
      alt=""
    />
  );
}

export function ContoBotWordmark({ size = 16, className }: LogoProps) {
  return (
    <span className={`inline-flex items-center gap-2 font-cb-titulo font-bold tracking-tight ${className ?? ""}`} style={{ fontSize: size }}>
      <ContoBotLogo size={Math.max(24, Math.round(size * 1.5))} />
      ContoBot
    </span>
  );
}
