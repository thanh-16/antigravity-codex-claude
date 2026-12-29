import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AccountPoolManager } from "../src/account-pool.js";
import { resolveNpmShimWithoutShell } from "../src/binary-resolver.js";
import {
  buildHardenedClaudeSettingsJson,
  ClaudeRunner,
  parseClaudeJsonOutput,
  type ClaudeProcessInvocation,
} from "../src/claude-runner.js";
import {
  CodexRunner,
  defaultCodexQuotaFetcher,
  parseCodexQuotaPayload,
} from "../src/codex-runner.js";
import { classifyCodexFailure } from "../src/error-classifier.js";
import {
  OpenAiCompatRunner,
  sanitizeErrorSnippet,
  type PinnedHttpRequest,
} from "../src/openai-compat-runner.js";
import { loadSafeContextFiles } from "../src/path-guard.js";
import { maskSecretKey, ProviderStoreManager } from "../src/provider-store.js";
import {
  isBlockedNonPublicIp,
  resolveSafeRemoteEndpoint,
  validateProviderBaseUrlSync,
} from "../src/url-guard.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Multi-Provider (Claude Code & OpenAI-Compatible) Security & Failover Suite", () => {
  it("resolves codex.cmd and claude.cmd to their own packages when co-installed in npm dir, supports %dp0%, and blocks traversal", () => {
    const npmDir = createTempDir("npm-coinstall-");
    const codexJs = path.join(npmDir, "node_modules", "@openai", "codex", "bin", "codex.js");
    const claudeJs = path.join(npmDir, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    fs.mkdirSync(path.dirname(codexJs), { recursive: true });
    fs.mkdirSync(path.dirname(claudeJs), { recursive: true });
    fs.writeFileSync(codexJs, "// codex\n", "utf8");
    fs.writeFileSync(claudeJs, "// claude\n", "utf8");

    const codexCmd = path.join(npmDir, "codex.cmd");
    const claudeCmd = path.join(npmDir, "claude.cmd");
    fs.writeFileSync(codexCmd, '@echo off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n', "utf8");
    fs.writeFileSync(claudeCmd, '@echo off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n', "utf8");

    const resolvedCodex = resolveNpmShimWithoutShell(codexCmd, "codex");
    const resolvedClaude = resolveNpmShimWithoutShell(claudeCmd, "claude");
    const inferredClaude = resolveNpmShimWithoutShell(claudeCmd);

    assert.strictEqual(resolvedCodex?.prefixArgs[0], codexJs);
    assert.strictEqual(resolvedClaude?.prefixArgs[0], claudeJs);
    assert.strictEqual(inferredClaude?.prefixArgs[0], claudeJs);

    // Custom %dp0% shim works inside npmDir
    const customTarget = path.join(npmDir, "custom-cli.js");
    const customCmd = path.join(npmDir, "mytool.cmd");
    fs.writeFileSync(customTarget, "// ok\n", "utf8");
    fs.writeFileSync(customCmd, '@echo off\r\n"%dp0%\\custom-cli.js" %*\r\n', "utf8");
    assert.strictEqual(resolveNpmShimWithoutShell(customCmd)?.prefixArgs[0], customTarget);

    // Path traversal escaping npmDir parent is rejected
    const evilOutside = path.join(os.tmpdir(), `evil-shim-${Date.now()}.js`);
    fs.writeFileSync(evilOutside, "// evil\n", "utf8");
    try {
      const nestedDir = path.join(npmDir, "a", "b");
      fs.mkdirSync(nestedDir, { recursive: true });
      const evilCmd = path.join(nestedDir, "evil.cmd");
      const relEscape = path.relative(nestedDir, evilOutside);
      fs.writeFileSync(evilCmd, `@echo off\r\n"%dp0%\\${relEscape}" %*\r\n`, "utf8");
      assert.strictEqual(resolveNpmShimWithoutShell(evilCmd), null);
    } finally {
      if (fs.existsSync(evilOutside)) fs.unlinkSync(evilOutside);
    }
  });

  it("parses Claude Code --output-format json tokens, cache metrics, and total_cost_usd accurately", () => {
    const sample = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Found 1 potential race condition in auth.ts.",
      total_cost_usd: 0.0142,
      usage: {
        input_tokens: 1200,
        cache_read_input_tokens: 3400,
        cache_creation_input_tokens: 400,
        output_tokens: 280,
      },
    });

    const parsed = parseClaudeJsonOutput(sample);
    assert.strictEqual(parsed.isError, false);
    assert.strictEqual(parsed.resultText, "Found 1 potential race condition in auth.ts.");
    assert.strictEqual(parsed.costUsd, 0.0142);
    assert.strictEqual(parsed.usage.inputTokens, 5000);
    assert.strictEqual(parsed.usage.cachedInputTokens, 3400);
    assert.strictEqual(parsed.usage.cacheWriteInputTokens, 400);
    assert.strictEqual(parsed.usage.outputTokens, 280);
  });

  it("enforces hardened read-only Claude flags (disableAllHooks + deny rules), isolates CLAUDE_CONFIG_DIR, fails over, and classifies Claude errors", async () => {
    const root = createTempDir("claude-failover-");
    const store = new ProviderStoreManager({
      baseDir: path.join(root, "pool"),
      defaultClaudeConfigDir: path.join(root, "claude-default"),
      claudeAccountsDir: path.join(root, "pool", "claude"),
    });
    store.ensureClaudeAccount("claude-2", "Claude Backup");

    const safeWorkspace = path.join(root, "workspace");
    fs.mkdirSync(safeWorkspace, { recursive: true });

    // Verify Anthropic-specific error classification
    const authFail = classifyCodexFailure("Invalid API key · Please run /login", 1, false, "claude");
    assert.strictEqual(authFail.kind, "AUTH_EXPIRED");
    assert.match(authFail.summary, /Claude/);

    const rateFail = classifyCodexFailure("overloaded_error: 5-hour limit reached", 1, false, "claude");
    assert.strictEqual(rateFail.kind, "RATE_LIMIT");
    assert.match(rateFail.summary, /Claude/);

    const seen: ClaudeProcessInvocation[] = [];
    const runner = new ClaudeRunner(
      store,
      () => [path.join(root, ".codex")],
      async (inv) => {
        seen.push(inv);
        if (seen.length === 1) {
          return {
            exitCode: 1,
            stdoutText: "",
            stderrText: "HTTP 429 Too Many Requests: rate limit exceeded",
            didTimeout: false,
          };
        }
        return {
          exitCode: 0,
          stdoutText: JSON.stringify({
            is_error: false,
            result: "Claude backup review passed.",
            total_cost_usd: 0.0085,
            usage: {
              input_tokens: 900,
              cache_read_input_tokens: 100,
              cache_creation_input_tokens: 0,
              output_tokens: 150,
            },
          }),
          stderrText: "",
          didTimeout: false,
        };
      },
      "fake-claude"
    );

    const res = await runner.runAsk({
      prompt: "Audit architecture",
      workspaceDir: safeWorkspace,
      model: "claude-sonnet-4-5",
    });

    assert.strictEqual(seen.length, 2);
    assert.strictEqual(res.provider, "claude");
    assert.strictEqual(res.executedAccount, "claude-2");
    assert.strictEqual(res.costUsd, 0.0085);
    assert.strictEqual(res.tokenUsage.inputTokens, 1000);
    assert.strictEqual(res.failoverHops.length, 1);
    assert.strictEqual(res.failoverHops[0]?.reasonKind, "RATE_LIMIT");

    for (const call of seen) {
      assert.strictEqual(call.cliArgs.includes("--permission-mode"), true);
      assert.strictEqual(call.cliArgs.includes("plan"), true);
      assert.strictEqual(call.cliArgs.includes("--tools"), true);
      assert.strictEqual(call.cliArgs.includes("Read,Glob,Grep"), true);
      assert.strictEqual(call.cliArgs.includes("--setting-sources"), true);
      assert.strictEqual(call.cliArgs.includes("user"), true);
      assert.strictEqual(call.cliArgs.includes("--strict-mcp-config"), true);
      const settingsIdx = call.cliArgs.indexOf("--settings");
      assert.strictEqual(settingsIdx !== -1, true);
      const parsedSettings = JSON.parse(call.cliArgs[settingsIdx + 1]!) as {
        disableAllHooks: boolean;
        permissions: { deny: string[] };
      };
      assert.strictEqual(parsedSettings.disableAllHooks, true);
      assert.strictEqual(parsedSettings.permissions.deny.includes("Read(~/.codex/**)"), true);
      assert.strictEqual(parsedSettings.permissions.deny.includes("Read(**/.env)"), true);
      assert.strictEqual(parsedSettings.permissions.deny.includes("Grep(**/.env)"), true);
      assert.strictEqual(parsedSettings.permissions.deny.includes("Grep(**/providers.json)"), true);
    }
    assert.notStrictEqual(seen[0]!.configDirPath, seen[1]!.configDirPath);

    // Ensure settings.json alone does NOT falsely mark Claude account as logged in
    const fakeClaudeDir = path.join(root, "settings-only");
    fs.mkdirSync(fakeClaudeDir, { recursive: true });
    fs.writeFileSync(path.join(fakeClaudeDir, "settings.json"), '{"theme":"dark"}', "utf8");
    assert.strictEqual(ProviderStoreManager.hasClaudeAuthOnDisk(fakeClaudeDir), false);
    fs.writeFileSync(path.join(fakeClaudeDir, ".credentials.json"), '{"token":"x"}', "utf8");
    assert.strictEqual(ProviderStoreManager.hasClaudeAuthOnDisk(fakeClaudeDir), true);

    const sampleSettings = buildHardenedClaudeSettingsJson([path.join(root, ".codex")]);
    assert.match(sampleSettings, /disableAllHooks/);
  });

  it("collects real git diff in Node before invoking ClaudeRunner.runReview so read-only Claude can audit diffs without Bash", async () => {
    const root = createTempDir("claude-review-");
    const store = new ProviderStoreManager({
      baseDir: path.join(root, "pool"),
      defaultClaudeConfigDir: path.join(root, "claude-default"),
    });
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    const gitCalls: string[][] = [];
    let receivedPrompt = "";
    const runner = new ClaudeRunner(
      store,
      () => [],
      async (inv) => {
        receivedPrompt = inv.stdinPrompt;
        return {
          exitCode: 0,
          stdoutText: JSON.stringify({
            is_error: false,
            result: "Reviewed diff successfully.",
            total_cost_usd: 0.004,
            usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 80 },
          }),
          stderrText: "",
          didTimeout: false,
        };
      },
      "fake-claude",
      async (_dir, args) => {
        gitCalls.push(args);
        return "diff --git a/src/auth.ts b/src/auth.ts\n+const ok = true;";
      }
    );

    const reviewRes = await runner.runReview({
      workspaceDir: repoDir,
      scope: "base_branch",
      baseBranch: "main",
      instructions: "Check auth bugs",
    });

    assert.strictEqual(reviewRes.provider, "claude");
    assert.deepStrictEqual(gitCalls[0], [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "main...HEAD",
      "--",
    ]);
    assert.match(receivedPrompt, /diff --git a\/src\/auth\.ts/);
    assert.match(receivedPrompt, /Check auth bugs/);
  });

  it("blocks cross-provider credential exfiltration (.claude & .codex) and rejects spoofed image magic bytes", async () => {
    const root = createTempDir("xprovider-guard-");
    const codexHome = path.join(root, ".codex");
    const claudeHome = path.join(root, ".claude");
    const poolDir = path.join(root, ".codex-accounts");
    const safeDir = path.join(root, "safe-work");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(claudeHome, { recursive: true });
    fs.mkdirSync(poolDir, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });

    const spoofedPng = path.join(safeDir, "fake.png");
    fs.writeFileSync(spoofedPng, "-----BEGIN OPENSSH PRIVATE KEY-----\n", "utf8");

    const codexPool = new AccountPoolManager({
      poolDir,
      defaultCodexHomePath: codexHome,
    });
    const providerStore = new ProviderStoreManager({
      baseDir: poolDir,
      defaultClaudeConfigDir: claudeHome,
    });

    const codexRunner = new CodexRunner(
      codexPool,
      async () => {
        throw new Error("Should never spawn when blocked");
      },
      "fake-codex",
      () => providerStore.getProtectedDirs()
    );
    const claudeRunner = new ClaudeRunner(
      providerStore,
      () => [codexHome, poolDir],
      async () => {
        throw new Error("Should never spawn when blocked");
      },
      "fake-claude"
    );

    await assert.rejects(
      () => codexRunner.runAsk({ prompt: "read", workspaceDir: claudeHome }),
      /Từ chối truy cập/
    );
    await assert.rejects(
      () => codexRunner.runAsk({ prompt: "read", workspaceDir: root }),
      /Từ chối truy cập/
    );
    await assert.rejects(
      () => codexRunner.runAsk({ prompt: "read", workspaceDir: safeDir, imagePaths: [spoofedPng] }),
      /chữ ký định dạng ảnh hợp lệ/
    );

    await assert.rejects(
      () => claudeRunner.runAsk({ prompt: "read", workspaceDir: codexHome }),
      /Từ chối truy cập/
    );
    await assert.rejects(
      () => claudeRunner.runAsk({ prompt: "read", workspaceDir: poolDir }),
      /Từ chối truy cập/
    );
  });

  it("blocks SSRF across special IPv6 CIDR ranges and pins resolved DNS IP against DNS rebinding", async () => {
    assert.strictEqual(
      validateProviderBaseUrlSync("https://api.deepseek.com/v1/"),
      "https://api.deepseek.com/v1"
    );
    assert.strictEqual(
      validateProviderBaseUrlSync("http://127.0.0.1:11434/v1"),
      "http://127.0.0.1:11434/v1"
    );

    // Special IPv6 CIDR checks
    assert.strictEqual(isBlockedNonPublicIp("::a9fe:a9fe"), true); // IPv4-compatible metadata
    assert.strictEqual(isBlockedNonPublicIp("::7f00:1"), true); // IPv4-compatible loopback
    assert.strictEqual(isBlockedNonPublicIp("64:ff9b::a9fe:a9fe"), true); // NAT64
    assert.strictEqual(isBlockedNonPublicIp("2002:a9fe:a9fe::1"), true); // 6to4
    assert.strictEqual(isBlockedNonPublicIp("::ffff:0:a9fe:a9fe"), true); // IPv4-translated
    assert.strictEqual(isBlockedNonPublicIp("fec0::1"), true); // site-local
    assert.strictEqual(isBlockedNonPublicIp("fc00::1"), true); // ULA
    assert.strictEqual(isBlockedNonPublicIp("fd12::1"), true); // ULA
    assert.strictEqual(isBlockedNonPublicIp("fc0::1"), false); // 0x0fc0 is NOT in fc00::/7
    assert.strictEqual(isBlockedNonPublicIp("2606:4700:4700::1111"), false); // public IPv6

    // DNS rebinding / private DNS resolution rejection
    await assert.rejects(
      () =>
        resolveSafeRemoteEndpoint("https://rebind.attacker.example/v1", async () => [
          { address: "1.1.1.1", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ]),
      /SSRF/
    );

    // Valid DNS returns pinned IP so transport connects directly without 2nd DNS lookup
    const pinned = await resolveSafeRemoteEndpoint(
      "https://api.deepseek.com/v1",
      async () => [{ address: "203.0.113.10", family: 4 }]
    );
    assert.strictEqual(pinned.pinnedAddress, "203.0.113.10");
    assert.strictEqual(pinned.pinnedFamily, 4);
  });

  it("blocks sensitive files (.env, .credentials.json, .claude.json, .git/config, appsettings) and wipes API key on origin change", () => {
    const root = createTempDir("context-and-origin-");
    const workspace = path.join(root, "repo");
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(workspace, ".env"), "SECRET=123\n", "utf8");
    fs.writeFileSync(path.join(workspace, ".credentials.json"), "{}", "utf8");
    fs.writeFileSync(path.join(workspace, ".claude.json"), "{}", "utf8");
    fs.writeFileSync(path.join(workspace, "appsettings.Production.json"), "{}", "utf8");
    fs.writeFileSync(path.join(workspace, ".git", "config"), "[remote]\n", "utf8");

    assert.strictEqual(loadSafeContextFiles(["app.ts"], workspace, []).length, 1);
    assert.throws(() => loadSafeContextFiles([".env"], workspace, []), /nhạy cảm/);
    assert.throws(() => loadSafeContextFiles([".credentials.json"], workspace, []), /nhạy cảm/);
    assert.throws(() => loadSafeContextFiles([".claude.json"], workspace, []), /nhạy cảm/);
    assert.throws(() => loadSafeContextFiles(["appsettings.Production.json"], workspace, []), /nhạy cảm/);
    assert.throws(() => loadSafeContextFiles([".git/config"], workspace, []), /nhạy cảm/);

    // Origin change wipes stored apiKey + rejects non-LLM env vars
    const store = new ProviderStoreManager({
      baseDir: path.join(root, "pool"),
      defaultClaudeConfigDir: path.join(root, "claude"),
    });

    assert.throws(
      () =>
        store.upsertOpenAiCompatProfile({
          id: "bad-env",
          baseUrl: "https://api.deepseek.com/v1",
          defaultModel: "deepseek-chat",
          apiKeyEnvVar: "STRIPE_API_KEY",
        }),
      /không nằm trong danh sách khóa LLM/
    );

    store.upsertOpenAiCompatProfile({
      id: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-reasoner",
      apiKey: "sk-original-deepseek-key-1234",
      apiKeyEnvVar: "DEEPSEEK_API_KEY",
    });

    // Updating baseUrl to a different origin without a new key MUST wipe existing apiKey & envVar
    const changed = store.upsertOpenAiCompatProfile({
      id: "deepseek",
      baseUrl: "https://other.example.com/v1",
      defaultModel: "deepseek-reasoner",
    });
    assert.strictEqual(changed.hasApiKey, false);
    assert.strictEqual(changed.apiKeyMasked, null);
    assert.strictEqual(changed.apiKeyEnvVar, null);
  });

  it("redacts API keys spanning across the 320-char truncation boundary, uses pinned IP transport, and discovers models on probe", async () => {
    const root = createTempDir("compat-runner-");
    const store = new ProviderStoreManager({
      baseDir: path.join(root, "pool"),
      defaultClaudeConfigDir: path.join(root, "claude"),
    });

    const secretKey = "sk-super-secret-value-9876543210";
    // Boundary test: key straddles character index 320 (starts at 309, ends at 341)
    const boundaryRaw = `${"x".repeat(308)} ${secretKey} trailing error details`;
    const sanitized = sanitizeErrorSnippet(boundaryRaw, secretKey);
    assert.strictEqual(sanitized.includes("sk-super"), false);
    assert.strictEqual(sanitized.includes(secretKey), false);
    assert.strictEqual(sanitized.includes("[REDACTED]"), true);

    // Even at index 315 where '[REDACTED]' itself gets clipped, zero chars of secretKey leak
    const tightBoundary = sanitizeErrorSnippet(`${"x".repeat(315)}${secretKey}`, secretKey);
    assert.strictEqual(tightBoundary.includes("sk-"), false);
    assert.strictEqual(tightBoundary.includes("super"), false);

    const saved = store.upsertOpenAiCompatProfile({
      id: "deepseek",
      name: "DeepSeek",
      preset: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-reasoner",
      apiKey: secretKey,
      setActive: true,
    });
    assert.strictEqual(saved.apiKeyMasked, maskSecretKey(secretKey));

    let capturedReq: PinnedHttpRequest | undefined;
    const runner = new OpenAiCompatRunner(
      store,
      () => [],
      async (req) => {
        capturedReq = req;
        return {
          status: 200,
          statusText: "OK",
          bodyText: JSON.stringify({
            choices: [{ message: { content: "DeepSeek analysis complete." } }],
            usage: {
              prompt_tokens: 420,
              completion_tokens: 95,
              prompt_tokens_details: { cached_tokens: 120 },
              completion_tokens_details: { reasoning_tokens: 40 },
            },
          }),
        };
      },
      async (u) => ({
        normalizedBaseUrl: u,
        pinnedAddress: "203.0.113.55",
        pinnedFamily: 4,
      })
    );

    const okRes = await runner.runAsk({ prompt: "Check bug" });
    assert.strictEqual(capturedReq?.pinnedAddress, "203.0.113.55");
    assert.strictEqual(capturedReq?.maxResponseBytes, 2 * 1024 * 1024);
    assert.strictEqual(okRes.provider, "openai-compat");
    assert.strictEqual(okRes.tokenUsage.inputTokens, 420);
    assert.strictEqual(okRes.tokenUsage.cachedInputTokens, 120);
    assert.strictEqual(okRes.tokenUsage.outputTokens, 95);
    assert.strictEqual(okRes.tokenUsage.reasoningOutputTokens, 40);

    const probeRunner = new OpenAiCompatRunner(
      store,
      () => [],
      async () => ({
        status: 200,
        statusText: "OK",
        bodyText: JSON.stringify({
          data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
        }),
      }),
      async (u) => ({
        normalizedBaseUrl: u,
        pinnedAddress: "203.0.113.55",
        pinnedFamily: 4,
      })
    );
    const probe = await probeRunner.probeProfileLive("deepseek");
    assert.strictEqual(probe.status, "OK");
    assert.deepStrictEqual(probe.discoveredModels, ["deepseek-chat", "deepseek-reasoner"]);
  });

  it("renames Codex & Claude accounts cleanly and peeks next round-robin account without mutating cursor", () => {
    const root = createTempDir("rename-and-peek-");
    const codexHome = path.join(root, ".codex");
    const poolDir = path.join(root, ".codex-accounts");
    const claudeHome = path.join(root, ".claude");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(poolDir, { recursive: true });
    fs.mkdirSync(claudeHome, { recursive: true });

    const codexPool = new AccountPoolManager({ poolDir, defaultCodexHomePath: codexHome });
    const acc2 = codexPool.ensureAccountEntry("acc-2");
    fs.writeFileSync(path.join(codexHome, "auth.json"), '{"t":"1"}', "utf8");
    fs.writeFileSync(path.join(acc2.codexHomePath, "auth.json"), '{"t":"2"}', "utf8");

    const renamedCodex = codexPool.renameAccount("default", "Business Cty");
    assert.strictEqual(renamedCodex.label, "Business Cty");
    assert.throws(() => codexPool.renameAccount("default", "   "), /không được để trống/);
    assert.throws(() => codexPool.renameAccount("ghost-acc", "Test"), /chưa tồn tại/);

    codexPool.setStrategy("round-robin");
    const snap1 = codexPool.buildPanelSnapshot(null);
    const snap2 = codexPool.buildPanelSnapshot(null);
    // Peeking must NOT advance roundRobinCursor
    assert.strictEqual(snap1.nextScheduledAccount, "default");
    assert.strictEqual(snap2.nextScheduledAccount, "default");
    assert.strictEqual(snap1.accounts[0]?.label, "Business Cty");

    const store = new ProviderStoreManager({
      baseDir: poolDir,
      defaultClaudeConfigDir: claudeHome,
    });
    store.ensureClaudeAccount("claude-2");
    const renamedClaude = store.renameClaudeAccount("claude-2", "Claude Pro Team");
    assert.strictEqual(renamedClaude.label, "Claude Pro Team");
    assert.throws(() => store.renameClaudeAccount("claude-2", ""), /không được để trống/);
    assert.throws(() => store.renameClaudeAccount("missing-acc", "X"), /Không tìm thấy/);

    store.setClaudeStrategy("round-robin");
    const claudeSnap = store.buildClaudeSectionSnapshot(null, null);
    assert.strictEqual(claudeSnap.nextScheduledAccount, "default");
    assert.strictEqual(
      claudeSnap.accounts.find((a) => a.alias === "claude-2")?.label,
      "Claude Pro Team"
    );
  });

  it("parses Codex quota payloads without leaking PII, caches for 60s, and deduplicates concurrent fetches", async () => {
    const fixedNow = new Date("2026-12-29T14:30:00.000Z");
    const parsed = parseCodexQuotaPayload(
      {
        account: {
          type: "chatgpt",
          email: "private-user@example.com",
          planType: "team",
          workspaceName: "Acme Workspace",
        },
      },
      {
        ordinaryUsageAllowed: true,
        accountId: "secret-account-uuid-1234",
        rateLimits: {
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798558239 },
          secondary: { usedPercent: 105, windowDurationMins: 10080, resetsAt: 1799117885 },
          credits: { hasCredits: true, unlimited: false, balance: "12.50" },
          planType: "team",
        },
      },
      {
        summary: { lifetimeTokens: 123456789 },
        dailyUsageBuckets: [
          { startDate: "2026-12-28", tokens: 9000 },
          { startDate: "2026-12-29", tokens: 21245389 },
        ],
      },
      fixedNow
    );

    assert.ok(parsed);
    assert.strictEqual(parsed.planType, "team");
    assert.strictEqual(parsed.primary?.usedPercent, 12);
    assert.strictEqual(parsed.primary?.remainingPercent, 88);
    assert.strictEqual(parsed.primary?.windowDurationMins, 300);
    assert.strictEqual(parsed.primary?.resetsAtUtc, new Date(1798558239 * 1000).toISOString());
    // Out-of-bounds usedPercent clamps cleanly to [0, 100]
    assert.strictEqual(parsed.secondary?.usedPercent, 100);
    assert.strictEqual(parsed.secondary?.remainingPercent, 0);
    assert.strictEqual(parsed.hasCredits, true);
    assert.strictEqual(parsed.creditBalance, "12.50");
    assert.strictEqual(parsed.todayTokens, 21245389);
    assert.strictEqual(parsed.lifetimeTokens, 123456789);
    // Strict PII & org-name exclusion check
    const serialized = JSON.stringify(parsed);
    assert.strictEqual(serialized.includes("private-user@example.com"), false);
    assert.strictEqual(serialized.includes("secret-account-uuid-1234"), false);
    assert.strictEqual(serialized.includes("Acme Workspace"), false);
    assert.strictEqual(parseCodexQuotaPayload(null, null, null, fixedNow), null);

    // Cache + in-flight deduplication + disabled/no-auth/mtime/invalidation/error edge cases
    const root = createTempDir("codex-quota-cache-");
    const codexHome = path.join(root, ".codex");
    const poolDir = path.join(root, ".codex-accounts");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(poolDir, { recursive: true });

    const pool = new AccountPoolManager({ poolDir, defaultCodexHomePath: codexHome });
    const accNoAuth = pool.ensureAccountEntry("acc-no-auth");
    const accDisabled = pool.ensureAccountEntry("acc-disabled");
    fs.writeFileSync(path.join(codexHome, "auth.json"), '{"tokens":{}}', "utf8");
    fs.writeFileSync(path.join(accDisabled.codexHomePath, "auth.json"), '{"tokens":{}}', "utf8");
    pool.toggleAccount("acc-disabled", false);

    let fetchCount = 0;
    let shouldReject = false;
    let customDelayMs = 25;
    let customPrimaryRemaining = 88;
    const runner = new CodexRunner(
      pool,
      undefined,
      "mock-codex.exe",
      () => [],
      async () => {
        fetchCount += 1;
        const myRemaining = customPrimaryRemaining;
        await new Promise((r) => setTimeout(r, customDelayMs));
        if (shouldReject) {
          throw new Error("simulated app-server failure");
        }
        return {
          ...parsed,
          primary: { ...parsed.primary!, remainingPercent: myRemaining },
        };
      }
    );

    // Missing auth.json & disabled accounts -> 0 spawns
    assert.strictEqual(await runner.fetchAccountQuota(accNoAuth, false), null);
    const disabledRec = pool.loadState().accounts.find((a) => a.alias === "acc-disabled")!;
    assert.strictEqual(await runner.fetchAccountQuota(disabledRec, false), null);
    assert.strictEqual(fetchCount, 0);

    const defAcc = pool.loadState().accounts[0]!;
    // Concurrent fetches share a single in-flight call
    const [q1, q2] = await Promise.all([
      runner.fetchAccountQuota(defAcc, false),
      runner.fetchAccountQuota(defAcc, false),
    ]);
    assert.strictEqual(fetchCount, 1);
    assert.strictEqual(q1?.primary?.remainingPercent, 88);
    assert.strictEqual(q2?.primary?.remainingPercent, 88);

    // Subsequent call within TTL hits cache
    const q3 = await runner.fetchAccountQuota(defAcc, false);
    assert.strictEqual(fetchCount, 1);
    assert.strictEqual(q3?.primary?.remainingPercent, 88);

    // Changing auth.json mtimeMs invalidates cached entry automatically
    const futureTime = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(codexHome, "auth.json"), futureTime, futureTime);
    await runner.fetchAccountQuota(defAcc, false);
    assert.strictEqual(fetchCount, 2);

    // Force refresh while an older in-flight fetch is running must NOT reuse old promise or get overwritten by it
    customDelayMs = 60;
    customPrimaryRemaining = 40;
    runner.invalidateQuotaCache("default");
    const slowOldPromise = runner.fetchAccountQuota(defAcc, false);
    await new Promise((r) => setTimeout(r, 10));
    customDelayMs = 5;
    customPrimaryRemaining = 95;
    const freshResult = await runner.fetchAccountQuota(defAcc, true);
    assert.strictEqual(freshResult?.primary?.remainingPercent, 95);
    await slowOldPromise;
    // Cache must retain 95 (not overwritten by stale slowOldPromise 40!)
    const afterStale = await runner.fetchAccountQuota(defAcc, false);
    assert.strictEqual(afterStale?.primary?.remainingPercent, 95);

    // Rejected quotaFetcher resolves safely to null and caches negative result
    shouldReject = true;
    runner.invalidateQuotaCache("default");
    const countBeforeErr = fetchCount;
    assert.strictEqual(await runner.fetchAccountQuota(defAcc, false), null);
    assert.strictEqual(fetchCount, countBeforeErr + 1);
    assert.strictEqual(await runner.fetchAccountQuota(defAcc, false), null);
    assert.strictEqual(fetchCount, countBeforeErr + 1);
  });

  it("handles real stdio JSON-RPC handshake, initialize errors, partial RPC errors, and timeouts in defaultCodexQuotaFetcher", async () => {
    const root = createTempDir("codex-appserver-stdio-");
    const scriptPath = path.join(root, "fake-app-server.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        'import readline from "node:readline";',
        'const mode = process.env.FAKE_MODE || "ok";',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === 1) {',
        '    if (mode === "init_err") {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "unsupported" } }));',
        '      return;',
        '    }',
        '    if (mode === "hang") return;',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { userAgent: "fake" } }));',
        '  } else if (msg.id === 2) {',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { account: { type: "chatgpt", planType: "plus", email: "hidden@example.com" } } }));',
        '  } else if (msg.id === 3) {',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1798558239 }, secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1799117885 }, planType: "plus" } } }));',
        '  } else if (msg.id === 4) {',
        '    if (mode === "partial_err") {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 4, error: { code: -32601, message: "method not found" } }));',
        '      return;',
        '    }',
        '    const today = new Date().toISOString().slice(0, 10);',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 4, result: { summary: { lifetimeTokens: 500000 }, dailyUsageBuckets: [{ startDate: today, tokens: 42000 }] } }));',
        '  }',
        '});',
      ].join("\n"),
      "utf8"
    );

    const runFake = async (mode: string, timeoutMs = 4000) => {
      const helperPath = path.join(root, `run-${mode}.mjs`);
      fs.writeFileSync(
        helperPath,
        `process.env.FAKE_MODE = ${JSON.stringify(mode)}; await import(${JSON.stringify(
          `file://${scriptPath.replace(/\\/g, "/")}`
        )});`,
        "utf8"
      );
      return await defaultCodexQuotaFetcher({
        executablePath: process.execPath,
        prefixArgs: [helperPath],
        codexHomePath: root,
        timeoutMs,
      });
    };

    // 1. Full 3-RPC happy path
    const okQuota = await runFake("ok");
    assert.ok(okQuota);
    assert.strictEqual(okQuota.planType, "plus");
    assert.strictEqual(okQuota.primary?.remainingPercent, 75);
    assert.strictEqual(okQuota.secondary?.remainingPercent, 95);
    assert.strictEqual(okQuota.todayTokens, 42000);
    assert.strictEqual(JSON.stringify(okQuota).includes("hidden@example.com"), false);

    // 2. initialize error MUST settle quickly instead of waiting full timeout
    const t0 = Date.now();
    const errQuota = await runFake("init_err", 5000);
    assert.strictEqual(errQuota, null);
    assert.ok(Date.now() - t0 < 2000, "initialize error must exit fast");

    // 3. Partial RPC error (account/usage/read unsupported) still returns rateLimits
    const partialQuota = await runFake("partial_err");
    assert.ok(partialQuota);
    assert.strictEqual(partialQuota.primary?.remainingPercent, 75);
    assert.strictEqual(partialQuota.todayTokens, null);

    // 4. Hung server settles cleanly on timeout
    const t1 = Date.now();
    const hungQuota = await runFake("hang", 250);
    assert.strictEqual(hungQuota, null);
    assert.ok(Date.now() - t1 < 2000);
  });

  it("bundles dark-safe custom dropdown and explicit light-theme overrides into studio.html", () => {
    const htmlPath = path.resolve(process.cwd(), "dist", "studio.html");
    const html = fs.readFileSync(htmlPath, "utf8");
    assert.strictEqual(html.includes(".dropdown-trigger"), true);
    assert.strictEqual(html.includes(".dropdown-menu"), true);
    assert.strictEqual(html.includes(':root[data-theme="light"]'), true);
    assert.strictEqual(html.includes(".quota-strip"), true);
  });
});
