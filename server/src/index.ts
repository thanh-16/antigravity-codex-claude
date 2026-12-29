import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AccountPoolManager } from "./account-pool.js";
import { resolveCodexBinary, resolveCodexBinarySafe } from "./binary-resolver.js";
import {
  ClaudeRunner,
  resolveClaudeBinary,
  resolveClaudeBinarySafe,
  shutdownActiveClaudeProcesses,
} from "./claude-runner.js";
import { CodexRunner, shutdownActiveCodexProcesses } from "./codex-runner.js";
import { OpenAiCompatRunner } from "./openai-compat-runner.js";
import { cleanupIsolatedFallbackWorkingDir } from "./path-guard.js";
import { ProviderStoreManager } from "./provider-store.js";
import type {
  CodexRunSuccess,
  PanelSnapshotPayload,
  ProviderKind,
  UsageActivityEntry,
} from "./types.js";

const PANEL_RESOURCE_URI = "ui://chatgpt-codex/studio.html";
const PANEL_MIME_TYPE = "text/html;profile=mcp-app";
const currentFileDir = path.dirname(fileURLToPath(import.meta.url));
const defaultPanelHtmlPath = path.join(currentFileDir, "studio.html");

const poolManager = new AccountPoolManager();
const providerStore = new ProviderStoreManager();

function getCodexProtectedDirs(): string[] {
  const paths = poolManager.getPoolPaths();
  const state = poolManager.loadState();
  return [
    paths.defaultCodexHomePath,
    paths.poolDir,
    ...state.accounts.map((acc) => acc.codexHomePath),
  ];
}

const codexRunner = new CodexRunner(
  poolManager,
  undefined,
  undefined,
  () => providerStore.getProtectedDirs()
);
const claudeRunner = new ClaudeRunner(providerStore, () => getCodexProtectedDirs());
const openAiCompatRunner = new OpenAiCompatRunner(providerStore, () =>
  getCodexProtectedDirs()
);

function cleanupAllSubprocesses(): void {
  poolManager.shutdownAllPendingLogins();
  providerStore.shutdownAllPendingLogins();
  shutdownActiveCodexProcesses();
  shutdownActiveClaudeProcesses();
  cleanupIsolatedFallbackWorkingDir();
}

process.once("SIGINT", () => {
  cleanupAllSubprocesses();
  process.exit(0);
});
process.once("SIGTERM", () => {
  cleanupAllSubprocesses();
  process.exit(0);
});
process.stdin.once("close", () => {
  cleanupAllSubprocesses();
});

const ProviderKindEnum = z.enum(["codex", "claude", "openai-compat"]);
const ReasoningEffortEnum = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const RoutingStrategyEnum = z.enum(["auto-failover", "round-robin", "pinned"]);
const OpenAiCompatPresetEnum = z.enum([
  "deepseek",
  "openrouter",
  "groq",
  "xai",
  "ollama",
  "lmstudio",
  "custom",
]);

const PanelStatusSchema = z.object({
  verify_live: z.boolean().optional().default(false),
  refresh_quota: z.boolean().optional().default(false),
});

const CodexAskSchema = z.object({
  prompt: z.string().min(1).max(200000),
  provider: ProviderKindEnum.optional(),
  workspace_dir: z.string().max(1024).optional(),
  model: z.string().max(128).optional(),
  reasoning_effort: ReasoningEffortEnum.optional(),
  account: z.string().max(32).optional(),
  profile_id: z.string().max(32).optional(),
  image_paths: z.array(z.string().max(1024)).max(6).optional(),
  context_files: z.array(z.string().max(1024)).max(10).optional(),
  timeout_seconds: z.number().int().min(15).max(600).optional(),
  new_session: z.boolean().optional().default(false),
  fast_mode: z.boolean().optional(),
});

const CodexReviewSchema = z.object({
  workspace_dir: z.string().min(1).max(1024),
  provider: z.enum(["codex", "claude"]).optional(),
  scope: z.enum(["uncommitted", "base_branch", "commit"]).optional().default("uncommitted"),
  base_branch: z.string().max(128).optional().default("develop"),
  commit_sha: z.string().max(64).optional(),
  instructions: z.string().max(50000).optional(),
  model: z.string().max(128).optional(),
  reasoning_effort: ReasoningEffortEnum.optional(),
  account: z.string().max(32).optional(),
  timeout_seconds: z.number().int().min(30).max(600).optional(),
});

const CodexAccountManageSchema = z.object({
  action: z.enum([
    "login_device",
    "login_browser",
    "set_active",
    "rename_account",
    "probe_account",
    "set_strategy",
    "set_default_model",
    "set_reuse_sessions",
    "set_fast_mode",
    "reset_sessions",
    "toggle_account",
    "clear_cooldown",
    "remove_account",
    "reset_stats",
  ]),
  alias: z.string().max(32).optional(),
  label: z.string().max(120).optional(),
  strategy: RoutingStrategyEnum.optional(),
  model: z.string().max(128).optional(),
  reasoning_effort: ReasoningEffortEnum.optional(),
  enabled: z.boolean().optional(),
});

const ClaudeAccountManageSchema = z.object({
  action: z.enum([
    "login_browser",
    "set_active",
    "rename_account",
    "probe_account",
    "set_strategy",
    "set_default_model",
    "toggle_account",
    "clear_cooldown",
    "remove_account",
    "reset_stats",
  ]),
  alias: z.string().max(32).optional(),
  label: z.string().max(120).optional(),
  strategy: RoutingStrategyEnum.optional(),
  model: z.string().max(128).optional(),
  enabled: z.boolean().optional(),
});

const ProviderManageSchema = z.object({
  action: z.enum([
    "set_active_provider",
    "upsert_profile",
    "set_active_profile",
    "remove_profile",
    "probe_profile",
    "reset_stats",
  ]),
  provider: ProviderKindEnum.optional(),
  profile_id: z.string().max(32).optional(),
  name: z.string().max(80).optional(),
  preset: OpenAiCompatPresetEnum.optional(),
  base_url: z.string().max(512).optional(),
  default_model: z.string().max(128).optional(),
  api_key: z.string().max(512).optional(),
  api_key_env_var: z.string().max(64).optional(),
  set_active: z.boolean().optional(),
});

function formatExecutionFooter(result: CodexRunSuccess): string {
  const providerLabel =
    result.provider === "claude"
      ? "Claude Code Bridge"
      : result.provider === "openai-compat"
        ? "OpenAI-Compatible Bridge"
        : "ChatGPT Codex Bridge";

  const hopNote =
    result.failoverHops.length > 0
      ? ` | Đã tự chuyển tài khoản (${result.failoverHops
          .map((hop) => `${hop.fromAlias}: ${hop.reasonKind}`)
          .join(" -> ")} -> ${result.executedAccount})`
      : "";
  const seconds = (result.durationMs / 1000).toFixed(1);
  const usage = result.tokenUsage;
  const cachePct =
    usage.inputTokens > 0
      ? Math.min(100, Math.round((usage.cachedInputTokens / usage.inputTokens) * 100))
      : 0;
  const tokenPart =
    usage.inputTokens > 0 || usage.outputTokens > 0
      ? ` | Token: ${usage.inputTokens.toLocaleString("en-US")} in (${cachePct}% cache) · ${usage.outputTokens.toLocaleString("en-US")} out`
      : "";
  const costPart =
    typeof result.costUsd === "number" && result.costUsd > 0
      ? ` | Chi phí: $${result.costUsd.toFixed(4)}`
      : "";
  const sessionPart = result.resumedSession ? " | Nối phiên (cache)" : "";
  const fastPart = result.fastModeUsed ? " | 1-lượt nhanh" : "";

  return `${result.outputText}\n\n---\n*Thực thi qua ${providerLabel} — Tài khoản/Profile: \`${result.executedAccount}\` | Model: \`${result.executedModel}\`${tokenPart}${costPart}${sessionPart}${fastPart} | Thời gian: ${seconds}s${hopNote}*`;
}

function loadPanelHtml(): string {
  const overridePath = process.env.CHATGPT_CODEX_PANEL_HTML?.trim();
  const targetPath =
    overridePath && fs.existsSync(overridePath)
      ? overridePath
      : defaultPanelHtmlPath;
  if (!fs.existsSync(targetPath)) {
    throw new Error(
      `Không tìm thấy tệp giao diện MCP App tại '${targetPath}'. Hãy chạy 'npm run build' trong thư mục server.`
    );
  }
  return fs.readFileSync(targetPath, "utf8");
}

function mergeRecentActivities(
  codexItems: UsageActivityEntry[],
  sharedItems: UsageActivityEntry[]
): UsageActivityEntry[] {
  return [...codexItems, ...sharedItems]
    .sort((a, b) => Date.parse(b.timestampUtc) - Date.parse(a.timestampUtc))
    .slice(0, 40);
}

async function buildUnifiedStatusPayload(
  verifyLive: boolean,
  refreshQuota = false
): Promise<PanelSnapshotPayload> {
  const codexBin = resolveCodexBinarySafe();
  const claudeBin = resolveClaudeBinarySafe();
  const multiState = providerStore.loadState();

  const codexSnapshot = poolManager.buildPanelSnapshot(
    codexBin.binary,
    new Date(),
    codexBin.error
  );
  const claudeSnapshot = providerStore.buildClaudeSectionSnapshot(
    claudeBin.binary,
    claudeBin.error
  );
  const compatSnapshot = providerStore.buildOpenAiCompatSectionSnapshot();

  if (verifyLive) {
    const probeTasks: Array<Promise<void>> = [];

    if (codexBin.binary) {
      const state = poolManager.loadState();
      for (const entry of codexSnapshot.accounts) {
        if (!entry.isEnabled) {
          entry.liveProbeStatus = "NOT_PROBED";
          entry.liveProbeDetail = "Tài khoản đang tạm tắt.";
          continue;
        }
        const rec = state.accounts.find((a) => a.alias === entry.alias);
        if (!rec) continue;
        probeTasks.push(
          codexRunner.probeAccountLive(rec, state.defaultModel).then((live) => {
            entry.liveProbeStatus = live.status;
            entry.liveProbeDetail = live.detail;
          })
        );
      }
    }

    if (claudeBin.binary) {
      const st = providerStore.loadState();
      for (const entry of claudeSnapshot.accounts) {
        if (!entry.isEnabled) {
          entry.liveProbeStatus = "NOT_PROBED";
          entry.liveProbeDetail = "Tài khoản đang tạm tắt.";
          continue;
        }
        const rec = st.claude.accounts.find((a) => a.alias === entry.alias);
        if (!rec) continue;
        probeTasks.push(
          claudeRunner.probeAccountLive(rec, st.claude.defaultModel).then((live) => {
            entry.liveProbeStatus = live.status;
            entry.liveProbeDetail = live.detail;
          })
        );
      }
    }

    for (const profile of compatSnapshot.profiles) {
      if (!profile.isEnabled) continue;
      probeTasks.push(
        openAiCompatRunner.probeProfileLive(profile.id).then((live) => {
          profile.liveProbeStatus = live.status;
          profile.liveProbeDetail = live.detail;
          profile.discoveredModels = live.discoveredModels;
        })
      );
    }

    await Promise.allSettled(probeTasks);
  }

  const refreshedCodex = poolManager.buildPanelSnapshot(
    codexBin.binary,
    new Date(),
    codexBin.error
  );
  for (const nextAcc of refreshedCodex.accounts) {
    const probed = codexSnapshot.accounts.find((item) => item.alias === nextAcc.alias);
    if (probed?.liveProbeStatus) {
      nextAcc.liveProbeStatus = probed.liveProbeStatus;
      nextAcc.liveProbeDetail = probed.liveProbeDetail;
    }
  }

  if (codexBin.binary) {
    const latestState = poolManager.loadState();
    await Promise.allSettled(
      refreshedCodex.accounts.map(async (entry) => {
        if (!entry.isEnabled || !entry.hasAuthFile) {
          entry.quota = null;
          return;
        }
        const rec = latestState.accounts.find((a) => a.alias === entry.alias);
        if (!rec) {
          entry.quota = null;
          return;
        }
        entry.quota = await codexRunner.fetchAccountQuota(
          rec,
          verifyLive ? false : refreshQuota,
          !refreshQuota && !verifyLive
        );
      })
    );
  }

  const refreshedClaude = providerStore.buildClaudeSectionSnapshot(
    claudeBin.binary,
    claudeBin.error
  );
  for (const nextAcc of refreshedClaude.accounts) {
    const probed = claudeSnapshot.accounts.find((item) => item.alias === nextAcc.alias);
    if (probed?.liveProbeStatus) {
      nextAcc.liveProbeStatus = probed.liveProbeStatus;
      nextAcc.liveProbeDetail = probed.liveProbeDetail;
    }
  }

  const refreshedCompat = providerStore.buildOpenAiCompatSectionSnapshot();
  for (const nextProf of refreshedCompat.profiles) {
    const probed = compatSnapshot.profiles.find((item) => item.id === nextProf.id);
    if (probed?.liveProbeStatus) {
      nextProf.liveProbeStatus = probed.liveProbeStatus;
      nextProf.liveProbeDetail = probed.liveProbeDetail;
      nextProf.discoveredModels = probed.discoveredModels;
    }
  }

  return {
    ...refreshedCodex,
    activeSessionCount: codexRunner.getActiveSessionCount(),
    activeProvider: multiState.activeProvider,
    claude: refreshedClaude,
    openaiCompat: refreshedCompat,
    recentActivity: mergeRecentActivities(
      refreshedCodex.recentActivity,
      providerStore.getSharedActivity()
    ),
  };
}

const mcpServer = new Server(
  {
    name: "chatgpt-codex",
    version: "2.4.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

mcpServer.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: PANEL_RESOURCE_URI,
        name: "Codex, Claude & OpenAI-Compatible AI Studio",
        description:
          "Bảng điều khiển tương tác đa nhà cung cấp (ChatGPT Codex, Claude Code, DeepSeek, OpenRouter, Groq, Ollama) kèm chọn model và đo Token thực tế.",
        mimeType: PANEL_MIME_TYPE,
      },
    ],
  };
});

mcpServer.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== PANEL_RESOURCE_URI) {
    throw new Error(`Resource không tồn tại: ${request.params.uri}`);
  }
  const htmlText = loadPanelHtml();
  return {
    contents: [
      {
        uri: PANEL_RESOURCE_URI,
        mimeType: PANEL_MIME_TYPE,
        text: htmlText,
        _meta: {
          ui: {
            prefersBorder: false,
          },
          "com.google.antigravity/ui": {
            scrollable: false,
          },
        },
      },
    ],
  };
});

mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "codex_panel",
        title: "Codex · Claude · AI Bridge",
        description:
          "Mở bảng điều khiển tương tác đa model (OpenAI ChatGPT Codex, Anthropic Claude Code, DeepSeek, OpenRouter, Groq, xAI, Ollama/LM Studio) ngay trong đoạn chat, Side Pane hoặc Sidebar để chọn Model, quản lý nhiều tài khoản và theo dõi lượng Token thực tế.",
        inputSchema: {
          type: "object",
          properties: {
            verify_live: {
              type: "boolean",
              default: false,
              description: "Đặt true để kiểm tra kết nối sống cho các nhà cung cấp đang bật.",
            },
            refresh_quota: {
              type: "boolean",
              default: false,
              description: "Đặt true để ép đọc lại hạn mức phần trăm 5h/7d trực tiếp từ OpenAI (bỏ cache 60s).",
            },
          },
        },
        _meta: {
          ui: {
            resourceUri: PANEL_RESOURCE_URI,
            visibility: ["model", "app"],
          },
          "com.google.antigravity/ui": {
            entrypoints: [
              { type: "aux_pane", title: "Codex & Claude" },
              { type: "global", title: "Codex & Claude" },
            ],
          },
        },
      },
      {
        name: "codex_ask",
        description:
          "Gửi câu hỏi, phân tích mã nguồn hoặc hội chẩn kiến trúc tới nhà cung cấp AI đang chọn (OpenAI ChatGPT Codex, Anthropic Claude Code, hoặc OpenAI-Compatible API như DeepSeek / OpenRouter / Groq / Ollama) ở chế độ chỉ-đọc an toàn kèm đo Token thực tế.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "Câu hỏi hoặc yêu cầu phân tích cần gửi tới model.",
            },
            provider: {
              type: "string",
              enum: ["codex", "claude", "openai-compat"],
              description: "Nhà cung cấp muốn gọi (bỏ trống để lấy theo provider đang chọn trên bảng điều khiển).",
            },
            workspace_dir: {
              type: "string",
              description: "Đường dẫn tuyệt đối thư mục dự án (chế độ chỉ-đọc an toàn).",
            },
            model: {
              type: "string",
              description: "Mã model tùy chọn (vd: gpt-6.3-astra, claude-sonnet-4-5, deepseek-reasoner, qwen2.5-coder:14b).",
            },
            reasoning_effort: {
              type: "string",
              enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
              description: "Độ sâu suy luận cho OpenAI Codex.",
            },
            account: {
              type: "string",
              description: "Tên định danh tài khoản (Codex hoặc Claude). Bỏ trống để tự điều phối.",
            },
            profile_id: {
              type: "string",
              description: "Mã profile API khi provider='openai-compat' (vd: deepseek, openrouter, ollama).",
            },
            image_paths: {
              type: "array",
              items: { type: "string" },
              description: "Danh sách ảnh đính kèm (cho Codex).",
            },
            context_files: {
              type: "array",
              items: { type: "string" },
              description: "Danh sách tệp văn bản chỉ-đọc trong workspace_dir đính kèm sẵn cho Codex, Claude hoặc API (tối đa 10 tệp, tự chặn .env/khóa bí mật, giúp trả lời nhanh 1 lượt đỡ tốn quota quét repo).",
            },
            timeout_seconds: {
              type: "integer",
              minimum: 15,
              maximum: 600,
              default: 240,
            },
            new_session: {
              type: "boolean",
              default: false,
              description: "Đặt true để bắt đầu phiên hỏi mới (bỏ qua nối phiên cache cho Codex).",
            },
            fast_mode: {
              type: "boolean",
              description: "Đặt true để chạy Codex chế độ trực tiếp 1 lượt (không mở shell quét repo, tiết kiệm 80–95% quota khi đã đính kèm context_files hoặc hỏi trực tiếp).",
            },
          },
          required: ["prompt"],
        },
      },
      {
        name: "codex_review",
        description:
          "Chạy thẩm định mã nguồn (Code Review, chỉ-đọc) trên Git repository bằng OpenAI Codex hoặc Anthropic Claude Code (uncommitted, so với nhánh develop/main, hoặc theo mã commit) có đo Token thực tế và tự nhảy tài khoản.",
        inputSchema: {
          type: "object",
          properties: {
            workspace_dir: {
              type: "string",
              description: "Đường dẫn tuyệt đối thư mục Git repository cần review.",
            },
            provider: {
              type: "string",
              enum: ["codex", "claude"],
              description: "Chọn hãng review: 'codex' hoặc 'claude' (mặc định theo bảng điều khiển).",
            },
            scope: {
              type: "string",
              enum: ["uncommitted", "base_branch", "commit"],
              default: "uncommitted",
            },
            base_branch: { type: "string", default: "develop" },
            commit_sha: { type: "string" },
            instructions: { type: "string" },
            model: { type: "string" },
            reasoning_effort: {
              type: "string",
              enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
            },
            account: { type: "string" },
            timeout_seconds: { type: "integer", minimum: 30, maximum: 600, default: 300 },
          },
          required: ["workspace_dir"],
        },
      },
      {
        name: "codex_accounts_status",
        description:
          "Kiểm tra trạng thái toàn bộ dàn tài khoản ChatGPT Codex, Claude Code, các cấu hình API (DeepSeek/OpenRouter/Ollama) và thống kê Token thực tế.",
        inputSchema: {
          type: "object",
          properties: {
            verify_live: { type: "boolean", default: false },
            refresh_quota: { type: "boolean", default: false },
          },
        },
        _meta: {
          ui: {
            resourceUri: PANEL_RESOURCE_URI,
            visibility: ["model", "app"],
          },
        },
      },
      {
        name: "codex_account_manage",
        description:
          "Quản lý dàn tài khoản OpenAI ChatGPT Codex (login trình duyệt cho Business, mã thiết bị cho Plus, đổi model/effort/xoay vòng, đặt lại thống kê).",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "login_device",
                "login_browser",
                "set_active",
                "rename_account",
                "probe_account",
                "set_strategy",
                "set_default_model",
                "set_reuse_sessions",
                "set_fast_mode",
                "reset_sessions",
                "toggle_account",
                "clear_cooldown",
                "remove_account",
                "reset_stats",
              ],
            },
            alias: { type: "string" },
            label: { type: "string" },
            strategy: { type: "string", enum: ["auto-failover", "round-robin", "pinned"] },
            model: { type: "string" },
            reasoning_effort: {
              type: "string",
              enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
            },
            enabled: { type: "boolean" },
          },
          required: ["action"],
        },
        _meta: {
          ui: {
            visibility: ["model", "app"],
          },
        },
      },
      {
        name: "claude_account_manage",
        description:
          "Quản lý dàn tài khoản Anthropic Claude Code CLI (đăng nhập trình duyệt OAuth cô lập theo CLAUDE_CONFIG_DIR, chọn model Claude Sonnet/Opus/Haiku, đổi chiến lược xoay vòng, xóa cooldown, đặt lại thống kê).",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "login_browser",
                "set_active",
                "rename_account",
                "probe_account",
                "set_strategy",
                "set_default_model",
                "toggle_account",
                "clear_cooldown",
                "remove_account",
                "reset_stats",
              ],
            },
            alias: { type: "string" },
            label: { type: "string" },
            strategy: { type: "string", enum: ["auto-failover", "round-robin", "pinned"] },
            model: { type: "string" },
            enabled: { type: "boolean" },
          },
          required: ["action"],
        },
        _meta: {
          ui: {
            visibility: ["model", "app"],
          },
        },
      },
      {
        name: "provider_manage",
        description:
          "Chuyển đổi nhà cung cấp AI đang dùng (codex / claude / openai-compat) và quản lý cấu hình API chuẩn OpenAI (DeepSeek, OpenRouter, Groq, xAI Grok, Ollama / LM Studio chạy cục bộ).",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "set_active_provider",
                "upsert_profile",
                "set_active_profile",
                "remove_profile",
                "probe_profile",
                "reset_stats",
              ],
            },
            provider: { type: "string", enum: ["codex", "claude", "openai-compat"] },
            profile_id: { type: "string" },
            name: { type: "string" },
            preset: {
              type: "string",
              enum: ["deepseek", "openrouter", "groq", "xai", "ollama", "lmstudio", "custom"],
            },
            base_url: { type: "string" },
            default_model: { type: "string" },
            api_key: { type: "string" },
            api_key_env_var: { type: "string" },
            set_active: { type: "boolean" },
          },
          required: ["action"],
        },
        _meta: {
          ui: {
            visibility: ["app"],
          },
        },
      },
    ],
  };
});

mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;

  try {
    if (name === "codex_panel" || name === "codex_accounts_status") {
      const parsed = PanelStatusSchema.parse(rawArgs ?? {});
      const payload = await buildUnifiedStatusPayload(
        parsed.verify_live,
        parsed.refresh_quota
      );
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (name === "codex_ask") {
      const parsed = CodexAskSchema.parse(rawArgs ?? {});
      const activeProvider: ProviderKind =
        parsed.provider ?? providerStore.loadState().activeProvider;

      if (activeProvider === "claude") {
        const result = await claudeRunner.runAsk({
          prompt: parsed.prompt,
          workspaceDir: parsed.workspace_dir,
          contextFiles: parsed.context_files,
          model: parsed.model,
          account: parsed.account,
          timeoutSeconds: parsed.timeout_seconds,
        });
        return { content: [{ type: "text", text: formatExecutionFooter(result) }] };
      }

      if (activeProvider === "openai-compat") {
        const result = await openAiCompatRunner.runAsk({
          prompt: parsed.prompt,
          profileId: parsed.profile_id ?? parsed.account,
          model: parsed.model,
          workspaceDir: parsed.workspace_dir,
          contextFiles: parsed.context_files,
          timeoutSeconds: parsed.timeout_seconds,
        });
        return { content: [{ type: "text", text: formatExecutionFooter(result) }] };
      }

      const result = await codexRunner.runAsk({
        prompt: parsed.prompt,
        workspaceDir: parsed.workspace_dir,
        contextFiles: parsed.context_files,
        model: parsed.model,
        reasoningEffort: parsed.reasoning_effort,
        account: parsed.account,
        imagePaths: parsed.image_paths,
        timeoutSeconds: parsed.timeout_seconds,
        newSession: parsed.new_session,
        fastMode: parsed.fast_mode,
      });
      return { content: [{ type: "text", text: formatExecutionFooter(result) }] };
    }

    if (name === "codex_review") {
      const parsed = CodexReviewSchema.parse(rawArgs ?? {});
      const active = providerStore.loadState().activeProvider;
      const effectiveProvider =
        parsed.provider ?? (active === "claude" ? "claude" : "codex");

      if (effectiveProvider === "claude") {
        const result = await claudeRunner.runReview({
          workspaceDir: parsed.workspace_dir,
          scope: parsed.scope,
          baseBranch: parsed.base_branch,
          commitSha: parsed.commit_sha,
          instructions: parsed.instructions,
          model: parsed.model,
          account: parsed.account,
          timeoutSeconds: parsed.timeout_seconds,
        });
        return { content: [{ type: "text", text: formatExecutionFooter(result) }] };
      }

      const result = await codexRunner.runReview({
        workspaceDir: parsed.workspace_dir,
        scope: parsed.scope,
        baseBranch: parsed.base_branch,
        commitSha: parsed.commit_sha,
        instructions: parsed.instructions,
        model: parsed.model,
        reasoningEffort: parsed.reasoning_effort,
        account: parsed.account,
        timeoutSeconds: parsed.timeout_seconds,
      });
      return { content: [{ type: "text", text: formatExecutionFooter(result) }] };
    }

    if (name === "codex_account_manage") {
      const parsed = CodexAccountManageSchema.parse(rawArgs ?? {});

      switch (parsed.action) {
        case "login_device":
        case "login_browser": {
          const binaryInfo = resolveCodexBinary();
          const targetAlias = parsed.alias?.trim() || "default";
          const mode = parsed.action === "login_device" ? "device" : "browser";
          const launch = await poolManager.launchLoginFlow(
            targetAlias,
            mode,
            {
              executablePath: binaryInfo.executablePath,
              prefixArgs: binaryInfo.prefixArgs,
            },
            parsed.label,
            parsed.model
          );
          codexRunner.invalidateQuotaCache(targetAlias);
          codexRunner.resetSessions(targetAlias);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: JSON.stringify(launch, null, 2) }],
            structuredContent: { ...launch, provider: "codex", snapshot: fresh },
          };
        }
        case "set_active": {
          if (!parsed.alias) throw new Error("Cần truyền 'alias'.");
          const updated = poolManager.setActiveAccount(parsed.alias);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã đặt '${updated.activeAccount}' làm tài khoản Codex ưu tiên.` }],
            structuredContent: fresh,
          };
        }
        case "rename_account": {
          if (!parsed.alias || !parsed.label) {
            throw new Error("Cần truyền đủ 'alias' và 'label' mới.");
          }
          const renamed = poolManager.renameAccount(parsed.alias, parsed.label);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã đổi tên '${renamed.alias}' thành '${renamed.label}'.` }],
            structuredContent: fresh,
          };
        }
        case "probe_account": {
          if (!parsed.alias) throw new Error("Cần truyền 'alias' cần kiểm tra.");
          const normalized = AccountPoolManager.validateAlias(parsed.alias);
          const state = poolManager.loadState();
          const rec = state.accounts.find((a) => a.alias === normalized);
          if (!rec) throw new Error(`Không tìm thấy tài khoản Codex '${normalized}'.`);
          const live = await codexRunner.probeAccountLive(rec, state.defaultModel);
          const fresh = await buildUnifiedStatusPayload(false, false);
          const entry = fresh.accounts.find((a) => a.alias === normalized);
          if (entry) {
            entry.liveProbeStatus = live.status;
            entry.liveProbeDetail = live.detail;
          }
          return {
            content: [{ type: "text", text: `[${normalized}] ${live.detail}` }],
            structuredContent: fresh,
          };
        }
        case "set_strategy": {
          if (!parsed.strategy) throw new Error("Cần truyền 'strategy'.");
          const updated = poolManager.setStrategy(parsed.strategy);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã đổi chiến lược Codex sang '${updated.strategy}'.` }],
            structuredContent: fresh,
          };
        }
        case "set_default_model": {
          if (parsed.alias && parsed.alias.trim().length > 0) {
            const perAcc = poolManager.setAccountPreferredModel(
              parsed.alias,
              parsed.model ?? null
            );
            const fresh = await buildUnifiedStatusPayload(false);
            return {
              content: [{ type: "text", text: `Đã cập nhật model cho Codex '${perAcc.alias}'.` }],
              structuredContent: fresh,
            };
          }
          if (!parsed.model && !parsed.reasoning_effort) {
            throw new Error("Cần truyền 'model' hoặc 'reasoning_effort'.");
          }
          const updated = poolManager.setDefaultModel(
            parsed.model,
            parsed.reasoning_effort
          );
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [
              {
                type: "text",
                text: `Đã cập nhật Codex mặc định: ${updated.defaultModel} (${updated.defaultReasoningEffort}).`,
              },
            ],
            structuredContent: fresh,
          };
        }
        case "set_reuse_sessions": {
          if (typeof parsed.enabled !== "boolean") {
            throw new Error("Cần truyền 'enabled' (true/false).");
          }
          const updated = poolManager.setReuseSessions(parsed.enabled);
          if (!parsed.enabled) {
            codexRunner.resetSessions();
          }
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [
              {
                type: "text",
                text: updated.reuseSessions
                  ? "Đã bật giữ phiên Codex (nối phiên ăn cache 80–95%)."
                  : "Đã tắt giữ phiên Codex (mỗi lượt mở phiên mới).",
              },
            ],
            structuredContent: fresh,
          };
        }
        case "set_fast_mode": {
          if (typeof parsed.enabled !== "boolean") {
            throw new Error("Cần truyền 'enabled' (true/false).");
          }
          const updated = poolManager.setFastMode(parsed.enabled);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [
              {
                type: "text",
                text: updated.fastMode
                  ? "Đã bật chế độ Trực tiếp 1 lượt (tiết kiệm 80–95% quota, không quét shell)."
                  : "Đã chuyển về chế độ Tự động (cho phép Codex đọc thêm tệp trong repo khi cần).",
              },
            ],
            structuredContent: fresh,
          };
        }
        case "reset_sessions": {
          const targetAlias =
            parsed.alias && parsed.alias.trim().length > 0
              ? AccountPoolManager.validateAlias(parsed.alias)
              : undefined;
          const cleared = codexRunner.resetSessions(targetAlias);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [
              {
                type: "text",
                text:
                  cleared > 0
                    ? `Đã tạo phiên mới (đóng ${cleared} phiên lưu tạm).`
                    : "Sẵn sàng mở phiên hội thoại mới.",
              },
            ],
            structuredContent: fresh,
          };
        }
        case "toggle_account": {
          if (!parsed.alias || typeof parsed.enabled !== "boolean") {
            throw new Error("Cần truyền đủ 'alias' và 'enabled'.");
          }
          const toggled = poolManager.toggleAccount(parsed.alias, parsed.enabled);
          if (!parsed.enabled) {
            codexRunner.resetSessions(toggled.alias);
          }
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [
              {
                type: "text",
                text: `Đã ${parsed.enabled ? "bật" : "tắt"} tài khoản Codex '${toggled.alias}'.`,
              },
            ],
            structuredContent: fresh,
          };
        }
        case "clear_cooldown": {
          const cleared = poolManager.clearCooldownAndErrors(parsed.alias);
          codexRunner.invalidateQuotaCache(cleared.normalizedAlias ?? undefined);
          const fresh = await buildUnifiedStatusPayload(false, false);
          return {
            content: [
              {
                type: "text",
                text: `Đã gỡ tạm nghỉ cho Codex ${cleared.normalizedAlias ?? "toàn bộ dàn tài khoản"}.`,
              },
            ],
            structuredContent: fresh,
          };
        }
        case "remove_account": {
          if (!parsed.alias) throw new Error("Cần truyền 'alias'.");
          const removed = poolManager.removeAccount(parsed.alias);
          codexRunner.invalidateQuotaCache(removed.alias);
          codexRunner.resetSessions(removed.alias);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã gỡ tài khoản Codex '${removed.alias}'.` }],
            structuredContent: fresh,
          };
        }
        case "reset_stats": {
          poolManager.resetUsageStats(parsed.alias);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: "Đã đặt lại bộ đếm token cho Codex." }],
            structuredContent: fresh,
          };
        }
      }
    }

    if (name === "claude_account_manage") {
      const parsed = ClaudeAccountManageSchema.parse(rawArgs ?? {});

      switch (parsed.action) {
        case "login_browser": {
          const claudeBin = resolveClaudeBinary();
          const targetAlias = parsed.alias?.trim() || "default";
          const launch = await providerStore.launchClaudeLoginFlow(
            targetAlias,
            {
              executablePath: claudeBin.executablePath,
              prefixArgs: claudeBin.prefixArgs,
            },
            parsed.label,
            parsed.model
          );
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: JSON.stringify(launch, null, 2) }],
            structuredContent: { ...launch, provider: "claude", snapshot: fresh },
          };
        }
        case "set_active": {
          if (!parsed.alias) throw new Error("Cần truyền 'alias' tài khoản Claude.");
          const st = providerStore.setActiveClaudeAccount(parsed.alias);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã đặt '${st.claude.activeAccount}' làm tài khoản Claude ưu tiên.` }],
            structuredContent: fresh,
          };
        }
        case "rename_account": {
          if (!parsed.alias || !parsed.label) {
            throw new Error("Cần truyền đủ 'alias' và 'label' mới.");
          }
          const renamed = providerStore.renameClaudeAccount(parsed.alias, parsed.label);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã đổi tên Claude '${renamed.alias}' thành '${renamed.label}'.` }],
            structuredContent: fresh,
          };
        }
        case "probe_account": {
          if (!parsed.alias) throw new Error("Cần truyền 'alias' tài khoản Claude cần kiểm tra.");
          const normalized = AccountPoolManager.validateAlias(parsed.alias);
          const st = providerStore.loadState();
          const rec = st.claude.accounts.find((a) => a.alias === normalized);
          if (!rec) throw new Error(`Không tìm thấy tài khoản Claude '${normalized}'.`);
          const live = await claudeRunner.probeAccountLive(rec, st.claude.defaultModel);
          const fresh = await buildUnifiedStatusPayload(false);
          const entry = fresh.claude?.accounts.find((a) => a.alias === normalized);
          if (entry) {
            entry.liveProbeStatus = live.status;
            entry.liveProbeDetail = live.detail;
          }
          return {
            content: [{ type: "text", text: `[claude:${normalized}] ${live.detail}` }],
            structuredContent: fresh,
          };
        }
        case "set_strategy": {
          if (!parsed.strategy) throw new Error("Cần truyền 'strategy'.");
          const st = providerStore.setClaudeStrategy(parsed.strategy);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã đổi chiến lược Claude sang '${st.claude.strategy}'.` }],
            structuredContent: fresh,
          };
        }
        case "set_default_model": {
          if (parsed.alias && parsed.alias.trim().length > 0) {
            const rec = providerStore.setClaudeAccountPreferredModel(
              parsed.alias,
              parsed.model ?? null
            );
            const fresh = await buildUnifiedStatusPayload(false);
            return {
              content: [{ type: "text", text: `Đã cập nhật model cho Claude '${rec.alias}'.` }],
              structuredContent: fresh,
            };
          }
          if (!parsed.model) throw new Error("Cần truyền 'model' cho Claude.");
          const st = providerStore.setClaudeDefaultModel(parsed.model);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã đặt model Claude mặc định: ${st.claude.defaultModel}.` }],
            structuredContent: fresh,
          };
        }
        case "toggle_account": {
          if (!parsed.alias || typeof parsed.enabled !== "boolean") {
            throw new Error("Cần truyền đủ 'alias' và 'enabled'.");
          }
          const rec = providerStore.toggleClaudeAccount(parsed.alias, parsed.enabled);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [
              {
                type: "text",
                text: `Đã ${parsed.enabled ? "bật" : "tắt"} tài khoản Claude '${rec.alias}'.`,
              },
            ],
            structuredContent: fresh,
          };
        }
        case "clear_cooldown": {
          const cleared = providerStore.clearClaudeCooldown(parsed.alias);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [
              {
                type: "text",
                text: `Đã gỡ tạm nghỉ cho Claude ${cleared.normalizedAlias ?? "toàn bộ dàn tài khoản"}.`,
              },
            ],
            structuredContent: fresh,
          };
        }
        case "remove_account": {
          if (!parsed.alias) throw new Error("Cần truyền 'alias' tài khoản Claude cần gỡ.");
          const removed = providerStore.removeClaudeAccount(parsed.alias);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã gỡ tài khoản Claude '${removed.alias}'.` }],
            structuredContent: fresh,
          };
        }
        case "reset_stats": {
          providerStore.resetProviderStats("claude");
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: "Đã đặt lại bộ đếm token cho Claude Code." }],
            structuredContent: fresh,
          };
        }
      }
    }

    if (name === "provider_manage") {
      const parsed = ProviderManageSchema.parse(rawArgs ?? {});

      switch (parsed.action) {
        case "set_active_provider": {
          if (!parsed.provider) throw new Error("Cần truyền 'provider'.");
          providerStore.setActiveProvider(parsed.provider);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã chuyển nhà cung cấp mặc định sang '${parsed.provider}'.` }],
            structuredContent: fresh,
          };
        }
        case "upsert_profile": {
          if (!parsed.profile_id || !parsed.base_url || !parsed.default_model) {
            throw new Error("Cần truyền đủ 'profile_id', 'base_url' và 'default_model'.");
          }
          const saved = providerStore.upsertOpenAiCompatProfile({
            id: parsed.profile_id,
            name: parsed.name,
            preset: parsed.preset,
            baseUrl: parsed.base_url,
            defaultModel: parsed.default_model,
            apiKey: parsed.api_key,
            apiKeyEnvVar: parsed.api_key_env_var,
            setActive: parsed.set_active ?? true,
          });
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [
              {
                type: "text",
                text: `Đã lưu cấu hình API '${saved.name}' (${saved.id}) — Model: ${saved.defaultModel}.`,
              },
            ],
            structuredContent: fresh,
          };
        }
        case "set_active_profile": {
          if (!parsed.profile_id) throw new Error("Cần truyền 'profile_id'.");
          providerStore.setActiveOpenAiCompatProfile(parsed.profile_id);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã chọn profile API '${parsed.profile_id}'.` }],
            structuredContent: fresh,
          };
        }
        case "remove_profile": {
          if (!parsed.profile_id) throw new Error("Cần truyền 'profile_id'.");
          const removed = providerStore.removeOpenAiCompatProfile(parsed.profile_id);
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: `Đã xóa cấu hình API '${removed.id}'.` }],
            structuredContent: fresh,
          };
        }
        case "probe_profile": {
          if (!parsed.profile_id) throw new Error("Cần truyền 'profile_id'.");
          const normalizedId = ProviderStoreManager.validateIdentifier(
            parsed.profile_id,
            "Mã profile API"
          );
          const probe = await openAiCompatRunner.probeProfileLive(normalizedId);
          const fresh = await buildUnifiedStatusPayload(false);
          const matching = fresh.openaiCompat?.profiles.find(
            (p) => p.id === normalizedId
          );
          if (matching) {
            matching.liveProbeStatus = probe.status;
            matching.liveProbeDetail = probe.detail;
            matching.discoveredModels = probe.discoveredModels;
          }
          return {
            content: [{ type: "text", text: `[${normalizedId}] ${probe.detail}` }],
            structuredContent: fresh,
          };
        }
        case "reset_stats": {
          poolManager.resetUsageStats();
          providerStore.resetProviderStats("all");
          const fresh = await buildUnifiedStatusPayload(false);
          return {
            content: [{ type: "text", text: "Đã đặt lại bộ đếm token cho toàn bộ các nhà cung cấp." }],
            structuredContent: fresh,
          };
        }
      }
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Công cụ không tồn tại: ${name}` }],
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: "text", text: `Lỗi AI Model Bridge: ${message}` }],
    };
  }
});

async function bootstrapServer(): Promise<void> {
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  console.error("Codex, Claude & Multi-Provider MCP App Server v2.4.0 running on stdio.");
}

bootstrapServer().catch((fatalErr: unknown) => {
  console.error("Fatal startup error in AI Bridge MCP Server:", fatalErr);
  process.exit(1);
});
