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
  applyCodexJsonlLine,
  CodexRunner,
  computeIncrementalTokenUsage,
  defaultCodexAppServerProbe,
  defaultCodexQuotaFetcher,
  parseCodexQuotaPayload,
  type ParsedJsonlAccumulator,
  type RawProcessInvocation,
} from "../src/codex-runner.js";
import { createZeroTokenUsage } from "../src/account-pool.js";
import { classifyCodexFailure } from "../src/error-classifier.js";
import {
  OpenAiCompatRunner,
  sanitizeErrorSnippet,
  type PinnedHttpRequest,
} from "../src/openai-compat-runner.js";
import {
  cleanupIsolatedFallbackWorkingDir,
  getIsolatedFallbackWorkingDir,
  loadSafeContextFiles,
} from "../src/path-guard.js";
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
    assert.strictEqual(html.includes("set_reuse_sessions"), true);
  });

  it("reuses persistent Codex sessions for cache savings, records delta tokens, recovers from stale rollouts, and keeps review ephemeral", async () => {
    const root = createTempDir("codex-session-resume-");
    const codexHome = path.join(root, ".codex");
    const poolDir = path.join(root, ".codex-accounts");
    const workspace = path.join(root, "repo");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(poolDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "auth.json"), '{"tokens":{}}', "utf8");

    // Unit check for cumulative-to-incremental delta math
    const delta = computeIncrementalTokenUsage(
      {
        inputTokens: 37037,
        cachedInputTokens: 30539,
        cacheWriteInputTokens: 0,
        outputTokens: 11,
        reasoningOutputTokens: 2,
      },
      {
        inputTokens: 18510,
        cachedInputTokens: 12032,
        cacheWriteInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 0,
      }
    );
    assert.strictEqual(delta.inputTokens, 18527);
    assert.strictEqual(delta.cachedInputTokens, 18507);
    assert.strictEqual(delta.outputTokens, 6);
    assert.strictEqual(delta.reasoningOutputTokens, 2);

    const pool = new AccountPoolManager({ poolDir, defaultCodexHomePath: codexHome });
    const seenArgs: string[][] = [];
    let callIdx = 0;

    const fakeExec = async (inv: RawProcessInvocation) => {
      seenArgs.push([...inv.cliArgs]);
      callIdx += 1;

      // Call 1: fresh persistent session returns thread-alpha-111
      if (callIdx === 1) {
        return {
          exitCode: 0,
          stdoutText: "",
          stderrText: "",
          lastMessageText: "Turn 1 answer",
          threadId: "thread-alpha-111",
          tokenUsage: {
            inputTokens: 18510,
            cachedInputTokens: 12032,
            cacheWriteInputTokens: 0,
            outputTokens: 5,
            reasoningOutputTokens: 0,
          },
          didTimeout: false,
        };
      }
      // Call 2: resumed session returns cumulative usage
      if (callIdx === 2) {
        return {
          exitCode: 0,
          stdoutText: "",
          stderrText: "",
          lastMessageText: "Turn 2 answer",
          threadId: "thread-alpha-111",
          tokenUsage: {
            inputTokens: 37037,
            cachedInputTokens: 30539,
            cacheWriteInputTokens: 0,
            outputTokens: 11,
            reasoningOutputTokens: 0,
          },
          didTimeout: false,
        };
      }
      // Call 3: stale rollout failure on resume -> triggers automatic fresh retry (Call 4)
      if (callIdx === 3) {
        return {
          exitCode: 1,
          stdoutText: "",
          stderrText: "Error: thread/resume failed: no rollout found for thread id thread-alpha-111",
          lastMessageText: null,
          didTimeout: false,
        };
      }
      // Call 4+: fresh responses
      return {
        exitCode: 0,
        stdoutText: "",
        stderrText: "",
        lastMessageText: `Answer #${callIdx}`,
        threadId: `thread-fresh-${callIdx}000`,
        tokenUsage: {
          inputTokens: 15000,
          cachedInputTokens: 9000,
          cacheWriteInputTokens: 0,
          outputTokens: 20,
          reasoningOutputTokens: 0,
        },
        didTimeout: false,
      };
    };

    const runner = new CodexRunner(pool, fakeExec, "mock-codex.exe");

    // Turn 1: persistent (no --ephemeral, no resume)
    const r1 = await runner.runAsk({ prompt: "First question", workspaceDir: workspace });
    assert.strictEqual(r1.resumedSession, false);
    assert.strictEqual(r1.sessionThreadId, "thread-alpha-111");
    assert.strictEqual(seenArgs[0]!.includes("--ephemeral"), false);
    assert.strictEqual(seenArgs[0]!.includes("resume"), false);
    assert.strictEqual(runner.getActiveSessionCount(), 1);

    // Turn 2: automatically resumes thread-alpha-111 and records TRUE delta (NOT cumulative!)
    const r2 = await runner.runAsk({ prompt: "Follow-up", workspaceDir: workspace });
    assert.strictEqual(r2.resumedSession, true);
    assert.strictEqual(r2.tokenUsage.inputTokens, 18527);
    assert.strictEqual(r2.tokenUsage.cachedInputTokens, 18507);
    assert.strictEqual(r2.tokenUsage.outputTokens, 6);
    const resumeIdx = seenArgs[1]!.indexOf("resume");
    assert.ok(resumeIdx > 0);
    assert.strictEqual(seenArgs[1]![resumeIdx + 1], "thread-alpha-111");
    assert.strictEqual(seenArgs[1]!.includes("--ephemeral"), false);
    // Pool total should be Turn 1 (18510) + Turn 2 delta (18527) = 37037, NOT 55547
    assert.strictEqual(pool.loadState().accounts[0]!.tokenUsage.inputTokens, 37037);

    // Turn 3: stale rollout error auto-recovers with a fresh persistent call (Call 4)
    const r3 = await runner.runAsk({ prompt: "After rollout pruned", workspaceDir: workspace });
    assert.strictEqual(r3.resumedSession, false);
    assert.strictEqual(r3.outputText, "Answer #4");
    assert.strictEqual(seenArgs[2]!.includes("resume"), true);
    assert.strictEqual(seenArgs[3]!.includes("resume"), false);

    // newSession: true forces fresh thread without resume
    const r4 = await runner.runAsk({
      prompt: "Brand new topic",
      workspaceDir: workspace,
      newSession: true,
    });
    assert.strictEqual(r4.resumedSession, false);
    assert.strictEqual(seenArgs[4]!.includes("resume"), false);

    // codex_review ALWAYS remains --ephemeral even when reuseSessions is true
    await runner.runReview({ workspaceDir: workspace, scope: "uncommitted" });
    assert.strictEqual(seenArgs[5]!.includes("--ephemeral"), true);

    // Disabling reuseSessions switches codex_ask back to --ephemeral
    pool.setReuseSessions(false);
    runner.resetSessions();
    assert.strictEqual(runner.getActiveSessionCount(), 0);
    await runner.runAsk({ prompt: "Stateless mode", workspaceDir: workspace });
    assert.strictEqual(seenArgs[6]!.includes("--ephemeral"), true);
    assert.strictEqual(runner.getActiveSessionCount(), 0);
  });

  it("performs 0-token live probes via app-server across OK, AUTH_EXPIRED, and RATE_LIMIT without invoking LLM exec", async () => {
    const root = createTempDir("codex-zero-token-probe-");
    const codexHome = path.join(root, ".codex");
    const poolDir = path.join(root, ".codex-accounts");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(poolDir, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "auth.json"), '{"tokens":{}}', "utf8");

    const scriptPath = path.join(root, "fake-probe-server.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        'import readline from "node:readline";',
        'const mode = process.env.PROBE_MODE || "ok";',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === 1) {',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));',
        '  } else if (msg.id === 2) {',
        '    if (mode === "auth_expired") {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { account: null, requiresOpenaiAuth: true } }));',
        '      return;',
        '    }',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { account: { type: "chatgpt", planType: "team" }, requiresOpenaiAuth: true } }));',
        '  } else if (msg.id === 3) {',
        '    if (mode === "auth_expired") {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -32600, message: "codex account authentication required to read rate limits" } }));',
        '      return;',
        '    }',
        '    if (mode === "rate_limit") {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1798558239 }, planType: "team" } } }));',
        '      return;',
        '    }',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 1798558239 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1799117885 }, planType: "team" } } }));',
        '  } else if (msg.id === 4) {',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 4, result: { summary: { lifetimeTokens: 1000 }, dailyUsageBuckets: [] } }));',
        '  }',
        '});',
      ].join("\n"),
      "utf8"
    );

    const runStdioProbe = async (mode: string) => {
      const helperPath = path.join(root, `probe-${mode}.mjs`);
      fs.writeFileSync(
        helperPath,
        `process.env.PROBE_MODE = ${JSON.stringify(mode)}; await import(${JSON.stringify(
          `file://${scriptPath.replace(/\\/g, "/")}`
        )});`,
        "utf8"
      );
      return await defaultCodexAppServerProbe({
        executablePath: process.execPath,
        prefixArgs: [helperPath],
        codexHomePath: codexHome,
        timeoutMs: 4000,
      });
    };

    const pOk = await runStdioProbe("ok");
    assert.strictEqual(pOk.status, "OK");
    assert.strictEqual(pOk.detail.includes("0 token"), true);
    assert.strictEqual(pOk.quota?.primary?.remainingPercent, 85);

    const pAuth = await runStdioProbe("auth_expired");
    assert.strictEqual(pAuth.status, "AUTH_EXPIRED");
    assert.strictEqual(pAuth.quota, null);

    const pRl = await runStdioProbe("rate_limit");
    assert.strictEqual(pRl.status, "RATE_LIMIT");
    assert.strictEqual(pRl.quota?.primary?.remainingPercent, 0);

    // CodexRunner.probeAccountLive must NEVER call LLM executor and must NOT inflate totalCalls
    const pool = new AccountPoolManager({ poolDir, defaultCodexHomePath: codexHome });
    let execCalled = 0;
    const runner = new CodexRunner(
      pool,
      async () => {
        execCalled += 1;
        throw new Error("LLM executor must not run during 0-token probe");
      },
      "mock-codex.exe",
      () => [],
      defaultCodexQuotaFetcher,
      async () => pOk
    );

    const acc = pool.loadState().accounts[0]!;
    const live = await runner.probeAccountLive(acc);
    assert.strictEqual(live.status, "OK");
    assert.strictEqual(execCalled, 0);
    assert.strictEqual(pool.loadState().accounts[0]!.totalCalls, 0);
    assert.strictEqual(pool.loadState().accounts[0]!.tokenUsage.inputTokens, 0);

    // Passive probe AUTH_EXPIRED / RATE_LIMIT must update health flags WITHOUT incrementing totalFailures
    const rlRunner = new CodexRunner(
      pool,
      async () => {
        throw new Error("must not call LLM");
      },
      "mock-codex.exe",
      () => [],
      defaultCodexQuotaFetcher,
      async () => pRl
    );
    const rlLive = await rlRunner.probeAccountLive(acc);
    assert.strictEqual(rlLive.status, "RATE_LIMIT");
    assert.strictEqual(pool.loadState().accounts[0]!.totalFailures, 0);
    assert.ok(pool.loadState().accounts[0]!.cooldownUntilUtc);

    const authRunner = new CodexRunner(
      pool,
      async () => {
        throw new Error("must not call LLM");
      },
      "mock-codex.exe",
      () => [],
      defaultCodexQuotaFetcher,
      async () => pAuth
    );
    const authLive = await authRunner.probeAccountLive(acc);
    assert.strictEqual(authLive.status, "AUTH_EXPIRED");
    assert.strictEqual(pool.loadState().accounts[0]!.totalFailures, 0);
    assert.strictEqual(pool.loadState().accounts[0]!.isAuthExpired, true);
  });

  it("handles app-server edge cases: DNS error mentioning rate limits, -32601 method not found, credits override, and hung usage RPC", async () => {
    const root = createTempDir("codex-probe-edges-");
    const scriptPath = path.join(root, "fake-edge-server.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        'import readline from "node:readline";',
        'const mode = process.env.EDGE_MODE || "dns_err";',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === 1) {',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));',
        '  } else if (msg.id === 2) {',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { account: { type: "chatgpt", planType: "team" }, requiresOpenaiAuth: true } }));',
        '  } else if (msg.id === 3) {',
        '    if (mode === "dns_err") {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -32000, message: "failed to fetch rate limits: dns lookup failed" } }));',
        '    } else if (mode === "old_cli") {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -32601, message: "method account/rateLimits/read not found" } }));',
        '    } else if (mode === "credits_ok") {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 }, credits: { hasCredits: true, unlimited: false, balance: "15.00" }, planType: "team" } } }));',
        '    } else {',
        '      console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 }, planType: "plus" } } }));',
        '    }',
        '  } else if (msg.id === 4) {',
        '    if (mode === "usage_hang") return;',
        '    console.log(JSON.stringify({ jsonrpc: "2.0", id: 4, result: { summary: { lifetimeTokens: 0 }, dailyUsageBuckets: [] } }));',
        '  }',
        '});',
      ].join("\n"),
      "utf8"
    );

    const runEdge = async (mode: string, timeoutMs = 4000) => {
      const helper = path.join(root, `edge-${mode}.mjs`);
      fs.writeFileSync(
        helper,
        `process.env.EDGE_MODE = ${JSON.stringify(mode)}; await import(${JSON.stringify(
          `file://${scriptPath.replace(/\\/g, "/")}`
        )});`,
        "utf8"
      );
      return await defaultCodexAppServerProbe({
        executablePath: process.execPath,
        prefixArgs: [helper],
        codexHomePath: root,
        timeoutMs,
      });
    };

    // Network error mentioning "rate limits" MUST be ERROR, NOT RATE_LIMIT
    assert.strictEqual((await runEdge("dns_err")).status, "ERROR");
    // Older CLI -32601 mentioning "account/rateLimits/read" MUST be OK, NOT RATE_LIMIT
    assert.strictEqual((await runEdge("old_cli")).status, "OK");
    // 0% primary window with active paid credits and ordinaryUsageAllowed=true MUST stay OK
    assert.strictEqual((await runEdge("credits_ok")).status, "OK");
    // Hung optional account/usage/read after account+rateLimits succeeded MUST still resolve OK
    const hungUsage = await runEdge("usage_hang", 250);
    assert.strictEqual(hungUsage.status, "OK");
    assert.strictEqual(hungUsage.quota?.primary?.remainingPercent, 80);
  });

  it("enforces thread_id flag-injection guard, --image= with resume, cross-account/workspace/mtime isolation, and failed/zero-usage resume delta safety", async () => {
    // Leading hyphen thread_id MUST be rejected by applyCodexJsonlLine
    const jsonlAcc: ParsedJsonlAccumulator = {
      tokenUsage: createZeroTokenUsage(),
      lastAgentMessage: null,
      threadId: null,
    };
    applyCodexJsonlLine(
      '{"type":"thread.started","thread_id":"--dangerously-bypass-approvals-and-sandbox"}',
      jsonlAcc
    );
    assert.strictEqual(jsonlAcc.threadId, null);
    applyCodexJsonlLine('{"type":"thread.started","thread_id":"--last-session"}', jsonlAcc);
    assert.strictEqual(jsonlAcc.threadId, null);
    applyCodexJsonlLine('{"type":"thread.started","thread_id":"thread_valid_123"}', jsonlAcc);
    assert.strictEqual(jsonlAcc.threadId, "thread_valid_123");

    const root = createTempDir("codex-session-edges-");
    const codexHome = path.join(root, ".codex");
    const poolDir = path.join(root, ".codex-accounts");
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    const imgPath = path.join(root, "shot.png");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(poolDir, { recursive: true });
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const pool = new AccountPoolManager({ poolDir, defaultCodexHomePath: codexHome });
    const acc2 = pool.ensureAccountEntry("acc-2");
    fs.writeFileSync(path.join(codexHome, "auth.json"), '{"t":"1"}', "utf8");
    fs.writeFileSync(path.join(acc2.codexHomePath, "auth.json"), '{"t":"2"}', "utf8");

    const calls: string[][] = [];
    let nextScenario: "ok" | "zero_usage_ok" | "rate_limit_fail" = "ok";
    let seq = 0;

    const runner = new CodexRunner(
      pool,
      async (inv) => {
        calls.push([...inv.cliArgs]);
        seq += 1;
        if (nextScenario === "zero_usage_ok") {
          nextScenario = "ok";
          return {
            exitCode: 0,
            stdoutText: "",
            stderrText: "",
            lastMessageText: "Answer via -o without turn.completed",
            threadId: "thr_acc1_wsa",
            tokenUsage: createZeroTokenUsage(),
            lastTurnUsage: null,
            didTimeout: false,
          };
        }
        if (nextScenario === "rate_limit_fail") {
          nextScenario = "ok";
          return {
            exitCode: 1,
            stdoutText: "",
            stderrText: "HTTP 429: rate limit exceeded",
            lastMessageText: null,
            tokenUsage: {
              inputTokens: 12000,
              cachedInputTokens: 9000,
              cacheWriteInputTokens: 0,
              outputTokens: 60,
              reasoningOutputTokens: 0,
            },
            lastTurnUsage: {
              inputTokens: 12000,
              cachedInputTokens: 9000,
              cacheWriteInputTokens: 0,
              outputTokens: 60,
              reasoningOutputTokens: 0,
            },
            didTimeout: false,
          };
        }
        const isResuming = inv.cliArgs.includes("resume");
        const isAcc2 = inv.codexHomePath === acc2.codexHomePath;
        const thr = isAcc2
          ? "thr_acc2_wsa"
          : inv.workingDir === wsB
            ? "thr_acc1_wsb"
            : "thr_acc1_wsa";
        const cumIn = isResuming ? 15000 : 10000;
        const cumCached = isResuming ? 14000 : 6000;
        const cumOut = isResuming ? 80 : 50;
        return {
          exitCode: 0,
          stdoutText: "",
          stderrText: "",
          lastMessageText: `Reply ${seq}`,
          threadId: thr,
          tokenUsage: {
            inputTokens: cumIn,
            cachedInputTokens: cumCached,
            cacheWriteInputTokens: 0,
            outputTokens: cumOut,
            reasoningOutputTokens: 0,
          },
          lastTurnUsage: {
            inputTokens: cumIn,
            cachedInputTokens: cumCached,
            cacheWriteInputTokens: 0,
            outputTokens: cumOut,
            reasoningOutputTokens: 0,
          },
          didTimeout: false,
        };
      },
      "mock-codex.exe"
    );

    // Seed wsA on default (10,000 in / 50 out)
    await runner.runAsk({ prompt: "Q1", workspaceDir: wsA, account: "default" });
    // Resumed turn with --image= MUST NOT emit bare "-i" before "resume"
    await runner.runAsk({
      prompt: "Q2 with screenshot",
      workspaceDir: wsA,
      account: "default",
      imagePaths: [imgPath],
    });
    const q2Args = calls[1]!;
    assert.strictEqual(q2Args.includes(`--image=${imgPath}`), true);
    assert.strictEqual(q2Args.includes("-i"), false);
    assert.strictEqual(q2Args.includes("resume"), true);

    // Missing turn.completed (0 usage) must preserve baseline (15,000), NOT reset to 0
    nextScenario = "zero_usage_ok";
    await runner.runAsk({ prompt: "Q3 zero usage", workspaceDir: wsA, account: "default" });
    // Next turn returns cumulative 15,000 -> delta MUST be 0 (not double-counted 15,000!)
    const q4 = await runner.runAsk({ prompt: "Q4 check baseline", workspaceDir: wsA, account: "default" });
    assert.strictEqual(q4.tokenUsage.inputTokens, 0);

    // Cross-workspace (wsB) and cross-account (acc-2) must NOT reuse thr_acc1_wsa
    const wsBRes = await runner.runAsk({ prompt: "Other ws", workspaceDir: wsB, account: "default" });
    assert.strictEqual(wsBRes.resumedSession, false);
    const acc2Res = await runner.runAsk({ prompt: "Acc2 wsA", workspaceDir: wsA, account: "acc-2" });
    assert.strictEqual(acc2Res.resumedSession, false);

    // newSession: true without explicit account MUST clear wsA sessions across BOTH default and acc-2
    await runner.runAsk({ prompt: "Fresh topic", workspaceDir: wsA, newSession: true });
    const acc2AfterReset = await runner.runAsk({ prompt: "Acc2 after global reset", workspaceDir: wsA, account: "acc-2" });
    assert.strictEqual(acc2AfterReset.resumedSession, false);

    // Changing auth.json mtimeMs invalidates cached session for default
    const future = new Date(Date.now() + 8000);
    fs.utimesSync(path.join(codexHome, "auth.json"), future, future);
    const afterRelogin = await runner.runAsk({ prompt: "After relogin", workspaceDir: wsA, account: "default" });
    assert.strictEqual(afterRelogin.resumedSession, false);

    // Failed resumed turn (429 with cumulative 12,000 vs baseline 10,000) records delta 2,000, NOT 12,000
    const beforeFailIn = pool.loadState().accounts[0]!.tokenUsage.inputTokens;
    nextScenario = "rate_limit_fail";
    await assert.rejects(
      () => runner.runAsk({ prompt: "Hits 429", workspaceDir: wsA, account: "default" }),
      /Không thể hoàn tất/
    );
    const afterFailIn = pool.loadState().accounts[0]!.tokenUsage.inputTokens;
    assert.strictEqual(afterFailIn - beforeFailIn, 2000);
  });

  it("supports 1-turn fastMode + contextFiles across Codex & Claude, quota-aware 0% account skip, and setActiveAccount auto-enable", async () => {
    const root = createTempDir("codex-v24-fast-");
    const codexHome = path.join(root, ".codex");
    const poolDir = path.join(root, ".codex-accounts");
    const claudeHome = path.join(root, ".claude");
    const repo = path.join(root, "repo");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(poolDir, { recursive: true });
    fs.mkdirSync(claudeHome, { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "service.ts"), "export const sum = (a: number, b: number) => a + b;\n", "utf8");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET_DB_URL=postgres://secret\n", "utf8");

    const pool = new AccountPoolManager({ poolDir, defaultCodexHomePath: codexHome });
    assert.strictEqual(pool.loadState().defaultReasoningEffort, "medium");

    // Verify isolated fallback CWD uses unpredictable mkdtemp directory (CWE-377 safe)
    const iso1 = getIsolatedFallbackWorkingDir();
    assert.match(path.basename(iso1), /^codex-mcp-cwd-[A-Za-z0-9_-]+$/);
    assert.strictEqual(fs.lstatSync(iso1).isSymbolicLink(), false);
    assert.strictEqual(getIsolatedFallbackWorkingDir(), iso1);
    cleanupIsolatedFallbackWorkingDir();
    const iso2 = getIsolatedFallbackWorkingDir();
    assert.notStrictEqual(iso2, iso1);

    const accExpired = pool.ensureAccountEntry("acc-expired");
    const acc2 = pool.ensureAccountEntry("acc-2");
    fs.writeFileSync(path.join(codexHome, "auth.json"), '{"t":"1"}', "utf8");
    fs.writeFileSync(path.join(accExpired.codexHomePath, "auth.json"), '{"t":"exp"}', "utf8");
    fs.writeFileSync(path.join(acc2.codexHomePath, "auth.json"), '{"t":"2"}', "utf8");
    // Mark acc-expired as 401 AUTH_EXPIRED
    pool.recordHealthCheckIssue("acc-expired", "AUTH_EXPIRED", "Expired token");

    // Disabling acc-2 then calling setActiveAccount("acc-2") MUST auto-enable it
    pool.toggleAccount("acc-2", false);
    assert.strictEqual(pool.loadState().accounts.find((a) => a.alias === "acc-2")?.isEnabled, false);
    pool.setActiveAccount("acc-2");
    assert.strictEqual(pool.loadState().accounts.find((a) => a.alias === "acc-2")?.isEnabled, true);
    pool.setActiveAccount("default");

    const invocations: RawProcessInvocation[] = [];
    const runner = new CodexRunner(
      pool,
      async (inv) => {
        invocations.push(inv);
        return {
          exitCode: 0,
          stdoutText: "",
          stderrText: "",
          lastMessageText: "Fast answer",
          threadId: inv.cliArgs.includes("resume") ? "thr_fast_1" : "thr_fast_1",
          tokenUsage: {
            inputTokens: 4000,
            cachedInputTokens: 3200,
            cacheWriteInputTokens: 0,
            outputTokens: 40,
            reasoningOutputTokens: 0,
          },
          didTimeout: false,
        };
      },
      "mock-codex.exe",
      () => [],
      async (qInv) => {
        const isDefault = qInv.codexHomePath === codexHome;
        return {
          fetchedAtUtc: new Date().toISOString(),
          planType: isDefault ? "team" : "plus",
          ordinaryUsageAllowed: !isDefault,
          primary: {
            usedPercent: isDefault ? 100 : 10,
            remainingPercent: isDefault ? 0 : 90,
            windowDurationMins: 300,
            resetsAtUtc: null,
          },
          secondary: null,
          hasCredits: false,
          unlimitedCredits: false,
          creditBalance: null,
          todayTokens: 0,
          lifetimeTokens: 0,
        };
      }
    );

    // Warm quota cache: default has 0% remaining (ordinaryUsageAllowed=false), acc-expired is 401 (null), acc-2 has 90%
    const state = pool.loadState();
    for (const a of state.accounts) {
      await runner.fetchAccountQuota(a, true);
    }

    // 1. 3-tier routing: skips 0% 'default' to healthy 'acc-2', NEVER promoting 401 'acc-expired' ahead!
    // 2. fastMode=true + contextFiles injects service.ts into stdin and runs in isolated CWD (NOT repo)!
    const fastRes = await runner.runAsk({
      prompt: "Review sum()",
      workspaceDir: repo,
      contextFiles: ["src/service.ts"],
      fastMode: true,
    });
    assert.strictEqual(fastRes.executedAccount, "acc-2");
    assert.strictEqual(fastRes.fastModeUsed, true);
    assert.strictEqual(invocations.length, 1);
    assert.notStrictEqual(invocations[0]!.workingDir, repo);
    assert.strictEqual(invocations[0]!.stdinPrompt?.includes("export const sum"), true);

    // Follow-up fastMode=true WITHOUT contextFiles injects 1-turn no-shell guidance and resumes thr_fast_1
    const fastTurn2 = await runner.runAsk({
      prompt: "Follow up fast",
      workspaceDir: repo,
      fastMode: true,
    });
    assert.strictEqual(fastTurn2.resumedSession, true);
    assert.strictEqual(
      invocations[1]!.stdinPrompt?.includes("không chạy công cụ shell"),
      true
    );

    // Global pool.setFastMode(true) with workspaceDir & NO contextFiles keeps repo CWD (does not blind repo!)
    pool.setFastMode(true);
    const smartGlobalFast = await runner.runAsk({
      prompt: "Find entry point in repo",
      workspaceDir: repo,
    });
    assert.strictEqual(smartGlobalFast.fastModeUsed, true);
    assert.strictEqual(invocations[2]!.workingDir, repo);
    assert.strictEqual(
      invocations[2]!.stdinPrompt?.includes("Chế độ tiết kiệm quota"),
      true
    );
    pool.setFastMode(false);

    // When acc-2 is disabled so only 0%-cached 'default' (ready) and 401 'acc-expired' (degraded) remain,
    // 'default' MUST still run BEFORE degraded 'acc-expired'!
    pool.toggleAccount("acc-2", false);
    const fallbackOrderRes = await runner.runAsk({
      prompt: "Try remaining ready before degraded",
      fastMode: true,
    });
    assert.strictEqual(fallbackOrderRes.executedAccount, "default");
    pool.toggleAccount("acc-2", true);

    const repoTurn = await runner.runAsk({
      prompt: "Full repo scan",
      workspaceDir: repo,
      fastMode: false,
    });
    assert.strictEqual(repoTurn.resumedSession, false);
    assert.strictEqual(invocations[4]!.workingDir, repo);

    // Sensitive file (.env) in contextFiles MUST still be blocked on Codex & Claude
    await assert.rejects(
      () =>
        runner.runAsk({
          prompt: "Leak env",
          workspaceDir: repo,
          contextFiles: [".env"],
          fastMode: true,
        }),
      /nhạy cảm/
    );

    const store = new ProviderStoreManager({
      baseDir: poolDir,
      defaultClaudeConfigDir: claudeHome,
    });
    fs.writeFileSync(path.join(claudeHome, ".credentials.json"), '{"oauth":true}', "utf8");
    let claudeStdin = "";
    const claudeRunner = new ClaudeRunner(
      store,
      () => [],
      async (cInv: ClaudeProcessInvocation) => {
        claudeStdin = cInv.stdinPrompt;
        return {
          exitCode: 0,
          stdoutText: JSON.stringify({
            type: "result",
            is_error: false,
            result: "Claude context ok",
            total_cost_usd: 0.001,
            usage: { input_tokens: 100, output_tokens: 10 },
          }),
          stderrText: "",
          didTimeout: false,
        };
      },
      "mock-claude.exe"
    );
    await claudeRunner.runAsk({
      prompt: "Analyze service",
      workspaceDir: repo,
      contextFiles: ["src/service.ts"],
    });
    assert.strictEqual(claudeStdin.includes("export const sum"), true);
    await assert.rejects(
      () =>
        claudeRunner.runAsk({
          prompt: "Leak env",
          workspaceDir: repo,
          contextFiles: [".env"],
        }),
      /nhạy cảm/
    );
  });
});
