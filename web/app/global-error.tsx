"use client";

import { useEffect } from "react";
import { posthogConfigured, withPostHog } from "@/lib/posthog";

export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
}) {
  useEffect(() => {
    // posthog-js is loaded on demand: this file is part of every page's first load.
    if (posthogConfigured) withPostHog((posthog) => posthog.captureException(error));
  }, [error]);

  return (
    <html lang="pt-BR">
      <body>
        <main>
          <h1>Não foi possível carregar a página</h1>
          <button onClick={() => window.location.reload()}>Tentar novamente</button>
        </main>
      </body>
    </html>
  );
}
