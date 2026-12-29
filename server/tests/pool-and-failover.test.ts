import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  AccountPoolManager,
  createZeroTokenUsage,
} from "../src/account-pool.js";
import {
  clearBinaryResolverCache,
  compareVersionTuplesDescending,
  parseVersionTuple,
  resolveNpmShimWithoutShell,
} from "../src/binary-resolver.js";
import {
  CodexRunner,
  applyCodexJsonlLine,
  type ParsedJsonlAccumulator,
  type RawProcessInvocation,
} from "../src/codex-runner.js";
import {
  classifyCodexFailure,
  extractBrowserOAuthUrl,
  extractDeviceAuthChallenge,
  stripAnsiCodes,
} from "../src/error-classifier.js";

describe("ChatGPT Codex Multi-Account Bridge & MCP App Suite", () => {
  let sandboxRoot: string;
  let poolDir: string;
  let defaultHome: string;
  let safeProjectDir: string;

  beforeEach(() => {
    clearBinaryResolverCache();
    sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-test-"));
    poolDir = path.join(sandboxRoot, "isolated-homes", ".codex-accounts");
    defaultHome = path.join(sandboxRoot, "isolated-homes", ".codex");
    safeProjectDir = path.join(sandboxRoot, "project-workspace");
    fs.mkdirSync(defaultHome, { recursive: true });
    fs.mkdirSync(safeProjectDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  });

  it("parses and sorts OpenAI extension versions descending so newest binary always wins", () => {
    const older = parseVersionTuple("openai.chatgpt-26.417.40842-win32-x64");
    const newer = parseVersionTuple("openai.chatgpt-26.1106.51428-win32-x64");
    const future = parseVersionTuple("openai.chatgpt-27.1.0-win32-x64");

    assert.deepStrictEqual(older, [26, 417, 40842]);
    assert.deepStrictEqual(newer, [26, 1106, 51428]);

    const sorted = [older, future, newer].sort(compareVersionTuplesDescending);
    assert.deepStrictEqual(sorted, [future, newer, older]);
  });

  it("resolves npm .cmd shims to direct node.exe + codex.js without invoking cmd.exe shell", () => {
    const fakeNpmBinDir = path.join(sandboxRoot, "npm-bin");
    const fakePkgBinDir = path.join(
      fakeNpmBinDir,
      "node_modules",
      "@openai",
      "codex",
      "bin"
    );
    fs.mkdirSync(fakePkgBinDir, { recursive: true });
    const fakeCodexJs = path.join(fakePkgBinDir, "codex.js");
    const fakeCodexCmd = path.join(fakeNpmBinDir, "codex.cmd");

    fs.writeFileSync(fakeCodexJs, "console.log('0.167.0');", "utf8");
    fs.writeFileSync(
      fakeCodexCmd,
      '@IF EXIST "%~dp0\\node.exe" ("%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*)',
      "utf8"
    );

    const resolved = resolveNpmShimWithoutShell(fakeCodexCmd);
    assert.notStrictEqual(resolved, null);
    assert.strictEqual(resolved?.executablePath, process.execPath);
    assert.deepStrictEqual(resolved?.prefixArgs, [fakeCodexJs]);

    const unsafeCmd = path.join(sandboxRoot, "orphan.cmd");
    fs.writeFileSync(unsafeCmd, "@echo off\r\ncalc.exe", "utf8");
    assert.strictEqual(resolveNpmShimWithoutShell(unsafeCmd), null);
  });

  it("parses Codex --json JSONL events to accumulate real token usage and agent_message", () => {
    const acc: ParsedJsonlAccumulator = {
      tokenUsage: createZeroTokenUsage(),
      lastAgentMessage: null,
    };

    const lines = [
      '{"type":"thread.started","thread_id":"t-1"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Step 1"}}',
      '{"type":"turn.completed","usage":{"input_tokens":12000,"cached_input_tokens":4000,"cache_write_input_tokens":0,"output_tokens":120,"reasoning_output_tokens":50}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Final answer"}}',
      '{"type":"turn.completed","usage":{"input_tokens":13000,"cached_input_tokens":9000,"cache_write_input_tokens":100,"output_tokens":80,"reasoning_output_tokens":30}}',
      "not-json-warning-line",
    ];

    for (const line of lines) {
      applyCodexJsonlLine(line, acc);
    }

    assert.strictEqual(acc.lastAgentMessage, "Final answer");
    assert.deepStrictEqual(acc.tokenUsage, {
      inputTokens: 25000,
      cachedInputTokens: 13000,
      cacheWriteInputTokens: 100,
      outputTokens: 200,
      reasoningOutputTokens: 80,
    });
  });

  it("loads visible models from models_cache.json while hiding internal visibility='hide' entries", () => {
    fs.writeFileSync(
      path.join(defaultHome, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.3-astra",
            display_name: "GPT-6.3-Astra",
            visibility: "list",
            default_reasoning_level: "high",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }],
          },
          {
            slug: "gpt-reserve",
            display_name: "GPT-Reserve",
            visibility: "hide",
            default_reasoning_level: "medium",
            supported_reasoning_levels: [{ effort: "medium" }],
          },
        ],
      }),
      "utf8"
    );

    const manager = new AccountPoolManager({
      poolDir,
      defaultCodexHomePath: defaultHome,
    });
    const catalog = manager.readAvailableModelCatalog(manager.loadState());
    assert.strictEqual(catalog.length, 1);
    assert.strictEqual(catalog[0]?.slug, "gpt-6.3-astra");
    assert.deepStrictEqual(catalog[0]?.supportedEfforts, ["low", "ultra"]);
  });

  it("strips ANSI sequences and extracts device-auth URL and one-time code accurately", () => {
    const sampleStdout =
      "\nWelcome to Codex [v\u001b[90m0.167.0\u001b[0m]\n" +
      "1. Open this link in your browser\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n" +
      "2. Enter this one-time code\n   \u001b[94mSYEE-BBP5L\u001b[0m\n";

    assert.strictEqual(stripAnsiCodes("\u001b[94mSYEE-BBP5L\u001b[0m"), "SYEE-BBP5L");
    const parsed = extractDeviceAuthChallenge(sampleStdout);
    assert.deepStrictEqual(parsed, {
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "SYEE-BBP5L",
    });

    const oauthLog =
      "Starting local login server on http://localhost:1455\nOpen https://auth.openai.com/oauth/authorize?client_id=app_123&state=xyz in your browser\n";
    assert.strictEqual(
      extractBrowserOAuthUrl(oauthLog),
      "https://auth.openai.com/oauth/authorize?client_id=app_123&state=xyz"
    );
  });

  it("classifies 401 auth expiration, 429 rate limits, unsupported model, and timeout accurately", () => {
    const authErr = classifyCodexFailure(
      "ERROR codex_login::auth::manager: Failed to refresh token status=401 Unauthorized",
      1,
      false
    );
    assert.strictEqual(authErr.kind, "AUTH_EXPIRED");

    const rateErr = classifyCodexFailure(
      "HTTP 429: You've hit your usage limit. Please try again later.",
      1,
      false
    );
    assert.strictEqual(rateErr.kind, "RATE_LIMIT");

    const modelErr = classifyCodexFailure(
      "ERROR: The model `gpt-6.3-ultra` does not exist or you do not have access to it.",
      1,
      false
    );
    assert.strictEqual(modelErr.kind, "MODEL_UNSUPPORTED");

    const timeoutErr = classifyCodexFailure("", null, true);
    assert.strictEqual(timeoutErr.kind, "TIMEOUT");
  });

  it("recovers automatically from corrupt pool.json and throws on unknown alias in clearCooldownAndErrors", () => {
    const manager = new AccountPoolManager({
      poolDir,
      defaultCodexHomePath: defaultHome,
    });

    fs.mkdirSync(poolDir, { recursive: true });
    fs.writeFileSync(
      manager.getPoolPaths().poolFilePath,
      "{ broken json ",
      "utf8"
    );

    const recovered = manager.loadState();
    assert.strictEqual(recovered.activeAccount, "default");

    const poolEntries = fs.readdirSync(poolDir);
    assert.strictEqual(
      poolEntries.some((name) => name.includes(".corrupt.")),
      true
    );

    assert.throws(
      () => manager.clearCooldownAndErrors("ghost-account"),
      /không tồn tại/
    );
  });

  it("rejects path-traversal aliases, CLI flag injection, and exfiltration of .codex / .codex-accounts", async () => {
    const manager = new AccountPoolManager({
      poolDir,
      defaultCodexHomePath: defaultHome,
    });
    fs.writeFileSync(path.join(defaultHome, "auth.json"), '{"token":"secret"}', "utf8");

    assert.throws(() => AccountPoolManager.validateAlias("../evil"));
    assert.throws(() => AccountPoolManager.validateAlias("acc/two"));
    assert.throws(() => manager.removeAccount("default"), /default/);
    assert.throws(() => manager.setDefaultModel("--evil-flag & calc.exe"));

    const runner = new CodexRunner(
      manager,
      async () => ({
        exitCode: 0,
        stdoutText: "ok",
        stderrText: "",
        lastMessageText: "ok",
        didTimeout: false,
      }),
      "codex-mock.exe"
    );

    await assert.rejects(() =>
      runner.runAsk({ prompt: "hi", model: "gpt-6 & whoami" })
    );
    await assert.rejects(() =>
      runner.runReview({
        workspaceDir: safeProjectDir,
        scope: "base_branch",
        baseBranch: "--upload-pack=evil",
      })
    );
    await assert.rejects(() =>
      runner.runReview({
        workspaceDir: safeProjectDir,
        scope: "commit",
        commitSha: "HEAD; rm -rf /",
      })
    );

    const dotDotSubDir = path.join(defaultHome, "..sneaky");
    fs.mkdirSync(dotDotSubDir, { recursive: true });
    await assert.rejects(
      () => runner.runAsk({ prompt: "read auth", workspaceDir: defaultHome }),
      /Từ chối truy cập/
    );
    await assert.rejects(
      () => runner.runAsk({ prompt: "read ..sneaky", workspaceDir: dotDotSubDir }),
      /Từ chối truy cập/
    );
    await assert.rejects(
      () => runner.runAsk({ prompt: "read pool", workspaceDir: poolDir }),
      /Từ chối truy cập/
    );
    await assert.rejects(
      () =>
        runner.runAsk({
          prompt: "read parent of .codex",
          workspaceDir: path.dirname(defaultHome),
        }),
      /Từ chối truy cập/
    );

    await assert.rejects(
      () =>
        runner.runAsk({
          prompt: "check",
          workspaceDir: path.join(sandboxRoot, "does-not-exist"),
        }),
      /không tồn tại/
    );

    await assert.rejects(() =>
      runner.runAsk({ prompt: "img", imagePaths: [""] })
    );
    await assert.rejects(() =>
      runner.runAsk({ prompt: "img", imagePaths: [safeProjectDir] })
    );
    await assert.rejects(() =>
      runner.runAsk({
        prompt: "img",
        imagePaths: [path.join(defaultHome, "auth.json")],
      })
    );
  });

  it("enforces -s read-only, --json, and explicit cwd before review subcommand in native codex_review", async () => {
    const manager = new AccountPoolManager({
      poolDir,
      defaultCodexHomePath: defaultHome,
    });
    fs.writeFileSync(path.join(defaultHome, "auth.json"), "{}", "utf8");

    let capturedArgs: string[] = [];
    let capturedWorkingDir = "";
    const runner = new CodexRunner(
      manager,
      async (inv) => {
        capturedArgs = inv.cliArgs;
        capturedWorkingDir = inv.workingDir;
        return {
          exitCode: 0,
          stdoutText: "",
          stderrText: "",
          lastMessageText: "No issues found.",
          tokenUsage: {
            inputTokens: 5000,
            cachedInputTokens: 2000,
            cacheWriteInputTokens: 0,
            outputTokens: 150,
            reasoningOutputTokens: 40,
          },
          didTimeout: false,
        };
      },
      "codex-mock.exe"
    );

    const res = await runner.runReview({
      workspaceDir: safeProjectDir,
      scope: "uncommitted",
    });

    const reviewSubIdx = capturedArgs.indexOf("review");
    const sandboxIdx = capturedArgs.indexOf("-s");
    assert.strictEqual(capturedWorkingDir, safeProjectDir);
    assert.strictEqual(reviewSubIdx > 0, true);
    assert.strictEqual(sandboxIdx > 0 && sandboxIdx < reviewSubIdx, true);
    assert.strictEqual(capturedArgs[sandboxIdx + 1], "read-only");
    assert.strictEqual(capturedArgs.includes("--json"), true);
    assert.strictEqual(capturedArgs.includes("--uncommitted"), true);
    assert.strictEqual(res.tokenUsage.inputTokens, 5000);
    assert.strictEqual(res.tokenUsage.outputTokens, 150);

    const stateAfter = manager.loadState();
    assert.strictEqual(stateAfter.recentActivity.length, 1);
    assert.strictEqual(stateAfter.recentActivity[0]?.kind, "review");

    manager.resetUsageStats();
    const stateReset = manager.loadState();
    assert.strictEqual(stateReset.recentActivity.length, 0);
    assert.strictEqual(stateReset.accounts[0]?.tokenUsage.inputTokens, 0);
  });

  it("rotates accounts evenly in round-robin mode while isolating CODEX_HOME directories", () => {
    const manager = new AccountPoolManager({
      poolDir,
      defaultCodexHomePath: defaultHome,
    });

    fs.writeFileSync(path.join(defaultHome, "auth.json"), "{}", "utf8");
    const acc2 = manager.ensureAccountEntry("business-2", "Business Acc 2");
    const acc3 = manager.ensureAccountEntry("plus-3", "Personal Plus 3");
    fs.writeFileSync(path.join(acc2.codexHomePath, "auth.json"), "{}", "utf8");
    fs.writeFileSync(path.join(acc3.codexHomePath, "auth.json"), "{}", "utf8");

    manager.setStrategy("round-robin");

    const turn1 = manager.selectExecutionCandidates().orderedAccounts.map((acc) => acc.alias);
    const turn2 = manager.selectExecutionCandidates().orderedAccounts.map((acc) => acc.alias);
    const turn3 = manager.selectExecutionCandidates().orderedAccounts.map((acc) => acc.alias);
    const turn4 = manager.selectExecutionCandidates().orderedAccounts.map((acc) => acc.alias);

    assert.strictEqual(turn1[0], "default");
    assert.strictEqual(turn2[0], "business-2");
    assert.strictEqual(turn3[0], "plus-3");
    assert.strictEqual(turn4[0], "default");
  });

  it("automatically fails over across 401 expired -> 429 rate-limited -> healthy account and tracks token stats", async () => {
    const manager = new AccountPoolManager({
      poolDir,
      defaultCodexHomePath: defaultHome,
    });

    fs.writeFileSync(path.join(defaultHome, "auth.json"), "{}", "utf8");
    const acc2 = manager.ensureAccountEntry("business-2", "Business 2");
    const acc3 = manager.ensureAccountEntry("business-3", "Business 3");
    fs.writeFileSync(path.join(acc2.codexHomePath, "auth.json"), "{}", "utf8");
    fs.writeFileSync(path.join(acc3.codexHomePath, "auth.json"), "{}", "utf8");

    const fakeExecutor = async (inv: RawProcessInvocation) => {
      if (inv.codexHomePath === defaultHome) {
        return {
          exitCode: 1,
          stdoutText: "",
          stderrText: "Failed to refresh token status=401 Unauthorized",
          lastMessageText: null,
          didTimeout: false,
        };
      }

      if (inv.codexHomePath === acc2.codexHomePath) {
        return {
          exitCode: 1,
          stdoutText: "",
          stderrText: "HTTP 429: usage limit exceeded for current window",
          lastMessageText: null,
          didTimeout: false,
        };
      }

      return {
        exitCode: 0,
        stdoutText: "",
        stderrText: "",
        lastMessageText: "Phân tích kiến trúc hoàn tất từ tài khoản số 3.",
        tokenUsage: {
          inputTokens: 18500,
          cachedInputTokens: 9250,
          cacheWriteInputTokens: 0,
          outputTokens: 640,
          reasoningOutputTokens: 210,
        },
        didTimeout: false,
      };
    };

    const runner = new CodexRunner(manager, fakeExecutor, "codex-mock.exe");
    const result = await runner.runAsk({
      prompt: "Kiểm tra khóa ngoại 3NF của bảng exam_questions",
      workspaceDir: safeProjectDir,
    });

    assert.strictEqual(result.executedAccount, "business-3");
    assert.strictEqual(result.tokenUsage.inputTokens, 18500);
    assert.strictEqual(result.failoverHops.length, 2);

    const health = manager.buildHealthSnapshot();
    const acc3Entry = health.entries.find((entry) => entry.alias === "business-3");
    assert.strictEqual(acc3Entry?.tokenUsage.inputTokens, 18500);
    assert.strictEqual(acc3Entry?.tokenUsage.cachedInputTokens, 9250);
    assert.strictEqual(acc3Entry?.totalCalls, 1);
  });

  it("automatically downgrades to tier fallback model when primary model is unsupported on a lower-tier account", async () => {
    const manager = new AccountPoolManager({
      poolDir,
      defaultCodexHomePath: defaultHome,
    });
    fs.writeFileSync(path.join(defaultHome, "auth.json"), "{}", "utf8");

    const seenModels: string[] = [];
    const fakeExecutor = async (inv: RawProcessInvocation) => {
      const modelIdx = inv.cliArgs.indexOf("-m");
      const usedModel = modelIdx >= 0 ? inv.cliArgs[modelIdx + 1] ?? "" : "";
      seenModels.push(usedModel);

      if (usedModel === "gpt-6.3-astra") {
        return {
          exitCode: 1,
          stdoutText: "",
          stderrText: "ERROR: model is not available on your plan",
          lastMessageText: null,
          didTimeout: false,
        };
      }

      return {
        exitCode: 0,
        stdoutText: "",
        stderrText: "",
        lastMessageText: "Đã trả lời thành công bằng model dự phòng gpt-6.2-sol.",
        didTimeout: false,
      };
    };

    const runner = new CodexRunner(manager, fakeExecutor, "codex-mock.exe");
    const res = await runner.runAsk({ prompt: "Test tier fallback" });

    assert.deepStrictEqual(seenModels, ["gpt-6.3-astra", "gpt-6.2-sol"]);
    assert.strictEqual(res.executedModel, "gpt-6.2-sol");
    assert.match(res.outputText, /gpt-6\.2-sol/);
  });

  it("serves all 7 MCP tools and MCP App ui:// resource cleanly over live JSON-RPC Stdio transport", async () => {
    const currentFile = fileURLToPath(import.meta.url);
    const serverRoot = path.resolve(path.dirname(currentFile), "..", "..");
    const entryScript = path.join(serverRoot, "dist", "index.js");
    const studioHtmlPath = path.join(serverRoot, "dist", "studio.html");
    assert.strictEqual(fs.existsSync(entryScript), true);
    assert.strictEqual(fs.existsSync(studioHtmlPath), true);

    const childEnv: Record<string, string> = {};
    for (const [key, val] of Object.entries(process.env)) {
      if (typeof val === "string") {
        childEnv[key] = val;
      }
    }
    childEnv.CODEX_ACCOUNTS_DIR = poolDir;
    childEnv.CODEX_DEFAULT_HOME_DIR = defaultHome;
    childEnv.CLAUDE_DEFAULT_CONFIG_DIR = path.join(path.dirname(poolDir), "fake-claude-home");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entryScript],
      env: childEnv,
      stderr: "pipe",
    });

    const client = new Client(
      { name: "bridge-e2e-verifier", version: "2.0.0" },
      { capabilities: {} }
    );

    await client.connect(transport);
    try {
      const listedTools = await client.listTools();
      const toolNames = listedTools.tools.map((tool) => tool.name).sort();
      assert.deepStrictEqual(toolNames, [
        "claude_account_manage",
        "codex_account_manage",
        "codex_accounts_status",
        "codex_ask",
        "codex_panel",
        "codex_review",
        "provider_manage",
      ]);

      const panelTool = listedTools.tools.find((tool) => tool.name === "codex_panel");
      const panelMeta = panelTool?._meta as
        | {
            ui?: { resourceUri?: string };
            "com.google.antigravity/ui"?: { entrypoints?: Array<{ type: string }> };
          }
        | undefined;
      assert.strictEqual(panelMeta?.ui?.resourceUri, "ui://chatgpt-codex/studio.html");
      assert.deepStrictEqual(
        panelMeta?.["com.google.antigravity/ui"]?.entrypoints?.map((ep) => ep.type),
        ["aux_pane", "global"]
      );

      const providerTool = listedTools.tools.find((tool) => tool.name === "provider_manage");
      const providerMeta = providerTool?._meta as
        | { ui?: { visibility?: string[] } }
        | undefined;
      assert.deepStrictEqual(providerMeta?.ui?.visibility, ["app"]);

      const listedResources = await client.listResources();
      assert.strictEqual(
        listedResources.resources.some(
          (res) =>
            res.uri === "ui://chatgpt-codex/studio.html" &&
            res.mimeType === "text/html;profile=mcp-app"
        ),
        true
      );

      const htmlResource = await client.readResource({
        uri: "ui://chatgpt-codex/studio.html",
      });
      const firstContent = htmlResource.contents[0] as {
        mimeType?: string;
        text?: string;
      };
      assert.strictEqual(firstContent.mimeType, "text/html;profile=mcp-app");
      assert.strictEqual((firstContent.text?.length ?? 0) > 2000, true);
      assert.match(firstContent.text ?? "", /Codex · Claude · AI Bridge/);

      const panelResp = await client.callTool({
        name: "codex_panel",
        arguments: {},
      });
      assert.notStrictEqual(panelResp.isError, true);

      const structured = panelResp.structuredContent as {
        activeProvider: string;
        poolConfigFile: string;
        defaultModel: string;
        availableModels: Array<{ slug: string }>;
        totalUsage: { inputTokens: number };
        claude: { defaultModel: string; accounts: Array<{ alias: string }> };
        openaiCompat: { profiles: Array<{ id: string; apiKeyMasked: string | null }> };
      };
      assert.strictEqual(structured.activeProvider, "codex");
      assert.strictEqual(structured.poolConfigFile, path.join(poolDir, "pool.json"));
      assert.strictEqual(structured.defaultModel, "gpt-6.3-astra");
      assert.strictEqual(structured.availableModels.length > 0, true);
      assert.strictEqual(structured.totalUsage.inputTokens, 0);
      assert.strictEqual(structured.claude.accounts[0]?.alias, "default");

      // E2E verify claude_account_manage & provider_manage over live Stdio transport
      const claudeStratResp = await client.callTool({
        name: "claude_account_manage",
        arguments: { action: "set_strategy", strategy: "round-robin" },
      });
      assert.notStrictEqual(claudeStratResp.isError, true);
      const claudeStratData = claudeStratResp.structuredContent as {
        claude: { routingStrategy: string };
      };
      assert.strictEqual(claudeStratData.claude.routingStrategy, "round-robin");

      const upsertResp = await client.callTool({
        name: "provider_manage",
        arguments: {
          action: "upsert_profile",
          profile_id: "deepseek",
          name: "DeepSeek",
          preset: "deepseek",
          base_url: "https://api.deepseek.com/v1",
          default_model: "deepseek-reasoner",
          api_key: "sk-e2e-live-secret-9999",
          set_active: true,
        },
      });
      assert.notStrictEqual(upsertResp.isError, true);
      const upsertJson = JSON.stringify(upsertResp);
      assert.strictEqual(upsertJson.includes("sk-e2e-live-secret-9999"), false);
      assert.match(upsertJson, /sk-•••9999/);

      const renameCodexResp = await client.callTool({
        name: "codex_account_manage",
        arguments: { action: "rename_account", alias: "default", label: "Business Primary" },
      });
      assert.notStrictEqual(renameCodexResp.isError, true);
      const renameCodexData = renameCodexResp.structuredContent as {
        accounts: Array<{ alias: string; label: string }>;
        nextScheduledAccount: string | null;
      };
      assert.strictEqual(renameCodexData.accounts[0]?.label, "Business Primary");
      assert.strictEqual(renameCodexData.nextScheduledAccount, "default");

      const renameClaudeResp = await client.callTool({
        name: "claude_account_manage",
        arguments: { action: "rename_account", alias: "default", label: "Claude Main" },
      });
      assert.notStrictEqual(renameClaudeResp.isError, true);
      const renameClaudeData = renameClaudeResp.structuredContent as {
        claude: { accounts: Array<{ alias: string; label: string }> };
      };
      assert.strictEqual(renameClaudeData.claude.accounts[0]?.label, "Claude Main");

      // Verify ListTools action schema parity: session controls belong strictly to codex_account_manage
      const codexTool = listedTools.tools.find((t) => t.name === "codex_account_manage");
      const claudeTool = listedTools.tools.find((t) => t.name === "claude_account_manage");
      const codexActions = (
        codexTool?.inputSchema as { properties?: { action?: { enum?: string[] } } }
      )?.properties?.action?.enum ?? [];
      const claudeActions = (
        claudeTool?.inputSchema as { properties?: { action?: { enum?: string[] } } }
      )?.properties?.action?.enum ?? [];
      assert.strictEqual(codexActions.includes("set_reuse_sessions"), true);
      assert.strictEqual(codexActions.includes("set_fast_mode"), true);
      assert.strictEqual(codexActions.includes("reset_sessions"), true);
      assert.strictEqual(claudeActions.includes("set_reuse_sessions"), false);
      assert.strictEqual(claudeActions.includes("set_fast_mode"), false);
      assert.strictEqual(claudeActions.includes("reset_sessions"), false);

      const fastOnResp = await client.callTool({
        name: "codex_account_manage",
        arguments: { action: "set_fast_mode", enabled: true },
      });
      assert.notStrictEqual(fastOnResp.isError, true);
      assert.strictEqual(
        (fastOnResp.structuredContent as { fastMode?: boolean }).fastMode,
        true
      );

      const fastOffResp = await client.callTool({
        name: "codex_account_manage",
        arguments: { action: "set_fast_mode", enabled: false },
      });
      assert.notStrictEqual(fastOffResp.isError, true);
      assert.strictEqual(
        (fastOffResp.structuredContent as { fastMode?: boolean }).fastMode,
        false
      );

      const disableSesResp = await client.callTool({
        name: "codex_account_manage",
        arguments: { action: "set_reuse_sessions", enabled: false },
      });
      assert.notStrictEqual(disableSesResp.isError, true);
      assert.strictEqual(
        (disableSesResp.structuredContent as { reuseSessions?: boolean }).reuseSessions,
        false
      );

      const enableSesResp = await client.callTool({
        name: "codex_account_manage",
        arguments: { action: "set_reuse_sessions", enabled: true },
      });
      assert.notStrictEqual(enableSesResp.isError, true);
      assert.strictEqual(
        (enableSesResp.structuredContent as { reuseSessions?: boolean }).reuseSessions,
        true
      );

      const resetSesResp = await client.callTool({
        name: "codex_account_manage",
        arguments: { action: "reset_sessions" },
      });
      assert.notStrictEqual(resetSesResp.isError, true);
    } finally {
      await client.close();
    }
  });
});
