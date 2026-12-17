import { ContoBotWordmark } from "@/components/ui/contobot-logo";
import type { Metadata } from "next";
import { pageMetadata, seoLocale } from "@/lib/seo";

const BRAND_COPY = {
  pt: {
    title: "Identidade visual",
    description: "Marca, cores e tipografia da ContoBot: veja as versões do símbolo e como usar a identidade visual em materiais e parcerias.",
  },
  en: {
    title: "Brand guidelines",
    description: "The ContoBot mark, colors and typography: see the versions of the symbol and how to use the brand in materials and partnerships.",
  },
} as const;

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  return pageMetadata({ locale, path: "/brand", ...BRAND_COPY[seoLocale(locale)] });
}


export default async function BrandPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const pt = locale === "pt";
  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-16">
      <h1 className="text-3xl font-bold">{BRAND_COPY[seoLocale(locale)].title}</h1>
      <div className="my-8 flex justify-center rounded-cb-g border bg-surface py-16">
        <ContoBotWordmark size={38} />
      </div>
      <p>{pt ? "Use o arco-íris ao lado do nome ContoBot. Abaixo de 24 px, use apenas o ícone." : "Place the rainbow beside the ContoBot name. Below 24 px, use the icon alone."}</p>
      <div className="my-6 flex gap-4">
        <a className="btn btn-primary" download href="/brand-contobot/contobot.svg">{pt ? "Baixar logo" : "Download logo"}</a>
        <a className="btn btn-secondary" download href="/brand-contobot/favicon.svg">{pt ? "Baixar ícone" : "Download icon"}</a>
      </div>
      <h2 className="mb-4 mt-10 text-xl font-bold">{pt ? "Cores e tipografia" : "Colors and typography"}</h2>
      <div className="grid grid-cols-3 gap-3 font-mono text-sm">
        {["#0E7C7B", "#0B3B3C", "#F6F7F8"].map(color => (
          <div key={color}><div className="mb-2 h-20 rounded-cb-m border" style={{ backgroundColor: color }} />{color}</div>
        ))}
      </div>
      <p className="mt-6 font-cb-titulo font-bold">Plus Jakarta Sans</p>
      <p>Inter</p>
      <p className="font-mono">JetBrains Mono</p>
    </main>
  );
}
