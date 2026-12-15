import { useCallback, useLayoutEffect, useRef } from "react";
import type { App } from "@modelcontextprotocol/ext-apps";

/** Serializes context messages and suppresses duplicate adjacent updates. */
export function createContextPublisher(send: (text: string) => Promise<unknown>) {
  let latest: string | undefined;
  let queue = Promise.resolve();
  let valid = true;
  const publish = (text: string) => {
    if (text === latest) return queue;
    latest = text;
    queue = queue.then(async () => {
      if (!valid) return;
      try { await send(text); } catch {
        // The visual update remains usable when the host omits model context support.
      }
    });
    return queue;
  };
  return Object.assign(publish, { cancel: () => { valid = false; } });
}

export function useModelContext(app: App | null, active: boolean) {
  const publisher = useRef<ReturnType<typeof createContextPublisher> | null>(null);
  useLayoutEffect(() => {
    if (!app || !active) return;
    const current = createContextPublisher((text) =>
      app.updateModelContext({ content: [{ type: "text", text }] }));
    publisher.current = current;
    return () => {
      current.cancel();
      publisher.current = null;
    };
  }, [app, active]);

  return useCallback((text: string) => {
    if (app && active) void publisher.current?.(text);
  }, [app, active]);
}
