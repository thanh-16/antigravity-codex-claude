import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extractBrowserOAuthUrl,
  extractDeviceAuthChallenge,
  stripAnsiCodes,
} from "./error-classifier.js";
import { buildFilteredChildEnv } from "./path-guard.js";
import type {
  AccountHealthEntry,
  AccountRecord,
  ActivityKind,
  FailureKind,
  LoginLaunchResult,
  ModelCatalogEntry,
  PanelSnapshotPayload,
  PoolState,
  ReasoningEffort,
  ResolvedBinary,
  RoutingStrategy,
  TokenUsageMetrics,
  UsageActivityEntry,
} from "./types.js";

const VALID_ALIAS_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_MODEL_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const VALID_EFFORTS: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const DEFAULT_ALIAS = "default";
const DEFAULT_MODEL = "gpt-6.3-astra";
const DEFAULT_EFFORT: ReasoningEffort = "medium";
const DEFAULT_COOLDOWN_MINUTES = 30;
const MAX_RECENT_ACTIVITY = 30;

const FALLBACK_MODEL_CATALOG: ModelCatalogEntry[] = [
  {
    slug: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    slug: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    slug: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    defaultEffort: "medium",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    slug: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high", "xhigh"],
  },
  {
    slug: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    defaultEffort: "low",
    supportedEfforts: ["low", "medium", "high"],
  },
];

export function createZeroTokenUsage(): TokenUsageMetrics {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
  };
}

export function normalizeTokenUsage(
  raw: Partial<TokenUsageMetrics> | undefined
): TokenUsageMetrics {
  const safeNum = (val: unknown): number =>
    typeof val === "number" && Number.isFinite(val) && val >= 0
      ? Math.round(val)
      : 0;
  return {
    inputTokens: safeNum(raw?.inputTokens),
    cachedInputTokens: safeNum(raw?.cachedInputTokens),
    cacheWriteInputTokens: safeNum(raw?.cacheWriteInputTokens),
    outputTokens: safeNum(raw?.outputTokens),
    reasoningOutputTokens: safeNum(raw?.reasoningOutputTokens),
  };
}

export function addTokenUsage(
  base: TokenUsageMetrics,
  delta: TokenUsageMetrics
): TokenUsageMetrics {
  return {
    inputTokens: base.inputTokens + delta.inputTokens,
    cachedInputTokens: base.cachedInputTokens + delta.cachedInputTokens,
    cacheWriteInputTokens: base.cacheWriteInputTokens + delta.cacheWriteInputTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    reasoningOutputTokens: base.reasoningOutputTokens + delta.reasoningOutputTokens,
  };
}

function normalizeEffort(value: unknown, fallback: ReasoningEffort): ReasoningEffort {
  if (typeof value === "string" && VALID_EFFORTS.has(value)) {
    return value as ReasoningEffort;
  }
  return fallback;
}

export interface AccountPoolPaths {
  poolDir: string;
  poolFilePath: string;
  defaultCodexHomePath: string;
}

export interface RecordedRunDetail {
  model: string;
  reasoningEffort: ReasoningEffort;
  kind: ActivityKind;
  durationMs: number;
  usage: TokenUsageMetrics;
  note?: string | null;
}

export class AccountPoolManager {
  private readonly paths: AccountPoolPaths;
  private readonly pendingLogins = new Map<
    string,
    { child: ChildProcess; mode: "device" | "browser" }
  >();

  public constructor(customPaths?: Partial<AccountPoolPaths>) {
    const homeDir = os.homedir();
    const envPoolDir = process.env.CODEX_ACCOUNTS_DIR?.trim();
    const envDefaultHome = process.env.CODEX_DEFAULT_HOME_DIR?.trim();

    const poolDir =
      customPaths?.poolDir ??
      (envPoolDir && envPoolDir.length > 0
        ? path.resolve(envPoolDir)
        : path.join(homeDir, ".codex-accounts"));

    const defaultCodexHomePath =
      customPaths?.defaultCodexHomePath ??
      (envDefaultHome && envDefaultHome.length > 0
        ? path.resolve(envDefaultHome)
        : path.join(homeDir, ".codex"));

    this.paths = {
      poolDir,
      poolFilePath: customPaths?.poolFilePath ?? path.join(poolDir, "pool.json"),
      defaultCodexHomePath,
    };
  }

  public getPoolPaths(): AccountPoolPaths {
    return this.paths;
  }

  public static validateAlias(rawAlias: string): string {
    const normalized = rawAlias.trim().toLowerCase();
    if (!VALID_ALIAS_REGEX.test(normalized)) {
      throw new Error(
        `Tên định danh tài khoản '${rawAlias}' không hợp lệ. Chỉ dùng chữ thường, số, gạch ngang hoặc gạch dưới (1-32 ký tự, ví dụ: 'business-2', 'plus-ca-nhan').`
      );
    }
    return normalized;
  }

  public static isValidModelSlug(modelSlug: string): boolean {
    return VALID_MODEL_SLUG_REGEX.test(modelSlug.trim());
  }

  public loadState(nowUtc: Date = new Date()): PoolState {
    fs.mkdirSync(this.paths.poolDir, { recursive: true, mode: 0o700 });

    let state: PoolState;
    if (fs.existsSync(this.paths.poolFilePath)) {
      try {
        const rawJson = fs.readFileSync(this.paths.poolFilePath, "utf8");
        const parsed = JSON.parse(rawJson) as Partial<PoolState>;
        state = this.normalizeLoadedState(parsed);
      } catch {
        const backupPath = `${this.paths.poolFilePath}.corrupt.${Date.now()}.bak`;
        try {
          fs.renameSync(this.paths.poolFilePath, backupPath);
        } catch {
          // Ignore backup rename failure if file vanished concurrently
        }
        state = this.createInitialState();
        this.saveState(state);
      }
    } else {
      state = this.createInitialState();
      this.saveState(state);
    }

    const didClearCooldown = this.clearExpiredCooldownsInPlace(state, nowUtc);
    if (didClearCooldown) {
      this.saveState(state);
    }

    return state;
  }

  public saveState(state: PoolState): void {
    fs.mkdirSync(this.paths.poolDir, { recursive: true, mode: 0o700 });
    const tempFile = `${this.paths.poolFilePath}.tmp.${crypto.randomUUID()}`;
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    fs.writeFileSync(tempFile, serialized, { encoding: "utf8", mode: 0o600 });

    let lastRenameError: unknown = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tempFile, this.paths.poolFilePath);
        return;
      } catch (renameErr: unknown) {
        lastRenameError = renameErr;
        const code = (renameErr as NodeJS.ErrnoException)?.code;
        if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") {
          break;
        }
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          20 * (attempt + 1)
        );
      }
    }

    try {
      if (fs.existsSync(tempFile)) {
        fs.unlinkSync(tempFile);
      }
    } catch {
      // Ignore temp cleanup failure
    }
    throw lastRenameError instanceof Error
      ? lastRenameError
      : new Error("Không thể ghi tệp cấu hình pool.json.");
  }

  private static killLoginChildTree(child: ChildProcess): void {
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
        // Fallback to direct kill
      }
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore if already exited
    }
  }

  public shutdownAllPendingLogins(): void {
    for (const [alias, entry] of this.pendingLogins.entries()) {
      if (!entry.child.killed) {
        AccountPoolManager.killLoginChildTree(entry.child);
      }
      this.pendingLogins.delete(alias);
    }
  }

  private createInitialState(): PoolState {
    const defaultRecord: AccountRecord = {
      alias: DEFAULT_ALIAS,
      label: "Tài khoản ChatGPT mặc định (.codex)",
      codexHomePath: this.paths.defaultCodexHomePath,
      isDefaultHome: true,
      isEnabled: true,
      preferredModel: null,
      cooldownUntilUtc: null,
      isAuthExpired: false,
      lastErrorSummary: null,
      lastUsedUtc: null,
      totalCalls: 0,
      totalFailures: 0,
      tokenUsage: createZeroTokenUsage(),
    };

    return {
      schemaVersion: 2,
      strategy: "auto-failover",
      activeAccount: DEFAULT_ALIAS,
      roundRobinCursor: 0,
      defaultModel: DEFAULT_MODEL,
      defaultReasoningEffort: DEFAULT_EFFORT,
      cooldownMinutesOnRateLimit: DEFAULT_COOLDOWN_MINUTES,
      reuseSessions: true,
      fastMode: false,
      accounts: [defaultRecord],
      recentActivity: [],
    };
  }

  private normalizeLoadedState(parsed: Partial<PoolState>): PoolState {
    const initial = this.createInitialState();
    const rawAccounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
    const loadedAccounts = rawAccounts
      .filter(
        (item): item is AccountRecord =>
          Boolean(item) &&
          typeof item.alias === "string" &&
          VALID_ALIAS_REGEX.test(item.alias) &&
          typeof item.codexHomePath === "string" &&
          item.codexHomePath.trim().length > 0
      )
      .map((item) => ({
        ...item,
        preferredModel:
          item.preferredModel && AccountPoolManager.isValidModelSlug(item.preferredModel)
            ? item.preferredModel.trim()
            : null,
        tokenUsage: normalizeTokenUsage(item.tokenUsage),
      }));

    const hasDefault = loadedAccounts.some((item) => item.alias === DEFAULT_ALIAS);
    const mergedAccounts = hasDefault
      ? loadedAccounts
      : [initial.accounts[0]!, ...loadedAccounts];

    const strategy: RoutingStrategy =
      parsed.strategy === "round-robin" || parsed.strategy === "pinned"
        ? parsed.strategy
        : "auto-failover";

    const effort = normalizeEffort(parsed.defaultReasoningEffort, DEFAULT_EFFORT);
    const activeExists = mergedAccounts.some(
      (item) => item.alias === parsed.activeAccount
    );

    const candidateDefaultModel =
      typeof parsed.defaultModel === "string" &&
      AccountPoolManager.isValidModelSlug(parsed.defaultModel)
        ? parsed.defaultModel.trim()
        : DEFAULT_MODEL;

    const rawActivity = Array.isArray(parsed.recentActivity)
      ? parsed.recentActivity
      : [];
    const normalizedActivity: UsageActivityEntry[] = rawActivity
      .filter((entry) => Boolean(entry) && typeof entry.accountAlias === "string")
      .slice(0, MAX_RECENT_ACTIVITY)
      .map((entry) => ({
        id: typeof entry.id === "string" ? entry.id : crypto.randomUUID(),
        timestampUtc:
          typeof entry.timestampUtc === "string"
            ? entry.timestampUtc
            : new Date().toISOString(),
        accountAlias: entry.accountAlias,
        model: typeof entry.model === "string" ? entry.model : candidateDefaultModel,
        reasoningEffort: normalizeEffort(entry.reasoningEffort, DEFAULT_EFFORT),
        kind:
          entry.kind === "review" || entry.kind === "probe" ? entry.kind : "ask",
        durationMs: typeof entry.durationMs === "number" ? entry.durationMs : 0,
        usage: normalizeTokenUsage(entry.usage),
        status: entry.status === "FAILED" ? "FAILED" : "OK",
        note: typeof entry.note === "string" ? entry.note.slice(0, 200) : null,
      }));

    return {
      schemaVersion: 2,
      strategy,
      activeAccount:
        activeExists && parsed.activeAccount ? parsed.activeAccount : DEFAULT_ALIAS,
      roundRobinCursor:
        typeof parsed.roundRobinCursor === "number" && parsed.roundRobinCursor >= 0
          ? parsed.roundRobinCursor
          : 0,
      defaultModel: candidateDefaultModel,
      defaultReasoningEffort: effort,
      cooldownMinutesOnRateLimit:
        typeof parsed.cooldownMinutesOnRateLimit === "number" &&
        parsed.cooldownMinutesOnRateLimit >= 1
          ? parsed.cooldownMinutesOnRateLimit
          : DEFAULT_COOLDOWN_MINUTES,
      reuseSessions: parsed.reuseSessions !== false,
      fastMode: Boolean(parsed.fastMode),
      accounts: mergedAccounts,
      recentActivity: normalizedActivity,
    };
  }

  private clearExpiredCooldownsInPlace(state: PoolState, nowUtc: Date): boolean {
    let hasChanges = false;
    const nowMs = nowUtc.getTime();

    for (const account of state.accounts) {
      if (!account.cooldownUntilUtc) {
        continue;
      }
      const untilMs = Date.parse(account.cooldownUntilUtc);
      if (Number.isNaN(untilMs) || untilMs <= nowMs) {
        account.cooldownUntilUtc = null;
        hasChanges = true;
      }
    }

    return hasChanges;
  }

  public static hasAuthFileOnDisk(codexHomePath: string): boolean {
    return fs.existsSync(path.join(codexHomePath, "auth.json"));
  }

  public static getAuthFileMtimeMs(codexHomePath: string): number | null {
    const authPath = path.join(codexHomePath, "auth.json");
    try {
      if (fs.existsSync(authPath)) {
        return fs.statSync(authPath).mtimeMs;
      }
      return null;
    } catch {
      return null;
    }
  }

  public readAvailableModelCatalog(state: PoolState): ModelCatalogEntry[] {
    const candidateHomes: string[] = [];
    const primaryAcc = state.accounts.find((acc) => acc.alias === state.activeAccount);
    if (primaryAcc) {
      candidateHomes.push(primaryAcc.codexHomePath);
    }
    for (const acc of state.accounts) {
      if (!candidateHomes.includes(acc.codexHomePath)) {
        candidateHomes.push(acc.codexHomePath);
      }
    }

    for (const homeDir of candidateHomes) {
      const cachePath = path.join(homeDir, "models_cache.json");
      if (!fs.existsSync(cachePath)) {
        continue;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
          models?: Array<{
            slug?: string;
            display_name?: string;
            visibility?: string;
            default_reasoning_level?: string;
            supported_reasoning_levels?: Array<{ effort?: string }>;
          }>;
        };
        if (!Array.isArray(parsed.models) || parsed.models.length === 0) {
          continue;
        }
        const entries: ModelCatalogEntry[] = [];
        const seen = new Set<string>();
        for (const item of parsed.models) {
          if (
            !item.slug ||
            !AccountPoolManager.isValidModelSlug(item.slug) ||
            item.visibility === "hide" ||
            seen.has(item.slug)
          ) {
            continue;
          }
          seen.add(item.slug);
          const supported = Array.isArray(item.supported_reasoning_levels)
            ? item.supported_reasoning_levels
                .map((lvl) => lvl.effort)
                .filter(
                  (eff): eff is ReasoningEffort =>
                    typeof eff === "string" && VALID_EFFORTS.has(eff)
                )
            : [];

          entries.push({
            slug: item.slug,
            displayName: item.display_name?.trim() || item.slug,
            defaultEffort: normalizeEffort(
              item.default_reasoning_level,
              DEFAULT_EFFORT
            ),
            supportedEfforts:
              supported.length > 0 ? supported : ["low", "medium", "high", "xhigh"],
          });
        }
        if (entries.length > 0) {
          return entries;
        }
      } catch {
        // Continue to next account cache or built-in catalog
      }
    }

    return FALLBACK_MODEL_CATALOG;
  }

  public selectExecutionCandidates(
    requestedAccount?: string,
    nowUtc: Date = new Date()
  ): { state: PoolState; orderedAccounts: AccountRecord[] } {
    const state = this.loadState(nowUtc);

    if (requestedAccount && requestedAccount.trim().length > 0) {
      const normalized = AccountPoolManager.validateAlias(requestedAccount);
      const found = state.accounts.find((item) => item.alias === normalized);
      if (!found) {
        const knownAliases = state.accounts.map((item) => item.alias).join(", ");
        throw new Error(
          `Không tìm thấy tài khoản '${normalized}'. Các tài khoản hiện có: ${knownAliases}.`
        );
      }
      if (!found.isEnabled) {
        throw new Error(
          `Tài khoản '${normalized}' đang bị tạm tắt (disabled). Hãy bật lại bằng codex_account_manage.`
        );
      }
      return { state, orderedAccounts: [found] };
    }

    const enabledAccounts = state.accounts.filter((item) => item.isEnabled);
    if (enabledAccounts.length === 0) {
      throw new Error("Không có tài khoản ChatGPT nào đang bật trong dàn tài khoản.");
    }

    if (state.strategy === "pinned") {
      const pinned =
        enabledAccounts.find((item) => item.alias === state.activeAccount) ??
        enabledAccounts[0]!;
      return { state, orderedAccounts: [pinned] };
    }

    const isAccountReady = (account: AccountRecord): boolean => {
      const hasAuth = AccountPoolManager.hasAuthFileOnDisk(account.codexHomePath);
      const isCoolingDown = Boolean(account.cooldownUntilUtc);
      return hasAuth && !account.isAuthExpired && !isCoolingDown;
    };

    const readyAccounts = enabledAccounts.filter(isAccountReady);
    const degradedWithAuth = enabledAccounts.filter(
      (item) =>
        !isAccountReady(item) &&
        AccountPoolManager.hasAuthFileOnDisk(item.codexHomePath)
    );

    if (state.strategy === "round-robin" && readyAccounts.length > 0) {
      const startIndex = state.roundRobinCursor % readyAccounts.length;
      state.roundRobinCursor = (startIndex + 1) % readyAccounts.length;
      this.saveState(state);

      const rotatedReady = [
        ...readyAccounts.slice(startIndex),
        ...readyAccounts.slice(0, startIndex),
      ];
      return {
        state,
        orderedAccounts: [...rotatedReady, ...degradedWithAuth],
      };
    }

    const primaryReady = readyAccounts.filter(
      (item) => item.alias === state.activeAccount
    );
    const secondaryReady = readyAccounts.filter(
      (item) => item.alias !== state.activeAccount
    );
    const orderedAccounts = [
      ...primaryReady,
      ...secondaryReady,
      ...degradedWithAuth,
    ];

    if (orderedAccounts.length === 0) {
      throw new Error(
        "Chưa có tài khoản ChatGPT nào hoàn tất đăng nhập (thiếu auth.json). Hãy mở bảng điều khiển hoặc gọi codex_account_manage với action='login_browser' để đăng nhập."
      );
    }

    return { state, orderedAccounts };
  }

  public recordSuccess(
    alias: string,
    nowUtc: Date = new Date(),
    detail?: RecordedRunDetail
  ): void {
    const state = this.loadState(nowUtc);
    const target = state.accounts.find((item) => item.alias === alias);
    if (!target) {
      return;
    }
    target.totalCalls += 1;
    target.lastUsedUtc = nowUtc.toISOString();
    target.isAuthExpired = false;
    target.cooldownUntilUtc = null;
    target.lastErrorSummary = null;

    if (detail) {
      target.tokenUsage = addTokenUsage(target.tokenUsage, detail.usage);
      state.recentActivity.unshift({
        id: crypto.randomUUID(),
        timestampUtc: nowUtc.toISOString(),
        accountAlias: alias,
        model: detail.model,
        reasoningEffort: detail.reasoningEffort,
        kind: detail.kind,
        durationMs: detail.durationMs,
        usage: detail.usage,
        status: "OK",
        note: detail.note ?? null,
      });
      if (state.recentActivity.length > MAX_RECENT_ACTIVITY) {
        state.recentActivity = state.recentActivity.slice(0, MAX_RECENT_ACTIVITY);
      }
    }

    this.saveState(state);
  }

  public recordHealthCheckOk(alias: string, nowUtc: Date = new Date()): void {
    const state = this.loadState(nowUtc);
    const target = state.accounts.find((item) => item.alias === alias);
    if (!target) {
      return;
    }
    if (!target.isAuthExpired && !target.cooldownUntilUtc && !target.lastErrorSummary) {
      return;
    }
    target.isAuthExpired = false;
    target.cooldownUntilUtc = null;
    target.lastErrorSummary = null;
    this.saveState(state);
  }

  public recordHealthCheckIssue(
    alias: string,
    failureKind: "AUTH_EXPIRED" | "RATE_LIMIT",
    summary: string,
    nowUtc: Date = new Date(),
    attemptStartedAtMs?: number
  ): void {
    const state = this.loadState(nowUtc);
    const target = state.accounts.find((item) => item.alias === alias);
    if (!target) {
      return;
    }
    target.lastErrorSummary = summary;
    if (failureKind === "RATE_LIMIT") {
      const cooldownMs = state.cooldownMinutesOnRateLimit * 60 * 1000;
      target.cooldownUntilUtc = new Date(
        nowUtc.getTime() + cooldownMs
      ).toISOString();
    } else if (failureKind === "AUTH_EXPIRED") {
      const latestAuthMtime = AccountPoolManager.getAuthFileMtimeMs(
        target.codexHomePath
      );
      const wasRefreshedConcurrently =
        attemptStartedAtMs !== undefined &&
        latestAuthMtime !== null &&
        latestAuthMtime > attemptStartedAtMs;
      if (!wasRefreshedConcurrently) {
        target.isAuthExpired = true;
      }
    }
    this.saveState(state);
  }

  public setReuseSessions(enabled: boolean): PoolState {
    const state = this.loadState();
    state.reuseSessions = Boolean(enabled);
    this.saveState(state);
    return state;
  }

  public setFastMode(enabled: boolean): PoolState {
    const state = this.loadState();
    state.fastMode = Boolean(enabled);
    this.saveState(state);
    return state;
  }

  public recordFailure(
    alias: string,
    failureKind: FailureKind,
    summary: string,
    nowUtc: Date = new Date(),
    attemptStartedAtMs?: number,
    detail?: Omit<RecordedRunDetail, "usage"> & { usage?: TokenUsageMetrics }
  ): void {
    const state = this.loadState(nowUtc);
    const target = state.accounts.find((item) => item.alias === alias);
    if (!target) {
      return;
    }
    target.totalFailures += 1;
    target.lastErrorSummary = summary;

    if (failureKind === "RATE_LIMIT") {
      const cooldownMs = state.cooldownMinutesOnRateLimit * 60 * 1000;
      target.cooldownUntilUtc = new Date(
        nowUtc.getTime() + cooldownMs
      ).toISOString();
    } else if (failureKind === "AUTH_EXPIRED") {
      const latestAuthMtime = AccountPoolManager.getAuthFileMtimeMs(
        target.codexHomePath
      );
      const wasRefreshedConcurrently =
        attemptStartedAtMs !== undefined &&
        latestAuthMtime !== null &&
        latestAuthMtime > attemptStartedAtMs;
      if (!wasRefreshedConcurrently) {
        target.isAuthExpired = true;
      }
    }

    if (detail) {
      const usage = detail.usage ?? createZeroTokenUsage();
      target.tokenUsage = addTokenUsage(target.tokenUsage, usage);
      state.recentActivity.unshift({
        id: crypto.randomUUID(),
        timestampUtc: nowUtc.toISOString(),
        accountAlias: alias,
        model: detail.model,
        reasoningEffort: detail.reasoningEffort,
        kind: detail.kind,
        durationMs: detail.durationMs,
        usage,
        status: "FAILED",
        note: `${failureKind}: ${summary}`.slice(0, 180),
      });
      if (state.recentActivity.length > MAX_RECENT_ACTIVITY) {
        state.recentActivity = state.recentActivity.slice(0, MAX_RECENT_ACTIVITY);
      }
    }

    this.saveState(state);
  }

  public resetUsageStats(
    rawAlias?: string
  ): { state: PoolState; normalizedAlias: string | null } {
    const state = this.loadState();
    const normalized =
      rawAlias && rawAlias.trim().length > 0
        ? AccountPoolManager.validateAlias(rawAlias)
        : null;

    if (normalized) {
      const target = state.accounts.find((item) => item.alias === normalized);
      if (!target) {
        throw new Error(`Tài khoản '${normalized}' không tồn tại trong danh sách.`);
      }
      target.totalCalls = 0;
      target.totalFailures = 0;
      target.tokenUsage = createZeroTokenUsage();
      state.recentActivity = state.recentActivity.filter(
        (entry) => entry.accountAlias !== normalized
      );
    } else {
      for (const acc of state.accounts) {
        acc.totalCalls = 0;
        acc.totalFailures = 0;
        acc.tokenUsage = createZeroTokenUsage();
      }
      state.recentActivity = [];
    }

    this.saveState(state);
    return { state, normalizedAlias: normalized };
  }

  public ensureAccountEntry(
    rawAlias: string,
    label?: string,
    preferredModel?: string | null
  ): AccountRecord {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    if (
      preferredModel !== undefined &&
      preferredModel !== null &&
      !AccountPoolManager.isValidModelSlug(preferredModel)
    ) {
      throw new Error(`Mã preferredModel '${preferredModel}' không hợp lệ.`);
    }

    const state = this.loadState();
    let existing = state.accounts.find((item) => item.alias === alias);

    if (!existing) {
      const codexHomePath =
        alias === DEFAULT_ALIAS
          ? this.paths.defaultCodexHomePath
          : path.join(this.paths.poolDir, alias);
      fs.mkdirSync(codexHomePath, { recursive: true, mode: 0o700 });

      existing = {
        alias,
        label: label?.trim() || `Tài khoản ChatGPT (${alias})`,
        codexHomePath,
        isDefaultHome: alias === DEFAULT_ALIAS,
        isEnabled: true,
        preferredModel: preferredModel?.trim() ?? null,
        cooldownUntilUtc: null,
        isAuthExpired: false,
        lastErrorSummary: null,
        lastUsedUtc: null,
        totalCalls: 0,
        totalFailures: 0,
        tokenUsage: createZeroTokenUsage(),
      };
      state.accounts.push(existing);
      this.saveState(state);
      return existing;
    }

    let didMutate = false;
    if (label && label.trim().length > 0 && existing.label !== label.trim()) {
      existing.label = label.trim();
      didMutate = true;
    }
    if (preferredModel !== undefined && existing.preferredModel !== preferredModel) {
      existing.preferredModel = preferredModel?.trim() ?? null;
      didMutate = true;
    }
    fs.mkdirSync(existing.codexHomePath, { recursive: true, mode: 0o700 });
    if (didMutate) {
      this.saveState(state);
    }
    return existing;
  }

  public setStrategy(strategy: RoutingStrategy): PoolState {
    const state = this.loadState();
    state.strategy = strategy;
    this.saveState(state);
    return state;
  }

  public setActiveAccount(rawAlias: string): PoolState {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const state = this.loadState();
    const target = state.accounts.find((item) => item.alias === alias);
    if (!target) {
      throw new Error(`Tài khoản '${alias}' chưa tồn tại trong danh sách.`);
    }
    target.isEnabled = true;
    state.activeAccount = alias;
    this.saveState(state);
    return state;
  }

  public setAccountPreferredModel(
    rawAlias: string,
    modelSlug: string | null
  ): { state: PoolState; alias: string; preferredModel: string | null } {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const cleaned =
      modelSlug && modelSlug.trim().length > 0 && modelSlug.trim() !== "__default__"
        ? modelSlug.trim()
        : null;
    if (cleaned !== null && !AccountPoolManager.isValidModelSlug(cleaned)) {
      throw new Error(
        `Tên model '${modelSlug}' không hợp lệ. Chỉ cho phép chữ cái, số và các ký tự '.', '_', ':', '/', '-'.`
      );
    }
    const state = this.loadState();
    const target = state.accounts.find((item) => item.alias === alias);
    if (!target) {
      throw new Error(`Tài khoản '${alias}' chưa tồn tại trong danh sách.`);
    }
    target.preferredModel = cleaned;
    this.saveState(state);
    return { state, alias, preferredModel: cleaned };
  }

  public setDefaultModel(
    modelSlug?: string,
    effort?: ReasoningEffort
  ): PoolState {
    const state = this.loadState();
    if (modelSlug !== undefined && modelSlug.trim().length > 0) {
      const trimmed = modelSlug.trim();
      if (!AccountPoolManager.isValidModelSlug(trimmed)) {
        throw new Error(
          `Tên model '${modelSlug}' không hợp lệ. Chỉ cho phép chữ cái, số và các ký tự '.', '_', ':', '/', '-'.`
        );
      }
      state.defaultModel = trimmed;
    }
    if (effort) {
      state.defaultReasoningEffort = effort;
    }
    this.saveState(state);
    return state;
  }

  public renameAccount(
    rawAlias: string,
    rawLabel: string
  ): { state: PoolState; alias: string; label: string } {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const label = rawLabel.trim().slice(0, 64);
    if (label.length === 0) {
      throw new Error("Tên hiển thị không được để trống.");
    }
    const state = this.loadState();
    const target = state.accounts.find((item) => item.alias === alias);
    if (!target) {
      throw new Error(`Tài khoản '${alias}' chưa tồn tại trong danh sách.`);
    }
    target.label = label;
    this.saveState(state);
    return { state, alias, label };
  }

  public peekNextAccountAlias(state: PoolState, nowUtc: Date = new Date()): string | null {
    const enabled = state.accounts.filter((item) => item.isEnabled);
    if (enabled.length === 0) {
      return null;
    }
    if (state.strategy === "pinned") {
      return (
        enabled.find((item) => item.alias === state.activeAccount)?.alias ??
        enabled[0]!.alias
      );
    }
    const nowMs = nowUtc.getTime();
    const ready = enabled.filter((item) => {
      const hasAuth = AccountPoolManager.hasAuthFileOnDisk(item.codexHomePath);
      const inCooldown = Boolean(
        item.cooldownUntilUtc && Date.parse(item.cooldownUntilUtc) > nowMs
      );
      return hasAuth && !item.isAuthExpired && !inCooldown;
    });
    const pool = ready.length > 0 ? ready : enabled;
    if (state.strategy === "round-robin") {
      return pool[state.roundRobinCursor % pool.length]?.alias ?? null;
    }
    return (
      pool.find((item) => item.alias === state.activeAccount)?.alias ??
      pool[0]?.alias ??
      null
    );
  }

  public toggleAccount(
    rawAlias: string,
    isEnabled: boolean
  ): { state: PoolState; alias: string } {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const state = this.loadState();
    const target = state.accounts.find((item) => item.alias === alias);
    if (!target) {
      throw new Error(`Tài khoản '${alias}' chưa tồn tại trong danh sách.`);
    }
    target.isEnabled = isEnabled;
    this.saveState(state);
    return { state, alias };
  }

  public clearCooldownAndErrors(
    rawAlias?: string
  ): { state: PoolState; normalizedAlias: string | null } {
    const state = this.loadState();
    const normalized =
      rawAlias && rawAlias.trim().length > 0
        ? AccountPoolManager.validateAlias(rawAlias)
        : null;

    if (normalized) {
      const target = state.accounts.find((item) => item.alias === normalized);
      if (!target) {
        throw new Error(`Tài khoản '${normalized}' không tồn tại trong danh sách.`);
      }
      target.cooldownUntilUtc = null;
      target.isAuthExpired = false;
      target.lastErrorSummary = null;
    } else {
      for (const account of state.accounts) {
        account.cooldownUntilUtc = null;
        account.isAuthExpired = false;
        account.lastErrorSummary = null;
      }
    }

    this.saveState(state);
    return { state, normalizedAlias: normalized };
  }

  public removeAccount(rawAlias: string): { state: PoolState; alias: string } {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    if (alias === DEFAULT_ALIAS) {
      throw new Error(
        "Không được xóa ngăn tài khoản gốc 'default' (.codex). Nếu không muốn dùng ngăn này, bạn có thể tạm tắt (toggle_account -> enabled=false)."
      );
    }

    const state = this.loadState();
    const beforeCount = state.accounts.length;
    state.accounts = state.accounts.filter((item) => item.alias !== alias);
    if (state.accounts.length === beforeCount) {
      throw new Error(`Tài khoản '${alias}' không tồn tại.`);
    }

    if (state.activeAccount === alias) {
      state.activeAccount = state.accounts[0]?.alias ?? DEFAULT_ALIAS;
    }

    const pendingEntry = this.pendingLogins.get(alias);
    if (pendingEntry && !pendingEntry.child.killed) {
      AccountPoolManager.killLoginChildTree(pendingEntry.child);
      this.pendingLogins.delete(alias);
    }

    this.saveState(state);
    return { state, alias };
  }

  public buildHealthSnapshot(nowUtc: Date = new Date()): {
    state: PoolState;
    entries: AccountHealthEntry[];
  } {
    const state = this.loadState(nowUtc);
    const nowMs = nowUtc.getTime();

    const entries: AccountHealthEntry[] = state.accounts.map((account) => {
      const hasAuthFile = AccountPoolManager.hasAuthFileOnDisk(
        account.codexHomePath
      );
      const cooldownMs = account.cooldownUntilUtc
        ? Date.parse(account.cooldownUntilUtc)
        : NaN;
      const isInCooldown = !Number.isNaN(cooldownMs) && cooldownMs > nowMs;

      return {
        alias: account.alias,
        label: account.label,
        codexHomePath: account.codexHomePath,
        isActivePrimary: account.alias === state.activeAccount,
        isEnabled: account.isEnabled,
        hasAuthFile,
        isAuthExpired: account.isAuthExpired,
        isInCooldown,
        cooldownUntilUtc: account.cooldownUntilUtc,
        preferredModel: account.preferredModel,
        totalCalls: account.totalCalls,
        totalFailures: account.totalFailures,
        lastUsedUtc: account.lastUsedUtc,
        lastErrorSummary: account.lastErrorSummary,
        tokenUsage: normalizeTokenUsage(account.tokenUsage),
      };
    });

    return { state, entries };
  }

  public buildPanelSnapshot(
    binaryInfo: ResolvedBinary | null,
    nowUtc: Date = new Date(),
    binaryError: string | null = null
  ): PanelSnapshotPayload {
    const { state, entries } = this.buildHealthSnapshot(nowUtc);
    let totalUsage = createZeroTokenUsage();
    let totalCalls = 0;
    for (const acc of entries) {
      totalCalls += acc.totalCalls;
      totalUsage = addTokenUsage(totalUsage, acc.tokenUsage);
    }

    return {
      binary: binaryInfo,
      binaryError,
      poolConfigFile: this.paths.poolFilePath,
      routingStrategy: state.strategy,
      activePrimaryAccount: state.activeAccount,
      nextScheduledAccount: this.peekNextAccountAlias(state, nowUtc),
      defaultModel: state.defaultModel,
      defaultReasoningEffort: state.defaultReasoningEffort,
      cooldownMinutesOnRateLimit: state.cooldownMinutesOnRateLimit,
      reuseSessions: state.reuseSessions !== false,
      fastMode: Boolean(state.fastMode),
      availableModels: this.readAvailableModelCatalog(state),
      totalCalls,
      totalUsage,
      accounts: entries,
      recentActivity: state.recentActivity.map((item) => ({
        ...item,
        provider: item.provider ?? "codex",
      })),
    };
  }

  public async launchLoginFlow(
    rawAlias: string,
    mode: "device" | "browser",
    executableSpec: { executablePath: string; prefixArgs?: string[] },
    label?: string,
    preferredModel?: string
  ): Promise<LoginLaunchResult> {
    const account = this.ensureAccountEntry(rawAlias, label, preferredModel);
    const previousEntry = this.pendingLogins.get(account.alias);
    if (previousEntry && !previousEntry.child.killed) {
      AccountPoolManager.killLoginChildTree(previousEntry.child);
      this.pendingLogins.delete(account.alias);
    }

    // Free localhost OAuth callback port (1455) if another browser login is still hanging
    if (mode === "browser") {
      for (const [otherAlias, otherEntry] of this.pendingLogins.entries()) {
        if (otherEntry.mode === "browser") {
          if (!otherEntry.child.killed) {
            AccountPoolManager.killLoginChildTree(otherEntry.child);
          }
          this.pendingLogins.delete(otherAlias);
        }
      }
    }

    const cliArgs = [
      ...(executableSpec.prefixArgs ?? []),
      "-c",
      'cli_auth_credentials_store="file"',
      ...(mode === "device" ? ["login", "--device-auth"] : ["login"]),
    ];

    const childEnv: NodeJS.ProcessEnv = buildFilteredChildEnv("codex", {
      CODEX_HOME: account.codexHomePath,
    });

    const child = spawn(executableSpec.executablePath, cliArgs, {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    this.pendingLogins.set(account.alias, { child, mode });

    const autoKillTimer = setTimeout(() => {
      if (!child.killed) {
        AccountPoolManager.killLoginChildTree(child);
      }
      if (this.pendingLogins.get(account.alias)?.child === child) {
        this.pendingLogins.delete(account.alias);
      }
    }, 15 * 60 * 1000);
    autoKillTimer.unref();

    child.on("close", (code) => {
      clearTimeout(autoKillTimer);
      if (this.pendingLogins.get(account.alias)?.child === child) {
        this.pendingLogins.delete(account.alias);
      }
      if (
        code === 0 &&
        AccountPoolManager.hasAuthFileOnDisk(account.codexHomePath)
      ) {
        try {
          this.clearCooldownAndErrors(account.alias);
        } catch {
          // Account may have been removed while login was pending
        }
      }
    });

    if (mode === "browser") {
      let browserLogs = "";
      const browserUrl = await new Promise<string | null>((resolve) => {
        let isDone = false;
        const finish = (foundUrl: string | null): void => {
          if (!isDone) {
            isDone = true;
            resolve(foundUrl);
          }
        };
        const waitHandle = setTimeout(() => finish(extractBrowserOAuthUrl(browserLogs)), 2000);
        const onBrowserChunk = (chunk: Buffer): void => {
          if (isDone) {
            return;
          }
          if (browserLogs.length < 16384) {
            browserLogs += chunk.toString("utf8");
          }
          const found = extractBrowserOAuthUrl(browserLogs);
          if (found) {
            clearTimeout(waitHandle);
            finish(found);
          }
        };
        child.stdout?.on("data", onBrowserChunk);
        child.stderr?.on("data", onBrowserChunk);
        child.on("error", () => {
          clearTimeout(waitHandle);
          finish(null);
        });
      });

      const extraTip = browserUrl
        ? " Nếu muốn đăng nhập tài khoản thứ 2/3 mà không đăng xuất tài khoản 1, hãy sao chép đường dẫn bên dưới mở bằng Tab Ẩn danh hoặc Profile trình duyệt khác."
        : " Nếu trình duyệt đang nhớ tài khoản 1, chọn 'Switch account' / đăng xuất nhẹ trên trang auth.openai.com rồi đăng nhập tài khoản mới.";

      return {
        alias: account.alias,
        codexHomePath: account.codexHomePath,
        mode: "browser",
        verificationUrl: browserUrl,
        userCode: null,
        instructions: `Đã mở luồng đăng nhập trình duyệt cho '${account.alias}'.${extraTip}`,
      };
    }

    let collectedOutput = "";
    const challenge = await new Promise<{
      verificationUrl: string;
      userCode: string;
    } | null>((resolve) => {
      let isResolved = false;
      const finish = (
        val: { verificationUrl: string; userCode: string } | null
      ): void => {
        if (!isResolved) {
          isResolved = true;
          resolve(val);
        }
      };

      const waitTimer = setTimeout(() => finish(null), 8000);

      const onChunk = (chunk: Buffer): void => {
        if (isResolved) {
          return;
        }
        if (collectedOutput.length < 32768) {
          collectedOutput += chunk.toString("utf8");
        }
        const parsed = extractDeviceAuthChallenge(collectedOutput);
        if (parsed) {
          clearTimeout(waitTimer);
          finish(parsed);
        }
      };

      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);
      child.on("error", () => {
        clearTimeout(waitTimer);
        finish(null);
      });
      child.on("close", () => {
        clearTimeout(waitTimer);
        finish(extractDeviceAuthChallenge(collectedOutput));
      });
    });

    if (!challenge) {
      clearTimeout(autoKillTimer);
      if (!child.killed) {
        AccountPoolManager.killLoginChildTree(child);
      }
      if (this.pendingLogins.get(account.alias)?.child === child) {
        this.pendingLogins.delete(account.alias);
      }

      const cleanLog = stripAnsiCodes(collectedOutput).trim().slice(0, 400);
      throw new Error(
        `Không lấy được mã đăng nhập thiết bị từ Codex CLI. Chi tiết: ${cleanLog || "Không có phản hồi"}`
      );
    }

    return {
      alias: account.alias,
      codexHomePath: account.codexHomePath,
      mode: "device",
      verificationUrl: challenge.verificationUrl,
      userCode: challenge.userCode,
      instructions: [
        `Để đăng nhập tài khoản '${account.alias}' (hiệu lực mã 15 phút):`,
        `1. Mở đường dẫn: ${challenge.verificationUrl} (dùng Tab Ẩn danh hoặc Profile riêng cho tài khoản phụ; lưu ý tài khoản ChatGPT Business nên dùng chế độ Trình duyệt 'login_browser').`,
        `2. Nhập mã xác nhận một lần: ${challenge.userCode}`,
        `3. Tiến trình nền đang chờ sẵn — ngay khi xác nhận xong trên trình duyệt, tài khoản '${account.alias}' sẽ tự động kích hoạt!`,
      ].join("\n"),
    };
  }
}
