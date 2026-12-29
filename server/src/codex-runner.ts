import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  AccountPoolManager,
  addTokenUsage,
  createZeroTokenUsage,
} from "./account-pool.js";
import { resolveCodexBinary, resolveCodexBinarySafe } from "./binary-resolver.js";
import { classifyCodexFailure, stripAnsiCodes } from "./error-classifier.js";
import {
  assertValidImageMagicBytes,
  buildFilteredChildEnv,
  canonicalizePathForComparison,
  getIsolatedFallbackWorkingDir,
  isSameOrInsidePath,
  isSensitiveFilename,
  loadSafeContextFiles,
} from "./path-guard.js";
import type {
  AccountQuotaSnapshot,
  AccountRecord,
  ActivityKind,
  CodexAskOptions,
  CodexReviewOptions,
  CodexRunSuccess,
  FailoverHop,
  FailureClassification,
  RateLimitWindowSnapshot,
  ReasoningEffort,
  TokenUsageMetrics,
} from "./types.js";

export interface RawProcessInvocation {
  executablePath: string;
  prefixArgs?: string[];
  cliArgs: string[];
  codexHomePath: string;
  workingDir: string;
  stdinPrompt: string | null;
  outputFilePath: string;
  timeoutMs: number;
}

export interface RawProcessOutcome {
  exitCode: number | null;
  stdoutText: string;
  stderrText: string;
  lastMessageText: string | null;
  tokenUsage?: TokenUsageMetrics;
  lastTurnUsage?: TokenUsageMetrics | null;
  turnCompletedCount?: number;
  threadId?: string | null;
  didTimeout: boolean;
}

export type ProcessExecutorFn = (
  invocation: RawProcessInvocation
) => Promise<RawProcessOutcome>;

export interface CodexQuotaFetchInvocation {
  executablePath: string;
  prefixArgs: string[];
  codexHomePath: string;
  timeoutMs: number;
}

export type CodexQuotaFetcherFn = (
  invocation: CodexQuotaFetchInvocation
) => Promise<AccountQuotaSnapshot | null>;

export interface CodexAppServerProbeResult {
  status: "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
  detail: string;
  quota: AccountQuotaSnapshot | null;
}

export type CodexAppServerProberFn = (
  invocation: CodexQuotaFetchInvocation
) => Promise<CodexAppServerProbeResult>;

const MAX_CAPTURED_STREAM_CHARS = 512 * 1024;
const QUOTA_CACHE_TTL_MS = 60_000;
const QUOTA_ERROR_CACHE_TTL_MS = 15_000;
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const SESSION_MAX_TURNS = 20;
const SESSION_MAX_ENTRIES = 32;
const SAFE_THREAD_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{5,127}$/;
const APP_SERVER_AUTH_ERROR_RE =
  /auth|login|unauthoriz|401|expired|refresh_token|sign.?in/i;
const APP_SERVER_RATE_LIMIT_RE =
  /\b429\b|too many requests|rate[_\s-]?limit(?:ed|\s+exceeded|\s+reached)|quota\s+exceeded|usage\s+limit/i;
const activeRunnerChildren = new Set<ChildProcess>();

function hasNonZeroUsage(usage: TokenUsageMetrics | null | undefined): boolean {
  if (!usage) return false;
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.cachedInputTokens > 0 ||
    usage.cacheWriteInputTokens > 0 ||
    usage.reasoningOutputTokens > 0
  );
}

export function computeIncrementalTokenUsage(
  raw: TokenUsageMetrics,
  prev: TokenUsageMetrics | null
): TokenUsageMetrics {
  if (!prev) {
    return raw;
  }
  if (raw.inputTokens < prev.inputTokens || raw.outputTokens < prev.outputTokens) {
    return raw;
  }
  const inputTokens = Math.max(0, raw.inputTokens - prev.inputTokens);
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(0, raw.cachedInputTokens - prev.cachedInputTokens)
  );
  const cacheWriteInputTokens = Math.max(
    0,
    raw.cacheWriteInputTokens - prev.cacheWriteInputTokens
  );
  const outputTokens = Math.max(0, raw.outputTokens - prev.outputTokens);
  const reasoningOutputTokens = Math.min(
    outputTokens,
    Math.max(0, raw.reasoningOutputTokens - prev.reasoningOutputTokens)
  );
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
  };
}

function parseRateLimitWindow(raw: unknown): RateLimitWindowSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as {
    usedPercent?: unknown;
    windowDurationMins?: unknown;
    resetsAt?: unknown;
  };
  if (typeof obj.usedPercent !== "number" || !Number.isFinite(obj.usedPercent)) {
    return null;
  }
  const usedPercent = Math.max(0, Math.min(100, Math.round(obj.usedPercent)));
  const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
  const windowDurationMins =
    typeof obj.windowDurationMins === "number" &&
    Number.isFinite(obj.windowDurationMins) &&
    obj.windowDurationMins > 0
      ? Math.round(obj.windowDurationMins)
      : null;
  let resetsAtUtc: string | null = null;
  if (typeof obj.resetsAt === "number" && Number.isFinite(obj.resetsAt) && obj.resetsAt > 0) {
    const dt = new Date(obj.resetsAt * 1000);
    if (!Number.isNaN(dt.getTime())) {
      resetsAtUtc = dt.toISOString();
    }
  }
  return {
    usedPercent,
    remainingPercent,
    windowDurationMins,
    resetsAtUtc,
  };
}

function formatLocalDateYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseCodexQuotaPayload(
  rawAccountResult: unknown,
  rawRateLimitsResult: unknown,
  rawUsageResult: unknown,
  now: Date = new Date()
): AccountQuotaSnapshot | null {
  const accountObj =
    rawAccountResult && typeof rawAccountResult === "object"
      ? ((rawAccountResult as { account?: Record<string, unknown> }).account ?? null)
      : null;

  const rlWrapper =
    rawRateLimitsResult && typeof rawRateLimitsResult === "object"
      ? (rawRateLimitsResult as {
          ordinaryUsageAllowed?: unknown;
          rateLimits?: Record<string, unknown> | null;
        })
      : null;
  const rl = rlWrapper?.rateLimits ?? null;

  const primary = parseRateLimitWindow(rl?.primary);
  const secondary = parseRateLimitWindow(rl?.secondary);

  const rawPlan =
    typeof rl?.planType === "string" && rl.planType.trim().length > 0
      ? rl.planType.trim()
      : typeof accountObj?.planType === "string" && accountObj.planType.trim().length > 0
        ? accountObj.planType.trim()
        : null;
  const planType = rawPlan ? rawPlan.slice(0, 40) : null;

  const creditsObj =
    rl?.credits && typeof rl.credits === "object"
      ? (rl.credits as {
          hasCredits?: unknown;
          unlimited?: unknown;
          balance?: unknown;
        })
      : null;

  const hasCredits = creditsObj?.hasCredits === true;
  const unlimitedCredits = creditsObj?.unlimited === true;
  const creditBalance =
    typeof creditsObj?.balance === "string" && creditsObj.balance.trim().length > 0
      ? creditsObj.balance.trim().slice(0, 32)
      : typeof creditsObj?.balance === "number" && Number.isFinite(creditsObj.balance)
        ? String(creditsObj.balance)
        : null;

  let todayTokens: number | null = null;
  let lifetimeTokens: number | null = null;
  if (rawUsageResult && typeof rawUsageResult === "object") {
    const usageObj = rawUsageResult as {
      summary?: { lifetimeTokens?: unknown };
      dailyUsageBuckets?: Array<{ startDate?: unknown; tokens?: unknown }>;
    };
    if (
      typeof usageObj.summary?.lifetimeTokens === "number" &&
      Number.isFinite(usageObj.summary.lifetimeTokens) &&
      usageObj.summary.lifetimeTokens >= 0
    ) {
      lifetimeTokens = Math.round(usageObj.summary.lifetimeTokens);
    }
    if (Array.isArray(usageObj.dailyUsageBuckets)) {
      const localToday = formatLocalDateYmd(now);
      const utcToday = now.toISOString().slice(0, 10);
      const match =
        usageObj.dailyUsageBuckets.find((b) => b?.startDate === localToday) ??
        usageObj.dailyUsageBuckets.find((b) => b?.startDate === utcToday);
      if (match && typeof match.tokens === "number" && Number.isFinite(match.tokens) && match.tokens >= 0) {
        todayTokens = Math.round(match.tokens);
      } else {
        todayTokens = 0;
      }
    }
  }

  if (!primary && !secondary && !planType && todayTokens === null && lifetimeTokens === null) {
    return null;
  }

  return {
    fetchedAtUtc: now.toISOString(),
    planType,
    ordinaryUsageAllowed: rlWrapper?.ordinaryUsageAllowed !== false,
    primary,
    secondary,
    hasCredits,
    unlimitedCredits,
    creditBalance,
    todayTokens,
    lifetimeTokens,
  };
}

function extractRpcErrorMessage(errObj: unknown): string {
  if (!errObj || typeof errObj !== "object") {
    return "RPC error";
  }
  const obj = errObj as { message?: unknown; code?: unknown };
  const msg = typeof obj.message === "string" ? obj.message.trim() : "";
  const code = typeof obj.code === "number" ? ` (code ${obj.code})` : "";
  return stripAnsiCodes(`${msg || "RPC error"}${code}`).slice(0, 160);
}

function formatPlanShort(planType: string | null): string | null {
  if (!planType) return null;
  const lower = planType.toLowerCase();
  if (lower === "team") return "Team";
  if (lower === "business") return "Business";
  if (lower === "plus") return "Plus";
  if (lower === "pro") return "Pro";
  if (lower === "enterprise") return "Enterprise";
  if (lower === "free") return "Free";
  return planType;
}

export const defaultCodexAppServerProbe: CodexAppServerProberFn = async (
  invocation: CodexQuotaFetchInvocation
): Promise<CodexAppServerProbeResult> => {
  const startMs = Date.now();
  const childEnv: NodeJS.ProcessEnv = buildFilteredChildEnv("codex", {
    CODEX_HOME: invocation.codexHomePath,
  });
  const isolatedDir = getIsolatedFallbackWorkingDir();
  const fullArgs = [
    ...invocation.prefixArgs,
    "app-server",
    "--stdio",
    "-c",
    'cli_auth_credentials_store="file"',
  ];

  return await new Promise<CodexAppServerProbeResult>((resolve) => {
    let isSettled = false;
    let didTimeout = false;
    let spawnErrorMsg: string | null = null;
    let initErrorMsg: string | null = null;
    let accountErrorMsg: string | null = null;
    let rateLimitsErrorMsg: string | null = null;
    let pendingLine = "";
    const decoder = new StringDecoder("utf8");
    let accountResult: unknown = undefined;
    let rateLimitsResult: unknown = undefined;
    let usageResult: unknown = undefined;
    let gotAccount = false;
    let gotRateLimits = false;
    let gotUsage = false;

    const child = spawn(invocation.executablePath, fullArgs, {
      cwd: isolatedDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    activeRunnerChildren.add(child);
    const untrackChild = (): void => {
      activeRunnerChildren.delete(child);
    };
    child.once("exit", untrackChild);
    child.once("close", untrackChild);
    child.once("error", untrackChild);

    const buildProbeOutcome = (): CodexAppServerProbeResult => {
      const elapsed = `${((Date.now() - startMs) / 1000).toFixed(1)}s`;
      const quota = parseCodexQuotaPayload(
        accountResult,
        rateLimitsResult,
        usageResult,
        new Date()
      );

      if (spawnErrorMsg) {
        return { status: "ERROR", detail: spawnErrorMsg, quota: null };
      }
      if (didTimeout && !(gotAccount && gotRateLimits)) {
        return {
          status: "ERROR",
          detail: "Hết thời gian chờ kết nối máy chủ OpenAI.",
          quota,
        };
      }
      if (initErrorMsg) {
        return { status: "ERROR", detail: initErrorMsg, quota: null };
      }

      const accWrapper =
        accountResult && typeof accountResult === "object"
          ? (accountResult as {
              account?: Record<string, unknown> | null;
              requiresOpenaiAuth?: unknown;
            })
          : null;
      const hasLoggedInAccount = Boolean(accWrapper?.account);
      const authMissing =
        (gotAccount && !hasLoggedInAccount && accWrapper?.requiresOpenaiAuth === true) ||
        (rateLimitsErrorMsg !== null && APP_SERVER_AUTH_ERROR_RE.test(rateLimitsErrorMsg)) ||
        (accountErrorMsg !== null && APP_SERVER_AUTH_ERROR_RE.test(accountErrorMsg));

      if (authMissing) {
        return {
          status: "AUTH_EXPIRED",
          detail: "Phiên đăng nhập chưa hợp lệ hoặc đã hết hạn. Cần đăng nhập lại.",
          quota: null,
        };
      }

      if (
        gotAccount &&
        hasLoggedInAccount &&
        rateLimitsErrorMsg !== null &&
        /method not found|-32601/i.test(rateLimitsErrorMsg)
      ) {
        return {
          status: "OK",
          detail: `Sẵn sàng (0 token · ${elapsed})`,
          quota,
        };
      }

      const creditsAllowUsage =
        quota !== null &&
        (quota.unlimitedCredits ||
          (quota.hasCredits && quota.ordinaryUsageAllowed));
      const windowExhausted =
        quota !== null &&
        !creditsAllowUsage &&
        (quota.primary?.remainingPercent === 0 ||
          quota.secondary?.remainingPercent === 0);

      const isRateLimited =
        (rateLimitsErrorMsg !== null && APP_SERVER_RATE_LIMIT_RE.test(rateLimitsErrorMsg)) ||
        (quota !== null && (!quota.ordinaryUsageAllowed || windowExhausted));

      if (isRateLimited) {
        const primaryNote = quota?.primary
          ? `5 giờ còn ${quota.primary.remainingPercent}%`
          : "đã chạm giới hạn";
        return {
          status: "RATE_LIMIT",
          detail: `Chạm hạn mức OpenAI (${primaryNote}, 0 token · ${elapsed})`,
          quota,
        };
      }

      if (gotAccount && hasLoggedInAccount && gotRateLimits && !rateLimitsErrorMsg) {
        const plan = formatPlanShort(quota?.planType ?? null);
        const parts: string[] = [];
        if (plan) parts.push(plan);
        if (quota?.primary) parts.push(`5h còn ${quota.primary.remainingPercent}%`);
        if (quota?.secondary) parts.push(`7d còn ${quota.secondary.remainingPercent}%`);
        parts.push("0 token", elapsed);
        return {
          status: "OK",
          detail: `Sẵn sàng (${parts.join(" · ")})`,
          quota,
        };
      }

      const errDetail =
        rateLimitsErrorMsg ??
        accountErrorMsg ??
        "Không đọc được trạng thái tài khoản từ codex app-server.";
      return { status: "ERROR", detail: errDetail, quota };
    };

    const processLine = (rawLine: string): boolean => {
      const line = rawLine.trim();
      if (!line.startsWith("{")) return false;
      try {
        const msg = JSON.parse(line) as {
          id?: number;
          result?: unknown;
          error?: unknown;
        };
        if (msg.id === 1) {
          if (msg.error || !child.stdin || child.stdin.destroyed) {
            if (msg.error) initErrorMsg = extractRpcErrorMessage(msg.error);
            finish(false);
            return true;
          }
          try {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`
            );
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/read", params: {} })}\n`
            );
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: {} })}\n`
            );
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "account/usage/read", params: {} })}\n`
            );
          } catch {
            finish(false);
            return true;
          }
        } else if (msg.id === 2) {
          gotAccount = true;
          if (msg.error) accountErrorMsg = extractRpcErrorMessage(msg.error);
          else accountResult = msg.result;
        } else if (msg.id === 3) {
          gotRateLimits = true;
          if (msg.error) rateLimitsErrorMsg = extractRpcErrorMessage(msg.error);
          else rateLimitsResult = msg.result;
        } else if (msg.id === 4) {
          gotUsage = true;
          if (!msg.error) usageResult = msg.result;
        }

        if (gotAccount && gotRateLimits && gotUsage) {
          finish(false);
          return true;
        }
      } catch {
        // Ignore non-JSON lines
      }
      return false;
    };

    const finish = (forceKill: boolean): void => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timeoutHandle);

      if (child.exitCode === null && child.signalCode === null) {
        if (forceKill) {
          terminateChildTree(child);
        } else {
          try {
            child.stdin?.end();
          } catch {
            // Ignore stdin end errors
          }
          const graceTimer = setTimeout(() => {
            terminateChildTree(child);
          }, 400);
          graceTimer.unref();
          child.once("exit", () => {
            clearTimeout(graceTimer);
          });
        }
      } else {
        activeRunnerChildren.delete(child);
      }

      resolve(buildProbeOutcome());
    };

    const timeoutHandle = setTimeout(() => {
      didTimeout = true;
      finish(true);
    }, invocation.timeoutMs);

    child.stdin?.on("error", () => {
      // Ignore EPIPE if app-server exits early
    });
    child.stderr?.on("data", () => {
      // Drain stderr to prevent pipe backpressure
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      pendingLine += decoder.write(chunk);

      let newlineIdx = pendingLine.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = pendingLine.slice(0, newlineIdx);
        pendingLine = pendingLine.slice(newlineIdx + 1);
        if (processLine(line)) {
          return;
        }
        newlineIdx = pendingLine.indexOf("\n");
      }

      if (pendingLine.length > MAX_CAPTURED_STREAM_CHARS) {
        pendingLine = "";
      }
    });

    child.on("error", (spawnErr) => {
      spawnErrorMsg = `Không khởi chạy được codex app-server: ${spawnErr.message}`.slice(
        0,
        160
      );
      finish(false);
    });

    child.on("close", () => {
      const trailing = pendingLine + decoder.end();
      pendingLine = "";
      if (!isSettled && trailing.trim().length > 0) {
        processLine(trailing);
      }
      finish(false);
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "chatgpt-codex-mcp-bridge", version: "2.4.0" },
            capabilities: { experimentalApi: true },
          },
        })}\n`
      );
    } catch {
      finish(false);
    }
  });
};

export const defaultCodexQuotaFetcher: CodexQuotaFetcherFn = async (
  invocation: CodexQuotaFetchInvocation
): Promise<AccountQuotaSnapshot | null> => {
  const probe = await defaultCodexAppServerProbe(invocation);
  return probe.quota;
};

function appendCappedText(existing: string, incoming: string): string {
  const combined = existing + incoming;
  if (combined.length <= MAX_CAPTURED_STREAM_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_CAPTURED_STREAM_CHARS);
}

export interface ParsedJsonlAccumulator {
  tokenUsage: TokenUsageMetrics;
  lastTurnUsage?: TokenUsageMetrics | null;
  turnCompletedCount?: number;
  lastAgentMessage: string | null;
  threadId?: string | null;
}

export function applyCodexJsonlLine(
  rawLine: string,
  acc: ParsedJsonlAccumulator
): void {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) {
    return;
  }
  let event: {
    type?: string;
    thread_id?: string;
    usage?: {
      input_tokens?: number;
      cached_input_tokens?: number;
      cache_write_input_tokens?: number;
      output_tokens?: number;
      reasoning_output_tokens?: number;
    };
    item?: {
      type?: string;
      text?: string;
    };
  };

  try {
    event = JSON.parse(trimmed) as typeof event;
  } catch {
    return;
  }

  if (
    event.type === "thread.started" &&
    typeof event.thread_id === "string" &&
    SAFE_THREAD_ID_REGEX.test(event.thread_id.trim())
  ) {
    acc.threadId = event.thread_id.trim();
    return;
  }

  if (event.type === "turn.completed" && event.usage) {
    const safeInt = (val: unknown): number =>
      typeof val === "number" && Number.isFinite(val) && val >= 0
        ? Math.round(val)
        : 0;
    const turnUsage: TokenUsageMetrics = {
      inputTokens: safeInt(event.usage.input_tokens),
      cachedInputTokens: safeInt(event.usage.cached_input_tokens),
      cacheWriteInputTokens: safeInt(event.usage.cache_write_input_tokens),
      outputTokens: safeInt(event.usage.output_tokens),
      reasoningOutputTokens: safeInt(event.usage.reasoning_output_tokens),
    };
    acc.tokenUsage = addTokenUsage(acc.tokenUsage, turnUsage);
    acc.lastTurnUsage = turnUsage;
    acc.turnCompletedCount = (acc.turnCompletedCount ?? 0) + 1;
    return;
  }

  if (
    event.type === "item.completed" &&
    event.item?.type === "agent_message" &&
    typeof event.item.text === "string" &&
    event.item.text.trim().length > 0
  ) {
    acc.lastAgentMessage = event.item.text.trim();
  }
}

function terminateChildTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore fallback kill error
        }
      });
      killer.unref();
      return;
    } catch {
      // Fall back to direct kill below
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore kill error if process already exited
  }
}

export function shutdownActiveCodexProcesses(): void {
  for (const child of activeRunnerChildren) {
    if (!child.killed) {
      terminateChildTree(child);
    }
    activeRunnerChildren.delete(child);
  }
}

export const defaultProcessExecutor: ProcessExecutorFn = async (
  invocation: RawProcessInvocation
): Promise<RawProcessOutcome> => {
  const childEnv: NodeJS.ProcessEnv = buildFilteredChildEnv("codex", {
    CODEX_HOME: invocation.codexHomePath,
  });

  try {
    fs.writeFileSync(invocation.outputFilePath, "", {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Proceed even if pre-creation fails; codex will create it
  }

  const fullArgs = [...(invocation.prefixArgs ?? []), ...invocation.cliArgs];

  return await new Promise<RawProcessOutcome>((resolve) => {
    let stdoutText = "";
    let stderrText = "";
    let pendingStdoutLine = "";
    const jsonlAcc: ParsedJsonlAccumulator = {
      tokenUsage: createZeroTokenUsage(),
      lastTurnUsage: null,
      turnCompletedCount: 0,
      lastAgentMessage: null,
      threadId: null,
    };
    let didTimeout = false;
    let isSettled = false;

    const child = spawn(invocation.executablePath, fullArgs, {
      cwd: invocation.workingDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    activeRunnerChildren.add(child);

    child.stdin?.on("error", () => {
      // Prevent unhandled EPIPE if codex exits before draining stdin
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      const piece = chunk.toString("utf8");
      stdoutText = appendCappedText(stdoutText, piece);
      pendingStdoutLine += piece;
      let newlineIdx = pendingStdoutLine.indexOf("\n");
      while (newlineIdx !== -1) {
        const completeLine = pendingStdoutLine.slice(0, newlineIdx);
        pendingStdoutLine = pendingStdoutLine.slice(newlineIdx + 1);
        applyCodexJsonlLine(completeLine, jsonlAcc);
        newlineIdx = pendingStdoutLine.indexOf("\n");
      }
      if (pendingStdoutLine.length > MAX_CAPTURED_STREAM_CHARS) {
        pendingStdoutLine = "";
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrText = appendCappedText(stderrText, chunk.toString("utf8"));
    });

    const timeoutHandle = setTimeout(() => {
      didTimeout = true;
      terminateChildTree(child);
    }, invocation.timeoutMs);

    const finalize = (exitCode: number | null): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(timeoutHandle);
      activeRunnerChildren.delete(child);

      if (pendingStdoutLine.trim().length > 0) {
        applyCodexJsonlLine(pendingStdoutLine, jsonlAcc);
      }

      let lastMessageText: string | null = null;
      try {
        if (fs.existsSync(invocation.outputFilePath)) {
          const rawFile = fs
            .readFileSync(invocation.outputFilePath, "utf8")
            .trim();
          if (rawFile.length > 0) {
            lastMessageText = rawFile;
          }
        }
      } catch {
        lastMessageText = null;
      } finally {
        try {
          if (fs.existsSync(invocation.outputFilePath)) {
            fs.unlinkSync(invocation.outputFilePath);
          }
        } catch {
          // Ignore temp file cleanup error
        }
      }

      if (!lastMessageText && jsonlAcc.lastAgentMessage) {
        lastMessageText = jsonlAcc.lastAgentMessage;
      }

      resolve({
        exitCode,
        stdoutText,
        stderrText,
        lastMessageText,
        tokenUsage: jsonlAcc.tokenUsage,
        lastTurnUsage: jsonlAcc.lastTurnUsage ?? null,
        turnCompletedCount: jsonlAcc.turnCompletedCount ?? 0,
        threadId: jsonlAcc.threadId ?? null,
        didTimeout,
      });
    };

    child.on("error", (spawnErr) => {
      stderrText = appendCappedText(
        stderrText,
        `\nERROR: Không thể khởi chạy tiến trình Codex: ${spawnErr.message}`
      );
      finalize(1);
    });

    child.on("close", (code) => {
      finalize(code);
    });

    if (invocation.stdinPrompt !== null && child.stdin) {
      child.stdin.write(invocation.stdinPrompt, "utf8");
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
};

const TIER_FALLBACK_MODEL = "gpt-6.2-sol";
const SAFE_MODEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_BRANCH_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const SAFE_COMMIT_SHA_REGEX = /^[0-9a-fA-F]{4,64}$/;
const ALLOWED_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
]);
const MIN_REMAINING_ATTEMPT_MS = 2000;

interface CodexSessionEntry {
  threadId: string;
  accountAlias: string;
  workspaceKey: string;
  model: string;
  authMtimeMs: number;
  turnCount: number;
  lastUsedAtMs: number;
  lastCumulativeUsage: TokenUsageMetrics;
}

export class CodexRunner {
  private readonly pool: AccountPoolManager;
  private readonly executor: ProcessExecutorFn;
  private readonly customBinaryPath?: string;
  private readonly getExtraProtectedDirs: () => string[];
  private readonly quotaFetcher: CodexQuotaFetcherFn;
  private readonly appServerProber: CodexAppServerProberFn;
  private readonly accountQueues = new Map<string, Promise<void>>();
  private readonly sessions = new Map<string, CodexSessionEntry>();
  private quotaGlobalEpoch = 0;
  private readonly aliasQuotaEpoch = new Map<string, number>();
  private readonly quotaCache = new Map<
    string,
    { mtimeMs: number; fetchedAtMs: number; quota: AccountQuotaSnapshot | null }
  >();
  private readonly inFlightQuota = new Map<
    string,
    {
      promise: Promise<AccountQuotaSnapshot | null>;
      mtimeMs: number;
      generation: number;
    }
  >();

  public constructor(
    pool: AccountPoolManager,
    executor: ProcessExecutorFn = defaultProcessExecutor,
    customBinaryPath?: string,
    getExtraProtectedDirs: () => string[] = () => [],
    quotaFetcher: CodexQuotaFetcherFn = defaultCodexQuotaFetcher,
    appServerProber: CodexAppServerProberFn = defaultCodexAppServerProbe
  ) {
    this.pool = pool;
    this.executor = executor;
    this.customBinaryPath = customBinaryPath;
    this.getExtraProtectedDirs = getExtraProtectedDirs;
    this.quotaFetcher = quotaFetcher;
    this.appServerProber = appServerProber;
  }

  private buildSessionKey(
    alias: string,
    canonicalWorkspace: string,
    model: string
  ): string {
    return JSON.stringify([alias, canonicalWorkspace, model]);
  }

  private clearWorkspaceSessions(canonicalWorkspace: string): void {
    for (const [key, entry] of this.sessions.entries()) {
      if (entry.workspaceKey === canonicalWorkspace) {
        this.sessions.delete(key);
      }
    }
  }

  private pruneExpiredSessions(nowMs: number = Date.now()): void {
    for (const [key, entry] of this.sessions.entries()) {
      if (
        nowMs - entry.lastUsedAtMs >= SESSION_IDLE_TTL_MS ||
        entry.turnCount >= SESSION_MAX_TURNS
      ) {
        this.sessions.delete(key);
      }
    }
  }

  public getActiveSessionCount(nowMs: number = Date.now()): number {
    this.pruneExpiredSessions(nowMs);
    return this.sessions.size;
  }

  public resetSessions(alias?: string): number {
    if (!alias) {
      const count = this.sessions.size;
      this.sessions.clear();
      return count;
    }
    let cleared = 0;
    for (const [key, entry] of this.sessions.entries()) {
      if (entry.accountAlias === alias) {
        this.sessions.delete(key);
        cleared += 1;
      }
    }
    return cleared;
  }

  private getReusableSession(
    alias: string,
    canonicalWorkspace: string,
    model: string,
    authMtimeMs: number,
    nowMs: number = Date.now()
  ): CodexSessionEntry | null {
    this.pruneExpiredSessions(nowMs);
    const key = this.buildSessionKey(alias, canonicalWorkspace, model);
    const entry = this.sessions.get(key);
    if (!entry) return null;
    if (entry.authMtimeMs !== authMtimeMs) {
      this.sessions.delete(key);
      return null;
    }
    return entry;
  }

  private saveSessionEntry(entry: CodexSessionEntry): void {
    const key = this.buildSessionKey(
      entry.accountAlias,
      entry.workspaceKey,
      entry.model
    );
    this.sessions.delete(key);
    this.sessions.set(key, entry);
    while (this.sessions.size > SESSION_MAX_ENTRIES) {
      const oldestKey = this.sessions.keys().next().value;
      if (!oldestKey) break;
      this.sessions.delete(oldestKey);
    }
  }

  private getQuotaGeneration(alias: string): number {
    return this.quotaGlobalEpoch + (this.aliasQuotaEpoch.get(alias) ?? 0);
  }

  public invalidateQuotaCache(alias?: string): void {
    if (alias) {
      this.aliasQuotaEpoch.set(alias, (this.aliasQuotaEpoch.get(alias) ?? 0) + 1);
      this.quotaCache.delete(alias);
      this.inFlightQuota.delete(alias);
    } else {
      this.quotaGlobalEpoch += 1;
      this.quotaCache.clear();
      this.inFlightQuota.clear();
    }
  }

  public async fetchAccountQuota(
    account: AccountRecord,
    forceRefresh = false,
    allowStale = false
  ): Promise<AccountQuotaSnapshot | null> {
    if (
      !account.isEnabled ||
      account.isAuthExpired ||
      !AccountPoolManager.hasAuthFileOnDisk(account.codexHomePath)
    ) {
      this.invalidateQuotaCache(account.alias);
      return null;
    }

    let mtimeMs = 0;
    try {
      const authPath = path.join(account.codexHomePath, "auth.json");
      mtimeMs = fs.statSync(authPath).mtimeMs;
    } catch {
      this.invalidateQuotaCache(account.alias);
      return null;
    }

    if (forceRefresh) {
      this.invalidateQuotaCache(account.alias);
    }

    const requestGeneration = this.getQuotaGeneration(account.alias);

    const cached = this.quotaCache.get(account.alias);
    if (!forceRefresh && cached && cached.mtimeMs === mtimeMs) {
      const ttl = cached.quota ? QUOTA_CACHE_TTL_MS : QUOTA_ERROR_CACHE_TTL_MS;
      if (Date.now() - cached.fetchedAtMs < ttl) {
        return cached.quota;
      }
      if (allowStale && cached.quota !== null) {
        // Stale-while-revalidate: serve instant UI response (< 5ms) and refresh silently in background
        void this.fetchAccountQuota(account, false, false);
        return cached.quota;
      }
    }

    const existingInFlight = this.inFlightQuota.get(account.alias);
    if (
      !forceRefresh &&
      existingInFlight &&
      existingInFlight.mtimeMs === mtimeMs &&
      existingInFlight.generation === requestGeneration
    ) {
      return await existingInFlight.promise;
    }

    let execSpec: { executablePath: string; prefixArgs: string[] } | null = null;
    if (this.customBinaryPath) {
      execSpec = { executablePath: this.customBinaryPath, prefixArgs: [] };
    } else {
      const safe = resolveCodexBinarySafe();
      if (safe.binary) {
        execSpec = {
          executablePath: safe.binary.executablePath,
          prefixArgs: safe.binary.prefixArgs,
        };
      }
    }
    if (!execSpec) {
      return null;
    }

    const fetchPromise = this.quotaFetcher({
      executablePath: execSpec.executablePath,
      prefixArgs: execSpec.prefixArgs,
      codexHomePath: account.codexHomePath,
      timeoutMs: 8000,
    })
      .then((quota) => {
        if (this.getQuotaGeneration(account.alias) === requestGeneration) {
          this.quotaCache.set(account.alias, {
            mtimeMs,
            fetchedAtMs: Date.now(),
            quota,
          });
        }
        return quota;
      })
      .catch(() => {
        if (this.getQuotaGeneration(account.alias) === requestGeneration) {
          this.quotaCache.set(account.alias, {
            mtimeMs,
            fetchedAtMs: Date.now(),
            quota: null,
          });
        }
        return null;
      })
      .finally(() => {
        const current = this.inFlightQuota.get(account.alias);
        if (current && current.promise === fetchPromise) {
          this.inFlightQuota.delete(account.alias);
        }
      });

    this.inFlightQuota.set(account.alias, {
      promise: fetchPromise,
      mtimeMs,
      generation: requestGeneration,
    });
    return await fetchPromise;
  }

  private getExecutableSpec(): { executablePath: string; prefixArgs: string[] } {
    if (this.customBinaryPath) {
      return { executablePath: this.customBinaryPath, prefixArgs: [] };
    }
    const resolved = resolveCodexBinary();
    return {
      executablePath: resolved.executablePath,
      prefixArgs: resolved.prefixArgs,
    };
  }

  private async runWithAccountLock<T>(
    alias: string,
    task: () => Promise<T>
  ): Promise<T> {
    const previous = this.accountQueues.get(alias) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const chained = previous.then(() => currentGate);
    this.accountQueues.set(alias, chained);

    await previous;
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (this.accountQueues.get(alias) === chained) {
        this.accountQueues.delete(alias);
      }
    }
  }

  private assertSafeModelSlug(modelSlug: string): string {
    const trimmed = modelSlug.trim();
    if (!SAFE_MODEL_REGEX.test(trimmed)) {
      throw new Error(`Mã model '${modelSlug}' chứa ký tự không hợp lệ.`);
    }
    return trimmed;
  }

  private getProtectedAuthDirs(): string[] {
    const poolPaths = this.pool.getPoolPaths();
    const state = this.pool.loadState();
    const rawDirs = [
      poolPaths.defaultCodexHomePath,
      poolPaths.poolDir,
      ...state.accounts.map((acc) => acc.codexHomePath),
      ...this.getExtraProtectedDirs(),
    ];
    return Array.from(new Set(rawDirs.map(canonicalizePathForComparison)));
  }

  private validateWorkspaceDirectory(
    dirPath: string | undefined,
    isRequired: boolean
  ): string | null {
    if (dirPath === undefined) {
      if (isRequired) {
        throw new Error("Cần cung cấp đường dẫn thư mục workspace_dir.");
      }
      return null;
    }

    const trimmed = dirPath.trim();
    if (trimmed.length === 0) {
      throw new Error("Đường dẫn workspace_dir không được để chuỗi rỗng.");
    }

    const resolved = path.resolve(trimmed);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Thư mục workspace không tồn tại hoặc không hợp lệ: '${dirPath}'.`);
    }

    const canonicalWorkspace = canonicalizePathForComparison(resolved);
    const protectedDirs = this.getProtectedAuthDirs();

    for (const secretDir of protectedDirs) {
      if (
        isSameOrInsidePath(canonicalWorkspace, secretDir) ||
        isSameOrInsidePath(secretDir, canonicalWorkspace)
      ) {
        throw new Error(
          "Từ chối truy cập: workspace_dir không được trỏ vào hoặc bao trùm thư mục lưu trữ phiên xác thực (.codex / .codex-accounts)."
        );
      }
    }

    return resolved;
  }

  private validateImagePaths(imagePaths?: string[]): string[] {
    if (!imagePaths || imagePaths.length === 0) {
      return [];
    }

    const protectedDirs = this.getProtectedAuthDirs();

    return imagePaths.map((rawImg) => {
      const trimmed = rawImg.trim();
      if (trimmed.length === 0) {
        throw new Error("Đường dẫn tệp hình ảnh không được để rỗng.");
      }

      const resolved = path.resolve(trimmed);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`Tệp hình ảnh đính kèm không tồn tại hoặc không phải là tệp: '${rawImg}'.`);
      }

      const canonicalImg = canonicalizePathForComparison(resolved);
      const ext = path.extname(canonicalImg).toLowerCase();
      if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
        throw new Error(
          `Định dạng tệp ảnh '${ext || "(không đuôi)"}' không được hỗ trợ. Chỉ chấp nhận: .png, .jpg, .jpeg, .webp, .gif.`
        );
      }

      if (isSensitiveFilename(canonicalImg)) {
        throw new Error(
          "Từ chối truy cập: image_paths không được trỏ tới tệp nhạy cảm hoặc thư mục bí mật."
        );
      }

      for (const secretDir of protectedDirs) {
        if (isSameOrInsidePath(canonicalImg, secretDir)) {
          throw new Error(
            "Từ chối truy cập: image_paths không được nằm trong thư mục phiên xác thực (.codex / .claude / .codex-accounts)."
          );
        }
      }

      assertValidImageMagicBytes(resolved);

      return resolved;
    });
  }

  private isAccountExhaustedInFreshQuotaCache(
    alias: string,
    nowMs: number = Date.now()
  ): boolean {
    const cached = this.quotaCache.get(alias);
    if (!cached || !cached.quota) return false;
    if (nowMs - cached.fetchedAtMs >= QUOTA_CACHE_TTL_MS) return false;
    const q = cached.quota;
    if (!q.ordinaryUsageAllowed) return true;
    const hasPaidFallback = q.unlimitedCredits || q.hasCredits;
    if (!hasPaidFallback) {
      if (q.primary?.remainingPercent === 0 || q.secondary?.remainingPercent === 0) {
        return true;
      }
    }
    return false;
  }

  public async runAsk(
    options: CodexAskOptions,
    activityKind: ActivityKind = "ask"
  ): Promise<CodexRunSuccess> {
    const promptText = options.prompt.trim();
    if (promptText.length === 0) {
      throw new Error("Nội dung câu hỏi (prompt) không được để trống.");
    }

    const protectedDirs = this.getProtectedAuthDirs();
    const validatedWorkspace = this.validateWorkspaceDirectory(
      options.workspaceDir,
      false
    );
    const loadedFiles = loadSafeContextFiles(
      options.contextFiles,
      validatedWorkspace ?? undefined,
      protectedDirs
    );

    const poolState = this.pool.loadState();
    const isolatedDir = getIsolatedFallbackWorkingDir();
    const forceIsolatedFast =
      activityKind === "ask" &&
      (options.fastMode === true ||
        (options.fastMode === undefined &&
          Boolean(poolState.fastMode) &&
          (!validatedWorkspace || loadedFiles.length > 0)));
    const useFastIsolatedMode = forceIsolatedFast || !validatedWorkspace;
    const isFastConfigured =
      activityKind === "ask" &&
      (options.fastMode === true ||
        (options.fastMode === undefined && Boolean(poolState.fastMode)));

    const executionDir = useFastIsolatedMode ? isolatedDir : validatedWorkspace!;
    const logicalWorkspace = validatedWorkspace ?? isolatedDir;
    const sessionScopeTag = useFastIsolatedMode ? "fast" : "repo";

    let composedPrompt = promptText;
    if (loadedFiles.length > 0) {
      const blocks = loadedFiles.map(
        (file) =>
          `--- FILE: ${file.displayPath} ---\n${file.content}\n--- END FILE ---`
      );
      const guidance = useFastIsolatedMode
        ? "[Các tệp ngữ cảnh chỉ-đọc đã đính kèm sẵn bên dưới — hãy phân tích trực tiếp và trả lời ngay trong 1 lượt, không gọi công cụ shell quét thư mục]"
        : "[Các tệp liên quan đã đính kèm sẵn bên dưới — ưu tiên phân tích trực tiếp, chỉ chạy lệnh đọc thêm tệp trong repo nếu thật sự thiếu dữ liệu]";
      composedPrompt = `${promptText}\n\n${guidance}\n${blocks.join("\n\n")}`;
    } else if (forceIsolatedFast) {
      composedPrompt = `${promptText}\n\n[Chế độ 1 lượt nhanh: trả lời trực tiếp dựa trên câu hỏi, không chạy công cụ shell quét thư mục]`;
    } else if (isFastConfigured && validatedWorkspace) {
      composedPrompt = `${promptText}\n\n[Chế độ tiết kiệm quota: chỉ đọc đúng tệp tối thiểu thật sự cần thiết trong repo, tránh quét rộng toàn bộ cây thư mục]`;
    }

    const validImages = this.validateImagePaths(options.imagePaths);
    const timeoutMs = this.clampTimeoutMs(options.timeoutSeconds, 240);

    const result = await this.executeWithFailover({
      activityKind,
      requestedAccount: options.account,
      requestedModel: options.model,
      requestedEffort: options.reasoningEffort,
      workingDir: executionDir,
      sessionWorkspaceDir: logicalWorkspace,
      sessionScopeTag,
      timeoutMs,
      newSession: options.newSession === true,
      allowSessionReuse: activityKind === "ask",
      buildArgs: (
        effectiveModel,
        effectiveEffort,
        outputFilePath,
        sessionMode
      ) => {
        const args: string[] = [
          "exec",
          "-s",
          "read-only",
        ];

        if (sessionMode.kind === "ephemeral") {
          args.push("--ephemeral");
        }

        args.push(
          "--ignore-user-config",
          "--skip-git-repo-check",
          "--json",
          "-C",
          executionDir,
          "-m",
          effectiveModel,
          "-c",
          'cli_auth_credentials_store="file"',
          "-c",
          `model_reasoning_effort="${effectiveEffort}"`,
          "-o",
          outputFilePath
        );

        for (const imgPath of validImages) {
          args.push(`--image=${imgPath}`);
        }

        if (sessionMode.kind === "resume") {
          if (!SAFE_THREAD_ID_REGEX.test(sessionMode.threadId)) {
            throw new Error("Mã phiên Codex (thread_id) không hợp lệ.");
          }
          args.push("resume", sessionMode.threadId, "-");
        } else {
          args.push("-");
        }
        return { cliArgs: args, stdinPrompt: composedPrompt };
      },
    });

    if (isFastConfigured) {
      result.fastModeUsed = true;
    }
    return result;
  }

  public async runReview(options: CodexReviewOptions): Promise<CodexRunSuccess> {
    const validWorkspace = this.validateWorkspaceDirectory(
      options.workspaceDir,
      true
    )!;

    const customInstructions = options.instructions?.trim() ?? "";
    const timeoutMs = this.clampTimeoutMs(options.timeoutSeconds, 300);

    if (customInstructions.length > 0) {
      const targetDescription = this.describeGitReviewTarget(options);
      const composedPrompt = [
        `Thực hiện thẩm định mã nguồn chuyên sâu (Code Review) tại repository '${validWorkspace}'.`,
        `Phạm vi thay đổi cần kiểm tra: ${targetDescription}.`,
        `Yêu cầu trọng tâm từ người dùng:\n${customInstructions}`,
        "Hãy phân tích trực tiếp git diff và các tệp liên quan trong repo, phân loại mức độ nghiêm trọng (P0 / P1 / P2), nêu rõ tệp + dòng bị ảnh hưởng và đề xuất hướng khắc phục chính xác.",
      ].join("\n\n");

      return await this.runAsk(
        {
          prompt: composedPrompt,
          workspaceDir: validWorkspace,
          model: options.model,
          reasoningEffort: options.reasoningEffort,
          account: options.account,
          timeoutSeconds: Math.round(timeoutMs / 1000),
        },
        "review"
      );
    }

    const scopeArgs = this.buildNativeReviewScopeArgs(options);

    return await this.executeWithFailover({
      activityKind: "review",
      requestedAccount: options.account,
      requestedModel: options.model,
      requestedEffort: options.reasoningEffort,
      workingDir: validWorkspace,
      timeoutMs,
      buildArgs: (effectiveModel, effectiveEffort, outputFilePath) => {
        const args: string[] = [
          "exec",
          "-s",
          "read-only",
          "--ephemeral",
          "--ignore-user-config",
          "--color",
          "never",
          "--json",
          "-C",
          validWorkspace,
          "-m",
          effectiveModel,
          "-c",
          'cli_auth_credentials_store="file"',
          "-c",
          `model_reasoning_effort="${effectiveEffort}"`,
          "-o",
          outputFilePath,
          "review",
          ...scopeArgs,
        ];
        return { cliArgs: args, stdinPrompt: null };
      },
    });
  }

  public async probeAccountLive(
    account: AccountRecord,
    _defaultModel?: string
  ): Promise<{
    status: "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
    detail: string;
  }> {
    if (!AccountPoolManager.hasAuthFileOnDisk(account.codexHomePath)) {
      this.invalidateQuotaCache(account.alias);
      this.resetSessions(account.alias);
      return {
        status: "AUTH_EXPIRED",
        detail: "Chưa có tệp phiên đăng nhập (auth.json).",
      };
    }

    const authMtimeMs = AccountPoolManager.getAuthFileMtimeMs(account.codexHomePath);
    if (authMtimeMs === null) {
      return {
        status: "AUTH_EXPIRED",
        detail: "Không đọc được tệp phiên đăng nhập (auth.json).",
      };
    }

    const execSpec = this.getExecutableSpec();
    const attemptStartMs = Date.now();
    this.invalidateQuotaCache(account.alias);
    const requestGeneration = this.getQuotaGeneration(account.alias);

    const probe = await this.appServerProber({
      executablePath: execSpec.executablePath,
      prefixArgs: execSpec.prefixArgs,
      codexHomePath: account.codexHomePath,
      timeoutMs: 8000,
    });

    if (this.getQuotaGeneration(account.alias) === requestGeneration) {
      this.quotaCache.set(account.alias, {
        mtimeMs: authMtimeMs,
        fetchedAtMs: Date.now(),
        quota: probe.quota,
      });
    }

    if (probe.status === "OK") {
      this.pool.recordHealthCheckOk(account.alias, new Date());
      return { status: "OK", detail: probe.detail };
    }

    if (probe.status === "AUTH_EXPIRED") {
      this.resetSessions(account.alias);
      this.pool.recordHealthCheckIssue(
        account.alias,
        "AUTH_EXPIRED",
        probe.detail,
        new Date(),
        attemptStartMs
      );
      return { status: "AUTH_EXPIRED", detail: probe.detail };
    }

    if (probe.status === "RATE_LIMIT") {
      this.pool.recordHealthCheckIssue(
        account.alias,
        "RATE_LIMIT",
        probe.detail,
        new Date(),
        attemptStartMs
      );
      return { status: "RATE_LIMIT", detail: probe.detail };
    }

    return { status: "ERROR", detail: probe.detail };
  }

  private async executeWithFailover(params: {
    activityKind: ActivityKind;
    requestedAccount?: string;
    requestedModel?: string;
    requestedEffort?: ReasoningEffort;
    workingDir: string;
    sessionWorkspaceDir?: string;
    sessionScopeTag?: string;
    timeoutMs: number;
    newSession?: boolean;
    allowSessionReuse?: boolean;
    buildArgs: (
      effectiveModel: string,
      effectiveEffort: ReasoningEffort,
      outputFilePath: string,
      sessionMode:
        | { kind: "ephemeral" }
        | { kind: "new_persistent" }
        | { kind: "resume"; threadId: string }
    ) => { cliArgs: string[]; stdinPrompt: string | null };
  }): Promise<CodexRunSuccess> {
    const execSpec = this.getExecutableSpec();
    const selected = this.pool.selectExecutionCandidates(
      params.requestedAccount
    );
    const state = selected.state;
    let orderedAccounts = selected.orderedAccounts;

    // Proactively demote ready accounts known to have 0% remaining quota in fresh cache,
    // while keeping truly degraded (401 expired / active 429 cooldown) accounts strictly last.
    if (!params.requestedAccount && orderedAccounts.length > 1) {
      const nowMs = Date.now();
      const isDegradedAccount = (acc: AccountRecord): boolean => {
        if (acc.isAuthExpired) return true;
        if (acc.cooldownUntilUtc) {
          const untilMs = Date.parse(acc.cooldownUntilUtc);
          if (!Number.isNaN(untilMs) && untilMs > nowMs) return true;
        }
        return false;
      };

      const readyCandidates = orderedAccounts.filter((acc) => !isDegradedAccount(acc));
      const degradedCandidates = orderedAccounts.filter(isDegradedAccount);
      const readyWithBudget = readyCandidates.filter(
        (acc) => !this.isAccountExhaustedInFreshQuotaCache(acc.alias, nowMs)
      );

      if (readyWithBudget.length > 0 && readyWithBudget.length < readyCandidates.length) {
        const readyExhausted = readyCandidates.filter((acc) =>
          this.isAccountExhaustedInFreshQuotaCache(acc.alias, nowMs)
        );
        orderedAccounts = [
          ...readyWithBudget,
          ...readyExhausted,
          ...degradedCandidates,
        ];
      }
    }

    const effectiveEffort: ReasoningEffort =
      params.requestedEffort ?? state.defaultReasoningEffort;
    const isExplicitModel = Boolean(
      params.requestedModel && params.requestedModel.trim().length > 0
    );
    const validatedExplicitModel = isExplicitModel
      ? this.assertSafeModelSlug(params.requestedModel!)
      : null;

    const enablePersistentSession =
      params.allowSessionReuse === true && state.reuseSessions !== false;
    const baseCanonicalWs = canonicalizePathForComparison(
      params.sessionWorkspaceDir ?? params.workingDir
    );
    const canonicalWorkspace = params.sessionScopeTag
      ? `${baseCanonicalWs}#${params.sessionScopeTag}`
      : baseCanonicalWs;

    if (enablePersistentSession && params.newSession && !params.requestedAccount) {
      this.clearWorkspaceSessions(baseCanonicalWs);
      this.clearWorkspaceSessions(`${baseCanonicalWs}#fast`);
      this.clearWorkspaceSessions(`${baseCanonicalWs}#repo`);
    }

    const overallDeadlineMs = Date.now() + params.timeoutMs;
    const failoverHops: FailoverHop[] = [];
    const attemptErrors: string[] = [];

    for (const candidate of orderedAccounts) {
      const remainingBeforeAttemptMs = overallDeadlineMs - Date.now();
      if (remainingBeforeAttemptMs < MIN_REMAINING_ATTEMPT_MS) {
        attemptErrors.push(
          "- Đã hết tổng quỹ thời gian chờ (timeout_seconds) khi chuyển đổi dự phòng."
        );
        break;
      }

      const primaryModel = this.assertSafeModelSlug(
        validatedExplicitModel ?? candidate.preferredModel ?? state.defaultModel
      );

      const candidateOutcome = await this.runWithAccountLock(
        candidate.alias,
        async () => {
          const attemptStartMs = Date.now();
          const authMtimeMs =
            AccountPoolManager.getAuthFileMtimeMs(candidate.codexHomePath) ?? 0;

          let existingSession: CodexSessionEntry | null = null;
          if (enablePersistentSession) {
            if (params.newSession) {
              this.sessions.delete(
                this.buildSessionKey(
                  candidate.alias,
                  canonicalWorkspace,
                  primaryModel
                )
              );
            } else {
              existingSession = this.getReusableSession(
                candidate.alias,
                canonicalWorkspace,
                primaryModel,
                authMtimeMs
              );
            }
          }

          const initialSessionMode:
            | { kind: "ephemeral" }
            | { kind: "new_persistent" }
            | { kind: "resume"; threadId: string } = !enablePersistentSession
            ? { kind: "ephemeral" }
            : existingSession
              ? { kind: "resume", threadId: existingSession.threadId }
              : { kind: "new_persistent" };

          const firstBudgetMs = Math.max(
            overallDeadlineMs - attemptStartMs,
            MIN_REMAINING_ATTEMPT_MS
          );

          let firstTry = await this.invokeSingleAttempt({
            execSpec,
            account: candidate,
            model: primaryModel,
            effort: effectiveEffort,
            workingDir: params.workingDir,
            timeoutMs: firstBudgetMs,
            sessionMode: initialSessionMode,
            buildArgs: params.buildArgs,
          });

          let usedResumedSession = initialSessionMode.kind === "resume";
          let baseCumulativeUsage = existingSession?.lastCumulativeUsage ?? null;
          let accumulatedDurationMs = firstTry.durationMs;

          const getRawCumulative = (
            attempt: { tokenUsage: TokenUsageMetrics; lastTurnUsage: TokenUsageMetrics | null }
          ): TokenUsageMetrics =>
            attempt.lastTurnUsage && hasNonZeroUsage(attempt.lastTurnUsage)
              ? attempt.lastTurnUsage
              : attempt.tokenUsage;

          let accumulatedUsage = usedResumedSession
            ? computeIncrementalTokenUsage(
                getRawCumulative(firstTry),
                baseCumulativeUsage
              )
            : firstTry.tokenUsage;

          // Auto-recover cleanly if a resumed thread rollout was pruned/corrupted on disk
          if (
            !firstTry.isSuccess &&
            initialSessionMode.kind === "resume" &&
            (firstTry.failure.kind === "PROCESS_ERROR" ||
              firstTry.failure.kind === "MODEL_UNSUPPORTED")
          ) {
            // Always evict broken session even if remaining timeout budget is too small to retry
            this.sessions.delete(
              this.buildSessionKey(
                candidate.alias,
                canonicalWorkspace,
                primaryModel
              )
            );
            existingSession = null;
            usedResumedSession = false;
            baseCumulativeUsage = null;

            const remainingAfterResumeMs = overallDeadlineMs - Date.now();
            if (remainingAfterResumeMs >= MIN_REMAINING_ATTEMPT_MS) {
              const freshRetry = await this.invokeSingleAttempt({
                execSpec,
                account: candidate,
                model: primaryModel,
                effort: effectiveEffort,
                workingDir: params.workingDir,
                timeoutMs: remainingAfterResumeMs,
                sessionMode: { kind: "new_persistent" },
                buildArgs: params.buildArgs,
              });
              accumulatedDurationMs += freshRetry.durationMs;
              accumulatedUsage = addTokenUsage(
                accumulatedUsage,
                freshRetry.tokenUsage
              );
              firstTry = freshRetry;
            }
          }

          if (firstTry.isSuccess) {
            this.invalidateQuotaCache(candidate.alias);
            const rawCum = getRawCumulative(firstTry);
            const incrementalUsage = usedResumedSession
              ? computeIncrementalTokenUsage(rawCum, baseCumulativeUsage)
              : accumulatedUsage;
            const resolvedThreadId =
              firstTry.threadId ?? existingSession?.threadId ?? null;

            if (enablePersistentSession && resolvedThreadId) {
              const nextBaseline = hasNonZeroUsage(rawCum)
                ? rawCum
                : (baseCumulativeUsage ?? createZeroTokenUsage());
              this.saveSessionEntry({
                threadId: resolvedThreadId,
                accountAlias: candidate.alias,
                workspaceKey: canonicalWorkspace,
                model: primaryModel,
                authMtimeMs,
                turnCount: (existingSession?.turnCount ?? 0) + 1,
                lastUsedAtMs: Date.now(),
                lastCumulativeUsage: nextBaseline,
              });
            }

            this.pool.recordSuccess(candidate.alias, new Date(), {
              model: primaryModel,
              reasoningEffort: effectiveEffort,
              kind: params.activityKind,
              durationMs: accumulatedDurationMs,
              usage: incrementalUsage,
              note: usedResumedSession ? "Nối phiên (cache)" : undefined,
            });
            return {
              kind: "SUCCESS" as const,
              outputText: firstTry.outputText,
              usedModel: primaryModel,
              durationMs: accumulatedDurationMs,
              tokenUsage: incrementalUsage,
              resumedSession: usedResumedSession,
              sessionThreadId: resolvedThreadId,
            };
          }

          if (
            usedResumedSession &&
            existingSession &&
            hasNonZeroUsage(getRawCumulative(firstTry))
          ) {
            existingSession.lastCumulativeUsage = getRawCumulative(firstTry);
            existingSession.lastUsedAtMs = Date.now();
          }

          let finalClassification = firstTry.failure;

          const remainingForDowngradeMs = overallDeadlineMs - Date.now();
          if (
            !isExplicitModel &&
            firstTry.failure.kind === "MODEL_UNSUPPORTED" &&
            primaryModel !== TIER_FALLBACK_MODEL &&
            remainingForDowngradeMs >= MIN_REMAINING_ATTEMPT_MS
          ) {
            const downgradeMode:
              | { kind: "ephemeral" }
              | { kind: "new_persistent" } = enablePersistentSession
              ? { kind: "new_persistent" }
              : { kind: "ephemeral" };

            const downgradeTry = await this.invokeSingleAttempt({
              execSpec,
              account: candidate,
              model: TIER_FALLBACK_MODEL,
              effort: effectiveEffort,
              workingDir: params.workingDir,
              timeoutMs: remainingForDowngradeMs,
              sessionMode: downgradeMode,
              buildArgs: params.buildArgs,
            });

            accumulatedDurationMs += downgradeTry.durationMs;
            accumulatedUsage = addTokenUsage(
              accumulatedUsage,
              downgradeTry.tokenUsage
            );

            if (downgradeTry.isSuccess) {
              this.invalidateQuotaCache(candidate.alias);
              if (enablePersistentSession && downgradeTry.threadId) {
                this.saveSessionEntry({
                  threadId: downgradeTry.threadId,
                  accountAlias: candidate.alias,
                  workspaceKey: canonicalWorkspace,
                  model: TIER_FALLBACK_MODEL,
                  authMtimeMs,
                  turnCount: 1,
                  lastUsedAtMs: Date.now(),
                  lastCumulativeUsage: downgradeTry.tokenUsage,
                });
              }
              this.pool.recordSuccess(candidate.alias, new Date(), {
                model: TIER_FALLBACK_MODEL,
                reasoningEffort: effectiveEffort,
                kind: params.activityKind,
                durationMs: accumulatedDurationMs,
                usage: accumulatedUsage,
                note: `Tự hạ cấp từ ${primaryModel}`,
              });
              return {
                kind: "SUCCESS" as const,
                outputText: downgradeTry.outputText,
                usedModel: TIER_FALLBACK_MODEL,
                durationMs: accumulatedDurationMs,
                tokenUsage: accumulatedUsage,
                resumedSession: false,
                sessionThreadId: downgradeTry.threadId ?? null,
              };
            }
            finalClassification = downgradeTry.failure;
          }

          if (
            finalClassification.kind === "AUTH_EXPIRED" ||
            finalClassification.kind === "RATE_LIMIT"
          ) {
            this.invalidateQuotaCache(candidate.alias);
          }
          if (finalClassification.kind === "AUTH_EXPIRED") {
            this.resetSessions(candidate.alias);
          }
          this.pool.recordFailure(
            candidate.alias,
            finalClassification.kind,
            finalClassification.summary,
            new Date(),
            attemptStartMs,
            {
              model: primaryModel,
              reasoningEffort: effectiveEffort,
              kind: params.activityKind,
              durationMs: accumulatedDurationMs,
              usage: accumulatedUsage,
            }
          );

          return {
            kind: "FAILED" as const,
            failure: finalClassification,
          };
        }
      );

      if (candidateOutcome.kind === "SUCCESS") {
        return {
          outputText: candidateOutcome.outputText,
          executedAccount: candidate.alias,
          executedModel: candidateOutcome.usedModel,
          reasoningEffort: effectiveEffort,
          durationMs: candidateOutcome.durationMs,
          tokenUsage: candidateOutcome.tokenUsage,
          resumedSession: candidateOutcome.resumedSession,
          sessionThreadId: candidateOutcome.sessionThreadId,
          failoverHops,
        };
      }

      attemptErrors.push(
        `- [${candidate.alias}]: ${candidateOutcome.failure.summary}`
      );

      if (candidateOutcome.failure.kind === "TIMEOUT") {
        break;
      }

      failoverHops.push({
        fromAlias: candidate.alias,
        reasonKind: candidateOutcome.failure.kind,
        reasonSummary: candidateOutcome.failure.summary,
      });
    }

    const needsLoginHint = failoverHops.some(
      (hop) => hop.reasonKind === "AUTH_EXPIRED"
    );
    const recoveryAdvice = needsLoginHint
      ? '\n\nHướng xử lý ngay: Mở bảng điều khiển `ChatGPT & Codex` hoặc gọi `codex_account_manage` với `action: "login_browser"` để đăng nhập lại.'
      : "";

    throw new Error(
      `Không thể hoàn tất yêu cầu qua dàn tài khoản ChatGPT:\n${attemptErrors.join("\n")}${recoveryAdvice}`
    );
  }

  private async invokeSingleAttempt(params: {
    execSpec: { executablePath: string; prefixArgs: string[] };
    account: AccountRecord;
    model: string;
    effort: ReasoningEffort;
    workingDir: string;
    timeoutMs: number;
    sessionMode:
      | { kind: "ephemeral" }
      | { kind: "new_persistent" }
      | { kind: "resume"; threadId: string };
    buildArgs: (
      effectiveModel: string,
      effectiveEffort: ReasoningEffort,
      outputFilePath: string,
      sessionMode:
        | { kind: "ephemeral" }
        | { kind: "new_persistent" }
        | { kind: "resume"; threadId: string }
    ) => { cliArgs: string[]; stdinPrompt: string | null };
  }): Promise<
    | {
        isSuccess: true;
        outputText: string;
        durationMs: number;
        tokenUsage: TokenUsageMetrics;
        lastTurnUsage: TokenUsageMetrics | null;
        threadId: string | null;
      }
    | {
        isSuccess: false;
        failure: FailureClassification;
        durationMs: number;
        tokenUsage: TokenUsageMetrics;
        lastTurnUsage: TokenUsageMetrics | null;
      }
  > {
    const startMs = Date.now();
    const outputFilePath = path.join(
      os.tmpdir(),
      `codex-msg-${crypto.randomUUID()}.md`
    );
    const { cliArgs, stdinPrompt } = params.buildArgs(
      params.model,
      params.effort,
      outputFilePath,
      params.sessionMode
    );

    const outcome = await this.executor({
      executablePath: params.execSpec.executablePath,
      prefixArgs: params.execSpec.prefixArgs,
      cliArgs,
      codexHomePath: params.account.codexHomePath,
      workingDir: params.workingDir,
      stdinPrompt,
      outputFilePath,
      timeoutMs: params.timeoutMs,
    });

    const durationMs = Date.now() - startMs;
    const tokenUsage = outcome.tokenUsage ?? createZeroTokenUsage();
    const lastTurnUsage = outcome.lastTurnUsage ?? null;
    const cleanStdout = stripAnsiCodes(outcome.stdoutText).trim();
    const finalReply = outcome.lastMessageText ?? cleanStdout;

    if (outcome.exitCode === 0 && finalReply.length > 0) {
      return {
        isSuccess: true,
        outputText: finalReply,
        durationMs,
        tokenUsage,
        lastTurnUsage,
        threadId: outcome.threadId ?? null,
      };
    }

    const combinedRaw = `${outcome.stdoutText}\n${outcome.stderrText}`;
    const failure = classifyCodexFailure(
      combinedRaw,
      outcome.exitCode === 0 ? 1 : outcome.exitCode,
      outcome.didTimeout
    );

    return {
      isSuccess: false,
      failure,
      durationMs,
      tokenUsage,
      lastTurnUsage,
    };
  }

  private clampTimeoutMs(
    timeoutSeconds: number | undefined,
    fallbackSec: number
  ): number {
    const sec = timeoutSeconds ?? fallbackSec;
    const clamped = Math.min(Math.max(sec, 15), 600);
    return clamped * 1000;
  }

  private buildNativeReviewScopeArgs(options: CodexReviewOptions): string[] {
    if (options.scope === "base_branch") {
      const branch = options.baseBranch?.trim() || "develop";
      if (!SAFE_BRANCH_REGEX.test(branch)) {
        throw new Error(`Tên nhánh Git '${branch}' không hợp lệ.`);
      }
      return ["--base", branch];
    }
    if (options.scope === "commit") {
      const sha = options.commitSha?.trim();
      if (!sha || !SAFE_COMMIT_SHA_REGEX.test(sha)) {
        throw new Error(
          "Mã commit_sha không hợp lệ (chỉ chấp nhận chuỗi hex 4-64 ký tự)."
        );
      }
      return ["--commit", sha];
    }
    return ["--uncommitted"];
  }

  private describeGitReviewTarget(options: CodexReviewOptions): string {
    if (options.scope === "base_branch") {
      const branch = options.baseBranch?.trim() || "develop";
      if (!SAFE_BRANCH_REGEX.test(branch)) {
        throw new Error(`Tên nhánh Git '${branch}' không hợp lệ.`);
      }
      return `Tất cả thay đổi trên nhánh hiện tại so với nhánh gốc '${branch}' (git diff ${branch}...HEAD)`;
    }
    if (options.scope === "commit") {
      const sha = options.commitSha?.trim();
      if (!sha || !SAFE_COMMIT_SHA_REGEX.test(sha)) {
        throw new Error(
          "Mã commit_sha không hợp lệ (chỉ chấp nhận chuỗi hex 4-64 ký tự)."
        );
      }
      return `Commit cụ thể '${sha}' (git show ${sha})`;
    }
    return "Toàn bộ thay đổi chưa commit trên working tree (staged, unstaged và tệp mới)";
  }
}
