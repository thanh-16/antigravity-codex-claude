import http from "node:http";
import https from "node:https";
import net from "node:net";
import { createZeroTokenUsage } from "./account-pool.js";
import { loadSafeContextFiles } from "./path-guard.js";
import { ProviderStoreManager } from "./provider-store.js";
import type { CodexRunSuccess, TokenUsageMetrics } from "./types.js";
import {
  resolveSafeRemoteEndpoint,
  type SafeResolvedEndpoint,
} from "./url-guard.js";

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB strict body cap

export interface PinnedHttpRequest {
  url: string;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface PinnedHttpResponse {
  status: number;
  statusText: string;
  bodyText: string;
}

export type PinnedHttpTransportFn = (
  req: PinnedHttpRequest
) => Promise<PinnedHttpResponse>;

/**
 * Performs an IP-pinned HTTP(S) request using Node's native http/https modules:
 * - Connects strictly to the pre-validated IP (prevents DNS rebinding TOCTOU).
 * - Preserves full TLS SNI and certificate hostname verification via servername.
 * - Never follows HTTP 3xx redirects (prevents Authorization header theft).
 * - Enforces a strict streaming byte cap (2 MB) and timeout cleanup.
 */
export const defaultPinnedHttpTransport: PinnedHttpTransportFn = async (
  reqSpec
): Promise<PinnedHttpResponse> => {
  const parsed = new URL(reqSpec.url);
  const isHttps = parsed.protocol === "https:";
  const transportMod = isHttps ? https : http;

  return await new Promise<PinnedHttpResponse>((resolve, reject) => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    const finishErr = (err: Error): void => {
      if (!settled) {
        settled = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        reject(err);
      }
    };
    const finishOk = (resp: PinnedHttpResponse): void => {
      if (!settled) {
        settled = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        resolve(resp);
      }
    };

    const customLookup: http.RequestOptions["lookup"] = (
      _hostname,
      options,
      callback
    ) => {
      if (typeof options === "object" && options && "all" in options && options.all) {
        (callback as (err: null, addrs: Array<{ address: string; family: number }>) => void)(
          null,
          [{ address: reqSpec.pinnedAddress, family: reqSpec.pinnedFamily }]
        );
        return;
      }
      callback(null, reqSpec.pinnedAddress, reqSpec.pinnedFamily);
    };

    const strippedHost = parsed.hostname.replace(/^\[|\]$/g, "");
    const includeSni = isHttps && net.isIP(strippedHost) === 0;

    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port ? Number.parseInt(parsed.port, 10) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: reqSpec.method,
      headers: reqSpec.headers,
      lookup: customLookup,
      ...(isHttps
        ? {
            rejectUnauthorized: true,
            ...(includeSni ? { servername: strippedHost } : {}),
          }
        : {}),
    };

    const req = transportMod.request(reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      const statusText = res.statusMessage ?? "";

      // Never follow redirects (3xx) to protect Authorization headers & SSRF boundaries
      if (status >= 300 && status < 400) {
        res.resume();
        finishErr(
          new Error(
            `Từ chối chuyển hướng HTTP ${status}: endpoint không được redirect để bảo vệ API key.`
          )
        );
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > reqSpec.maxResponseBytes) {
          req.destroy();
          finishErr(
            new Error(
              `Phản hồi từ API vượt quá giới hạn dung lượng ${Math.round(reqSpec.maxResponseBytes / (1024 * 1024))} MB.`
            )
          );
          return;
        }
        chunks.push(chunk);
      });

      res.on("end", () => {
        finishOk({
          status,
          statusText,
          bodyText: Buffer.concat(chunks).toString("utf8"),
        });
      });

      res.on("error", (err) => finishErr(err));
    });

    const triggerTimeout = (): void => {
      req.destroy();
      const abortErr = new Error(
        `Hết thời gian chờ (${Math.round(reqSpec.timeoutMs / 1000)}s).`
      );
      abortErr.name = "AbortError";
      finishErr(abortErr);
    };

    // Absolute wall-clock deadline protects against trickle/slowloris streams
    deadlineTimer = setTimeout(triggerTimeout, reqSpec.timeoutMs);
    req.setTimeout(reqSpec.timeoutMs, triggerTimeout);

    req.on("error", (err) => finishErr(err));

    if (reqSpec.body !== undefined) {
      req.write(reqSpec.body, "utf8");
    }
    req.end();
  });
};

/**
 * Redacts the exact API key plus generic Bearer / sk- tokens on the FULL string
 * BEFORE truncating to 320 chars (prevents prefix leakage across the truncation boundary).
 */
export function sanitizeErrorSnippet(raw: string, apiKey: string | null): string {
  let redacted = raw;
  if (apiKey && apiKey.length >= 6) {
    redacted = redacted.split(apiKey).join("[REDACTED]");
  }
  redacted = redacted
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[REDACTED]");
  return redacted.replace(/\s+/g, " ").trim().slice(0, 320);
}

export interface OpenAiCompatAskOptions {
  prompt: string;
  profileId?: string;
  model?: string;
  workspaceDir?: string;
  contextFiles?: string[];
  timeoutSeconds?: number;
}

export class OpenAiCompatRunner {
  private readonly store: ProviderStoreManager;
  private readonly getExtraProtectedDirs: () => string[];
  private readonly transport: PinnedHttpTransportFn;
  private readonly resolveEndpoint: (url: string) => Promise<SafeResolvedEndpoint>;

  public constructor(
    store: ProviderStoreManager,
    getExtraProtectedDirs: () => string[] = () => [],
    transport: PinnedHttpTransportFn = defaultPinnedHttpTransport,
    resolveEndpoint: (url: string) => Promise<SafeResolvedEndpoint> = resolveSafeRemoteEndpoint
  ) {
    this.store = store;
    this.getExtraProtectedDirs = getExtraProtectedDirs;
    this.transport = transport;
    this.resolveEndpoint = resolveEndpoint;
  }

  private getAllProtectedDirs(): string[] {
    return Array.from(
      new Set([...this.store.getProtectedDirs(), ...this.getExtraProtectedDirs()])
    );
  }

  public async runAsk(options: OpenAiCompatAskOptions): Promise<CodexRunSuccess> {
    const prompt = options.prompt.trim();
    if (prompt.length === 0) {
      throw new Error("Nội dung câu hỏi (prompt) không được để trống.");
    }

    const { record, resolvedApiKey } = this.store.resolveOpenAiCompatProfile(
      options.profileId
    );
    const effectiveModel = ProviderStoreManager.validateModelSlug(
      options.model?.trim() || record.defaultModel
    );

    const resolved = await this.resolveEndpoint(record.baseUrl);
    const loadedFiles = loadSafeContextFiles(
      options.contextFiles,
      options.workspaceDir,
      this.getAllProtectedDirs()
    );

    let fullPrompt = prompt;
    if (loadedFiles.length > 0) {
      const blocks = loadedFiles.map(
        (file) => `--- FILE: ${file.displayPath} ---\n${file.content}\n--- END FILE ---`
      );
      fullPrompt = `${prompt}\n\n[Read-only context files attached]\n${blocks.join("\n\n")}`;
    }

    const timeoutMs = Math.min(Math.max(options.timeoutSeconds ?? 180, 15), 600) * 1000;
    const startMs = Date.now();

    const bodyPayload = JSON.stringify({
      model: effectiveModel,
      messages: [
        {
          role: "system",
          content:
            "You are a concise, accurate software engineering assistant invoked in read-only analysis mode.",
        },
        { role: "user", content: fullPrompt },
      ],
      stream: false,
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "Content-Length": String(Buffer.byteLength(bodyPayload, "utf8")),
    };
    if (resolvedApiKey) {
      headers.Authorization = `Bearer ${resolvedApiKey}`;
    }

    try {
      const response = await this.transport({
        url: `${resolved.normalizedBaseUrl}/chat/completions`,
        pinnedAddress: resolved.pinnedAddress,
        pinnedFamily: resolved.pinnedFamily,
        method: "POST",
        headers,
        body: bodyPayload,
        timeoutMs,
        maxResponseBytes: MAX_HTTP_RESPONSE_BYTES,
      });

      const durationMs = Date.now() - startMs;

      if (response.status < 200 || response.status >= 300) {
        const snippet = sanitizeErrorSnippet(response.bodyText, resolvedApiKey);
        const summary = `HTTP ${response.status}: ${snippet || response.statusText}`;
        this.store.recordOpenAiCompatFailure(record.id, summary, {
          model: effectiveModel,
          kind: "ask",
          durationMs,
        });
        throw new Error(`[${record.name}] ${summary}`);
      }

      let parsed: {
        choices?: Array<{
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
          completion_tokens_details?: { reasoning_tokens?: number };
        };
      };

      try {
        parsed = JSON.parse(response.bodyText) as typeof parsed;
      } catch {
        throw new Error(`[${record.name}] Máy chủ trả về dữ liệu không phải JSON hợp lệ.`);
      }

      const content = parsed.choices?.[0]?.message?.content?.trim() ?? "";
      const reasoning = parsed.choices?.[0]?.message?.reasoning_content?.trim() ?? "";
      const outputText =
        content.length > 0 ? content : reasoning.length > 0 ? reasoning : "";

      if (outputText.length === 0) {
        throw new Error(`[${record.name}] Model '${effectiveModel}' trả về phản hồi rỗng.`);
      }

      const safeInt = (val: unknown): number =>
        typeof val === "number" && Number.isFinite(val) && val >= 0
          ? Math.round(val)
          : 0;

      const tokenUsage: TokenUsageMetrics = {
        inputTokens: safeInt(parsed.usage?.prompt_tokens),
        cachedInputTokens: safeInt(parsed.usage?.prompt_tokens_details?.cached_tokens),
        cacheWriteInputTokens: 0,
        outputTokens: safeInt(parsed.usage?.completion_tokens),
        reasoningOutputTokens: safeInt(
          parsed.usage?.completion_tokens_details?.reasoning_tokens
        ),
      };

      this.store.recordOpenAiCompatSuccess(record.id, {
        model: effectiveModel,
        kind: "ask",
        durationMs,
        usage: tokenUsage,
      });

      return {
        provider: "openai-compat",
        outputText,
        executedAccount: record.id,
        executedModel: effectiveModel,
        reasoningEffort: "medium",
        durationMs,
        tokenUsage,
        failoverHops: [],
      };
    } catch (err: unknown) {
      const durationMs = Date.now() - startMs;
      const isAbort = err instanceof Error && err.name === "AbortError";
      const message = isAbort
        ? `[${record.name}] Hết thời gian chờ (${Math.round(timeoutMs / 1000)}s).`
        : sanitizeErrorSnippet(
            err instanceof Error ? err.message : String(err),
            resolvedApiKey
          );

      if (!(err instanceof Error && err.message.startsWith(`[${record.name}] HTTP `))) {
        this.store.recordOpenAiCompatFailure(record.id, message, {
          model: effectiveModel,
          kind: "ask",
          durationMs,
        });
      }
      throw new Error(message);
    }
  }

  public async probeProfileLive(profileId: string): Promise<{
    status: "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
    detail: string;
    discoveredModels: string[];
  }> {
    const { record, resolvedApiKey } = this.store.resolveOpenAiCompatProfile(profileId);
    const resolved = await this.resolveEndpoint(record.baseUrl);
    const startMs = Date.now();

    const headers: Record<string, string> = { Accept: "application/json" };
    if (resolvedApiKey) {
      headers.Authorization = `Bearer ${resolvedApiKey}`;
    }

    try {
      const response = await this.transport({
        url: `${resolved.normalizedBaseUrl}/models`,
        pinnedAddress: resolved.pinnedAddress,
        pinnedFamily: resolved.pinnedFamily,
        method: "GET",
        headers,
        timeoutMs: 8000,
        maxResponseBytes: MAX_HTTP_RESPONSE_BYTES,
      });
      const durationMs = Date.now() - startMs;

      if (response.status === 401 || response.status === 403) {
        return {
          status: "AUTH_EXPIRED",
          detail: `API key không hợp lệ hoặc hết quyền (HTTP ${response.status}).`,
          discoveredModels: [],
        };
      }
      if (response.status === 429) {
        return {
          status: "RATE_LIMIT",
          detail: "Chạm hạn mức tốc độ (HTTP 429).",
          discoveredModels: [],
        };
      }
      if (response.status < 200 || response.status >= 300) {
        return {
          status: "ERROR",
          detail: `HTTP ${response.status}: ${sanitizeErrorSnippet(response.bodyText, resolvedApiKey)}`,
          discoveredModels: [],
        };
      }

      let discoveredModels: string[] = [];
      try {
        const parsed = JSON.parse(response.bodyText) as { data?: Array<{ id?: string }> };
        if (Array.isArray(parsed.data)) {
          discoveredModels = parsed.data
            .map((item) => (typeof item.id === "string" ? item.id.trim() : ""))
            .filter((id) => id.length > 0)
            .slice(0, 30);
        }
      } catch {
        discoveredModels = [];
      }

      this.store.recordOpenAiCompatSuccess(record.id, {
        model: record.defaultModel,
        kind: "probe",
        durationMs,
        usage: createZeroTokenUsage(),
        note: `Kết nối OK (${discoveredModels.length} models)`,
      });

      return {
        status: "OK",
        detail:
          discoveredModels.length > 0
            ? `Kết nối tốt (${discoveredModels.length} models · ${(durationMs / 1000).toFixed(1)}s)`
            : `Kết nối tốt (${(durationMs / 1000).toFixed(1)}s)`,
        discoveredModels,
      };
    } catch (err: unknown) {
      const msg = sanitizeErrorSnippet(
        err instanceof Error ? err.message : String(err),
        resolvedApiKey
      );
      return {
        status: "ERROR",
        detail: `Không kết nối được: ${msg}`,
        discoveredModels: [],
      };
    }
  }
}
