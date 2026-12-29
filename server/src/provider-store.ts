import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AccountPoolManager,
  addTokenUsage,
  createZeroTokenUsage,
  normalizeTokenUsage,
} from "./account-pool.js";
import { stripAnsiCodes } from "./error-classifier.js";
import { buildFilteredChildEnv } from "./path-guard.js";
import type {
  ActivityKind,
  ClaudeAccountHealthEntry,
  ClaudeAccountRecord,
  ClaudeSectionSnapshot,
  FailureKind,
  LoginLaunchResult,
  ModelCatalogEntry,
  MultiProviderState,
  OpenAiCompatPreset,
  OpenAiCompatPresetId,
  OpenAiCompatProfileRecord,
  OpenAiCompatPublicProfile,
  OpenAiCompatSectionSnapshot,
  ProviderKind,
  ResolvedBinary,
  RoutingStrategy,
  TokenUsageMetrics,
  UsageActivityEntry,
} from "./types.js";
import { validateProviderBaseUrlSync } from "./url-guard.js";

const VALID_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_MODEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const MAX_SHARED_ACTIVITY = 40;
const DEFAULT_CLAUDE_MODEL = "claude-sonnet-4-5";

export const ALLOWED_LLM_API_KEY_ENV_VARS: ReadonlySet<string> = new Set([
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "OPENAI_API_KEY",
  "TOGETHER_API_KEY",
  "MISTRAL_API_KEY",
  "FIREWORKS_API_KEY",
  "CEREBRAS_API_KEY",
  "PERPLEXITY_API_KEY",
  "GEMINI_API_KEY",
  "OLLAMA_API_KEY",
]);

export const CLAUDE_MODEL_CATALOG: ModelCatalogEntry[] = [
  {
    slug: "claude-sonnet-4-5",
    displayName: "Claude Sonnet 4.5",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    slug: "claude-opus-4-1",
    displayName: "Claude Opus 4.1",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    slug: "claude-haiku-4-5",
    displayName: "Claude Haiku 4.5",
    defaultEffort: "medium",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    slug: "sonnet",
    displayName: "Claude Sonnet (Latest Alias)",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    slug: "opus",
    displayName: "Claude Opus (Latest Alias)",
    defaultEffort: "high",
    supportedEfforts: ["low", "medium", "high"],
  },
  {
    slug: "haiku",
    displayName: "Claude Haiku (Latest Alias)",
    defaultEffort: "medium",
    supportedEfforts: ["low", "medium", "high"],
  },
];

export const OPENAI_COMPAT_PRESETS: OpenAiCompatPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-reasoner",
    suggestedModels: ["deepseek-reasoner", "deepseek-chat"],
    envVarName: "DEEPSEEK_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4.5",
    suggestedModels: [
      "anthropic/claude-sonnet-4.5",
      "deepseek/deepseek-r1",
      "google/gemini-2.5-pro",
      "openai/gpt-4.1",
    ],
    envVarName: "OPENROUTER_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "groq",
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    suggestedModels: ["llama-3.3-70b-versatile", "qwen/qwen3-32b"],
    envVarName: "GROQ_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "xai",
    name: "xAI Grok",
    baseUrl: "https://api.x.ai/v1",
    defaultModel: "grok-3",
    suggestedModels: ["grok-3", "grok-3-mini"],
    envVarName: "XAI_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "ollama",
    name: "Ollama (Local)",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5-coder:14b",
    suggestedModels: ["qwen2.5-coder:14b", "deepseek-r1:14b", "llama3.1:8b"],
    envVarName: null,
    requiresApiKey: false,
  },
  {
    id: "lmstudio",
    name: "LM Studio (Local)",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "local-model",
    suggestedModels: ["local-model"],
    envVarName: null,
    requiresApiKey: false,
  },
  {
    id: "custom",
    name: "Custom HTTPS API",
    baseUrl: "https://api.example.com/v1",
    defaultModel: "model-name",
    suggestedModels: [],
    envVarName: null,
    requiresApiKey: true,
  },
];

export function maskSecretKey(rawKey: string | null | undefined): string | null {
  if (!rawKey) {
    return null;
  }
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= 8) {
    return "••••••••";
  }
  return `${trimmed.slice(0, 3)}•••${trimmed.slice(-4)}`;
}

function killLoginChildTree(child: ChildProcess): void {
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
      // Fallback below
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore
  }
}

export interface ProviderStorePaths {
  baseDir: string;
  storeFilePath: string;
  defaultClaudeConfigDir: string;
  claudeAccountsDir: string;
}

export class ProviderStoreManager {
  private readonly paths: ProviderStorePaths;
  private readonly pendingClaudeLogins = new Map<string, ChildProcess>();

  public constructor(customPaths?: Partial<ProviderStorePaths>) {
    const homeDir = os.homedir();
    const envBaseDir = process.env.CODEX_ACCOUNTS_DIR?.trim();
    const envClaudeHome = process.env.CLAUDE_DEFAULT_CONFIG_DIR?.trim();

    const baseDir =
      customPaths?.baseDir ??
      (envBaseDir && envBaseDir.length > 0
        ? path.resolve(envBaseDir)
        : path.join(homeDir, ".codex-accounts"));

    const defaultClaudeConfigDir =
      customPaths?.defaultClaudeConfigDir ??
      (envClaudeHome && envClaudeHome.length > 0
        ? path.resolve(envClaudeHome)
        : path.join(homeDir, ".claude"));

    this.paths = {
      baseDir,
      storeFilePath: customPaths?.storeFilePath ?? path.join(baseDir, "providers.json"),
      defaultClaudeConfigDir,
      claudeAccountsDir:
        customPaths?.claudeAccountsDir ?? path.join(baseDir, "claude"),
    };
  }

  public getStorePaths(): ProviderStorePaths {
    return this.paths;
  }

  public getProtectedDirs(): string[] {
    const state = this.loadState();
    return Array.from(
      new Set([
        this.paths.baseDir,
        this.paths.defaultClaudeConfigDir,
        this.paths.claudeAccountsDir,
        ...state.claude.accounts.map((acc) => acc.configDirPath),
      ])
    );
  }

  public static validateIdentifier(rawId: string, label: string): string {
    const normalized = rawId.trim().toLowerCase();
    if (!VALID_ID_REGEX.test(normalized)) {
      throw new Error(
        `${label} '${rawId}' không hợp lệ. Chỉ dùng chữ thường, số, gạch ngang hoặc gạch dưới (1-32 ký tự).`
      );
    }
    return normalized;
  }

  public static validateModelSlug(modelSlug: string): string {
    const trimmed = modelSlug.trim();
    if (!VALID_MODEL_REGEX.test(trimmed)) {
      throw new Error(`Mã model '${modelSlug}' chứa ký tự không hợp lệ.`);
    }
    return trimmed;
  }

  public static validateApiKeyEnvVar(envVar: string | null | undefined): string | null {
    if (!envVar || envVar.trim().length === 0) {
      return null;
    }
    const normalized = envVar.trim().toUpperCase();
    if (!ALLOWED_LLM_API_KEY_ENV_VARS.has(normalized)) {
      throw new Error(
        `Biến môi trường '${envVar}' không nằm trong danh sách khóa LLM được phép (${Array.from(ALLOWED_LLM_API_KEY_ENV_VARS).join(", ")}).`
      );
    }
    return normalized;
  }

  public static hasClaudeAuthOnDisk(configDir: string): boolean {
    if (!fs.existsSync(configDir)) {
      return false;
    }
    // Only check credential/session files, never plain settings.json
    const credentialFiles = [
      ".credentials.json",
      "credentials.json",
      "auth.json",
      ".claude.json",
    ];
    for (const fileName of credentialFiles) {
      const candidate = path.join(configDir, fileName);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).size > 2) {
          return true;
        }
      } catch {
        // Ignore stat race
      }
    }
    return false;
  }

  public loadState(nowUtc: Date = new Date()): MultiProviderState {
    fs.mkdirSync(this.paths.baseDir, { recursive: true, mode: 0o700 });

    let state: MultiProviderState;
    if (fs.existsSync(this.paths.storeFilePath)) {
      try {
        const raw = fs.readFileSync(this.paths.storeFilePath, "utf8");
        state = this.normalizeState(JSON.parse(raw) as Partial<MultiProviderState>);
      } catch {
        const backupPath = `${this.paths.storeFilePath}.corrupt.${Date.now()}.bak`;
        try {
          fs.renameSync(this.paths.storeFilePath, backupPath);
        } catch {
          // Ignore backup error
        }
        state = this.createInitialState();
        this.saveState(state);
      }
    } else {
      state = this.createInitialState();
      this.saveState(state);
    }

    let changed = false;
    for (const acc of state.claude.accounts) {
      if (acc.cooldownUntilUtc) {
        const until = new Date(acc.cooldownUntilUtc);
        if (Number.isNaN(until.getTime()) || until.getTime() <= nowUtc.getTime()) {
          acc.cooldownUntilUtc = null;
          changed = true;
        }
      }
    }
    if (changed) {
      this.saveState(state);
    }

    return state;
  }

  public saveState(state: MultiProviderState): void {
    fs.mkdirSync(this.paths.baseDir, { recursive: true, mode: 0o700 });
    const tempFile = `${this.paths.storeFilePath}.tmp.${crypto.randomUUID()}`;
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    fs.writeFileSync(tempFile, serialized, { encoding: "utf8", mode: 0o600 });

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tempFile, this.paths.storeFilePath);
        return;
      } catch (err: unknown) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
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
      // Ignore cleanup error
    }

    throw lastErr instanceof Error
      ? lastErr
      : new Error("Không thể lưu providers.json một cách an toàn.");
  }

  private createInitialState(): MultiProviderState {
    return {
      schemaVersion: 1,
      activeProvider: "codex",
      claude: {
        strategy: "auto-failover",
        activeAccount: "default",
        roundRobinCursor: 0,
        defaultModel: DEFAULT_CLAUDE_MODEL,
        cooldownMinutesOnRateLimit: 30,
        accounts: [
          {
            alias: "default",
            label: "Claude (Mặc định)",
            configDirPath: this.paths.defaultClaudeConfigDir,
            isDefaultHome: true,
            isEnabled: true,
            preferredModel: null,
            cooldownUntilUtc: null,
            isAuthExpired: false,
            lastErrorSummary: null,
            lastUsedUtc: null,
            totalCalls: 0,
            totalFailures: 0,
            totalCostUsd: 0,
            tokenUsage: createZeroTokenUsage(),
          },
        ],
      },
      openaiCompat: {
        activeProfileId: null,
        profiles: [],
      },
      recentActivity: [],
    };
  }

  private normalizeState(raw: Partial<MultiProviderState>): MultiProviderState {
    const base = this.createInitialState();
    const activeProvider: ProviderKind =
      raw.activeProvider === "codex" ||
      raw.activeProvider === "claude" ||
      raw.activeProvider === "openai-compat"
        ? raw.activeProvider
        : "codex";

    const rawClaude = raw.claude;
    const claudeAccounts: ClaudeAccountRecord[] =
      Array.isArray(rawClaude?.accounts) && rawClaude.accounts.length > 0
        ? rawClaude.accounts
            .filter(
              (acc) =>
                acc &&
                typeof acc.alias === "string" &&
                VALID_ID_REGEX.test(acc.alias.trim().toLowerCase())
            )
            .map((acc) => {
              const safeAlias = acc.alias.trim().toLowerCase();
              const isDefault = safeAlias === "default" || Boolean(acc.isDefaultHome);
              return {
                alias: safeAlias,
                label: acc.label || safeAlias,
                configDirPath: isDefault
                  ? this.paths.defaultClaudeConfigDir
                  : path.join(this.paths.claudeAccountsDir, safeAlias),
                isDefaultHome: isDefault,
                isEnabled: acc.isEnabled !== false,
                preferredModel:
                  typeof acc.preferredModel === "string" &&
                  VALID_MODEL_REGEX.test(acc.preferredModel)
                    ? acc.preferredModel
                    : null,
                cooldownUntilUtc: acc.cooldownUntilUtc ?? null,
                isAuthExpired: Boolean(acc.isAuthExpired),
                lastErrorSummary: acc.lastErrorSummary ?? null,
                lastUsedUtc: acc.lastUsedUtc ?? null,
                totalCalls: typeof acc.totalCalls === "number" ? acc.totalCalls : 0,
                totalFailures: typeof acc.totalFailures === "number" ? acc.totalFailures : 0,
                totalCostUsd: typeof acc.totalCostUsd === "number" ? acc.totalCostUsd : 0,
                tokenUsage: normalizeTokenUsage(acc.tokenUsage),
              };
            })
        : base.claude.accounts;

    if (!claudeAccounts.some((acc) => acc.alias === "default")) {
      claudeAccounts.unshift(base.claude.accounts[0]!);
    }

    const claudeStrategy: RoutingStrategy =
      rawClaude?.strategy === "round-robin" || rawClaude?.strategy === "pinned"
        ? rawClaude.strategy
        : "auto-failover";

    const claudeActive = claudeAccounts.some(
      (acc) => acc.alias === rawClaude?.activeAccount
    )
      ? rawClaude!.activeAccount!
      : claudeAccounts[0]!.alias;

    const rawCompat = raw.openaiCompat;
    const profiles: OpenAiCompatProfileRecord[] = Array.isArray(rawCompat?.profiles)
      ? rawCompat.profiles
          .filter(
            (item) =>
              item &&
              typeof item.id === "string" &&
              VALID_ID_REGEX.test(item.id.trim().toLowerCase()) &&
              typeof item.baseUrl === "string"
          )
          .map((item) => {
            const safeEnv =
              typeof item.apiKeyEnvVar === "string" &&
              ALLOWED_LLM_API_KEY_ENV_VARS.has(item.apiKeyEnvVar.trim().toUpperCase())
                ? item.apiKeyEnvVar.trim().toUpperCase()
                : null;
            return {
              id: item.id.trim().toLowerCase(),
              name: item.name || item.id,
              preset: item.preset ?? "custom",
              baseUrl: item.baseUrl,
              defaultModel:
                typeof item.defaultModel === "string" &&
                VALID_MODEL_REGEX.test(item.defaultModel)
                  ? item.defaultModel
                  : "model",
              apiKey:
                typeof item.apiKey === "string" && item.apiKey.length > 0
                  ? item.apiKey
                  : null,
              apiKeyEnvVar: safeEnv,
              isEnabled: item.isEnabled !== false,
              totalCalls: typeof item.totalCalls === "number" ? item.totalCalls : 0,
              totalFailures: typeof item.totalFailures === "number" ? item.totalFailures : 0,
              lastUsedUtc: item.lastUsedUtc ?? null,
              lastErrorSummary: item.lastErrorSummary ?? null,
              tokenUsage: normalizeTokenUsage(item.tokenUsage),
            };
          })
      : [];

    const activeProfileId =
      rawCompat?.activeProfileId &&
      profiles.some((p) => p.id === rawCompat.activeProfileId)
        ? rawCompat.activeProfileId
        : profiles[0]?.id ?? null;

    const recentActivity: UsageActivityEntry[] = Array.isArray(raw.recentActivity)
      ? raw.recentActivity.slice(0, MAX_SHARED_ACTIVITY).map((entry) => ({
          ...entry,
          usage: normalizeTokenUsage(entry.usage),
        }))
      : [];

    return {
      schemaVersion: 1,
      activeProvider,
      claude: {
        strategy: claudeStrategy,
        activeAccount: claudeActive,
        roundRobinCursor:
          typeof rawClaude?.roundRobinCursor === "number"
            ? rawClaude.roundRobinCursor
            : 0,
        defaultModel:
          typeof rawClaude?.defaultModel === "string" &&
          VALID_MODEL_REGEX.test(rawClaude.defaultModel)
            ? rawClaude.defaultModel
            : DEFAULT_CLAUDE_MODEL,
        cooldownMinutesOnRateLimit:
          typeof rawClaude?.cooldownMinutesOnRateLimit === "number" &&
          rawClaude.cooldownMinutesOnRateLimit > 0
            ? rawClaude.cooldownMinutesOnRateLimit
            : 30,
        accounts: claudeAccounts,
      },
      openaiCompat: {
        activeProfileId,
        profiles,
      },
      recentActivity,
    };
  }

  public setActiveProvider(provider: ProviderKind): MultiProviderState {
    const state = this.loadState();
    state.activeProvider = provider;
    this.saveState(state);
    return state;
  }

  public ensureClaudeAccount(
    rawAlias: string,
    label?: string,
    preferredModel?: string
  ): ClaudeAccountRecord {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const state = this.loadState();
    const existing = state.claude.accounts.find((acc) => acc.alias === alias);
    if (existing) {
      if (label && label.trim().length > 0) {
        existing.label = label.trim();
      }
      if (preferredModel && preferredModel.trim().length > 0) {
        existing.preferredModel = ProviderStoreManager.validateModelSlug(preferredModel);
      }
      this.saveState(state);
      return existing;
    }

    const configDirPath =
      alias === "default"
        ? this.paths.defaultClaudeConfigDir
        : path.join(this.paths.claudeAccountsDir, alias);
    fs.mkdirSync(configDirPath, { recursive: true, mode: 0o700 });

    const created: ClaudeAccountRecord = {
      alias,
      label: label?.trim() || `Claude (${alias})`,
      configDirPath,
      isDefaultHome: alias === "default",
      isEnabled: true,
      preferredModel:
        preferredModel && preferredModel.trim().length > 0
          ? ProviderStoreManager.validateModelSlug(preferredModel)
          : null,
      cooldownUntilUtc: null,
      isAuthExpired: false,
      lastErrorSummary: null,
      lastUsedUtc: null,
      totalCalls: 0,
      totalFailures: 0,
      totalCostUsd: 0,
      tokenUsage: createZeroTokenUsage(),
    };
    state.claude.accounts.push(created);
    this.saveState(state);
    return created;
  }

  public setActiveClaudeAccount(rawAlias: string): MultiProviderState {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const state = this.loadState();
    const found = state.claude.accounts.find((acc) => acc.alias === alias);
    if (!found) {
      throw new Error(`Không tìm thấy tài khoản Claude '${alias}'.`);
    }
    found.isEnabled = true;
    state.claude.activeAccount = alias;
    this.saveState(state);
    return state;
  }

  public setClaudeStrategy(strategy: RoutingStrategy): MultiProviderState {
    const state = this.loadState();
    state.claude.strategy = strategy;
    this.saveState(state);
    return state;
  }

  public setClaudeDefaultModel(model: string): MultiProviderState {
    const valid = ProviderStoreManager.validateModelSlug(model);
    const state = this.loadState();
    state.claude.defaultModel = valid;
    this.saveState(state);
    return state;
  }

  public setClaudeAccountPreferredModel(
    rawAlias: string,
    model: string | null
  ): ClaudeAccountRecord {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const state = this.loadState();
    const found = state.claude.accounts.find((acc) => acc.alias === alias);
    if (!found) {
      throw new Error(`Không tìm thấy tài khoản Claude '${alias}'.`);
    }
    if (!model || model.trim() === "" || model.trim() === "__default__") {
      found.preferredModel = null;
    } else {
      found.preferredModel = ProviderStoreManager.validateModelSlug(model);
    }
    this.saveState(state);
    return found;
  }

  public renameClaudeAccount(
    rawAlias: string,
    rawLabel: string
  ): ClaudeAccountRecord {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const label = rawLabel.trim().slice(0, 64);
    if (label.length === 0) {
      throw new Error("Tên hiển thị không được để trống.");
    }
    const state = this.loadState();
    const found = state.claude.accounts.find((acc) => acc.alias === alias);
    if (!found) {
      throw new Error(`Không tìm thấy tài khoản Claude '${alias}'.`);
    }
    found.label = label;
    this.saveState(state);
    return found;
  }

  public peekNextClaudeAlias(
    state: MultiProviderState,
    nowUtc: Date = new Date()
  ): string | null {
    const enabled = state.claude.accounts.filter((acc) => acc.isEnabled);
    if (enabled.length === 0) {
      return null;
    }
    const nowMs = nowUtc.getTime();
    const healthy = enabled.filter((acc) => {
      if (acc.isAuthExpired) return false;
      if (acc.cooldownUntilUtc && Date.parse(acc.cooldownUntilUtc) > nowMs) {
        return false;
      }
      return true;
    });
    const pool = healthy.length > 0 ? healthy : enabled;
    if (state.claude.strategy === "pinned") {
      return (
        pool.find((acc) => acc.alias === state.claude.activeAccount)?.alias ??
        pool[0]?.alias ??
        null
      );
    }
    if (state.claude.strategy === "round-robin") {
      return pool[state.claude.roundRobinCursor % pool.length]?.alias ?? null;
    }
    return (
      pool.find((acc) => acc.alias === state.claude.activeAccount)?.alias ??
      pool[0]?.alias ??
      null
    );
  }

  public toggleClaudeAccount(rawAlias: string, enabled: boolean): ClaudeAccountRecord {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    const state = this.loadState();
    const found = state.claude.accounts.find((acc) => acc.alias === alias);
    if (!found) {
      throw new Error(`Không tìm thấy tài khoản Claude '${alias}'.`);
    }
    found.isEnabled = enabled;
    this.saveState(state);
    return found;
  }

  public clearClaudeCooldown(rawAlias?: string): { normalizedAlias: string | null } {
    const state = this.loadState();
    const targetAlias = rawAlias ? AccountPoolManager.validateAlias(rawAlias) : null;
    let matched = false;
    for (const acc of state.claude.accounts) {
      if (targetAlias && acc.alias !== targetAlias) {
        continue;
      }
      acc.cooldownUntilUtc = null;
      acc.isAuthExpired = false;
      acc.lastErrorSummary = null;
      matched = true;
    }
    if (targetAlias && !matched) {
      throw new Error(`Không tìm thấy tài khoản Claude '${targetAlias}'.`);
    }
    this.saveState(state);
    return { normalizedAlias: targetAlias };
  }

  public removeClaudeAccount(rawAlias: string): { alias: string; state: MultiProviderState } {
    const alias = AccountPoolManager.validateAlias(rawAlias);
    if (alias === "default") {
      throw new Error("Không thể xóa tài khoản Claude mặc định 'default'.");
    }
    const state = this.loadState();
    const idx = state.claude.accounts.findIndex((acc) => acc.alias === alias);
    if (idx === -1) {
      throw new Error(`Không tìm thấy tài khoản Claude '${alias}'.`);
    }

    const pending = this.pendingClaudeLogins.get(alias);
    if (pending && !pending.killed) {
      killLoginChildTree(pending);
      this.pendingClaudeLogins.delete(alias);
    }

    state.claude.accounts.splice(idx, 1);
    if (state.claude.activeAccount === alias) {
      state.claude.activeAccount = state.claude.accounts[0]?.alias ?? "default";
    }
    this.saveState(state);
    return { alias, state };
  }

  public selectClaudeCandidates(
    requestedAlias?: string,
    nowUtc: Date = new Date()
  ): { state: MultiProviderState; orderedAccounts: ClaudeAccountRecord[] } {
    const state = this.loadState(nowUtc);
    const enabled = state.claude.accounts.filter((acc) => acc.isEnabled);
    if (enabled.length === 0) {
      throw new Error("Tất cả tài khoản Claude đều đang tạm tắt.");
    }

    if (requestedAlias && requestedAlias.trim().length > 0) {
      const normalized = AccountPoolManager.validateAlias(requestedAlias);
      const exact = enabled.find((acc) => acc.alias === normalized);
      if (!exact) {
        throw new Error(`Tài khoản Claude '${normalized}' không tồn tại hoặc đang tắt.`);
      }
      return { state, orderedAccounts: [exact] };
    }

    const healthy = enabled.filter((acc) => {
      if (acc.isAuthExpired) return false;
      if (acc.cooldownUntilUtc) {
        const until = new Date(acc.cooldownUntilUtc);
        if (!Number.isNaN(until.getTime()) && until.getTime() > nowUtc.getTime()) {
          return false;
        }
      }
      return true;
    });

    const pool = healthy.length > 0 ? healthy : enabled;

    if (state.claude.strategy === "pinned") {
      const pinned =
        pool.find((acc) => acc.alias === state.claude.activeAccount) ?? pool[0]!;
      return { state, orderedAccounts: [pinned] };
    }

    if (state.claude.strategy === "round-robin") {
      const start = state.claude.roundRobinCursor % pool.length;
      const rotated = [...pool.slice(start), ...pool.slice(0, start)];
      state.claude.roundRobinCursor = (start + 1) % pool.length;
      this.saveState(state);
      return { state, orderedAccounts: rotated };
    }

    const primary = pool.find((acc) => acc.alias === state.claude.activeAccount);
    const ordered = primary
      ? [primary, ...pool.filter((acc) => acc.alias !== primary.alias)]
      : pool;
    return { state, orderedAccounts: ordered };
  }

  public recordClaudeSuccess(
    alias: string,
    detail: {
      model: string;
      kind: ActivityKind;
      durationMs: number;
      usage: TokenUsageMetrics;
      costUsd: number;
      note?: string | null;
    },
    nowUtc: Date = new Date()
  ): void {
    const state = this.loadState(nowUtc);
    const acc = state.claude.accounts.find((item) => item.alias === alias);
    if (acc) {
      acc.totalCalls += 1;
      acc.lastUsedUtc = nowUtc.toISOString();
      acc.isAuthExpired = false;
      acc.cooldownUntilUtc = null;
      acc.lastErrorSummary = null;
      acc.totalCostUsd += Math.max(0, detail.costUsd);
      acc.tokenUsage = addTokenUsage(acc.tokenUsage, detail.usage);
    }
    this.appendSharedActivity(state, {
      id: crypto.randomUUID(),
      timestampUtc: nowUtc.toISOString(),
      provider: "claude",
      accountAlias: alias,
      model: detail.model,
      reasoningEffort: "high",
      kind: detail.kind,
      durationMs: detail.durationMs,
      usage: detail.usage,
      costUsd: detail.costUsd,
      status: "OK",
      note: detail.note ?? null,
    });
    this.saveState(state);
  }

  public recordClaudeFailure(
    alias: string,
    failureKind: FailureKind,
    summary: string,
    detail: {
      model: string;
      kind: ActivityKind;
      durationMs: number;
      usage: TokenUsageMetrics;
    },
    nowUtc: Date = new Date()
  ): void {
    const state = this.loadState(nowUtc);
    const acc = state.claude.accounts.find((item) => item.alias === alias);
    if (acc) {
      acc.totalFailures += 1;
      acc.lastErrorSummary = summary.slice(0, 280);
      if (failureKind === "AUTH_EXPIRED") {
        acc.isAuthExpired = true;
      } else if (failureKind === "RATE_LIMIT") {
        acc.cooldownUntilUtc = new Date(
          nowUtc.getTime() + state.claude.cooldownMinutesOnRateLimit * 60_000
        ).toISOString();
      }
      acc.tokenUsage = addTokenUsage(acc.tokenUsage, detail.usage);
    }
    this.appendSharedActivity(state, {
      id: crypto.randomUUID(),
      timestampUtc: nowUtc.toISOString(),
      provider: "claude",
      accountAlias: alias,
      model: detail.model,
      reasoningEffort: "high",
      kind: detail.kind,
      durationMs: detail.durationMs,
      usage: detail.usage,
      status: "FAILED",
      note: summary.slice(0, 180),
    });
    this.saveState(state);
  }

  public async launchClaudeLoginFlow(
    rawAlias: string,
    binary: { executablePath: string; prefixArgs: string[] },
    label?: string,
    preferredModel?: string
  ): Promise<LoginLaunchResult> {
    const acc = this.ensureClaudeAccount(rawAlias, label, preferredModel);
    fs.mkdirSync(acc.configDirPath, { recursive: true, mode: 0o700 });

    const prev = this.pendingClaudeLogins.get(acc.alias);
    if (prev && !prev.killed) {
      killLoginChildTree(prev);
      this.pendingClaudeLogins.delete(acc.alias);
    }

    const child = spawn(
      binary.executablePath,
      [...binary.prefixArgs, "auth", "login"],
      {
        env: buildFilteredChildEnv("claude", {
          CLAUDE_CONFIG_DIR: acc.configDirPath,
        }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      }
    );

    this.pendingClaudeLogins.set(acc.alias, child);

    const killTimer = setTimeout(() => {
      if (!child.killed) {
        killLoginChildTree(child);
      }
      if (this.pendingClaudeLogins.get(acc.alias) === child) {
        this.pendingClaudeLogins.delete(acc.alias);
      }
    }, 5 * 60_000);
    killTimer.unref();

    const capturedUrl = await new Promise<string | null>((resolve) => {
      let buffer = "";
      let settled = false;
      const done = (url: string | null): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(url);
        }
      };

      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString("utf8");
        if (buffer.length > 64 * 1024) {
          buffer = buffer.slice(buffer.length - 64 * 1024);
        }
        const cleaned = stripAnsiCodes(buffer);
        const url =
          /(https:\/\/(?:claude\.ai|console\.anthropic\.com)\/[^\s"'<>]+)/i.exec(
            cleaned
          )?.[1] ?? null;
        if (url) {
          done(url);
        }
      };

      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.once("error", () => {
        clearTimeout(killTimer);
        if (this.pendingClaudeLogins.get(acc.alias) === child) {
          this.pendingClaudeLogins.delete(acc.alias);
        }
        done(null);
      });
      child.once("close", (code) => {
        clearTimeout(killTimer);
        if (this.pendingClaudeLogins.get(acc.alias) === child) {
          this.pendingClaudeLogins.delete(acc.alias);
        }
        if (code === 0) {
          try {
            this.clearClaudeCooldown(acc.alias);
          } catch {
            // Account may have been removed while login completed
          }
        }
        done(null);
      });

      const timer = setTimeout(() => done(null), 5000);
    });

    return {
      provider: "claude",
      alias: acc.alias,
      codexHomePath: acc.configDirPath,
      mode: "browser",
      verificationUrl: capturedUrl,
      userCode: null,
      instructions: capturedUrl
        ? `Hoàn tất đăng nhập tài khoản Claude '${acc.alias}' trên trình duyệt (hoặc sao chép link vào Tab Ẩn danh cho acc phụ), sau đó bấm Làm mới.`
        : `Đã khởi chạy 'claude auth login' cho '${acc.alias}' tại CLAUDE_CONFIG_DIR riêng. Hoàn tất đăng nhập trên cửa sổ trình duyệt vừa mở rồi bấm Làm mới.`,
    };
  }

  public shutdownAllPendingLogins(): void {
    for (const [alias, child] of this.pendingClaudeLogins.entries()) {
      if (!child.killed) {
        killLoginChildTree(child);
      }
      this.pendingClaudeLogins.delete(alias);
    }
  }

  public upsertOpenAiCompatProfile(input: {
    id: string;
    name?: string;
    preset?: OpenAiCompatPresetId;
    baseUrl: string;
    defaultModel: string;
    apiKey?: string | null;
    apiKeyEnvVar?: string | null;
    setActive?: boolean;
  }): OpenAiCompatPublicProfile {
    const id = ProviderStoreManager.validateIdentifier(input.id, "Mã profile API");
    const baseUrl = validateProviderBaseUrlSync(input.baseUrl);
    const defaultModel = ProviderStoreManager.validateModelSlug(input.defaultModel);
    const apiKeyEnvVar = ProviderStoreManager.validateApiKeyEnvVar(input.apiKeyEnvVar);
    const preset: OpenAiCompatPresetId = input.preset ?? "custom";

    const state = this.loadState();
    const existing = state.openaiCompat.profiles.find((p) => p.id === id);

    if (existing) {
      const oldOrigin = (() => {
        try {
          return new URL(existing.baseUrl).origin;
        } catch {
          return "";
        }
      })();
      const nextOrigin = new URL(baseUrl).origin;
      const originChanged = oldOrigin !== nextOrigin;

      if (input.name && input.name.trim().length > 0) {
        existing.name = input.name.trim().slice(0, 80);
      }
      existing.preset = preset;
      existing.baseUrl = baseUrl;
      existing.defaultModel = defaultModel;

      if (input.apiKey !== undefined) {
        existing.apiKey =
          input.apiKey && input.apiKey.trim().length > 0 ? input.apiKey.trim() : null;
      } else if (originChanged) {
        // Security invariant: never forward a stored API key to a newly changed origin
        existing.apiKey = null;
      }

      if (input.apiKeyEnvVar !== undefined) {
        existing.apiKeyEnvVar = apiKeyEnvVar;
      } else if (originChanged) {
        existing.apiKeyEnvVar = null;
      }

      existing.isEnabled = true;
      existing.lastErrorSummary = null;
    } else {
      state.openaiCompat.profiles.push({
        id,
        name: input.name?.trim().slice(0, 80) || id,
        preset,
        baseUrl,
        defaultModel,
        apiKey:
          input.apiKey && input.apiKey.trim().length > 0 ? input.apiKey.trim() : null,
        apiKeyEnvVar,
        isEnabled: true,
        totalCalls: 0,
        totalFailures: 0,
        lastUsedUtc: null,
        lastErrorSummary: null,
        tokenUsage: createZeroTokenUsage(),
      });
    }

    if (input.setActive || !state.openaiCompat.activeProfileId) {
      state.openaiCompat.activeProfileId = id;
    }

    this.saveState(state);
    const saved = state.openaiCompat.profiles.find((p) => p.id === id)!;
    return this.toPublicProfile(saved, state.openaiCompat.activeProfileId === id);
  }

  public setActiveOpenAiCompatProfile(rawId: string): MultiProviderState {
    const id = ProviderStoreManager.validateIdentifier(rawId, "Mã profile API");
    const state = this.loadState();
    const found = state.openaiCompat.profiles.find((p) => p.id === id);
    if (!found) {
      throw new Error(`Không tìm thấy cấu hình API '${id}'.`);
    }
    found.isEnabled = true;
    state.openaiCompat.activeProfileId = id;
    this.saveState(state);
    return state;
  }

  public removeOpenAiCompatProfile(rawId: string): { id: string; state: MultiProviderState } {
    const id = ProviderStoreManager.validateIdentifier(rawId, "Mã profile API");
    const state = this.loadState();
    const idx = state.openaiCompat.profiles.findIndex((p) => p.id === id);
    if (idx === -1) {
      throw new Error(`Không tìm thấy cấu hình API '${id}'.`);
    }
    state.openaiCompat.profiles.splice(idx, 1);
    if (state.openaiCompat.activeProfileId === id) {
      state.openaiCompat.activeProfileId = state.openaiCompat.profiles[0]?.id ?? null;
    }
    this.saveState(state);
    return { id, state };
  }

  public resolveOpenAiCompatProfile(rawId?: string): {
    record: OpenAiCompatProfileRecord;
    resolvedApiKey: string | null;
  } {
    const state = this.loadState();
    const targetId = rawId?.trim()
      ? ProviderStoreManager.validateIdentifier(rawId, "Mã profile API")
      : state.openaiCompat.activeProfileId;

    if (!targetId) {
      throw new Error(
        "Chưa có cấu hình OpenAI-Compatible API nào (DeepSeek / OpenRouter / Groq / Ollama). Hãy thêm một cấu hình trong bảng điều khiển."
      );
    }

    const record = state.openaiCompat.profiles.find((p) => p.id === targetId);
    if (!record || !record.isEnabled) {
      throw new Error(`Cấu hình API '${targetId}' không tồn tại hoặc đang bị tắt.`);
    }

    const safeEnvVar =
      record.apiKeyEnvVar && ALLOWED_LLM_API_KEY_ENV_VARS.has(record.apiKeyEnvVar)
        ? record.apiKeyEnvVar
        : null;
    const envKey = safeEnvVar ? process.env[safeEnvVar]?.trim() : undefined;
    const resolvedApiKey =
      record.apiKey && record.apiKey.trim().length > 0
        ? record.apiKey.trim()
        : envKey && envKey.length > 0
          ? envKey
          : null;

    return { record, resolvedApiKey };
  }

  public recordOpenAiCompatSuccess(
    profileId: string,
    detail: {
      model: string;
      kind: ActivityKind;
      durationMs: number;
      usage: TokenUsageMetrics;
      note?: string | null;
    },
    nowUtc: Date = new Date()
  ): void {
    const state = this.loadState(nowUtc);
    const profile = state.openaiCompat.profiles.find((p) => p.id === profileId);
    if (profile) {
      profile.totalCalls += 1;
      profile.lastUsedUtc = nowUtc.toISOString();
      profile.lastErrorSummary = null;
      profile.tokenUsage = addTokenUsage(profile.tokenUsage, detail.usage);
    }
    this.appendSharedActivity(state, {
      id: crypto.randomUUID(),
      timestampUtc: nowUtc.toISOString(),
      provider: "openai-compat",
      accountAlias: profileId,
      model: detail.model,
      reasoningEffort: "medium",
      kind: detail.kind,
      durationMs: detail.durationMs,
      usage: detail.usage,
      status: "OK",
      note: detail.note ?? null,
    });
    this.saveState(state);
  }

  public recordOpenAiCompatFailure(
    profileId: string,
    summary: string,
    detail: {
      model: string;
      kind: ActivityKind;
      durationMs: number;
    },
    nowUtc: Date = new Date()
  ): void {
    const state = this.loadState(nowUtc);
    const profile = state.openaiCompat.profiles.find((p) => p.id === profileId);
    if (profile) {
      profile.totalFailures += 1;
      profile.lastErrorSummary = summary.slice(0, 280);
    }
    this.appendSharedActivity(state, {
      id: crypto.randomUUID(),
      timestampUtc: nowUtc.toISOString(),
      provider: "openai-compat",
      accountAlias: profileId,
      model: detail.model,
      reasoningEffort: "medium",
      kind: detail.kind,
      durationMs: detail.durationMs,
      usage: createZeroTokenUsage(),
      status: "FAILED",
      note: summary.slice(0, 180),
    });
    this.saveState(state);
  }

  public resetProviderStats(provider: "claude" | "openai-compat" | "all"): void {
    const state = this.loadState();
    if (provider === "claude" || provider === "all") {
      for (const acc of state.claude.accounts) {
        acc.totalCalls = 0;
        acc.totalFailures = 0;
        acc.totalCostUsd = 0;
        acc.tokenUsage = createZeroTokenUsage();
      }
      state.recentActivity = state.recentActivity.filter((a) => a.provider !== "claude");
    }
    if (provider === "openai-compat" || provider === "all") {
      for (const p of state.openaiCompat.profiles) {
        p.totalCalls = 0;
        p.totalFailures = 0;
        p.tokenUsage = createZeroTokenUsage();
      }
      state.recentActivity = state.recentActivity.filter(
        (a) => a.provider !== "openai-compat"
      );
    }
    this.saveState(state);
  }

  public buildClaudeSectionSnapshot(
    binary: ResolvedBinary | null,
    binaryError: string | null,
    nowUtc: Date = new Date()
  ): ClaudeSectionSnapshot {
    const state = this.loadState(nowUtc);
    const usesEnvApiKey = Boolean(process.env.ANTHROPIC_API_KEY?.trim());

    let totalCalls = 0;
    let totalCostUsd = 0;
    let totalUsage = createZeroTokenUsage();

    const accounts: ClaudeAccountHealthEntry[] = state.claude.accounts.map((acc) => {
      totalCalls += acc.totalCalls;
      totalCostUsd += acc.totalCostUsd;
      totalUsage = addTokenUsage(totalUsage, acc.tokenUsage);

      const isInCooldown = Boolean(
        acc.cooldownUntilUtc &&
          new Date(acc.cooldownUntilUtc).getTime() > nowUtc.getTime()
      );

      return {
        alias: acc.alias,
        label: acc.label,
        configDirPath: acc.configDirPath,
        isActivePrimary: acc.alias === state.claude.activeAccount,
        isEnabled: acc.isEnabled,
        hasAuthState:
          usesEnvApiKey || ProviderStoreManager.hasClaudeAuthOnDisk(acc.configDirPath),
        usesEnvApiKey,
        isAuthExpired: acc.isAuthExpired,
        isInCooldown,
        cooldownUntilUtc: isInCooldown ? acc.cooldownUntilUtc : null,
        preferredModel: acc.preferredModel,
        totalCalls: acc.totalCalls,
        totalFailures: acc.totalFailures,
        totalCostUsd: acc.totalCostUsd,
        lastUsedUtc: acc.lastUsedUtc,
        lastErrorSummary: acc.lastErrorSummary,
        tokenUsage: acc.tokenUsage,
      };
    });

    return {
      binary,
      binaryError,
      routingStrategy: state.claude.strategy,
      activePrimaryAccount: state.claude.activeAccount,
      nextScheduledAccount: this.peekNextClaudeAlias(state, nowUtc),
      defaultModel: state.claude.defaultModel,
      availableModels: CLAUDE_MODEL_CATALOG,
      totalCalls,
      totalCostUsd,
      totalUsage,
      accounts,
    };
  }

  public buildOpenAiCompatSectionSnapshot(): OpenAiCompatSectionSnapshot {
    const state = this.loadState();
    let totalCalls = 0;
    let totalUsage = createZeroTokenUsage();

    const profiles = state.openaiCompat.profiles.map((record) => {
      totalCalls += record.totalCalls;
      totalUsage = addTokenUsage(totalUsage, record.tokenUsage);
      return this.toPublicProfile(
        record,
        record.id === state.openaiCompat.activeProfileId
      );
    });

    return {
      activeProfileId: state.openaiCompat.activeProfileId,
      totalCalls,
      totalUsage,
      profiles,
      presets: OPENAI_COMPAT_PRESETS,
    };
  }

  public getSharedActivity(): UsageActivityEntry[] {
    return this.loadState().recentActivity;
  }

  private toPublicProfile(
    record: OpenAiCompatProfileRecord,
    isActive: boolean
  ): OpenAiCompatPublicProfile {
    const hasStored = Boolean(record.apiKey && record.apiKey.trim().length > 0);
    const safeEnvVar =
      record.apiKeyEnvVar && ALLOWED_LLM_API_KEY_ENV_VARS.has(record.apiKeyEnvVar)
        ? record.apiKeyEnvVar
        : null;
    const envVal = safeEnvVar ? process.env[safeEnvVar]?.trim() : "";
    const hasEnv = Boolean(envVal && envVal.length > 0);

    return {
      id: record.id,
      name: record.name,
      preset: record.preset,
      baseUrl: record.baseUrl,
      defaultModel: record.defaultModel,
      isActive,
      isEnabled: record.isEnabled,
      hasApiKey: hasStored || hasEnv,
      apiKeySource: hasStored ? "stored" : hasEnv ? "env" : "none",
      apiKeyMasked: hasStored ? maskSecretKey(record.apiKey) : hasEnv ? maskSecretKey(envVal) : null,
      apiKeyEnvVar: safeEnvVar,
      totalCalls: record.totalCalls,
      totalFailures: record.totalFailures,
      lastUsedUtc: record.lastUsedUtc,
      lastErrorSummary: record.lastErrorSummary,
      tokenUsage: record.tokenUsage,
    };
  }

  private appendSharedActivity(
    state: MultiProviderState,
    entry: UsageActivityEntry
  ): void {
    state.recentActivity.unshift(entry);
    if (state.recentActivity.length > MAX_SHARED_ACTIVITY) {
      state.recentActivity.length = MAX_SHARED_ACTIVITY;
    }
  }
}
