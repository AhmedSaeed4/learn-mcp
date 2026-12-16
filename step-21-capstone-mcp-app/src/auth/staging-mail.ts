import { verifyJWT } from "better-auth/crypto";
import { z } from "zod";

export const stagingOrigin = "https://learn-mcp-step-21-staging.foodninja2069.workers.dev";
export const productionOrigin = "https://learn-mcp-step-21.foodninja2069.workers.dev";
const address = z.email().max(254).refine(value => value === value.toLowerCase());
const schema = z.strictObject({
  sender: address,
  recipients: z.array(address).length(2).refine(pair => pair[0] !== pair[1]),
  apiKey: z.string().regex(/^xkeysib-[a-zA-Z0-9_-]{16,256}$/),
});

const productionSchema = schema.extend({
  recipients: z.array(address).min(2).max(50).refine(list => new Set(list).size === list.length),
});
export function mailConfig(raw?: string, origin = stagingOrigin) {
  try {
    if(origin!==productionOrigin && origin!==stagingOrigin) return null;
    return (origin===productionOrigin ? productionSchema : schema).parse(JSON.parse(raw ?? ""));
  } catch {
    return null;
  }
}

export function verificationToken(link: string, origin = stagingOrigin) {
  const url = new URL(link);
  const token = url.searchParams.get("token");
  if (link.length > 2048 || !token || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) ||
      (origin!==productionOrigin && origin!==stagingOrigin) || link !== origin + "/api/auth/verify-email?token=" + token + "&callbackURL=%2Finvitations" ||
      url.hash || url.searchParams.size !== 2 || url.searchParams.get("callbackURL") !== "/invitations")
    throw new Error("Invalid verification link");
  return token;
}

export async function validStagingLink(email:string,userId:string,link:string,secret:string,origin=stagingOrigin) {
  try {
    const claims=await verifyJWT(verificationToken(link,origin),secret);
    const now=Math.floor(Date.now()/1000);
    return Boolean(claims && claims.email===email && claims.userId===userId &&
      !("updateTo" in claims) && Number.isSafeInteger(claims.iat) && Number.isSafeInteger(claims.exp) &&
      claims.exp>claims.iat && claims.iat<=now+5 && claims.exp>now && claims.exp-claims.iat<=900);
  } catch {
    return false;
  }
}

export async function sendStagingVerification(
  config: NonNullable<ReturnType<typeof mailConfig>>, email: string, userId: string,
  link: string, secret: string, post: typeof fetch = fetch, origin = stagingOrigin,
) {
  try {
    if (!config.recipients.includes(email) || !await validStagingLink(email,userId,link,secret,origin)) return false;
    const result = await post("https://api.brevo.com/v3/smtp/email", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(8000),
      headers: {"api-key": config.apiKey, "Content-Type":"application/json"},
      body: JSON.stringify({
        sender: { email: config.sender, name: "Stockroom" },
        to: [{ email }],
        subject: origin===productionOrigin ? "Verify your Stockroom email" : "Verify your Stockroom staging email",
        textContent: "Verify your email within 15 minutes to review your invitations. This does not accept an invitation. Ignore this message if you did not request it.\n\n" + link,
      }),
    });
    if (result.status !== 201) return false;
    return z.object({ messageId: z.string().trim().min(1) }).safeParse(await result.json()).success;
  } catch {
    return false;
  }
}
