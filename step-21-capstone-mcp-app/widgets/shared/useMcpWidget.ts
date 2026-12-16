import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import {
  type App,
  type McpUiHostContext,
  type McpUiTheme,
  applyDocumentTheme,
} from "@modelcontextprotocol/ext-apps";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
} from "@modelcontextprotocol/ext-apps/react";
import type { ToolCallResultLike } from "./types";

export type { ToolCallResultLike };

/** Extracts text message from an MCP tool result, used for error messages and fallbacks. */
export function extractToolResultText(result: ToolCallResultLike): string {
  const blocks = result.content ?? [];
  const textParts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      textParts.push(block.text.trim());
    }
  }
  return textParts.join("\n");
}

/**
 * Extracts typed payload from `result.structuredContent`, falling back to parsing JSON
 * in `content[0].text` if a host omits `structuredContent`.
 */
export function parseToolResultPayload<T>(
  result: ToolCallResultLike,
): { ok: true; data: T } | { ok: false; error: string } {
  if (result.isError) {
    return {
      ok: false,
      error: extractToolResultText(result) || "Tool call returned an error.",
    };
  }

  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { ok: true, data: result.structuredContent as T };
  }

  const rawText = extractToolResultText(result);
  if (!rawText) {
    return { ok: false, error: "Tool returned an empty response." };
  }
  try {
    return { ok: true, data: JSON.parse(rawText) as T };
  } catch {
    return { ok: false, error: rawText };
  }
}

export interface UseMcpWidgetOptions<TPayload = unknown> {
  widgetId: string;
  recordScope?: (payload:TPayload)=>string;
  appName: string;
  appVersion?: string;
  /**
   * Optional payload parser for widgets whose tool result is not a plain
   * `structuredContent` object (for example a Tasks `CreateTaskResult`).
   */
  parseResult?: (
    result: ToolCallResultLike,
  ) => { ok: true; data: TPayload } | { ok: false; error: string };
}

export interface McpWidgetState<TPayload> {
  app: App | null;
  isConnected: boolean;
  connectionError: string | null;
  theme: McpUiTheme;
  hostContext: McpUiHostContext | undefined;
  toolInput: Record<string, unknown> | null;
  isStreamingInput: boolean;
  payload: TPayload | null;
  payloadError: string | null;
  superseded: boolean;
  setPayload: (next: TPayload | null) => void;
  setPayloadError: (message: string | null) => void;
  callTool: <TResult>(
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: true; data: TResult } | { ok: false; error: string }>;
}

/**
 * Standard `@modelcontextprotocol/ext-apps` React hook wrapping `useApp`, host theming,
 * `safeAreaInsets`, tool lifecycle events, and `BroadcastChannel` supersession.
 */
export function useMcpWidget<TPayload>({
  widgetId, recordScope,
  appName,
  appVersion = "0.1.0",
  parseResult,
}: UseMcpWidgetOptions<TPayload>): McpWidgetState<TPayload> {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(
    undefined,
  );
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(
    null,
  );
  const [isStreamingInput, setIsStreamingInput] = useState(false);
  const [payload, setPayload] = useState<TPayload | null>(null);
  const [payloadError, setPayloadError] = useState<string | null>(null);
  const [superseded, setSuperseded] = useState(false);
  const seqRef = useRef<number>(Date.now() + Math.random());

  const { app, isConnected, error } = useApp({
    appInfo: { name: appName, version: appVersion },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolinputpartial = (params) => {
        setIsStreamingInput(true);
        if (params.arguments && typeof params.arguments === "object") {
          setToolInput(params.arguments);
        }
      };
      createdApp.ontoolinput = (params) => {
        setIsStreamingInput(false);
        if (params.arguments && typeof params.arguments === "object") {
          setToolInput(params.arguments);
        }
      };
      createdApp.ontoolresult = (result) => {
        setIsStreamingInput(false);
        const parsed = (parseResult ?? parseToolResultPayload<TPayload>)(
          result as ToolCallResultLike,
        );
        if (parsed.ok) {
          setPayload(parsed.data);
          setPayloadError(null);
        } else {
          setPayload(null);
          setPayloadError(parsed.error);
        }
      };
      createdApp.ontoolcancelled = (params) => {
        setIsStreamingInput(false);
        setPayload(null);
        setPayloadError(params.reason ? `Cancelled: ${params.reason}` : "Tool call was cancelled.");
      };
      createdApp.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...prev, ...ctx }));
        if (ctx.theme) {
          document.documentElement.classList.toggle("dark", ctx.theme === "dark");
        }
      };
    },
  });

  useEffect(() => {
    if (!app || !isConnected) {
      return;
    }
    const initial = app.getHostContext();
    if (initial) {
      setHostContext(initial);
      if (initial.theme) {
        applyDocumentTheme(initial.theme);
        document.documentElement.classList.toggle("dark", initial.theme === "dark");
      }
    }
  }, [app, isConnected]);

  useHostStyles(app, hostContext ?? null);
  const theme = useDocumentTheme();

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  const recordKey = recordScope ? (payload ? recordScope(payload) : null) : "";
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined" || recordKey === null) return;
    let closed=false;
    let channel:BroadcastChannel|undefined;
    if(recordKey) setSuperseded(false);
    void (async()=>{
      const suffix=recordKey ? await privateChannelSuffix(recordKey) : "";
      if(closed) return;
      channel=new BroadcastChannel("stockroom-widget-"+widgetId+suffix);
      const seq=seqRef.current;
      channel.onmessage=({data})=>{
        if(typeof data?.seq!=="number" || closed) return;
        if(data.seq>seq) setSuperseded(true);
        else if(recordKey && data.seq<seq) channel?.postMessage({seq});
      };
      channel.postMessage({seq});
    })();
    return ()=>{closed=true; channel?.close()};
  },[widgetId,recordKey]);

  const callTool = useCallback(
    async <TResult,>(
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ ok: true; data: TResult } | { ok: false; error: string }> => {
      if (!app || !isConnected) {
        return { ok: false, error: "Widget is not connected to the host yet." };
      }
      if (superseded) {
        return {
          ok: false,
          error: "This widget was superseded by a newer one below in the chat.",
        };
      }
      try {
        const result = await app.callServerTool({ name, arguments: args });
        return parseToolResultPayload<TResult>(result as ToolCallResultLike);
      } catch (err) {
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : "Could not complete tool call through host.",
        };
      }
    },
    [app, isConnected, superseded],
  );

  return {
    app,
    isConnected,
    connectionError: error ? error.message : null,
    theme,
    hostContext,
    toolInput,
    isStreamingInput,
    payload,
    payloadError,
    superseded,
    setPayload,
    setPayloadError,
    callTool,
  };
}

/** Computes safe-area padding style from host context insets when provided. */
export function getSafeAreaStyle(
  hostContext: McpUiHostContext | undefined,
): CSSProperties | undefined {
  const insets = hostContext?.safeAreaInsets;
  if (!insets) {
    return undefined;
  }
  return {
    paddingTop: `max(14px, ${insets.top ?? 0}px)`,
    paddingRight: `max(14px, ${insets.right ?? 0}px)`,
    paddingBottom: `max(14px, ${insets.bottom ?? 0}px)`,
    paddingLeft: `max(14px, ${insets.left ?? 0}px)`,
  };
}

export async function privateChannelSuffix(key:string){
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key));
  return "-"+Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("");
}
