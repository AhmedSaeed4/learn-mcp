import type {
  CompanyInvitationRecord,
  UserCompanySummary,
} from "./better-auth";

export interface LoginPageInput {
  errorMessage?: string | null;
  mode?: "login" | "signup";
}

export interface ConsentPageInput {
  userName: string;
  userEmail: string;
  clientId: string;
  clientName: string;
  clientUri: string | null;
  verifiedClientDomain: string | null;
  scopes: string[];
  companies: UserCompanySummary[];
  activeOrganizationId: string | null;
  errorMessage?: string | null;
}

const SCOPE_LABELS = new Map<string, string>([
  ["openid", "Verify your Stockroom identity (OpenID)"],
  ["profile", "Read your display name and profile"],
  ["email", "Read your email address"],
  ["offline_access", "Keep your connector signed in with refresh tokens"],
  ["stockroom:read", "Read your company's Stockroom data (orders, reports, settings)"],
  [
    "stockroom:write",
    "Create and submit Stockroom orders and start sales reports in chats and forms you approve",
  ],
  [
    "stockroom:admin",
    "Administer your company (members, settings, playbook, bulk imports, report approvals)",
  ],
]);

/** Escapes dynamic text before inserting into HTML content or attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeDisplayHttpUrl(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function pageSecurityHeaders(): Headers {
  return new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
}

const SHARED_STYLES = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0f172a;
    color: #e2e8f0;
  }
  @media (prefers-color-scheme: light) {
    body { background: #f8fafc; color: #0f172a; }
    .card { background: #ffffff !important; border-color: #cbd5e1 !important; }
    input, select { background: #ffffff !important; color: #0f172a !important; border-color: #cbd5e1 !important; }
    .muted { color: #475569 !important; }
    .tab { color: #475569 !important; }
    .tab.active { color: #0f172a !important; border-color: #2563eb !important; }
    .box { background: #f1f5f9 !important; border-color: #cbd5e1 !important; }
  }
  .card {
    width: 100%;
    max-width: 440px;
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 12px;
    padding: 28px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.25);
  }
  .brand { font-size: 13px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: #38bdf8; margin-bottom: 6px; }
  h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.25; }
  .muted { color: #94a3b8; font-size: 14px; line-height: 1.45; margin: 0 0 20px; }
  .tabs { display: flex; gap: 16px; border-bottom: 1px solid #334155; margin-bottom: 20px; }
  .tab {
    background: none; border: none; border-bottom: 2px solid transparent;
    padding: 8px 2px 10px; font-size: 14px; font-weight: 600; cursor: pointer; color: #94a3b8;
  }
  .tab.active { color: #f8fafc; border-color: #38bdf8; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  input, select {
    width: 100%; padding: 10px 12px; border-radius: 8px;
    border: 1px solid #475569; background: #0f172a; color: #f8fafc;
    font-size: 14px; margin-bottom: 14px;
  }
  .hint { font-size: 12px; color: #94a3b8; margin: -8px 0 14px; }
  .actions { display: flex; gap: 10px; margin-top: 8px; }
  button.primary {
    width: 100%; padding: 11px 16px; border: none; border-radius: 8px;
    background: #2563eb; color: #ffffff; font-size: 14px; font-weight: 600; cursor: pointer;
  }
  button.primary:disabled { opacity: 0.6; cursor: wait; }
  button.secondary {
    width: 100%; padding: 11px 16px; border: 1px solid #475569; border-radius: 8px;
    background: transparent; color: inherit; font-size: 14px; font-weight: 600; cursor: pointer;
  }
  .alert {
    padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 16px;
    background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.45); color: #fecaca;
  }
  .success {
    padding: 12px; border-radius: 8px; font-size: 14px; margin-top: 12px;
    background: rgba(34, 197, 94, 0.14); border: 1px solid rgba(34, 197, 94, 0.45);
  }
  .box {
    background: #0f172a; border: 1px solid #334155; border-radius: 8px;
    padding: 12px 14px; margin-bottom: 16px; font-size: 13px;
  }
  ul { margin: 8px 0 0; padding-left: 18px; }
  li { margin: 4px 0; }
  .hidden { display: none; }
`;

const OAUTH_QUERY_SCRIPT = `
  function buildSignedOAuthQuery(search) {
    var params = new URLSearchParams(search);
    if (!params.has("sig")) return undefined;
    var paramNames = params.getAll("ba_param");
    if (!paramNames.length) return undefined;
    var allowed = new Set(paramNames);
    var out = new URLSearchParams();
    params.forEach(function (value, key) {
      if (key === "sig" || key === "ba_param" || allowed.has(key)) {
        out.append(key, value);
      }
    });
    var result = out.toString();
    return result || undefined;
  }
`;

/** Renders the built-in Email + Password sign-in / sign-up page (no third-party social buttons). */
export function renderLoginPage(input: LoginPageInput = {}): Response {
  const initialMode = input.mode === "signup" ? "signup" : "login";
  const initialError = input.errorMessage
    ? `<div id="error-box" class="alert" role="alert">${escapeHtml(input.errorMessage)}</div>`
    : `<div id="error-box" class="alert hidden" role="alert"></div>`;
  const reconnectHint =
    input.errorMessage && /invalid_signature|expired/i.test(input.errorMessage)
      ? `<p class="hint" id="reconnect-hint" style="margin-top:0;margin-bottom:16px">Your authorization link expired or could not be verified. Close this tab and reconnect from Claude, ChatGPT, or MCP Inspector.</p>`
      : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="card">
    <div class="brand">Stockroom Sales MCP</div>
    <h1>Sign in to your account</h1>
    <p class="muted">Use your email and password to access your company's Stockroom sales insights.</p>
    ${initialError}
    ${reconnectHint}
    <div id="success-box" class="success hidden"></div>

    <div class="tabs" role="tablist">
      <button type="button" id="tab-login" class="tab ${initialMode === "login" ? "active" : ""}">Sign In</button>
      <button type="button" id="tab-signup" class="tab ${initialMode === "signup" ? "active" : ""}">Create Account</button>
    </div>

    <form id="login-form" class="${initialMode === "login" ? "" : "hidden"}">
      <label for="login-email">Email</label>
      <input id="login-email" name="email" type="email" autocomplete="email" required />

      <label for="login-password">Password</label>
      <input id="login-password" name="password" type="password" autocomplete="current-password" required />

      <button type="submit" class="primary" id="login-submit">Sign In</button>
    </form>

    <form id="signup-form" class="${initialMode === "signup" ? "" : "hidden"}">
      <label for="signup-name">Full Name</label>
      <input id="signup-name" name="name" type="text" autocomplete="name" maxlength="80" required />

      <label for="signup-email">Email</label>
      <input id="signup-email" name="email" type="email" autocomplete="email" required />

      <label for="signup-password">Password</label>
      <input id="signup-password" name="password" type="password" autocomplete="new-password" minlength="8" required />

      <label for="signup-company">Company Name (optional)</label>
      <input id="signup-company" name="companyName" type="text" maxlength="80" placeholder="e.g. Karachi Foods" />
      <p class="hint">Optional. Leave blank to auto-create a personal company.</p>

      <button type="submit" class="primary" id="signup-submit">Create Account</button>
    </form>
  </main>

  <script>
    ${OAUTH_QUERY_SCRIPT}
    var tabLogin = document.getElementById("tab-login");
    var tabSignup = document.getElementById("tab-signup");
    var loginForm = document.getElementById("login-form");
    var signupForm = document.getElementById("signup-form");
    var errorBox = document.getElementById("error-box");
    var successBox = document.getElementById("success-box");

    function showError(msg) {
      if (!errorBox) return;
      errorBox.textContent = msg;
      errorBox.classList.remove("hidden");
    }

    function clearError() {
      if (!errorBox) return;
      errorBox.textContent = "";
      errorBox.classList.add("hidden");
    }

    function setMode(mode) {
      clearError();
      var isLogin = mode === "login";
      tabLogin.classList.toggle("active", isLogin);
      tabSignup.classList.toggle("active", !isLogin);
      loginForm.classList.toggle("hidden", !isLogin);
      signupForm.classList.toggle("hidden", isLogin);
    }

    tabLogin.addEventListener("click", function () { setMode("login"); });
    tabSignup.addEventListener("click", function () { setMode("signup"); });

    async function submitAuth(endpoint, payload, button) {
      clearError();
      button.disabled = true;
      var oauthQuery = buildSignedOAuthQuery(window.location.search);
      if (oauthQuery) {
        payload.oauth_query = oauthQuery;
      }

      try {
        var res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(payload)
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok) {
          showError(data.message || data.error_description || "Authentication failed. Please verify your details.");
          button.disabled = false;
          return;
        }
        if (data && typeof data.url === "string" && data.url && !/^(javascript|data|vbscript):/i.test(data.url.trim())) {
          window.location.assign(data.url);
          return;
        }
        var nextParams = new URLSearchParams(window.location.search);
        var nextRedirect = nextParams.get("redirect");
        if (nextRedirect) {
          try {
            var nextUrl = new URL(nextRedirect, window.location.origin);
            if (nextUrl.origin === window.location.origin) {
              window.location.assign(nextUrl.pathname + nextUrl.search + nextUrl.hash);
              return;
            }
          } catch (_e) {}
        }
        successBox.textContent = "Signed in. You can now connect this server in Claude or ChatGPT.";
        successBox.classList.remove("hidden");
        button.disabled = false;
      } catch (_err) {
        showError("Network error while signing in. Please try again.");
        button.disabled = false;
      }
    }

    loginForm.addEventListener("submit", function (e) {
      e.preventDefault();
      submitAuth("/api/auth/sign-in/email", {
        email: document.getElementById("login-email").value.trim(),
        password: document.getElementById("login-password").value
      }, document.getElementById("login-submit"));
    });

    signupForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var companyRaw = document.getElementById("signup-company").value.trim();
      var payload = {
        name: document.getElementById("signup-name").value.trim(),
        email: document.getElementById("signup-email").value.trim(),
        password: document.getElementById("signup-password").value
      };
      if (companyRaw) {
        payload.companyName = companyRaw;
      }
      submitAuth("/api/auth/sign-up/email", payload, document.getElementById("signup-submit"));
    });
  </script>
</body>
</html>`;

  return new Response(html, { status: 200, headers: pageSecurityHeaders() });
}

/** Renders a safe 400 error page when `/consent` receives missing, expired, or tampered OAuth query params. */
export function renderAuthErrorPage(
  title: string,
  message: string,
  status = 400,
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="card">
    <div class="brand">Stockroom Sales MCP</div>
    <h1>${escapeHtml(title)}</h1>
    <div class="alert" role="alert">${escapeHtml(message)}</div>
    <p class="muted" style="margin-bottom:0">Close this tab and restart the connection from Claude, ChatGPT, or MCP Inspector.</p>
  </main>
</body>
</html>`;

  return new Response(html, { status, headers: pageSecurityHeaders() });
}

/** Renders the OAuth 2.1 consent page with company context and strict HTML escaping. */
export function renderConsentPage(input: ConsentPageInput): Response {
  const safeClientName = escapeHtml(input.clientName);
  const safeClientId = escapeHtml(input.clientId);
  const safeUserName = escapeHtml(input.userName);
  const safeUserEmail = escapeHtml(input.userEmail);
  const safeClientUri = safeDisplayHttpUrl(input.clientUri);

  const scopesHtml =
    input.scopes.length > 0
      ? input.scopes
          .map((scope) => {
            const label = SCOPE_LABELS.get(scope) ?? scope;
            return `<li>${escapeHtml(label)}</li>`;
          })
          .join("")
      : "<li>Access your company's Stockroom sales analytics via MCP</li>";

  const activeCompany =
    input.companies.find((c) => c.id === input.activeOrganizationId) ??
    input.companies[0] ??
    null;

  const companySectionHtml =
    input.companies.length > 1
      ? `<label for="company-select">Company workspace</label>
         <select id="company-select">
           ${input.companies
             .map((company) => {
               const selected =
                 activeCompany && company.id === activeCompany.id
                   ? "selected"
                   : "";
               return `<option value="${escapeHtml(company.id)}" ${selected}>${escapeHtml(company.name)} (${escapeHtml(company.role)}, ${escapeHtml(company.tier)})</option>`;
             })
             .join("")}
         </select>`
      : activeCompany
        ? `<div class="box"><strong>Company:</strong> ${escapeHtml(activeCompany.name)} (${escapeHtml(activeCompany.role)}, ${escapeHtml(activeCompany.tier)})</div>`
        : `<div class="box"><strong>Company:</strong> Personal Workspace</div>`;

  const verifiedDomainLine = input.verifiedClientDomain
    ? `<div class="hint" style="margin-top:4px;margin-bottom:0">Verified client domain: ${escapeHtml(input.verifiedClientDomain)}</div>`
    : "";

  const clientUriLine = safeClientUri
    ? `<div class="hint" style="margin-top:4px;margin-bottom:0">Reported app website (not verified): ${escapeHtml(safeClientUri)}</div>`
    : "";

  const errorBanner = input.errorMessage
    ? `<div id="error-box" class="alert" role="alert">${escapeHtml(input.errorMessage)}</div>`
    : `<div id="error-box" class="alert hidden" role="alert"></div>`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Access — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="card">
    <div class="brand">Stockroom Sales MCP</div>
    <h1>Authorize ${safeClientName}</h1>
    <p class="muted">Signed in as <strong>${safeUserName}</strong> (${safeUserEmail}).</p>
    ${errorBanner}

    <div class="box">
      <div><strong>Client:</strong> ${safeClientName}</div>
      <div class="hint" style="margin-top:4px;margin-bottom:0">ID: ${safeClientId}</div>
      ${verifiedDomainLine}
      ${clientUriLine}
    </div>

    ${companySectionHtml}

    <div class="box">
      <strong>Requested permissions:</strong>
      <ul>${scopesHtml}</ul>
    </div>

    <div class="actions">
      <button type="button" id="deny-btn" class="secondary">Deny</button>
      <button type="button" id="allow-btn" class="primary">Allow</button>
    </div>
  </main>

  <script>
    ${OAUTH_QUERY_SCRIPT}
    var allowBtn = document.getElementById("allow-btn");
    var denyBtn = document.getElementById("deny-btn");
    var companySelect = document.getElementById("company-select");
    var errorBox = document.getElementById("error-box");
    var initialActiveOrg = ${JSON.stringify(input.activeOrganizationId ?? null).replace(/</g, "\\u003c")};
    var defaultTargetOrg = ${JSON.stringify(activeCompany?.id ?? null).replace(/</g, "\\u003c")};

    function showError(msg) {
      if (!errorBox) return;
      errorBox.textContent = msg;
      errorBox.classList.remove("hidden");
    }

    async function handleDecision(accept) {
      allowBtn.disabled = true;
      denyBtn.disabled = true;
      if (errorBox) errorBox.classList.add("hidden");

      try {
        var targetOrgId = companySelect && companySelect.value ? companySelect.value : defaultTargetOrg;
        if (accept && targetOrgId && targetOrgId !== initialActiveOrg) {
          var switchRes = await fetch("/api/auth/organization/set-active", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({ organizationId: targetOrgId })
          });
          if (!switchRes.ok) {
            showError("Could not switch active company before authorizing.");
            allowBtn.disabled = false;
            denyBtn.disabled = false;
            return;
          }
        }

        var payload = { accept: accept };
        var oauthQuery = buildSignedOAuthQuery(window.location.search);
        if (oauthQuery) {
          payload.oauth_query = oauthQuery;
        }

        var res = await fetch("/api/auth/oauth2/consent", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(payload)
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok) {
          showError(data.error_description || data.message || "Could not process authorization consent.");
          allowBtn.disabled = false;
          denyBtn.disabled = false;
          return;
        }
        if (data && typeof data.url === "string" && data.url && !/^(javascript|data|vbscript):/i.test(data.url.trim())) {
          window.location.assign(data.url);
          return;
        }
        showError("Authorization completed without a redirect URL.");
      } catch (_err) {
        showError("Network error while submitting consent. Please try again.");
        allowBtn.disabled = false;
        denyBtn.disabled = false;
      }
    }

    allowBtn.addEventListener("click", function () { handleDecision(true); });
    denyBtn.addEventListener("click", function () { handleDecision(false); });
  </script>
</body>
</html>`;

  return new Response(html, { status: 200, headers: pageSecurityHeaders() });
}

export interface InvitationsPageInput {
  userName: string;
  userEmail: string;
  emailVerified: boolean;
  invitations: CompanyInvitationRecord[];
  requestedInvitation?: CompanyInvitationRecord | null;
  requestedInvitationId?: string | null;
  errorMessage?: string | null;
  successMessage?: string | null;
}

/**
 * Renders the signed-in invitation acceptance page.
 * Sends no email; enforces `emailVerified === true` and matching email before accepting.
 */
export function renderInvitationAcceptPage(
  input: InvitationsPageInput,
  status = 200,
): Response {
  if (!input.emailVerified) {
    return new Response(`<!doctype html><title>Verify email</title><p>Verify your email before viewing invitations.</p>
      <form method="post" action="/api/auth/send-verification-email">
      <input type="hidden" name="email" value="${escapeHtml(input.userEmail)}">
      <input type="hidden" name="callbackURL" value="/invitations">
      <p>Use the link sent to your signed-in address within 15 minutes. To resend, return here after five minutes. Review the company before accepting.</p>
      <button>Send verification link</button></form>`,{status:403,headers:{"Content-Type":"text/html","Cache-Control":"no-store"}});
  }
  const safeName = escapeHtml(input.userName);
  const safeEmail = escapeHtml(input.userEmail);

  const verificationWarning = !input.emailVerified
    ? `<div class="alert" role="alert">Your email address (<strong>${safeEmail}</strong>) is not verified yet. Only accounts with a verified email may accept company invitations.</div>`
    : "";

  const errorBanner = input.errorMessage
    ? `<div class="alert" role="alert">${escapeHtml(input.errorMessage)}</div>`
    : "";

  const successBanner = input.successMessage
    ? `<div class="success" role="status">${escapeHtml(input.successMessage)}</div>`
    : "";

  const cards: string[] = [];
  if (input.requestedInvitation) {
    const inv = input.requestedInvitation;
    const emailMatches =
      inv.email.trim().toLowerCase() === input.userEmail.trim().toLowerCase();
    const isPending = inv.status === "pending";
    const isUnexpired = Date.parse(inv.expiresAt) > Date.now();
    const canAccept =
      input.emailVerified && emailMatches && isPending && isUnexpired;

    cards.push(`<div class="box">
      <div><strong>Company:</strong> ${escapeHtml(inv.organizationName)}</div>
      <div class="hint" style="margin-top:4px;margin-bottom:6px">Invited email: ${escapeHtml(inv.email)} · Role: ${escapeHtml(inv.role)} · Status: ${escapeHtml(inv.status)}</div>
      ${
        !emailMatches
          ? `<div class="alert" style="margin-bottom:0">This invitation belongs to a different email address than your signed-in account (${safeEmail}).</div>`
          : !isPending
            ? `<div class="alert" style="margin-bottom:0">This invitation is already ${escapeHtml(inv.status)}.</div>`
            : !isUnexpired
              ? `<div class="alert" style="margin-bottom:0">This invitation has expired.</div>`
              : canAccept
                ? `<form method="POST" action="/invitations/accept" style="margin-top:8px">
                     <input type="hidden" name="invitationId" value="${escapeHtml(inv.id)}" />
                     <button type="submit" class="primary">Accept Invitation</button>
                   </form>`
                : ""
      }
    </div>`);
  } else if (input.requestedInvitationId) {
    cards.push(
      `<div class="alert" role="alert">Invitation "${escapeHtml(input.requestedInvitationId)}" was not found.</div>`,
    );
  } else if (input.invitations.length === 0) {
    cards.push(
      `<div class="box">No pending company invitations were found for <strong>${safeEmail}</strong>.</div>`,
    );
  } else {
    for (const inv of input.invitations) {
      cards.push(`<div class="box">
        <div><strong>Company:</strong> ${escapeHtml(inv.organizationName)}</div>
        <div class="hint" style="margin-top:4px;margin-bottom:6px">Role: ${escapeHtml(inv.role)} · Expires: ${escapeHtml(inv.expiresAt)}</div>
        ${
          input.emailVerified
            ? `<form method="POST" action="/invitations/accept" style="margin-top:8px">
                 <input type="hidden" name="invitationId" value="${escapeHtml(inv.id)}" />
                 <button type="submit" class="primary">Accept Invitation</button>
               </form>`
            : ""
        }
      </div>`);
    }
  }

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Company Invitations — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="card">
    <div class="brand">Stockroom Sales MCP</div>
    <h1>Company Invitations</h1>
    <p class="muted">Signed in as <strong>${safeName}</strong> (${safeEmail}).</p>
    ${verificationWarning}
    ${errorBanner}
    ${successBanner}
    ${cards.join("\n")}
    <p class="hint" style="margin-top:12px;margin-bottom:0">After accepting, reconnect this server in Claude or ChatGPT to choose the new company.</p>
  </main>
</body>
</html>`;

  return new Response(html, { status, headers: pageSecurityHeaders() });
}
