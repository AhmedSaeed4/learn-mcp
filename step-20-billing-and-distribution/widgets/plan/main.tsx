import { createRoot } from "react-dom/client";
import { useState } from "react";
import { useMcpWidget } from "../shared/useMcpWidget";
import "../shared/theme.css";
import "./plan.css";

type Usage = {
  company: string;
  targets: Record<string, { monthly: number; credits: number }>;
  plan: string;
  allowance: number;
  used: number;
  remaining: number;
  reserved: number;
  reset: string;
  advice: string;
  options: string[];
};
function Plan() {
  const {
    app,
    payload: p,
    callTool,
    setPayload,
    payloadError,
    connectionError,
    superseded,
  } = useMcpWidget<Usage>({ widgetId: "plan", appName: "Stockroom usage" });
  const [busy, setBusy] = useState(false),
    [note, setNote] = useState("");
  async function request(plan: string) {
    if (!["Free", "Pro", "Team"].includes(plan) || superseded) return;
    const message =
      plan === p?.plan
        ? "Request the current invoice for " + plan + "."
        : plan === "Free"
          ? "Request cancellation at renewal. Show the terms for my confirmation."
          : "Request a switch to " +
            plan +
            ". Show the cost and terms for my confirmation.";
    try {
      if (!app) {
        setNote("Ask in chat: " + message);
        return;
      }
      const result = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: message }],
      });
      setNote(
        result.isError
          ? "Ask in chat: " + message
          : "Review the request in chat. No payment happens here.",
      );
    } catch {
      setNote("Ask in chat: " + message);
    }
  }
  async function refresh() {
    setBusy(true);
    const result = await callTool<Usage>("get_my_plan", {});
    if (result.ok) {
      setPayload(result.data);
      setNote("Balance refreshed.");
    } else setNote(result.error);
    setBusy(false);
  }
  if (!p || !Array.isArray(p.options) || !Number.isFinite(p.allowance))
    return (
      <p role="status">
        {payloadError || connectionError || "Loading company usage..."}
      </p>
    );
  return (
    <main className="usage" aria-busy={busy}>
      <header>
        <strong>
          {p.company} / {p.plan}
        </strong>
        <button disabled={busy || superseded} onClick={refresh}>
          {busy ? "Refreshing..." : "Refresh"}
        </button>
      </header>
      <h1>
        {p.remaining.toLocaleString()} <small>credits left</small>
      </h1>
      <progress
        aria-label="Used and reserved credits"
        max={p.allowance}
        value={Math.min(p.allowance, p.used + p.reserved)}
      />
      <dl>
        {[
          ["Used", p.used],
          ["Reserved", p.reserved],
          ["Monthly", p.allowance],
        ].map(([k, n]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{n?.toLocaleString()}</dd>
          </div>
        ))}
      </dl>
      <p>
        Next reset or renewal check{" "}
        <time dateTime={p.reset}>{new Date(p.reset).toLocaleString()}</time>
      </p>
      <p>{p.advice}</p>
      <footer>
        {p.options.map((plan) => (
          <button
            key={plan}
            disabled={busy || superseded}
            onClick={() => request(plan)}
          >
            {plan === p.plan
              ? "Resolve payment"
              : plan === "Free"
                ? "Cancel at renewal"
                : "Switch to " + plan}
            {p.targets?.[plan] && (
              <span>
                {" "}
                · ${p.targets[plan]!.monthly}/month ·{" "}
                {p.targets[plan]!.credits.toLocaleString()} credits
              </span>
            )}
          </button>
        ))}
      </footer>
      <p role="status">{note}</p>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Plan />);
