import { DurableObject } from "cloudflare:workers";
import { hashPassword, verifyPassword } from "better-auth/crypto";

// SQLite-backed for Workers Free. No storage operations or credential queue.
export class PasswordKdf extends DurableObject<Env> {
  #busy = false;

  async available() { return !this.#busy; }

  async #run<T>(expiresAt: number, password: string, work: () => Promise<T>): Promise<T | null> {
    const now = Date.now();
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 1500 ||
        this.#busy || typeof password !== "string" || password.length > 128) return null;
    this.#busy = true;
    try {
      const result = await work();
      return Date.now() < expiresAt ? result : null;
    } catch {
      return null;
    } finally {
      this.#busy = false;
    }
  }

  async derive(password: string, expiresAt: number) {
    return this.#run(expiresAt, password, () => hashPassword(password));
  }

  async matches(hash: string, password: string, expiresAt: number) {
    if (typeof hash !== "string" || !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(hash)) return false;
    return this.#run(expiresAt, password, () => verifyPassword({hash, password}));
  }
}
