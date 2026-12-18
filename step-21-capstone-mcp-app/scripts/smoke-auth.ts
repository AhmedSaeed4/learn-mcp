import { createHash, randomBytes } from "node:crypto";
import { productionOrigin, stagingOrigin } from "../src/auth/staging-mail.ts";
import { readOnlyIdentity } from "./mcp-release-checks.ts";

export const READ_ONLY_SMOKE_SCOPES = "stockroom:read";

export class SmokeAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmokeAuthError";
  }
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function buildPkcePair(): { verifier: string; challenge: string } {
  const verifier = toBase64Url(randomBytes(32));
  const challenge = toBase64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function extractCookies(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : (() => {
          const single = response.headers.get("set-cookie");
          return single ? [single] : [];
        })();
  return setCookies
    .map((cookie) => cookie.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))
    .join("; ");
}

function buildSignedOAuthQuery(search: string): string {
  const params = new URLSearchParams(search);
  const signedNames = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || signedNames.has(key)) {
      signed.append(key, value);
    }
  }
  return signed.toString();
}

async function loginQuery(response: Response, origin: string): Promise<string> {
  // Better Auth sends JSON for fetch requests and Location for browser navigations.
  let location: unknown;
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (response.status === 200 && mediaType === "application/json") {
    const data = await response.json().catch(() => null) as { redirect?: unknown; url?: unknown } | null;
    if (data?.redirect === true) location = data.url;
  } else {
    await response.body?.cancel().catch(() => {});
    if (response.status === 302) location = response.headers.get("location");
  }
  if (typeof location !== "string" || !URL.canParse(location, origin)) {
    throw new SmokeAuthError(`Smoke OAuth authorize returned an invalid redirect (HTTP ${response.status}).`);
  }
  const login = new URL(location, origin);
  if (login.origin !== origin || login.pathname !== "/login" || login.username || login.password || login.hash) {
    throw new SmokeAuthError("Smoke OAuth redirect did not target the expected login page.");
  }
  const signatures = login.searchParams.getAll("sig");
  if (signatures.length !== 1 || !signatures[0]?.trim()) {
    throw new SmokeAuthError("Smoke OAuth redirect requires a single signed oauth_query.");
  }
  return buildSignedOAuthQuery(login.search);
}

export type SmokeFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Mints a fresh short-lived read-only OAuth 2.1 access token (`stockroom:read` only)
 * bound strictly to `${origin}/mcp` using Better Auth's supported DCR + PKCE +
 * email sign-in + consent endpoints. Never persists or logs passwords, cookies, or tokens.
 */
type Login = {
  organizationId?: string;
  origin: string;
  email: string;
  password: string;
  fetchFn?: SmokeFetch;
};

export async function mintReadOnlySmokeToken(input: Login) {
  // Better Auth adds a second UserInfo audience for openid. Both smoke environments need only MCP.
  const {accessToken} = await exchange(input, READ_ONLY_SMOKE_SCOPES);
  const identity = readOnlyIdentity(accessToken, new URL("/mcp",input.origin).href);
  if (!identity || (input.organizationId && identity.organizationId !== input.organizationId))
    throw new SmokeAuthError("Minted smoke token did not satisfy read-only audience and scope requirements.");
  return {accessToken,identity};
}

export function privateManagerSession(input: Login & {fetchFn: SmokeFetch}, mode:"production"|"staging"="staging") {
  if (input.origin !== (mode==="production"?productionOrigin:stagingOrigin))
    throw new SmokeAuthError("Wrong private target");
  return exchange(input, "openid profile email stockroom:read stockroom:write stockroom:admin");
}

export async function privateManagerLogin(...args: Parameters<typeof privateManagerSession>) {
  return (await privateManagerSession(...args)).accessToken;
}

async function exchange(input: Login, scopes: string) {
  const origin = new URL(input.origin).origin;
  const mcpUrl = `${origin}/mcp`;
  const email = input.email.trim();
  const password = input.password;
  if (!email || !password) {
    throw new SmokeAuthError(
      "Dedicated smoke credentials (STOCKROOM_SMOKE_EMAIL and STOCKROOM_SMOKE_PASSWORD) must be non-empty.",
    );
  }

  const doFetch: SmokeFetch =
    input.fetchFn ??
    ((target, init) =>
      fetch(target, {
        ...init,
        signal: AbortSignal.timeout(20_000),
      }));

  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const dcrRes = await doFetch(`${origin}/api/auth/oauth2/register`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Stockroom Step 21 CI Smoke",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (dcrRes.status !== 201 && dcrRes.status !== 200) {
    await dcrRes.body?.cancel().catch(() => {});
    throw new SmokeAuthError(
      `Smoke OAuth client registration failed with HTTP ${dcrRes.status}.`,
    );
  }
  const dcrJson = (await dcrRes.json().catch(() => null)) as {
    client_id?: unknown;
  } | null;
  if (!dcrJson || typeof dcrJson.client_id !== "string" || !dcrJson.client_id) {
    throw new SmokeAuthError("Smoke OAuth registration returned no client_id.");
  }

  const { verifier, challenge } = buildPkcePair();
  const state = toBase64Url(randomBytes(16));
  const authorizeUrl = new URL(`${origin}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", dcrJson.client_id);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", scopes);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", mcpUrl);

  const authStart = await doFetch(authorizeUrl.toString(), { redirect: "manual" });
  const oauthQuery = await loginQuery(authStart, origin);

  const signInRes = await doFetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: origin,
    },
    body: JSON.stringify({
      email,
      password,
      oauth_query: oauthQuery,
    }),
  });
  if (!signInRes.ok) {
    await signInRes.body?.cancel().catch(() => {});
    throw new SmokeAuthError(
      `Smoke sign-in failed with HTTP ${signInRes.status}. Verify dedicated smoke account credentials in this environment.`,
    );
  }
  const cookieHeader = extractCookies(signInRes);
  const signInData = (await signInRes.json().catch(() => null)) as {
    url?: unknown;
  } | null;
  if (!cookieHeader || !signInData || typeof signInData.url !== "string") {
    throw new SmokeAuthError("Smoke sign-in did not establish an OAuth session.");
  }

  if (input.organizationId) {
    const selection = await doFetch(origin + "/api/auth/organization/set-active", {
      method:"POST", redirect:"error",
      headers: {"Content-Type":"application/json", Origin:origin, Cookie:cookieHeader},
      body: JSON.stringify({organizationId:input.organizationId}),
    });
    if (!selection.ok) throw new SmokeAuthError("Company selection failed.");
    await selection.body?.cancel();
  }

  // Check the very session that will grant consent. No second password login.
  const current = await doFetch(origin + "/api/auth/get-session", {
    headers: { Cookie: cookieHeader, Accept: "application/json" }, redirect: "error",
  });
  const sessionData = current.ok ? await current.json() as {
    user?: {id:string;email:string;emailVerified:boolean};
    session?: {id:string;userId:string;activeOrganizationId:string};
  } : null;
  const user = sessionData?.user;
  const session = sessionData?.session;
  if (!user?.id || user.email !== email || user.emailVerified !== true ||
      !session?.id || session.userId !== user.id || !session.activeOrganizationId ||
      (input.organizationId && session.activeOrganizationId !== input.organizationId)) {
    throw new SmokeAuthError("Expected verified smoke user and active company.");
  }
  const verified = {id:user.id, org:session.activeOrganizationId, sid:session.id};

  const consentUrl = new URL(signInData.url, origin);
  if (consentUrl.origin !== origin) {
    throw new SmokeAuthError("Smoke sign-in redirected outside expected origin.");
  }
  const consentQuery = buildSignedOAuthQuery(consentUrl.search);

  const consentRes = await doFetch(`${origin}/api/auth/oauth2/consent`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: origin,
      Cookie: cookieHeader,
    },
    body: JSON.stringify({
      accept: true,
      oauth_query: consentQuery,
    }),
  });
  if (!consentRes.ok) {
    await consentRes.body?.cancel().catch(() => {});
    throw new SmokeAuthError(
      `Smoke OAuth consent failed with HTTP ${consentRes.status}.`,
    );
  }
  const consentData = (await consentRes.json().catch(() => null)) as {
    url?: unknown;
  } | null;
  if (!consentData || typeof consentData.url !== "string") {
    throw new SmokeAuthError("Smoke OAuth consent returned no callback URL.");
  }

  const callbackUrl = new URL(consentData.url);
  const code = callbackUrl.searchParams.get("code");
  const returnedState = callbackUrl.searchParams.get("state");
  if (callbackUrl.origin + callbackUrl.pathname !== redirectUri || !code || returnedState !== state) {
    throw new SmokeAuthError("Smoke OAuth callback returned invalid state or missing code.");
  }

  const tokenRes = await doFetch(`${origin}/api/auth/oauth2/token`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: dcrJson.client_id,
      code_verifier: verifier,
      resource: mcpUrl,
    }).toString(),
  });
  if (!tokenRes.ok) {
    await tokenRes.body?.cancel().catch(() => {});
    throw new SmokeAuthError(
      `Smoke OAuth token exchange failed with HTTP ${tokenRes.status}.`,
    );
  }
  const tokenJson = (await tokenRes.json().catch(() => null)) as {
    access_token?: unknown;
  } | null;
  const accessToken =
    tokenJson && typeof tokenJson.access_token === "string"
      ? tokenJson.access_token
      : "";
  if (!accessToken) throw new SmokeAuthError("Missing access token.");
  // Correlation only. The Worker verifies the signature and current membership.
  try {
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1]!, "base64url").toString());
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const expected = scopes.includes("openid") ? [mcpUrl, origin+"/api/auth/oauth2/userinfo"] : [mcpUrl];
    if (claims.sub !== verified.id || claims.sid !== verified.sid || claims.org_id !== verified.org ||
        audiences.length !== expected.length || !expected.every(a=>audiences.includes(a)) ||
        claims.scope.split(" ").sort().join(" ") !== scopes.split(" ").sort().join(" ")) throw Error();
  } catch {
    throw new SmokeAuthError("Token does not match OAuth session, audience or requested scopes.");
  }
  return {accessToken,identity:{userId:verified.id,organizationId:verified.org}};
}
