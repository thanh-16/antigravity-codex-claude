export type ProviderKind = "codex" | "claude" | "openai-compat";

export type RoutingStrategy = "auto-failover" | "round-robin" | "pinned";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export type FailureKind =
  | "NONE"
  | "RATE_LIMIT"
  | "AUTH_EXPIRED"
  | "MODEL_UNSUPPORTED"
  | "TIMEOUT"
  | "PROCESS_ERROR";

export interface FailureClassification {
  kind: FailureKind;
  summary: string;
}

export interface TokenUsageMetrics {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface ModelCatalogEntry {
  slug: string;
  displayName: string;
  defaultEffort: ReasoningEffort;
  supportedEfforts: ReasoningEffort[];
}

export type ActivityKind = "ask" | "review" | "probe";

export interface UsageActivityEntry {
  id: string;
  timestampUtc: string;
  provider?: ProviderKind;
  accountAlias: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  kind: ActivityKind;
  durationMs: number;
  usage: TokenUsageMetrics;
  costUsd?: number;
  status: "OK" | "FAILED";
  note: string | null;
}

export interface AccountRecord {
  alias: string;
  label: string;
  codexHomePath: string;
  isDefaultHome: boolean;
  isEnabled: boolean;
  preferredModel: string | null;
  cooldownUntilUtc: string | null;
  isAuthExpired: boolean;
  lastErrorSummary: string | null;
  lastUsedUtc: string | null;
  totalCalls: number;
  totalFailures: number;
  tokenUsage: TokenUsageMetrics;
}

export interface PoolState {
  schemaVersion: number;
  strategy: RoutingStrategy;
  activeAccount: string;
  roundRobinCursor: number;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort;
  cooldownMinutesOnRateLimit: number;
  reuseSessions?: boolean;
  fastMode?: boolean;
  accounts: AccountRecord[];
  recentActivity: UsageActivityEntry[];
}

export type BinarySource =
  | "env_override"
  | "system_path"
  | "vscode_extension"
  | "antigravity_extension"
  | "local_install";

export interface ResolvedBinary {
  executablePath: string;
  prefixArgs: string[];
  source: BinarySource;
  detectedVersion: string | null;
}

export interface DeviceAuthChallenge {
  verificationUrl: string;
  userCode: string;
}

export interface LoginLaunchResult {
  provider?: ProviderKind;
  alias: string;
  codexHomePath: string;
  mode: "device" | "browser";
  verificationUrl: string | null;
  userCode: string | null;
  instructions: string;
}

export interface RateLimitWindowSnapshot {
  usedPercent: number;
  remainingPercent: number;
  windowDurationMins: number | null;
  resetsAtUtc: string | null;
}

export interface AccountQuotaSnapshot {
  fetchedAtUtc: string;
  planType: string | null;
  ordinaryUsageAllowed: boolean;
  primary: RateLimitWindowSnapshot | null;
  secondary: RateLimitWindowSnapshot | null;
  hasCredits: boolean;
  unlimitedCredits: boolean;
  creditBalance: string | null;
  todayTokens: number | null;
  lifetimeTokens: number | null;
}

export interface AccountHealthEntry {
  alias: string;
  label: string;
  codexHomePath: string;
  isActivePrimary: boolean;
  isEnabled: boolean;
  hasAuthFile: boolean;
  isAuthExpired: boolean;
  isInCooldown: boolean;
  cooldownUntilUtc: string | null;
  preferredModel: string | null;
  totalCalls: number;
  totalFailures: number;
  lastUsedUtc: string | null;
  lastErrorSummary: string | null;
  tokenUsage: TokenUsageMetrics;
  quota?: AccountQuotaSnapshot | null;
  liveProbeStatus?: "NOT_PROBED" | "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
  liveProbeDetail?: string;
}

export interface ClaudeAccountRecord {
  alias: string;
  label: string;
  configDirPath: string;
  isDefaultHome: boolean;
  isEnabled: boolean;
  preferredModel: string | null;
  cooldownUntilUtc: string | null;
  isAuthExpired: boolean;
  lastErrorSummary: string | null;
  lastUsedUtc: string | null;
  totalCalls: number;
  totalFailures: number;
  totalCostUsd: number;
  tokenUsage: TokenUsageMetrics;
}

export interface ClaudeAccountHealthEntry {
  alias: string;
  label: string;
  configDirPath: string;
  isActivePrimary: boolean;
  isEnabled: boolean;
  hasAuthState: boolean;
  usesEnvApiKey: boolean;
  isAuthExpired: boolean;
  isInCooldown: boolean;
  cooldownUntilUtc: string | null;
  preferredModel: string | null;
  totalCalls: number;
  totalFailures: number;
  totalCostUsd: number;
  lastUsedUtc: string | null;
  lastErrorSummary: string | null;
  tokenUsage: TokenUsageMetrics;
  liveProbeStatus?: "NOT_PROBED" | "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
  liveProbeDetail?: string;
}

export type OpenAiCompatPresetId =
  | "deepseek"
  | "openrouter"
  | "groq"
  | "xai"
  | "ollama"
  | "lmstudio"
  | "custom";

export interface OpenAiCompatPreset {
  id: OpenAiCompatPresetId;
  name: string;
  baseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  envVarName: string | null;
  requiresApiKey: boolean;
}

export interface OpenAiCompatProfileRecord {
  id: string;
  name: string;
  preset: OpenAiCompatPresetId;
  baseUrl: string;
  defaultModel: string;
  apiKey: string | null;
  apiKeyEnvVar: string | null;
  isEnabled: boolean;
  totalCalls: number;
  totalFailures: number;
  lastUsedUtc: string | null;
  lastErrorSummary: string | null;
  tokenUsage: TokenUsageMetrics;
}

export interface OpenAiCompatPublicProfile {
  id: string;
  name: string;
  preset: OpenAiCompatPresetId;
  baseUrl: string;
  defaultModel: string;
  isActive: boolean;
  isEnabled: boolean;
  hasApiKey: boolean;
  apiKeySource: "stored" | "env" | "none";
  apiKeyMasked: string | null;
  apiKeyEnvVar: string | null;
  totalCalls: number;
  totalFailures: number;
  lastUsedUtc: string | null;
  lastErrorSummary: string | null;
  tokenUsage: TokenUsageMetrics;
  liveProbeStatus?: "NOT_PROBED" | "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
  liveProbeDetail?: string;
  discoveredModels?: string[];
}

export interface MultiProviderState {
  schemaVersion: number;
  activeProvider: ProviderKind;
  claude: {
    strategy: RoutingStrategy;
    activeAccount: string;
    roundRobinCursor: number;
    defaultModel: string;
    cooldownMinutesOnRateLimit: number;
    accounts: ClaudeAccountRecord[];
  };
  openaiCompat: {
    activeProfileId: string | null;
    profiles: OpenAiCompatProfileRecord[];
  };
  recentActivity: UsageActivityEntry[];
}

export interface ClaudeSectionSnapshot {
  binary: ResolvedBinary | null;
  binaryError: string | null;
  routingStrategy: RoutingStrategy;
  activePrimaryAccount: string;
  nextScheduledAccount?: string | null;
  defaultModel: string;
  availableModels: ModelCatalogEntry[];
  totalCalls: number;
  totalCostUsd: number;
  totalUsage: TokenUsageMetrics;
  accounts: ClaudeAccountHealthEntry[];
}

export interface OpenAiCompatSectionSnapshot {
  activeProfileId: string | null;
  totalCalls: number;
  totalUsage: TokenUsageMetrics;
  profiles: OpenAiCompatPublicProfile[];
  presets: OpenAiCompatPreset[];
}

export interface PanelSnapshotPayload {
  [key: string]: unknown;
  activeProvider?: ProviderKind;
  binary: ResolvedBinary | null;
  binaryError?: string | null;
  poolConfigFile: string;
  routingStrategy: RoutingStrategy;
  activePrimaryAccount: string;
  nextScheduledAccount?: string | null;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort;
  cooldownMinutesOnRateLimit: number;
  reuseSessions?: boolean;
  fastMode?: boolean;
  activeSessionCount?: number;
  availableModels: ModelCatalogEntry[];
  totalCalls: number;
  totalUsage: TokenUsageMetrics;
  accounts: AccountHealthEntry[];
  recentActivity: UsageActivityEntry[];
  claude?: ClaudeSectionSnapshot;
  openaiCompat?: OpenAiCompatSectionSnapshot;
}

export interface FailoverHop {
  fromAlias: string;
  reasonKind: FailureKind;
  reasonSummary: string;
}

export interface CodexAskOptions {
  prompt: string;
  workspaceDir?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  account?: string;
  imagePaths?: string[];
  contextFiles?: string[];
  timeoutSeconds?: number;
  newSession?: boolean;
  fastMode?: boolean;
}

export type ReviewScope = "uncommitted" | "base_branch" | "commit";

export interface CodexReviewOptions {
  scope: ReviewScope;
  workspaceDir: string;
  baseBranch?: string;
  commitSha?: string;
  instructions?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  account?: string;
  timeoutSeconds?: number;
}

export interface CodexRunSuccess {
  provider?: ProviderKind;
  outputText: string;
  executedAccount: string;
  executedModel: string;
  reasoningEffort: ReasoningEffort;
  durationMs: number;
  tokenUsage: TokenUsageMetrics;
  costUsd?: number;
  resumedSession?: boolean;
  fastModeUsed?: boolean;
  sessionThreadId?: string | null;
  failoverHops: FailoverHop[];
}
