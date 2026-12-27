import Link from "next/link";
import { ContoBotLogo, ContoBotWordmark } from "@/components/ui/contobot-logo";
import { rootMetadata } from "@/lib/root-metadata";
import "./globals.css";

// The app has two root layouts ([locale] and (dashboard)), so unmatched URLs use this page.
export const metadata = {
  ...rootMetadata,
  title: "Página não encontrada",
  robots: { index: false, follow: true },
};

export default function NotFound() {
  return (
    <html data-theme="light" lang="pt-BR" className="h-full antialiased">
      <body className="min-h-full flex flex-col">
    <div className="min-h-screen bg-bg text-text font-sans flex flex-col">
      {/* Nav */}
      <nav className="border-b border-border-soft px-6 sm:px-10 py-4 flex items-center justify-between">
        <Link href="/pt">
          <ContoBotWordmark size={16} />
        </Link>
        <Link
          href="/pt"
          className="text-sm text-text-3 hover:text-text transition-colors"
        >
          Voltar ao início
        </Link>
      </nav>

      {/* Content */}
      <main className="flex-1 flex flex-col items-center justify-center px-6">
        <div className="flex flex-col items-center text-center max-w-[480px]">
          {/* Large 404 */}
          <div className="relative mb-8">
            <span
              className="text-[120px] sm:text-[160px] font-semibold tracking-[-0.05em] leading-none text-transparent"
              style={{
                WebkitTextStroke: "1px var(--border-strong)",
              }}
            >
              404
            </span>
            <div className="absolute inset-0 flex items-center justify-center">
              <ContoBotLogo size={76} />
            </div>
          </div>

          {/* Message */}
          <h1 className="text-[22px] font-semibold tracking-tight mb-3">
            Página não encontrada
          </h1>
          <p className="text-[15px] text-text-3 leading-relaxed mb-8">
            A página que você procura não existe ou mudou de endereço.
          </p>

          {/* Actions */}
          <div className="flex items-center gap-3">
            <Link
              href="/pt"
              className="inline-flex items-center justify-center bg-accent text-cb-primaria-tinta px-5 py-2.5 rounded-[8px] text-[14px] font-medium transition-[color,background-color,border-color,opacity,transform,box-shadow] hover:opacity-90 hover:scale-[1.02] active:scale-[0.98]"
            >
              Ir para o início
            </Link>
            <Link
              href="/app"
              className="inline-flex items-center justify-center border border-border-strong px-5 py-2.5 rounded-[8px] text-[14px] text-text transition-[color,background-color,border-color,opacity,transform,box-shadow] hover:bg-text/[0.04] hover:scale-[1.02] active:scale-[0.98]"
            >
              Abrir painel
            </Link>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="border-t border-border-soft px-6 sm:px-10 py-5">
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
          <span className="font-mono text-xs text-text-4">
            notas.contobot.com.br
          </span>
          <div className="flex items-center gap-1 font-mono text-xs text-text-4">
            <Link href="/pt/status" className="hover:text-text-2 transition-colors">Status</Link>
            <span>·</span>
            <Link href="/pt/docs" className="hover:text-text-2 transition-colors">API</Link>
            <span>·</span>
            <Link href="/pt/security" className="hover:text-text-2 transition-colors">Segurança</Link>
            <span>·</span>
            <Link href="/pt/terms" className="hover:text-text-2 transition-colors">Termos</Link>
          </div>
        </div>
      </footer>
    </div>
      </body>
    </html>
  );
}
