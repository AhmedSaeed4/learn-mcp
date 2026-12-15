import type { ReactNode } from "react";

export function formatPkr(amount: number | null | undefined, restrictedLabel = "Restricted (staff)"): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return restrictedLabel;
  }
  return `PKR ${amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function KpiCard({
  label,
  value,
  detail,
  tone = "neutral",
}: {
  label: string;
  value: string;
  detail?: ReactNode;
  tone?: "neutral" | "danger" | "warning" | "success" | "info";
}) {
  const toneClass = tone === "neutral" ? "" : ` kpi-card-${tone}`;
  return (
    <div className={`kpi-card${toneClass}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {detail && <div className="widget-subtitle">{detail}</div>}
    </div>
  );
}

export function displayDate(value: string, timeZone = "Asia/Karachi") {
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return value;
  return date.toLocaleString("en-GB", {
    timeZone: dayOnly ? "UTC" : timeZone, day: "numeric", month: "short", year: "numeric",
    ...(!dayOnly && { hour: "2-digit", minute: "2-digit" }),
  });
}
