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

const MAX_CAPTURED_STREAM_CHARS = 512 * 1024;
const QUOTA_CACHE_TTL_MS = 60_000;
const QUOTA_ERROR_CACHE_TTL_MS = 15_000;
const activeRunnerChildren = new Set<ChildProcess>();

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

export const defaultCodexQuotaFetcher: CodexQuotaFetcherFn = async (
  invocation: CodexQuotaFetchInvocation
): Promise<AccountQuotaSnapshot | null> => {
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

  return await new Promise<AccountQuotaSnapshot | null>((resolve) => {
    let isSettled = false;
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
          if (!msg.error) accountResult = msg.result;
        } else if (msg.id === 3) {
          gotRateLimits = true;
          if (!msg.error) rateLimitsResult = msg.result;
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
      activeRunnerChildren.delete(child);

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
      }

      resolve(
        parseCodexQuotaPayload(accountResult, rateLimitsResult, usageResult, new Date())
      );
    };

    const timeoutHandle = setTimeout(() => {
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
      if (pendingLine.length > MAX_CAPTURED_STREAM_CHARS) {
        pendingLine = "";
        return;
      }

      let newlineIdx = pendingLine.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = pendingLine.slice(0, newlineIdx);
        pendingLine = pendingLine.slice(newlineIdx + 1);
        if (processLine(line)) {
          return;
        }
        newlineIdx = pendingLine.indexOf("\n");
      }
    });

    child.on("error", () => {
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
            clientInfo: { name: "chatgpt-codex-mcp-bridge", version: "2.2.0" },
            capabilities: { experimentalApi: true },
          },
        })}\n`
      );
    } catch {
      finish(false);
    }
  });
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
  lastAgentMessage: string | null;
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

  if (event.type === "turn.completed" && event.usage) {
    const safeInt = (val: unknown): number =>
      typeof val === "number" && Number.isFinite(val) && val >= 0
        ? Math.round(val)
        : 0;
    acc.tokenUsage = addTokenUsage(acc.tokenUsage, {
      inputTokens: safeInt(event.usage.input_tokens),
      cachedInputTokens: safeInt(event.usage.cached_input_tokens),
      cacheWriteInputTokens: safeInt(event.usage.cache_write_input_tokens),
      outputTokens: safeInt(event.usage.output_tokens),
      reasoningOutputTokens: safeInt(event.usage.reasoning_output_tokens),
    });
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
      lastAgentMessage: null,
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

export class CodexRunner {
  private readonly pool: AccountPoolManager;
  private readonly executor: ProcessExecutorFn;
  private readonly customBinaryPath?: string;
  private readonly getExtraProtectedDirs: () => string[];
  private readonly quotaFetcher: CodexQuotaFetcherFn;
  private readonly accountQueues = new Map<string, Promise<void>>();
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
    quotaFetcher: CodexQuotaFetcherFn = defaultCodexQuotaFetcher
  ) {
    this.pool = pool;
    this.executor = executor;
    this.customBinaryPath = customBinaryPath;
    this.getExtraProtectedDirs = getExtraProtectedDirs;
    this.quotaFetcher = quotaFetcher;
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
    forceRefresh = false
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

  public async runAsk(
    options: CodexAskOptions,
    activityKind: ActivityKind = "ask"
  ): Promise<CodexRunSuccess> {
    const promptText = options.prompt.trim();
    if (promptText.length === 0) {
      throw new Error("Nội dung câu hỏi (prompt) không được để trống.");
    }

    const validWorkspace =
      this.validateWorkspaceDirectory(options.workspaceDir, false) ??
      getIsolatedFallbackWorkingDir();
    const validImages = this.validateImagePaths(options.imagePaths);
    const timeoutMs = this.clampTimeoutMs(options.timeoutSeconds, 240);

    return await this.executeWithFailover({
      activityKind,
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
          "--skip-git-repo-check",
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
        ];

        for (const imgPath of validImages) {
          args.push("-i", imgPath);
        }

        args.push("-");
        return { cliArgs: args, stdinPrompt: promptText };
      },
    });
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
    defaultModel: string
  ): Promise<{
    status: "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
    detail: string;
  }> {
    if (!AccountPoolManager.hasAuthFileOnDisk(account.codexHomePath)) {
      return {
        status: "AUTH_EXPIRED",
        detail: "Chưa có tệp phiên đăng nhập (auth.json).",
      };
    }

    const execSpec = this.getExecutableSpec();
    const rawCandidateModel =
      account.preferredModel ?? (defaultModel || "gpt-6-luna");
    const probeModel = SAFE_MODEL_REGEX.test(rawCandidateModel)
      ? rawCandidateModel
      : "gpt-6-luna";
    const isolatedWorkingDir = getIsolatedFallbackWorkingDir();

    return await this.runWithAccountLock(account.alias, async () => {
      const attemptStartMs = Date.now();
      const outputFilePath = path.join(
        os.tmpdir(),
        `codex-probe-${crypto.randomUUID()}.txt`
      );

      const outcome = await this.executor({
        executablePath: execSpec.executablePath,
        prefixArgs: execSpec.prefixArgs,
        codexHomePath: account.codexHomePath,
        workingDir: isolatedWorkingDir,
        outputFilePath,
        stdinPrompt: "Reply with the exact word OK.",
        timeoutMs: 25000,
        cliArgs: [
          "exec",
          "-s",
          "read-only",
          "--ephemeral",
          "--ignore-user-config",
          "--skip-git-repo-check",
          "--json",
          "-C",
          isolatedWorkingDir,
          "-m",
          probeModel,
          "-c",
          'cli_auth_credentials_store="file"',
          "-c",
          'model_reasoning_effort="low"',
          "-o",
          outputFilePath,
          "-",
        ],
      });

      const durationMs = Date.now() - attemptStartMs;
      const usage = outcome.tokenUsage ?? createZeroTokenUsage();

      if (outcome.exitCode === 0) {
        this.invalidateQuotaCache(account.alias);
        this.pool.recordSuccess(account.alias, new Date(), {
          model: probeModel,
          reasoningEffort: "low",
          kind: "probe",
          durationMs,
          usage,
          note: "Kiểm tra kết nối sống OK",
        });
        return {
          status: "OK" as const,
          detail: `Kết nối tốt (${probeModel}, ${(durationMs / 1000).toFixed(1)}s)`,
        };
      }

      const combined = `${outcome.stdoutText}\n${outcome.stderrText}`;
      const failure = classifyCodexFailure(
        combined,
        outcome.exitCode,
        outcome.didTimeout
      );
      if (failure.kind === "AUTH_EXPIRED" || failure.kind === "RATE_LIMIT") {
        this.invalidateQuotaCache(account.alias);
      }
      this.pool.recordFailure(
        account.alias,
        failure.kind,
        failure.summary,
        new Date(),
        attemptStartMs,
        {
          model: probeModel,
          reasoningEffort: "low",
          kind: "probe",
          durationMs,
          usage,
        }
      );

      if (failure.kind === "AUTH_EXPIRED") {
        return { status: "AUTH_EXPIRED" as const, detail: failure.summary };
      }
      if (failure.kind === "RATE_LIMIT") {
        return { status: "RATE_LIMIT" as const, detail: failure.summary };
      }
      return { status: "ERROR" as const, detail: failure.summary };
    });
  }

  private async executeWithFailover(params: {
    activityKind: ActivityKind;
    requestedAccount?: string;
    requestedModel?: string;
    requestedEffort?: ReasoningEffort;
    workingDir: string;
    timeoutMs: number;
    buildArgs: (
      effectiveModel: string,
      effectiveEffort: ReasoningEffort,
      outputFilePath: string
    ) => { cliArgs: string[]; stdinPrompt: string | null };
  }): Promise<CodexRunSuccess> {
    const execSpec = this.getExecutableSpec();
    const { state, orderedAccounts } = this.pool.selectExecutionCandidates(
      params.requestedAccount
    );

    const effectiveEffort: ReasoningEffort =
      params.requestedEffort ?? state.defaultReasoningEffort;
    const isExplicitModel = Boolean(
      params.requestedModel && params.requestedModel.trim().length > 0
    );
    const validatedExplicitModel = isExplicitModel
      ? this.assertSafeModelSlug(params.requestedModel!)
      : null;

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
          const firstBudgetMs = Math.max(
            overallDeadlineMs - attemptStartMs,
            MIN_REMAINING_ATTEMPT_MS
          );

          const firstTry = await this.invokeSingleAttempt({
            execSpec,
            account: candidate,
            model: primaryModel,
            effort: effectiveEffort,
            workingDir: params.workingDir,
            timeoutMs: firstBudgetMs,
            buildArgs: params.buildArgs,
          });

          if (firstTry.isSuccess) {
            this.invalidateQuotaCache(candidate.alias);
            this.pool.recordSuccess(candidate.alias, new Date(), {
              model: primaryModel,
              reasoningEffort: effectiveEffort,
              kind: params.activityKind,
              durationMs: firstTry.durationMs,
              usage: firstTry.tokenUsage,
            });
            return {
              kind: "SUCCESS" as const,
              outputText: firstTry.outputText,
              usedModel: primaryModel,
              durationMs: firstTry.durationMs,
              tokenUsage: firstTry.tokenUsage,
            };
          }

          let finalClassification = firstTry.failure;
          let accumulatedDurationMs = firstTry.durationMs;
          let accumulatedUsage = firstTry.tokenUsage;

          const remainingForDowngradeMs = overallDeadlineMs - Date.now();
          if (
            !isExplicitModel &&
            firstTry.failure.kind === "MODEL_UNSUPPORTED" &&
            primaryModel !== TIER_FALLBACK_MODEL &&
            remainingForDowngradeMs >= MIN_REMAINING_ATTEMPT_MS
          ) {
            const downgradeTry = await this.invokeSingleAttempt({
              execSpec,
              account: candidate,
              model: TIER_FALLBACK_MODEL,
              effort: effectiveEffort,
              workingDir: params.workingDir,
              timeoutMs: remainingForDowngradeMs,
              buildArgs: params.buildArgs,
            });

            accumulatedDurationMs += downgradeTry.durationMs;
            accumulatedUsage = addTokenUsage(
              accumulatedUsage,
              downgradeTry.tokenUsage
            );

            if (downgradeTry.isSuccess) {
              this.invalidateQuotaCache(candidate.alias);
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
    buildArgs: (
      effectiveModel: string,
      effectiveEffort: ReasoningEffort,
      outputFilePath: string
    ) => { cliArgs: string[]; stdinPrompt: string | null };
  }): Promise<
    | {
        isSuccess: true;
        outputText: string;
        durationMs: number;
        tokenUsage: TokenUsageMetrics;
      }
    | {
        isSuccess: false;
        failure: FailureClassification;
        durationMs: number;
        tokenUsage: TokenUsageMetrics;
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
      outputFilePath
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
    const cleanStdout = stripAnsiCodes(outcome.stdoutText).trim();
    const finalReply = outcome.lastMessageText ?? cleanStdout;

    if (outcome.exitCode === 0 && finalReply.length > 0) {
      return {
        isSuccess: true,
        outputText: finalReply,
        durationMs,
        tokenUsage,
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
