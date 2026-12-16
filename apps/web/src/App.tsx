import { useEffect, useState } from "react";
import type { HealthCheck, Tab } from "@open-coach/shared";

const tabs: Tab[] = ["training", "diet", "health"];

export function App() {
  const [tab, setTab] = useState<Tab>("training");
  const [api, setApi] = useState<HealthCheck | null>(null);

  useEffect(() => {
    fetch("/api/health").then((r) => r.json()).then(setApi).catch(() => setApi(null));
  }, []);

  return (
    <main style={{ fontFamily: "system-ui", padding: 16 }}>
      <h1>open-coach</h1>
      <p>API: {api?.ok ? `up (v${api.version})` : "unreachable"}</p>
      <nav style={{ display: "flex", gap: 8 }}>
        {tabs.map((t) => (
          <button key={t} onClick={() => setTab(t)} aria-pressed={t === tab}>
            {t}
          </button>
        ))}
      </nav>
      <section>
        <p>{tab} tab (Phase 2)</p>
      </section>
    </main>
  );
}
