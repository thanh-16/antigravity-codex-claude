import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createZeroTokenUsage } from "./account-pool.js";
import {
  probeBinaryVersion,
  resolveNpmShimWithoutShell,
} from "./binary-resolver.js";
import { classifyCodexFailure, stripAnsiCodes } from "./error-classifier.js";
import {
  assertWorkspaceDirectorySafe,
  buildFilteredChildEnv,
  getIsolatedFallbackWorkingDir,
  loadSafeContextFiles,
} from "./path-guard.js";
import { ProviderStoreManager } from "./provider-store.js";
import type {
  ActivityKind,
  ClaudeAccountRecord,
  CodexAskOptions,
  CodexReviewOptions,
  CodexRunSuccess,
  FailoverHop,
  ResolvedBinary,
  TokenUsageMetrics,
} from "./types.js";

const MAX_CAPTURED_STREAM_CHARS = 512 * 1024;
const MAX_GIT_DIFF_CHARS = 180 * 1024;
const SAFE_MODEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_BRANCH_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const SAFE_COMMIT_SHA_REGEX = /^[0-9a-fA-F]{4,64}$/;
const MIN_REMAINING_ATTEMPT_MS = 2000;

const activeClaudeChildren = new Set<ChildProcess>();

let cachedClaudeBinary: ResolvedBinary | null = null;
let cachedClaudeEnvOverride: string | undefined;

export function clearClaudeBinaryCache(): void {
  cachedClaudeBinary = null;
  cachedClaudeEnvOverride = undefined;
}

function terminateClaudeTree(child: ChildProcess): void {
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

export function shutdownActiveClaudeProcesses(): void {
  for (const child of activeClaudeChildren) {
    if (!child.killed) {
      terminateClaudeTree(child);
    }
    activeClaudeChildren.delete(child);
  }
}

/**
 * Builds strict inline --settings JSON for Claude Code CLI that:
 * 1. Disables all project/user hooks (prevents untrusted repo RCE via SessionStart/PreToolUse).
 * 2. Denies Read/Glob/Grep on credential stores (.codex, .claude, .codex-accounts, .ssh, .aws, .env, private keys).
 */
export function buildHardenedClaudeSettingsJson(protectedDirs: string[]): string {
  const secretFilePatterns = [
    "**/.env",
    "**/.env.*",
    "**/*.pem",
    "**/*.key",
    "**/*.p12",
    "**/*.pfx",
    "**/*.ppk",
    "**/auth.json",
    "**/pool.json",
    "**/providers.json",
    "**/.credentials.json",
    "**/.claude.json",
  ];

  const denyRules: string[] = [
    ...secretFilePatterns.flatMap((pat) => [`Read(${pat})`, `Grep(${pat})`]),
    "Read(~/.ssh/**)",
    "Read(~/.aws/**)",
    "Read(~/.codex/**)",
    "Read(~/.claude/**)",
    "Read(~/.codex-accounts/**)",
    "Glob(~/.ssh/**)",
    "Glob(~/.aws/**)",
    "Glob(~/.codex/**)",
    "Glob(~/.claude/**)",
    "Glob(~/.codex-accounts/**)",
    "Grep(~/.ssh/**)",
    "Grep(~/.aws/**)",
    "Grep(~/.codex/**)",
    "Grep(~/.claude/**)",
    "Grep(~/.codex-accounts/**)",
  ];

  for (const dir of protectedDirs) {
    const posixDir = dir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (posixDir.length > 0) {
      denyRules.push(
        `Read(${posixDir}/**)`,
        `Glob(${posixDir}/**)`,
        `Grep(${posixDir}/**)`
      );
    }
  }

  return JSON.stringify({
    disableAllHooks: true,
    permissions: {
      deny: Array.from(new Set(denyRules)),
    },
  });
}

function findClaudeOnPath(): { executablePath: string; prefixArgs: string[] } | null {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter((d) => d.trim().length > 0);
  const names =
    process.platform === "win32"
      ? ["claude.exe", "claude.cmd"]
      : ["claude"];

  for (const dir of dirs) {
    for (const binName of names) {
      const fullPath = path.join(dir.trim(), binName);
      if (!fs.existsSync(fullPath)) {
        continue;
      }
      const resolved = resolveNpmShimWithoutShell(fullPath, "claude");
      if (resolved) {
        return resolved;
      }
    }
  }
  return null;
}

function findClaudeInStandardLocations(
  customHomeDir?: string
): { executablePath: string; prefixArgs: string[] } | null {
  const home = customHomeDir ?? os.homedir();
  const candidates: string[] = [];

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    candidates.push(
      path.join(home, ".local", "bin", "claude.exe"),
      path.join(home, ".claude", "local", "claude.exe"),
      path.join(localAppData, "Programs", "claude", "claude.exe"),
      path.join(appData, "npm", "claude.cmd")
    );
  } else {
    candidates.push(
      path.join(home, ".local", "bin", "claude"),
      path.join(home, ".claude", "local", "claude"),
      "/usr/local/bin/claude",
      "/opt/homebrew/bin/claude"
    );
  }

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    const spec = resolveNpmShimWithoutShell(candidate, "claude");
    if (spec) {
      return spec;
    }
  }
  return null;
}

export function resolveClaudeBinary(customHomeDir?: string): ResolvedBinary {
  const envOverride = process.env.CLAUDE_BIN_PATH?.trim();

  if (
    !customHomeDir &&
    envOverride === cachedClaudeEnvOverride &&
    cachedClaudeBinary &&
    fs.existsSync(cachedClaudeBinary.executablePath) &&
    cachedClaudeBinary.prefixArgs.every((arg) => fs.existsSync(arg))
  ) {
    return cachedClaudeBinary;
  }

  let resolved: ResolvedBinary | null = null;

  if (envOverride && fs.existsSync(envOverride)) {
    const direct = resolveNpmShimWithoutShell(envOverride, "claude");
    if (!direct) {
      throw new Error(
        `CLAUDE_BIN_PATH ('${envOverride}') trỏ tới tệp batch không an toàn. Hãy trỏ tới claude / claude.exe hoặc cli.js.`
      );
    }
    resolved = {
      executablePath: direct.executablePath,
      prefixArgs: direct.prefixArgs,
      source: "env_override",
      detectedVersion: probeBinaryVersion(direct.executablePath, direct.prefixArgs),
    };
  }

  if (!resolved) {
    const onPath = findClaudeOnPath();
    if (onPath) {
      resolved = {
        executablePath: onPath.executablePath,
        prefixArgs: onPath.prefixArgs,
        source: "system_path",
        detectedVersion: probeBinaryVersion(onPath.executablePath, onPath.prefixArgs),
      };
    }
  }

  if (!resolved) {
    const localSpec = findClaudeInStandardLocations(customHomeDir);
    if (localSpec) {
      resolved = {
        executablePath: localSpec.executablePath,
        prefixArgs: localSpec.prefixArgs,
        source: "local_install",
        detectedVersion: probeBinaryVersion(
          localSpec.executablePath,
          localSpec.prefixArgs
        ),
      };
    }
  }

  if (!resolved) {
    throw new Error(
      "Chưa tìm thấy Claude Code CLI (claude / claude.exe). Cài đặt chính chủ qua 'npm install -g @anthropic-ai/claude-code' hoặc trình cài đặt Anthropic."
    );
  }

  if (!customHomeDir) {
    cachedClaudeBinary = resolved;
    cachedClaudeEnvOverride = envOverride;
  }
  return resolved;
}

export function resolveClaudeBinarySafe(): {
  binary: ResolvedBinary | null;
  error: string | null;
} {
  try {
    return { binary: resolveClaudeBinary(), error: null };
  } catch (err: unknown) {
    return {
      binary: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface ParsedClaudeJson {
  resultText: string | null;
  isError: boolean;
  costUsd: number;
  usage: TokenUsageMetrics;
}

export function parseClaudeJsonOutput(rawStdout: string): ParsedClaudeJson {
  const safeInt = (val: unknown): number =>
    typeof val === "number" && Number.isFinite(val) && val >= 0
      ? Math.round(val)
      : 0;

  const tryParseObject = (text: string): ParsedClaudeJson | null => {
    try {
      const obj = JSON.parse(text) as {
        type?: string;
        is_error?: boolean;
        result?: string;
        total_cost_usd?: number;
        cost_usd?: number;
        usage?: {
          input_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
          output_tokens?: number;
        };
      };
      if (!obj || typeof obj !== "object") {
        return null;
      }
      if (
        typeof obj.result !== "string" &&
        !obj.usage &&
        typeof obj.is_error !== "boolean"
      ) {
        return null;
      }
      const usage: TokenUsageMetrics = {
        inputTokens:
          safeInt(obj.usage?.input_tokens) +
          safeInt(obj.usage?.cache_read_input_tokens) +
          safeInt(obj.usage?.cache_creation_input_tokens),
        cachedInputTokens: safeInt(obj.usage?.cache_read_input_tokens),
        cacheWriteInputTokens: safeInt(obj.usage?.cache_creation_input_tokens),
        outputTokens: safeInt(obj.usage?.output_tokens),
        reasoningOutputTokens: 0,
      };
      const rawCost =
        typeof obj.total_cost_usd === "number"
          ? obj.total_cost_usd
          : typeof obj.cost_usd === "number"
            ? obj.cost_usd
            : 0;
      return {
        resultText: typeof obj.result === "string" ? obj.result.trim() : null,
        isError: Boolean(obj.is_error),
        costUsd: Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0,
        usage,
      };
    } catch {
      return null;
    }
  };

  const cleaned = stripAnsiCodes(rawStdout).trim();
  const direct = tryParseObject(cleaned);
  if (direct) {
    return direct;
  }

  const lines = cleaned.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (line && line.startsWith("{")) {
      const parsed = tryParseObject(line);
      if (parsed) {
        return parsed;
      }
    }
  }

  return {
    resultText: cleaned.length > 0 ? cleaned : null,
    isError: false,
    costUsd: 0,
    usage: createZeroTokenUsage(),
  };
}

export interface ClaudeProcessInvocation {
  executablePath: string;
  prefixArgs: string[];
  cliArgs: string[];
  configDirPath: string;
  workingDir: string;
  stdinPrompt: string;
  timeoutMs: number;
}

export interface ClaudeProcessOutcome {
  exitCode: number | null;
  stdoutText: string;
  stderrText: string;
  didTimeout: boolean;
}

export type ClaudeProcessExecutorFn = (
  invocation: ClaudeProcessInvocation
) => Promise<ClaudeProcessOutcome>;

export type GitDiffCollectorFn = (
  workspaceDir: string,
  args: string[]
) => Promise<string>;

function appendCapped(existing: string, incoming: string, maxChars: number): string {
  const combined = existing + incoming;
  if (combined.length <= maxChars) {
    return combined;
  }
  return combined.slice(0, maxChars);
}

const defaultGitDiffCollector: GitDiffCollectorFn = async (
  workspaceDir,
  gitArgs
) => {
  const hardenedGitArgs = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.pager=cat",
    "-c",
    "diff.external=",
    ...gitArgs,
  ];

  return await new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let truncated = false;

    const gitEnv = buildFilteredChildEnv("claude", {
      GIT_TERMINAL_PROMPT: "0",
    });
    delete gitEnv.GIT_EXTERNAL_DIFF;
    delete gitEnv.GIT_SSH_COMMAND;

    const child = spawn("git", hardenedGitArgs, {
      cwd: workspaceDir,
      env: gitEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    const timer = setTimeout(() => {
      terminateClaudeTree(child);
      reject(new Error("Lệnh git diff vượt thời gian chờ (15s)."));
    }, 15_000);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length >= MAX_GIT_DIFF_CHARS) {
        truncated = true;
        return;
      }
      stdout = appendCapped(stdout, chunk.toString("utf8"), MAX_GIT_DIFF_CHARS);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk.toString("utf8"), 8192);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`Không thể chạy lệnh git: ${err.message}`));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new Error(
            `git ${gitArgs[0] ?? ""} thất bại (exit ${code}): ${stderr.trim().slice(0, 240)}`
          )
        );
        return;
      }
      const suffix = truncated
        ? "\n\n[... Git diff đã được cắt gọn ở giới hạn 180 KB; dùng Read/Grep để xem thêm chi tiết ...]"
        : "";
      resolve(`${stdout}${suffix}`);
    });
  });
};

export const defaultClaudeExecutor: ClaudeProcessExecutorFn = async (
  invocation
) => {
  const fullArgs = [...invocation.prefixArgs, ...invocation.cliArgs];
  return await new Promise<ClaudeProcessOutcome>((resolve) => {
    let stdoutText = "";
    let stderrText = "";
    let didTimeout = false;
    let settled = false;

    const child = spawn(invocation.executablePath, fullArgs, {
      cwd: invocation.workingDir,
      env: buildFilteredChildEnv("claude", {
        CLAUDE_CONFIG_DIR: invocation.configDirPath,
      }),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    activeClaudeChildren.add(child);
    child.stdin?.on("error", () => {
      // Ignore EPIPE
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      const piece = chunk.toString("utf8");
      const combined = stdoutText + piece;
      stdoutText =
        combined.length <= MAX_CAPTURED_STREAM_CHARS
          ? combined
          : combined.slice(combined.length - MAX_CAPTURED_STREAM_CHARS);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const piece = chunk.toString("utf8");
      const combined = stderrText + piece;
      stderrText =
        combined.length <= MAX_CAPTURED_STREAM_CHARS
          ? combined
          : combined.slice(combined.length - MAX_CAPTURED_STREAM_CHARS);
    });

    const timeoutHandle = setTimeout(() => {
      didTimeout = true;
      terminateClaudeTree(child);
    }, invocation.timeoutMs);

    const finish = (exitCode: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutHandle);
      activeClaudeChildren.delete(child);
      resolve({ exitCode, stdoutText, stderrText, didTimeout });
    };

    child.on("error", (err) => {
      stderrText += `\nERROR: Không thể khởi chạy Claude CLI: ${err.message}`;
      finish(1);
    });
    child.on("close", (code) => finish(code));

    if (child.stdin) {
      child.stdin.write(invocation.stdinPrompt, "utf8");
      child.stdin.end();
    }
  });
};

export class ClaudeRunner {
  private readonly store: ProviderStoreManager;
  private readonly getExtraProtectedDirs: () => string[];
  private readonly executor: ClaudeProcessExecutorFn;
  private readonly customBinaryPath?: string;
  private readonly gitCollector: GitDiffCollectorFn;
  private readonly accountQueues = new Map<string, Promise<void>>();

  public constructor(
    store: ProviderStoreManager,
    getExtraProtectedDirs: () => string[] = () => [],
    executor: ClaudeProcessExecutorFn = defaultClaudeExecutor,
    customBinaryPath?: string,
    gitCollector: GitDiffCollectorFn = defaultGitDiffCollector
  ) {
    this.store = store;
    this.getExtraProtectedDirs = getExtraProtectedDirs;
    this.executor = executor;
    this.customBinaryPath = customBinaryPath;
    this.gitCollector = gitCollector;
  }

  private getAllProtectedDirs(): string[] {
    return Array.from(
      new Set([...this.store.getProtectedDirs(), ...this.getExtraProtectedDirs()])
    );
  }

  private buildHardenedCliArgs(model: string): string[] {
    const inlineSettings = buildHardenedClaudeSettingsJson(
      this.getAllProtectedDirs()
    );
    return [
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "plan",
      "--tools",
      "Read,Glob,Grep",
      "--setting-sources",
      "user",
      "--strict-mcp-config",
      "--settings",
      inlineSettings,
      "--no-session-persistence",
      "--model",
      model,
    ];
  }

  private getExecutableSpec(): { executablePath: string; prefixArgs: string[] } {
    if (this.customBinaryPath) {
      return { executablePath: this.customBinaryPath, prefixArgs: [] };
    }
    const bin = resolveClaudeBinary();
    return { executablePath: bin.executablePath, prefixArgs: bin.prefixArgs };
  }

  private async runWithAccountLock<T>(
    alias: string,
    task: () => Promise<T>
  ): Promise<T> {
    const previous = this.accountQueues.get(alias) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.accountQueues.set(alias, chained);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.accountQueues.get(alias) === chained) {
        this.accountQueues.delete(alias);
      }
    }
  }

  public async runAsk(
    options: CodexAskOptions,
    activityKind: ActivityKind = "ask"
  ): Promise<CodexRunSuccess> {
    const prompt = options.prompt.trim();
    if (prompt.length === 0) {
      throw new Error("Nội dung câu hỏi (prompt) không được để trống.");
    }

    const protectedDirs = this.getAllProtectedDirs();
    const checkedWorkspace = assertWorkspaceDirectorySafe(
      options.workspaceDir,
      protectedDirs,
      false
    );
    const loadedFiles = loadSafeContextFiles(
      options.contextFiles,
      checkedWorkspace ?? undefined,
      protectedDirs
    );
    const validWorkspace = checkedWorkspace ?? getIsolatedFallbackWorkingDir();

    let composedPrompt = prompt;
    if (loadedFiles.length > 0) {
      const blocks = loadedFiles.map(
        (file) =>
          `--- FILE: ${file.displayPath} ---\n${file.content}\n--- END FILE ---`
      );
      composedPrompt = `${prompt}\n\n[Các tệp liên quan đã đính kèm sẵn bên dưới — ưu tiên phân tích trực tiếp, chỉ dùng Read/Grep khi thật sự thiếu ngữ cảnh]\n${blocks.join("\n\n")}`;
    }

    const timeoutSec = Math.min(Math.max(options.timeoutSeconds ?? 240, 15), 600);
    return await this.executeWithFailover({
      activityKind,
      prompt: composedPrompt,
      workingDir: validWorkspace,
      requestedAccount: options.account,
      requestedModel: options.model,
      timeoutMs: timeoutSec * 1000,
    });
  }

  public async runReview(options: CodexReviewOptions): Promise<CodexRunSuccess> {
    const validWorkspace = assertWorkspaceDirectorySafe(
      options.workspaceDir,
      this.getAllProtectedDirs(),
      true
    )!;

    let scopeDesc =
      "Toàn bộ thay đổi chưa commit trong working tree (staged, unstaged và danh sách tệp mới).";
    let collectedDiff = "";

    if (options.scope === "base_branch") {
      const branch = options.baseBranch?.trim() || "develop";
      if (!SAFE_BRANCH_REGEX.test(branch)) {
        throw new Error(`Tên nhánh Git '${branch}' không hợp lệ.`);
      }
      scopeDesc = `Các thay đổi trên nhánh hiện tại so với nhánh gốc '${branch}' (git diff ${branch}...HEAD).`;
      collectedDiff = await this.gitCollector(validWorkspace, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        `${branch}...HEAD`,
        "--",
      ]);
    } else if (options.scope === "commit") {
      const sha = options.commitSha?.trim();
      if (!sha || !SAFE_COMMIT_SHA_REGEX.test(sha)) {
        throw new Error("Mã commit_sha không hợp lệ (4-64 ký tự hex).");
      }
      scopeDesc = `Commit '${sha}' (git show ${sha}).`;
      collectedDiff = await this.gitCollector(validWorkspace, [
        "show",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--stat",
        "--patch",
        sha,
        "--",
      ]);
    } else {
      const statusText = await this.gitCollector(validWorkspace, [
        "status",
        "--short",
      ]);
      const diffHead = await this.gitCollector(validWorkspace, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "HEAD",
        "--",
      ]).catch(async () =>
        this.gitCollector(validWorkspace, [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--",
        ])
      );
      collectedDiff = [
        statusText.trim() ? `### git status --short\n${statusText.trim()}` : "",
        diffHead.trim() ? `### git diff\n${diffHead.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    }

    if (collectedDiff.trim().length === 0) {
      collectedDiff = "(Không có thay đổi diff nào được phát hiện trong phạm vi này.)";
    }

    const focus = options.instructions?.trim();
    const prompt = [
      `Thực hiện thẩm định mã nguồn (Code Review, chế độ chỉ-đọc) cho repository tại '${validWorkspace}'.`,
      `Phạm vi review: ${scopeDesc}`,
      focus ? `Tiêu chí trọng tâm:\n${focus}` : null,
      "Dưới đây là Git diff thực tế được thu thập sẵn (bạn có thể dùng công cụ Read/Glob/Grep để đọc thêm ngữ cảnh tệp liên quan trong repo, không sửa tệp):",
      `\`\`\`diff\n${collectedDiff}\n\`\`\``,
      "Phân loại phát hiện theo P0 / P1 / P2, nêu rõ tệp + dòng và hướng sửa cụ thể.",
    ]
      .filter(Boolean)
      .join("\n\n");

    return await this.runAsk(
      {
        prompt,
        workspaceDir: validWorkspace,
        model: options.model,
        account: options.account,
        timeoutSeconds: options.timeoutSeconds ?? 300,
      },
      "review"
    );
  }

  public async probeAccountLive(
    account: ClaudeAccountRecord,
    defaultModel: string
  ): Promise<{
    status: "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
    detail: string;
  }> {
    const execSpec = this.getExecutableSpec();
    const model = SAFE_MODEL_REGEX.test(account.preferredModel ?? defaultModel)
      ? (account.preferredModel ?? defaultModel)
      : "haiku";
    const isolatedDir = getIsolatedFallbackWorkingDir();

    return await this.runWithAccountLock(account.alias, async () => {
      const startMs = Date.now();
      const outcome = await this.executor({
        executablePath: execSpec.executablePath,
        prefixArgs: execSpec.prefixArgs,
        configDirPath: account.configDirPath,
        workingDir: isolatedDir,
        stdinPrompt: "Reply with the exact word OK.",
        timeoutMs: 25_000,
        cliArgs: this.buildHardenedCliArgs(model),
      });

      const durationMs = Date.now() - startMs;
      const parsed = parseClaudeJsonOutput(outcome.stdoutText);

      if (outcome.exitCode === 0 && !parsed.isError) {
        this.store.recordClaudeSuccess(account.alias, {
          model,
          kind: "probe",
          durationMs,
          usage: parsed.usage,
          costUsd: parsed.costUsd,
          note: "Kiểm tra kết nối Claude OK",
        });
        return {
          status: "OK" as const,
          detail: `Kết nối tốt (${model}, ${(durationMs / 1000).toFixed(1)}s)`,
        };
      }

      const combined = `${parsed.resultText ?? ""}\n${outcome.stdoutText}\n${outcome.stderrText}`;
      const failure = classifyCodexFailure(
        combined,
        outcome.exitCode === 0 ? 1 : outcome.exitCode,
        outcome.didTimeout,
        "claude"
      );
      this.store.recordClaudeFailure(account.alias, failure.kind, failure.summary, {
        model,
        kind: "probe",
        durationMs,
        usage: parsed.usage,
      });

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
    prompt: string;
    workingDir: string;
    requestedAccount?: string;
    requestedModel?: string;
    timeoutMs: number;
  }): Promise<CodexRunSuccess> {
    const execSpec = this.getExecutableSpec();
    const { state, orderedAccounts } = this.store.selectClaudeCandidates(
      params.requestedAccount
    );

    const explicitModel =
      params.requestedModel && params.requestedModel.trim().length > 0
        ? ProviderStoreManager.validateModelSlug(params.requestedModel)
        : null;

    const deadlineMs = Date.now() + params.timeoutMs;
    const failoverHops: FailoverHop[] = [];
    const errors: string[] = [];

    for (const candidate of orderedAccounts) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs < MIN_REMAINING_ATTEMPT_MS) {
        errors.push("- Đã hết quỹ thời gian chờ khi failover giữa các tài khoản Claude.");
        break;
      }

      const effectiveModel = ProviderStoreManager.validateModelSlug(
        explicitModel ?? candidate.preferredModel ?? state.claude.defaultModel
      );

      const attempt = await this.runWithAccountLock(candidate.alias, async () => {
        const startMs = Date.now();
        const budgetMs = Math.max(deadlineMs - startMs, MIN_REMAINING_ATTEMPT_MS);

        const outcome = await this.executor({
          executablePath: execSpec.executablePath,
          prefixArgs: execSpec.prefixArgs,
          configDirPath: candidate.configDirPath,
          workingDir: params.workingDir,
          stdinPrompt: params.prompt,
          timeoutMs: budgetMs,
          cliArgs: this.buildHardenedCliArgs(effectiveModel),
        });

        const durationMs = Date.now() - startMs;
        const parsed = parseClaudeJsonOutput(outcome.stdoutText);

        if (outcome.exitCode === 0 && !parsed.isError && parsed.resultText) {
          this.store.recordClaudeSuccess(candidate.alias, {
            model: effectiveModel,
            kind: params.activityKind,
            durationMs,
            usage: parsed.usage,
            costUsd: parsed.costUsd,
          });
          return {
            ok: true as const,
            outputText: parsed.resultText,
            durationMs,
            usage: parsed.usage,
            costUsd: parsed.costUsd,
          };
        }

        const combined = `${parsed.resultText ?? ""}\n${outcome.stdoutText}\n${outcome.stderrText}`;
        const failure = classifyCodexFailure(
          combined,
          outcome.exitCode === 0 ? 1 : outcome.exitCode,
          outcome.didTimeout,
          "claude"
        );
        this.store.recordClaudeFailure(candidate.alias, failure.kind, failure.summary, {
          model: effectiveModel,
          kind: params.activityKind,
          durationMs,
          usage: parsed.usage,
        });
        return { ok: false as const, failure };
      });

      if (attempt.ok) {
        return {
          provider: "claude",
          outputText: attempt.outputText,
          executedAccount: candidate.alias,
          executedModel: effectiveModel,
          reasoningEffort: "high",
          durationMs: attempt.durationMs,
          tokenUsage: attempt.usage,
          costUsd: attempt.costUsd,
          failoverHops,
        };
      }

      errors.push(`- [${candidate.alias}]: ${attempt.failure.summary}`);
      if (attempt.failure.kind === "TIMEOUT") {
        break;
      }
      failoverHops.push({
        fromAlias: candidate.alias,
        reasonKind: attempt.failure.kind,
        reasonSummary: attempt.failure.summary,
      });
    }

    throw new Error(
      `Không thể hoàn tất yêu cầu qua Claude Code:\n${errors.join("\n")}\n\nGợi ý: Kiểm tra cài đặt 'claude' và đăng nhập lại bằng claude_account_manage (action='login_browser') hoặc đặt ANTHROPIC_API_KEY.`
    );
  }
}
