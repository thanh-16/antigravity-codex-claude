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
import { resolveCodexBinary } from "./binary-resolver.js";
import { CodexRunner, shutdownActiveCodexProcesses } from "./codex-runner.js";
import type { CodexRunSuccess } from "./types.js";

const PANEL_RESOURCE_URI = "ui://chatgpt-codex/studio.html";
const PANEL_MIME_TYPE = "text/html;profile=mcp-app";
const currentFileDir = path.dirname(fileURLToPath(import.meta.url));
const defaultPanelHtmlPath = path.join(currentFileDir, "studio.html");

const poolManager = new AccountPoolManager();
const codexRunner = new CodexRunner(poolManager);

function cleanupAllSubprocesses(): void {
  poolManager.shutdownAllPendingLogins();
  shutdownActiveCodexProcesses();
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

const ReasoningEffortEnum = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const RoutingStrategyEnum = z.enum(["auto-failover", "round-robin", "pinned"]);

const CodexPanelSchema = z.object({
  verify_live: z
    .boolean()
    .optional()
    .default(false)
    .describe("Đặt true nếu muốn kiểm tra kết nối sống tới OpenAI ngay khi mở bảng điều khiển."),
});

const CodexAskSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .max(200000)
    .describe("Câu hỏi, yêu cầu phân tích kiến trúc, debug hoặc đoạn code cần hội chẩn với ChatGPT."),
  workspace_dir: z
    .string()
    .max(1024)
    .optional()
    .describe("Đường dẫn tuyệt đối thư mục dự án để GPT tự đọc tệp ngữ cảnh (chế độ chỉ-đọc an toàn)."),
  model: z
    .string()
    .max(128)
    .optional()
    .describe("Mã model muốn gọi (ví dụ: gpt-6.3-astra, gpt-6.2-astra, gpt-6.2-sol, gpt-6-luna). Bỏ trống để dùng model mặc định."),
  reasoning_effort: ReasoningEffortEnum.optional().describe(
    "Độ sâu suy luận: low, medium, high (mặc định), xhigh, max, ultra."
  ),
  account: z
    .string()
    .max(32)
    .optional()
    .describe("Tên định danh tài khoản muốn chỉ định đích danh (ví dụ: default, business-2). Bỏ trống để tự điều phối / tự nhảy tài khoản."),
  image_paths: z
    .array(z.string().max(1024))
    .max(6)
    .optional()
    .describe("Danh sách đường dẫn ảnh cục bộ đính kèm (nếu cần GPT đọc giao diện / sơ đồ)."),
  timeout_seconds: z
    .number()
    .int()
    .min(15)
    .max(600)
    .optional()
    .describe("Thời gian chờ tối đa tính bằng giây (mặc định 240s)."),
});

const CodexReviewSchema = z.object({
  workspace_dir: z
    .string()
    .min(1)
    .max(1024)
    .describe("Đường dẫn tuyệt đối tới thư mục Git repository cần review."),
  scope: z
    .enum(["uncommitted", "base_branch", "commit"])
    .optional()
    .default("uncommitted")
    .describe("Phạm vi review: uncommitted (mặc định), base_branch (so với nhánh gốc), hoặc commit."),
  base_branch: z
    .string()
    .max(128)
    .optional()
    .default("develop")
    .describe("Tên nhánh gốc khi scope='base_branch' (mặc định: develop)."),
  commit_sha: z
    .string()
    .max(64)
    .optional()
    .describe("Mã SHA của commit khi scope='commit'."),
  instructions: z
    .string()
    .max(50000)
    .optional()
    .describe("Tiêu chí review trọng tâm tùy chọn (ví dụ: kiểm tra 3NF, RBAC, race condition)."),
  model: z
    .string()
    .max(128)
    .optional()
    .describe("Mã model dùng để review (bỏ trống sẽ lấy model mặc định của dàn tài khoản)."),
  reasoning_effort: ReasoningEffortEnum.optional().describe(
    "Độ sâu suy luận khi review (mặc định: high)."
  ),
  account: z
    .string()
    .max(32)
    .optional()
    .describe("Chỉ định đích danh tài khoản thực thi (tùy chọn)."),
  timeout_seconds: z
    .number()
    .int()
    .min(30)
    .max(600)
    .optional()
    .describe("Thời gian chờ tối đa tính bằng giây (mặc định 300s)."),
});

const CodexAccountsStatusSchema = z.object({
  verify_live: z
    .boolean()
    .optional()
    .default(false)
    .describe("Đặt true để gửi 1 yêu cầu kiểm tra kết nối thật lên máy chủ OpenAI cho từng tài khoản nhằm phát hiện token hết hạn hoặc chạm hạn mức."),
});

const CodexAccountManageSchema = z.object({
  action: z
    .enum([
      "login_device",
      "login_browser",
      "set_active",
      "set_strategy",
      "set_default_model",
      "toggle_account",
      "clear_cooldown",
      "remove_account",
      "reset_stats",
    ])
    .describe(
      "Thao tác quản lý: login_browser (mở trình duyệt, khuyên dùng cho ChatGPT Business), login_device (mã thiết bị 1 lần cho Plus/Tab Ẩn danh), set_active, set_strategy, set_default_model, toggle_account, clear_cooldown, remove_account, reset_stats."
    ),
  alias: z
    .string()
    .max(32)
    .optional()
    .describe("Tên định danh tài khoản (ví dụ: 'default', 'business-2', 'plus-ca-nhan')."),
  label: z
    .string()
    .max(120)
    .optional()
    .describe("Tên gợi nhớ hiển thị cho tài khoản (ví dụ: 'ChatGPT Business Công Ty')."),
  strategy: RoutingStrategyEnum.optional().describe(
    "Chiến lược điều phối dàn tài khoản khi action='set_strategy': auto-failover (mặc định), round-robin (xoay vòng chia tải), hoặc pinned."
  ),
  model: z
    .string()
    .max(128)
    .optional()
    .describe("Tên model mặc định khi action='set_default_model' (ví dụ: gpt-6.3-astra, gpt-6.2-astra, gpt-6.2-sol)."),
  reasoning_effort: ReasoningEffortEnum.optional().describe(
    "Mức suy luận mặc định đi kèm khi action='set_default_model'."
  ),
  enabled: z
    .boolean()
    .optional()
    .describe("Trạng thái bật (true) hoặc tạm tắt (false) khi action='toggle_account'."),
});

function formatExecutionFooter(result: CodexRunSuccess): string {
  const hopNote =
    result.failoverHops.length > 0
      ? ` | Đã tự động chuyển tài khoản (${result.failoverHops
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

  return `${result.outputText}\n\n---\n*Thực thi qua ChatGPT Codex Bridge — Tài khoản: \`${result.executedAccount}\` | Model: \`${result.executedModel}\` (\`${result.reasoningEffort}\`)${tokenPart} | Thời gian: ${seconds}s${hopNote}*`;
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

async function buildStatusPayload(verifyLive: boolean) {
  const binaryInfo = resolveCodexBinary();
  const snapshot = poolManager.buildPanelSnapshot(binaryInfo);

  if (verifyLive) {
    const state = poolManager.loadState();
    for (const entry of snapshot.accounts) {
      if (!entry.isEnabled) {
        entry.liveProbeStatus = "NOT_PROBED";
        entry.liveProbeDetail = "Tài khoản đang tạm tắt.";
        continue;
      }
      const matchingRecord = state.accounts.find(
        (acc) => acc.alias === entry.alias
      );
      if (!matchingRecord) {
        continue;
      }
      const live = await codexRunner.probeAccountLive(
        matchingRecord,
        state.defaultModel
      );
      entry.liveProbeStatus = live.status;
      entry.liveProbeDetail = live.detail;
    }

    const refreshed = poolManager.buildPanelSnapshot(binaryInfo);
    for (const nextAcc of refreshed.accounts) {
      const probed = snapshot.accounts.find((item) => item.alias === nextAcc.alias);
      if (probed) {
        nextAcc.liveProbeStatus = probed.liveProbeStatus;
        nextAcc.liveProbeDetail = probed.liveProbeDetail;
      }
    }
    return refreshed;
  }

  return snapshot;
}

const mcpServer = new Server(
  {
    name: "chatgpt-codex",
    version: "1.1.0",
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
        name: "ChatGPT & Codex Control Panel",
        description:
          "Bảng điều khiển tương tác chọn Model, độ sâu suy luận, xoay vòng nhiều tài khoản ChatGPT và theo dõi lượng Token thực tế.",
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
        title: "ChatGPT & Codex",
        description:
          "Mở bảng điều khiển tương tác ChatGPT & Codex ngay trong Antigravity (hỗ trợ hiện trong đoạn chat, ghim ở Side Pane bên phải, hoặc mở từ Sidebar trái) để bấm chọn Model (gpt-6.3-astra, gpt-6.2-sol...), độ sâu suy luận, quản lý nhiều tài khoản ChatGPT và theo dõi thống kê Token thực tế.",
        inputSchema: {
          type: "object",
          properties: {
            verify_live: {
              type: "boolean",
              default: false,
              description: "Đặt true để kiểm tra kết nối sống tới OpenAI ngay khi mở bảng.",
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
              { type: "aux_pane", title: "ChatGPT & Codex" },
              { type: "global", title: "ChatGPT & Codex" },
            ],
          },
        },
      },
      {
        name: "codex_ask",
        description:
          "Gửi câu hỏi, yêu cầu phân tích mã nguồn, hội chẩn kiến trúc hoặc tìm lỗi tới ChatGPT (OpenAI Codex CLI chính chủ, chế độ chỉ-đọc an toàn) với cơ chế đo Token thực tế và tự động xoay vòng / chuyển đổi dự phòng qua nhiều tài khoản ChatGPT.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "Câu hỏi hoặc yêu cầu phân tích gửi tới ChatGPT.",
            },
            workspace_dir: {
              type: "string",
              description: "Đường dẫn tuyệt đối thư mục dự án để GPT đọc tệp trực tiếp.",
            },
            model: {
              type: "string",
              description: "Mã model tùy chọn (mặc định theo bảng điều khiển, ví dụ gpt-6.3-astra).",
            },
            reasoning_effort: {
              type: "string",
              enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
              description: "Độ sâu suy luận (mặc định theo bảng điều khiển).",
            },
            account: {
              type: "string",
              description: "Chỉ định tài khoản cụ thể (ví dụ: default, business-2). Bỏ trống để tự điều phối.",
            },
            image_paths: {
              type: "array",
              items: { type: "string" },
              description: "Danh sách đường dẫn ảnh đính kèm tùy chọn.",
            },
            timeout_seconds: {
              type: "integer",
              minimum: 15,
              maximum: 600,
              default: 240,
            },
          },
          required: ["prompt"],
        },
      },
      {
        name: "codex_review",
        description:
          "Chạy thẩm định mã nguồn (Code Review) chuyên sâu trên Git repository bằng ChatGPT / Codex (kiểm tra thay đổi chưa commit, so với nhánh develop/main, hoặc theo mã commit), có đo Token thực tế và tự nhảy tài khoản khi hết hạn mức.",
        inputSchema: {
          type: "object",
          properties: {
            workspace_dir: {
              type: "string",
              description: "Đường dẫn tuyệt đối thư mục Git repository cần review.",
            },
            scope: {
              type: "string",
              enum: ["uncommitted", "base_branch", "commit"],
              default: "uncommitted",
              description: "Phạm vi review Git.",
            },
            base_branch: {
              type: "string",
              default: "develop",
              description: "Tên nhánh gốc khi scope='base_branch'.",
            },
            commit_sha: {
              type: "string",
              description: "Mã commit khi scope='commit'.",
            },
            instructions: {
              type: "string",
              description: "Hướng dẫn review trọng tâm tùy chọn.",
            },
            model: {
              type: "string",
              description: "Mã model tùy chọn.",
            },
            reasoning_effort: {
              type: "string",
              enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
              description: "Độ sâu suy luận (mặc định theo bảng điều khiển).",
            },
            account: {
              type: "string",
              description: "Tài khoản chỉ định tùy chọn.",
            },
            timeout_seconds: {
              type: "integer",
              minimum: 30,
              maximum: 600,
              default: 300,
            },
          },
          required: ["workspace_dir"],
        },
      },
      {
        name: "codex_accounts_status",
        description:
          "Kiểm tra trạng thái toàn bộ dàn tài khoản ChatGPT, danh sách model, thống kê Token thực tế (Input / Cache / Output) và hiển thị trực tiếp bảng điều khiển tương tác ngay trong đoạn chat.",
        inputSchema: {
          type: "object",
          properties: {
            verify_live: {
              type: "boolean",
              default: false,
              description: "Đặt true để kiểm tra kết nối thực tế phát hiện token hết hạn (401) hoặc hết quota (429).",
            },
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
          "Thêm hoặc đăng nhập lại tài khoản ChatGPT (mở trình duyệt cho Business hoặc mã thiết bị 1 lần cho Plus/Tab Ẩn danh), đổi model mặc định/model riêng theo acc, đổi độ sâu suy luận, đổi chế độ xoay vòng hoặc đặt lại bộ đếm token.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "login_device",
                "login_browser",
                "set_active",
                "set_strategy",
                "set_default_model",
                "toggle_account",
                "clear_cooldown",
                "remove_account",
                "reset_stats",
              ],
              description: "Thao tác quản lý dàn tài khoản ChatGPT.",
            },
            alias: {
              type: "string",
              description: "Tên tài khoản (ví dụ: default, business-2, plus-ca-nhan).",
            },
            label: {
              type: "string",
              description: "Nhãn mô tả cho tài khoản khi thêm mới.",
            },
            strategy: {
              type: "string",
              enum: ["auto-failover", "round-robin", "pinned"],
              description: "Chiến lược điều phối khi action='set_strategy'.",
            },
            model: {
              type: "string",
              description: "Mã model mặc định (hoặc model riêng khi có alias).",
            },
            reasoning_effort: {
              type: "string",
              enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
              description: "Mức suy luận mặc định tùy chọn.",
            },
            enabled: {
              type: "boolean",
              description: "Bật (true) hoặc tạm tắt (false) khi action='toggle_account'.",
            },
          },
          required: ["action"],
        },
        _meta: {
          ui: {
            visibility: ["model", "app"],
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
      const parsed =
        name === "codex_panel"
          ? CodexPanelSchema.parse(rawArgs ?? {})
          : CodexAccountsStatusSchema.parse(rawArgs ?? {});
      const payload = await buildStatusPayload(parsed.verify_live);
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (name === "codex_ask") {
      const parsed = CodexAskSchema.parse(rawArgs ?? {});
      const result = await codexRunner.runAsk({
        prompt: parsed.prompt,
        workspaceDir: parsed.workspace_dir,
        model: parsed.model,
        reasoningEffort: parsed.reasoning_effort,
        account: parsed.account,
        imagePaths: parsed.image_paths,
        timeoutSeconds: parsed.timeout_seconds,
      });
      return {
        content: [{ type: "text", text: formatExecutionFooter(result) }],
      };
    }

    if (name === "codex_review") {
      const parsed = CodexReviewSchema.parse(rawArgs ?? {});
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
      return {
        content: [{ type: "text", text: formatExecutionFooter(result) }],
      };
    }

    if (name === "codex_account_manage") {
      const parsed = CodexAccountManageSchema.parse(rawArgs ?? {});
      const binaryInfo = resolveCodexBinary();

      switch (parsed.action) {
        case "login_device":
        case "login_browser": {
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
          const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
          return {
            content: [{ type: "text", text: JSON.stringify(launch, null, 2) }],
            structuredContent: {
              ...launch,
              snapshot: freshSnapshot,
            },
          };
        }

        case "set_active": {
          if (!parsed.alias) {
            throw new Error("Cần truyền 'alias' của tài khoản muốn đặt làm mặc định ưu tiên.");
          }
          const updated = poolManager.setActiveAccount(parsed.alias);
          const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
          return {
            content: [
              {
                type: "text",
                text: `Đã đặt '${updated.activeAccount}' làm tài khoản ChatGPT ưu tiên số 1 (chiến lược hiện tại: ${updated.strategy}).`,
              },
            ],
            structuredContent: freshSnapshot,
          };
        }

        case "set_strategy": {
          if (!parsed.strategy) {
            throw new Error(
              "Cần truyền 'strategy' ('auto-failover', 'round-robin', hoặc 'pinned')."
            );
          }
          const updated = poolManager.setStrategy(parsed.strategy);
          const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
          return {
            content: [
              {
                type: "text",
                text: `Đã chuyển chiến lược điều phối dàn tài khoản ChatGPT sang '${updated.strategy}'.`,
              },
            ],
            structuredContent: freshSnapshot,
          };
        }

        case "set_default_model": {
          if (parsed.alias && parsed.alias.trim().length > 0) {
            const perAcc = poolManager.setAccountPreferredModel(
              parsed.alias,
              parsed.model ?? null
            );
            const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
            const msg = perAcc.preferredModel
              ? `Đã gán model riêng '${perAcc.preferredModel}' cho tài khoản '${perAcc.alias}'.`
              : `Đã đưa tài khoản '${perAcc.alias}' về dùng model mặc định chung.`;
            return {
              content: [{ type: "text", text: msg }],
              structuredContent: freshSnapshot,
            };
          }
          if (!parsed.model && !parsed.reasoning_effort) {
            throw new Error("Cần truyền 'model' hoặc 'reasoning_effort'.");
          }
          const updated = poolManager.setDefaultModel(
            parsed.model,
            parsed.reasoning_effort
          );
          const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
          return {
            content: [
              {
                type: "text",
                text: `Đã cập nhật cấu hình mặc định chung: model='${updated.defaultModel}', reasoning_effort='${updated.defaultReasoningEffort}'.`,
              },
            ],
            structuredContent: freshSnapshot,
          };
        }

        case "toggle_account": {
          if (!parsed.alias || typeof parsed.enabled !== "boolean") {
            throw new Error("Cần truyền đủ 'alias' và 'enabled' (true/false).");
          }
          const toggled = poolManager.toggleAccount(parsed.alias, parsed.enabled);
          const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
          return {
            content: [
              {
                type: "text",
                text: `Đã ${parsed.enabled ? "BẬT" : "TẠM TẮT"} tài khoản '${toggled.alias}'.`,
              },
            ],
            structuredContent: freshSnapshot,
          };
        }

        case "clear_cooldown": {
          const cleared = poolManager.clearCooldownAndErrors(parsed.alias);
          const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
          const targetDesc = cleared.normalizedAlias
            ? `tài khoản '${cleared.normalizedAlias}'`
            : "toàn bộ dàn tài khoản";
          return {
            content: [
              {
                type: "text",
                text: `Đã xóa cờ tạm nghỉ hạn mức (cooldown) và lỗi cũ cho ${targetDesc}.`,
              },
            ],
            structuredContent: freshSnapshot,
          };
        }

        case "remove_account": {
          if (!parsed.alias) {
            throw new Error("Cần truyền 'alias' của tài khoản phụ muốn gỡ.");
          }
          const removed = poolManager.removeAccount(parsed.alias);
          const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
          return {
            content: [
              {
                type: "text",
                text: `Đã gỡ tài khoản '${removed.alias}' khỏi danh sách điều phối. Tài khoản ưu tiên hiện tại: '${removed.state.activeAccount}'.`,
              },
            ],
            structuredContent: freshSnapshot,
          };
        }

        case "reset_stats": {
          const resetRes = poolManager.resetUsageStats(parsed.alias);
          const freshSnapshot = poolManager.buildPanelSnapshot(binaryInfo);
          const scopeDesc = resetRes.normalizedAlias
            ? `tài khoản '${resetRes.normalizedAlias}'`
            : "toàn bộ dàn tài khoản";
          return {
            content: [
              {
                type: "text",
                text: `Đã đặt lại bộ đếm token và lịch sử lượt gọi cho ${scopeDesc}.`,
              },
            ],
            structuredContent: freshSnapshot,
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
      content: [{ type: "text", text: `Lỗi ChatGPT Codex Bridge: ${message}` }],
    };
  }
});

async function bootstrapServer(): Promise<void> {
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  console.error("ChatGPT & Codex Multi-Account MCP App Server running on stdio.");
}

bootstrapServer().catch((fatalErr: unknown) => {
  console.error("Fatal startup error in ChatGPT Codex MCP Server:", fatalErr);
  process.exit(1);
});
