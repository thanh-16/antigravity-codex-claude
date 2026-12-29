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
  accountAlias: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  kind: ActivityKind;
  durationMs: number;
  usage: TokenUsageMetrics;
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
  accounts: AccountRecord[];
  recentActivity: UsageActivityEntry[];
}

export type BinarySource =
  | "env_override"
  | "system_path"
  | "vscode_extension"
  | "antigravity_extension";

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
  alias: string;
  codexHomePath: string;
  mode: "device" | "browser";
  verificationUrl: string | null;
  userCode: string | null;
  instructions: string;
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
  liveProbeStatus?: "NOT_PROBED" | "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
  liveProbeDetail?: string;
}

export interface PanelSnapshotPayload {
  [key: string]: unknown;
  binary: ResolvedBinary;
  poolConfigFile: string;
  routingStrategy: RoutingStrategy;
  activePrimaryAccount: string;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort;
  cooldownMinutesOnRateLimit: number;
  availableModels: ModelCatalogEntry[];
  totalCalls: number;
  totalUsage: TokenUsageMetrics;
  accounts: AccountHealthEntry[];
  recentActivity: UsageActivityEntry[];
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
  timeoutSeconds?: number;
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
  outputText: string;
  executedAccount: string;
  executedModel: string;
  reasoningEffort: ReasoningEffort;
  durationMs: number;
  tokenUsage: TokenUsageMetrics;
  failoverHops: FailoverHop[];
}
