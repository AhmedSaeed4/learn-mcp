import type { ReactNode } from "react";

export function money(amount: number, currency = "USD") {
  return new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" }).format(amount);
}

export function KpiCard({ label, value, detail }: { label: string; value: string; detail?: ReactNode }) {
  return (
    <div className="kpi-card">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {detail && <div className="widget-subtitle">{detail}</div>}
    </div>
  );
}
