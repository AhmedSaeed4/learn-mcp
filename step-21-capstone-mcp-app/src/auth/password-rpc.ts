import { APIError } from "better-auth/api";

async function routePassword(env: Env, password: string, hash: string | undefined, expiresAt: number) {
  try {
    const passwordLanes = [
      env.PASSWORD_KDF.getByName("password-v1-0"),
      env.PASSWORD_KDF.getByName("password-v1-1"),
    ] as const;
    const [a, b] = await Promise.all([passwordLanes[0].available(), passwordLanes[1].available()]);
    if (typeof a !== "boolean" || typeof b !== "boolean" || (!a && !b) || Date.now() >= expiresAt) return null;
    const slot = a && b ? crypto.getRandomValues(new Uint8Array(1))[0] % 2 : a ? 0 : 1;
    if (hash === undefined) return await passwordLanes[slot].derive(password, expiresAt);
    return await passwordLanes[slot].matches(hash, password, expiresAt);
  } catch {
    return null;
  }
}

export function passwordHooks(env: Env) {
  // Caller deadline does not cancel the underlying operation.
  let pending = false;
  const stored = /^[a-f0-9]{32}:[a-f0-9]{128}$/;
  function unavailable(): never {
    throw new APIError("SERVICE_UNAVAILABLE", { message: "Password service unavailable" });
  }
  async function bounded(password: string, hash?: string) {
    if (password.length > 128) throw new APIError("BAD_REQUEST");
    if (pending) return unavailable();
    const expiresAt = Date.now() + 1500;
    pending = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = routePassword(env, password, hash, expiresAt);
      const settled = work.finally(() => { pending = false; });
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Deadline")), Math.max(0, expiresAt - Date.now()));
      });
      const result = await Promise.race([settled, deadline]);
      if (Date.now() >= expiresAt) return unavailable();
      return result;
    } catch {
      return unavailable();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return {
    async hash(password: string) {
      const result = await bounded(password);
      return typeof result === "string" && stored.test(result) ? result : unavailable();
    },
    async verify(input: {hash: string; password: string}) {
      if (typeof input.hash !== "string" || !stored.test(input.hash)) return false;
      const result = await bounded(input.password, input.hash);
      return typeof result === "boolean" ? result : unavailable();
    },
  };
}
