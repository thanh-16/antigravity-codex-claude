import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AccountPoolManager,
  addTokenUsage,
  createZeroTokenUsage,
} from "./account-pool.js";
import { resolveCodexBinary } from "./binary-resolver.js";
import { classifyCodexFailure, stripAnsiCodes } from "./error-classifier.js";
import type {
  AccountRecord,
  ActivityKind,
  CodexAskOptions,
  CodexReviewOptions,
  CodexRunSuccess,
  FailoverHop,
  FailureClassification,
  ReasoningEffort,
  TokenUsageMetrics,
} from "./types.js";

export interface RawProcessInvocation {
  executablePath: string;
  prefixArgs?: string[];
  cliArgs: string[];
  codexHomePath: string;
  workingDir: string;
  stdinPrompt: string | null;
  outputFilePath: string;
  timeoutMs: number;
}

export interface RawProcessOutcome {
  exitCode: number | null;
  stdoutText: string;
  stderrText: string;
  lastMessageText: string | null;
  tokenUsage?: TokenUsageMetrics;
  didTimeout: boolean;
}

export type ProcessExecutorFn = (
  invocation: RawProcessInvocation
) => Promise<RawProcessOutcome>;

const MAX_CAPTURED_STREAM_CHARS = 512 * 1024;
const activeRunnerChildren = new Set<ChildProcess>();

function appendCappedText(existing: string, incoming: string): string {
  const combined = existing + incoming;
  if (combined.length <= MAX_CAPTURED_STREAM_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_CAPTURED_STREAM_CHARS);
}

export interface ParsedJsonlAccumulator {
  tokenUsage: TokenUsageMetrics;
  lastAgentMessage: string | null;
}

export function applyCodexJsonlLine(
  rawLine: string,
  acc: ParsedJsonlAccumulator
): void {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) {
    return;
  }
  let event: {
    type?: string;
    usage?: {
      input_tokens?: number;
      cached_input_tokens?: number;
      cache_write_input_tokens?: number;
      output_tokens?: number;
      reasoning_output_tokens?: number;
    };
    item?: {
      type?: string;
      text?: string;
    };
  };

  try {
    event = JSON.parse(trimmed) as typeof event;
  } catch {
    return;
  }

  if (event.type === "turn.completed" && event.usage) {
    const safeInt = (val: unknown): number =>
      typeof val === "number" && Number.isFinite(val) && val >= 0
        ? Math.round(val)
        : 0;
    acc.tokenUsage = addTokenUsage(acc.tokenUsage, {
      inputTokens: safeInt(event.usage.input_tokens),
      cachedInputTokens: safeInt(event.usage.cached_input_tokens),
      cacheWriteInputTokens: safeInt(event.usage.cache_write_input_tokens),
      outputTokens: safeInt(event.usage.output_tokens),
      reasoningOutputTokens: safeInt(event.usage.reasoning_output_tokens),
    });
    return;
  }

  if (
    event.type === "item.completed" &&
    event.item?.type === "agent_message" &&
    typeof event.item.text === "string" &&
    event.item.text.trim().length > 0
  ) {
    acc.lastAgentMessage = event.item.text.trim();
  }
}

function terminateChildTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
      killer.unref();
      return;
    } catch {
      // Fall back to direct kill below
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore kill error if process already exited
  }
}

export function shutdownActiveCodexProcesses(): void {
  for (const child of activeRunnerChildren) {
    if (!child.killed) {
      terminateChildTree(child);
    }
    activeRunnerChildren.delete(child);
  }
}

export const defaultProcessExecutor: ProcessExecutorFn = async (
  invocation: RawProcessInvocation
): Promise<RawProcessOutcome> => {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_HOME: invocation.codexHomePath,
  };

  try {
    fs.writeFileSync(invocation.outputFilePath, "", {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Proceed even if pre-creation fails; codex will create it
  }

  const fullArgs = [...(invocation.prefixArgs ?? []), ...invocation.cliArgs];

  return await new Promise<RawProcessOutcome>((resolve) => {
    let stdoutText = "";
    let stderrText = "";
    let pendingStdoutLine = "";
    const jsonlAcc: ParsedJsonlAccumulator = {
      tokenUsage: createZeroTokenUsage(),
      lastAgentMessage: null,
    };
    let didTimeout = false;
    let isSettled = false;

    const child = spawn(invocation.executablePath, fullArgs, {
      cwd: invocation.workingDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    activeRunnerChildren.add(child);

    child.stdin?.on("error", () => {
      // Prevent unhandled EPIPE if codex exits before draining stdin
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      const piece = chunk.toString("utf8");
      stdoutText = appendCappedText(stdoutText, piece);
      pendingStdoutLine += piece;
      let newlineIdx = pendingStdoutLine.indexOf("\n");
      while (newlineIdx !== -1) {
        const completeLine = pendingStdoutLine.slice(0, newlineIdx);
        pendingStdoutLine = pendingStdoutLine.slice(newlineIdx + 1);
        applyCodexJsonlLine(completeLine, jsonlAcc);
        newlineIdx = pendingStdoutLine.indexOf("\n");
      }
      if (pendingStdoutLine.length > MAX_CAPTURED_STREAM_CHARS) {
        pendingStdoutLine = "";
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrText = appendCappedText(stderrText, chunk.toString("utf8"));
    });

    const timeoutHandle = setTimeout(() => {
      didTimeout = true;
      terminateChildTree(child);
    }, invocation.timeoutMs);

    const finalize = (exitCode: number | null): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(timeoutHandle);
      activeRunnerChildren.delete(child);

      if (pendingStdoutLine.trim().length > 0) {
        applyCodexJsonlLine(pendingStdoutLine, jsonlAcc);
      }

      let lastMessageText: string | null = null;
      try {
        if (fs.existsSync(invocation.outputFilePath)) {
          const rawFile = fs
            .readFileSync(invocation.outputFilePath, "utf8")
            .trim();
          if (rawFile.length > 0) {
            lastMessageText = rawFile;
          }
        }
      } catch {
        lastMessageText = null;
      } finally {
        try {
          if (fs.existsSync(invocation.outputFilePath)) {
            fs.unlinkSync(invocation.outputFilePath);
          }
        } catch {
          // Ignore temp file cleanup error
        }
      }

      if (!lastMessageText && jsonlAcc.lastAgentMessage) {
        lastMessageText = jsonlAcc.lastAgentMessage;
      }

      resolve({
        exitCode,
        stdoutText,
        stderrText,
        lastMessageText,
        tokenUsage: jsonlAcc.tokenUsage,
        didTimeout,
      });
    };

    child.on("error", (spawnErr) => {
      stderrText = appendCappedText(
        stderrText,
        `\nERROR: Không thể khởi chạy tiến trình Codex: ${spawnErr.message}`
      );
      finalize(1);
    });

    child.on("close", (code) => {
      finalize(code);
    });

    if (invocation.stdinPrompt !== null && child.stdin) {
      child.stdin.write(invocation.stdinPrompt, "utf8");
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
};

const TIER_FALLBACK_MODEL = "gpt-6.2-sol";
const SAFE_MODEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_BRANCH_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const SAFE_COMMIT_SHA_REGEX = /^[0-9a-fA-F]{4,64}$/;
const ALLOWED_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
]);
const MIN_REMAINING_ATTEMPT_MS = 2000;

function canonicalizePathForComparison(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let canonical = resolved;

  try {
    if (fs.existsSync(resolved)) {
      canonical = fs.realpathSync(resolved);
    } else {
      const parentDir = path.dirname(resolved);
      if (fs.existsSync(parentDir)) {
        canonical = path.join(fs.realpathSync(parentDir), path.basename(resolved));
      }
    }
  } catch {
    canonical = resolved;
  }

  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isSameOrInsidePath(childCandidate: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, childCandidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function getIsolatedFallbackWorkingDir(): string {
  const fallbackDir = path.join(os.tmpdir(), "codex-mcp-isolated-cwd");
  fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
  return fallbackDir;
}

export class CodexRunner {
  private readonly pool: AccountPoolManager;
  private readonly executor: ProcessExecutorFn;
  private readonly customBinaryPath?: string;
  private readonly accountQueues = new Map<string, Promise<void>>();

  public constructor(
    pool: AccountPoolManager,
    executor: ProcessExecutorFn = defaultProcessExecutor,
    customBinaryPath?: string
  ) {
    this.pool = pool;
    this.executor = executor;
    this.customBinaryPath = customBinaryPath;
  }

  private getExecutableSpec(): { executablePath: string; prefixArgs: string[] } {
    if (this.customBinaryPath) {
      return { executablePath: this.customBinaryPath, prefixArgs: [] };
    }
    const resolved = resolveCodexBinary();
    return {
      executablePath: resolved.executablePath,
      prefixArgs: resolved.prefixArgs,
    };
  }

  private async runWithAccountLock<T>(
    alias: string,
    task: () => Promise<T>
  ): Promise<T> {
    const previous = this.accountQueues.get(alias) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const chained = previous.then(() => currentGate);
    this.accountQueues.set(alias, chained);

    await previous;
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (this.accountQueues.get(alias) === chained) {
        this.accountQueues.delete(alias);
      }
    }
  }

  private assertSafeModelSlug(modelSlug: string): string {
    const trimmed = modelSlug.trim();
    if (!SAFE_MODEL_REGEX.test(trimmed)) {
      throw new Error(`Mã model '${modelSlug}' chứa ký tự không hợp lệ.`);
    }
    return trimmed;
  }

  private getProtectedAuthDirs(): string[] {
    const poolPaths = this.pool.getPoolPaths();
    const state = this.pool.loadState();
    const rawDirs = [
      poolPaths.defaultCodexHomePath,
      poolPaths.poolDir,
      ...state.accounts.map((acc) => acc.codexHomePath),
    ];
    return Array.from(new Set(rawDirs.map(canonicalizePathForComparison)));
  }

  private validateWorkspaceDirectory(
    dirPath: string | undefined,
    isRequired: boolean
  ): string | null {
    if (dirPath === undefined) {
      if (isRequired) {
        throw new Error("Cần cung cấp đường dẫn thư mục workspace_dir.");
      }
      return null;
    }

    const trimmed = dirPath.trim();
    if (trimmed.length === 0) {
      throw new Error("Đường dẫn workspace_dir không được để chuỗi rỗng.");
    }

    const resolved = path.resolve(trimmed);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Thư mục workspace không tồn tại hoặc không hợp lệ: '${dirPath}'.`);
    }

    const canonicalWorkspace = canonicalizePathForComparison(resolved);
    const protectedDirs = this.getProtectedAuthDirs();

    for (const secretDir of protectedDirs) {
      if (
        isSameOrInsidePath(canonicalWorkspace, secretDir) ||
        isSameOrInsidePath(secretDir, canonicalWorkspace)
      ) {
        throw new Error(
          "Từ chối truy cập: workspace_dir không được trỏ vào hoặc bao trùm thư mục lưu trữ phiên xác thực (.codex / .codex-accounts)."
        );
      }
    }

    return resolved;
  }

  private validateImagePaths(imagePaths?: string[]): string[] {
    if (!imagePaths || imagePaths.length === 0) {
      return [];
    }

    const protectedDirs = this.getProtectedAuthDirs();

    return imagePaths.map((rawImg) => {
      const trimmed = rawImg.trim();
      if (trimmed.length === 0) {
        throw new Error("Đường dẫn tệp hình ảnh không được để rỗng.");
      }

      const resolved = path.resolve(trimmed);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`Tệp hình ảnh đính kèm không tồn tại hoặc không phải là tệp: '${rawImg}'.`);
      }

      const ext = path.extname(resolved).toLowerCase();
      if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
        throw new Error(
          `Định dạng tệp ảnh '${ext || "(không đuôi)"}' không được hỗ trợ. Chỉ chấp nhận: .png, .jpg, .jpeg, .webp, .gif.`
        );
      }

      const canonicalImg = canonicalizePathForComparison(resolved);
      for (const secretDir of protectedDirs) {
        if (isSameOrInsidePath(canonicalImg, secretDir)) {
          throw new Error(
            "Từ chối truy cập: image_paths không được nằm trong thư mục phiên xác thực (.codex / .codex-accounts)."
          );
        }
      }

      return resolved;
    });
  }

  public async runAsk(
    options: CodexAskOptions,
    activityKind: ActivityKind = "ask"
  ): Promise<CodexRunSuccess> {
    const promptText = options.prompt.trim();
    if (promptText.length === 0) {
      throw new Error("Nội dung câu hỏi (prompt) không được để trống.");
    }

    const validWorkspace =
      this.validateWorkspaceDirectory(options.workspaceDir, false) ??
      getIsolatedFallbackWorkingDir();
    const validImages = this.validateImagePaths(options.imagePaths);
    const timeoutMs = this.clampTimeoutMs(options.timeoutSeconds, 240);

    return await this.executeWithFailover({
      activityKind,
      requestedAccount: options.account,
      requestedModel: options.model,
      requestedEffort: options.reasoningEffort,
      workingDir: validWorkspace,
      timeoutMs,
      buildArgs: (effectiveModel, effectiveEffort, outputFilePath) => {
        const args: string[] = [
          "exec",
          "-s",
          "read-only",
          "--ephemeral",
          "--ignore-user-config",
          "--skip-git-repo-check",
          "--json",
          "-C",
          validWorkspace,
          "-m",
          effectiveModel,
          "-c",
          `model_reasoning_effort="${effectiveEffort}"`,
          "-o",
          outputFilePath,
        ];

        for (const imgPath of validImages) {
          args.push("-i", imgPath);
        }

        args.push("-");
        return { cliArgs: args, stdinPrompt: promptText };
      },
    });
  }

  public async runReview(options: CodexReviewOptions): Promise<CodexRunSuccess> {
    const validWorkspace = this.validateWorkspaceDirectory(
      options.workspaceDir,
      true
    )!;

    const customInstructions = options.instructions?.trim() ?? "";
    const timeoutMs = this.clampTimeoutMs(options.timeoutSeconds, 300);

    if (customInstructions.length > 0) {
      const targetDescription = this.describeGitReviewTarget(options);
      const composedPrompt = [
        `Thực hiện thẩm định mã nguồn chuyên sâu (Code Review) tại repository '${validWorkspace}'.`,
        `Phạm vi thay đổi cần kiểm tra: ${targetDescription}.`,
        `Yêu cầu trọng tâm từ người dùng:\n${customInstructions}`,
        "Hãy phân tích trực tiếp git diff và các tệp liên quan trong repo, phân loại mức độ nghiêm trọng (P0 / P1 / P2), nêu rõ tệp + dòng bị ảnh hưởng và đề xuất hướng khắc phục chính xác.",
      ].join("\n\n");

      return await this.runAsk(
        {
          prompt: composedPrompt,
          workspaceDir: validWorkspace,
          model: options.model,
          reasoningEffort: options.reasoningEffort,
          account: options.account,
          timeoutSeconds: Math.round(timeoutMs / 1000),
        },
        "review"
      );
    }

    const scopeArgs = this.buildNativeReviewScopeArgs(options);

    return await this.executeWithFailover({
      activityKind: "review",
      requestedAccount: options.account,
      requestedModel: options.model,
      requestedEffort: options.reasoningEffort,
      workingDir: validWorkspace,
      timeoutMs,
      buildArgs: (effectiveModel, effectiveEffort, outputFilePath) => {
        const args: string[] = [
          "exec",
          "-s",
          "read-only",
          "--ephemeral",
          "--ignore-user-config",
          "--color",
          "never",
          "--json",
          "-C",
          validWorkspace,
          "-m",
          effectiveModel,
          "-c",
          `model_reasoning_effort="${effectiveEffort}"`,
          "-o",
          outputFilePath,
          "review",
          ...scopeArgs,
        ];
        return { cliArgs: args, stdinPrompt: null };
      },
    });
  }

  public async probeAccountLive(
    account: AccountRecord,
    defaultModel: string
  ): Promise<{
    status: "OK" | "AUTH_EXPIRED" | "RATE_LIMIT" | "ERROR";
    detail: string;
  }> {
    if (!AccountPoolManager.hasAuthFileOnDisk(account.codexHomePath)) {
      return {
        status: "AUTH_EXPIRED",
        detail: "Chưa có tệp phiên đăng nhập (auth.json).",
      };
    }

    const execSpec = this.getExecutableSpec();
    const rawCandidateModel =
      account.preferredModel ?? (defaultModel || "gpt-6-luna");
    const probeModel = SAFE_MODEL_REGEX.test(rawCandidateModel)
      ? rawCandidateModel
      : "gpt-6-luna";
    const isolatedWorkingDir = getIsolatedFallbackWorkingDir();

    return await this.runWithAccountLock(account.alias, async () => {
      const attemptStartMs = Date.now();
      const outputFilePath = path.join(
        os.tmpdir(),
        `codex-probe-${crypto.randomUUID()}.txt`
      );

      const outcome = await this.executor({
        executablePath: execSpec.executablePath,
        prefixArgs: execSpec.prefixArgs,
        codexHomePath: account.codexHomePath,
        workingDir: isolatedWorkingDir,
        outputFilePath,
        stdinPrompt: "Reply with the exact word OK.",
        timeoutMs: 25000,
        cliArgs: [
          "exec",
          "-s",
          "read-only",
          "--ephemeral",
          "--ignore-user-config",
          "--skip-git-repo-check",
          "--json",
          "-C",
          isolatedWorkingDir,
          "-m",
          probeModel,
          "-c",
          'model_reasoning_effort="low"',
          "-o",
          outputFilePath,
          "-",
        ],
      });

      const durationMs = Date.now() - attemptStartMs;
      const usage = outcome.tokenUsage ?? createZeroTokenUsage();

      if (outcome.exitCode === 0) {
        this.pool.recordSuccess(account.alias, new Date(), {
          model: probeModel,
          reasoningEffort: "low",
          kind: "probe",
          durationMs,
          usage,
          note: "Kiểm tra kết nối sống OK",
        });
        return {
          status: "OK" as const,
          detail: `Kết nối tốt (${probeModel}, ${(durationMs / 1000).toFixed(1)}s)`,
        };
      }

      const combined = `${outcome.stdoutText}\n${outcome.stderrText}`;
      const failure = classifyCodexFailure(
        combined,
        outcome.exitCode,
        outcome.didTimeout
      );
      this.pool.recordFailure(
        account.alias,
        failure.kind,
        failure.summary,
        new Date(),
        attemptStartMs,
        {
          model: probeModel,
          reasoningEffort: "low",
          kind: "probe",
          durationMs,
          usage,
        }
      );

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
    requestedAccount?: string;
    requestedModel?: string;
    requestedEffort?: ReasoningEffort;
    workingDir: string;
    timeoutMs: number;
    buildArgs: (
      effectiveModel: string,
      effectiveEffort: ReasoningEffort,
      outputFilePath: string
    ) => { cliArgs: string[]; stdinPrompt: string | null };
  }): Promise<CodexRunSuccess> {
    const execSpec = this.getExecutableSpec();
    const { state, orderedAccounts } = this.pool.selectExecutionCandidates(
      params.requestedAccount
    );

    const effectiveEffort: ReasoningEffort =
      params.requestedEffort ?? state.defaultReasoningEffort;
    const isExplicitModel = Boolean(
      params.requestedModel && params.requestedModel.trim().length > 0
    );
    const validatedExplicitModel = isExplicitModel
      ? this.assertSafeModelSlug(params.requestedModel!)
      : null;

    const overallDeadlineMs = Date.now() + params.timeoutMs;
    const failoverHops: FailoverHop[] = [];
    const attemptErrors: string[] = [];

    for (const candidate of orderedAccounts) {
      const remainingBeforeAttemptMs = overallDeadlineMs - Date.now();
      if (remainingBeforeAttemptMs < MIN_REMAINING_ATTEMPT_MS) {
        attemptErrors.push(
          "- Đã hết tổng quỹ thời gian chờ (timeout_seconds) khi chuyển đổi dự phòng."
        );
        break;
      }

      const primaryModel = this.assertSafeModelSlug(
        validatedExplicitModel ?? candidate.preferredModel ?? state.defaultModel
      );

      const candidateOutcome = await this.runWithAccountLock(
        candidate.alias,
        async () => {
          const attemptStartMs = Date.now();
          const firstBudgetMs = Math.max(
            overallDeadlineMs - attemptStartMs,
            MIN_REMAINING_ATTEMPT_MS
          );

          const firstTry = await this.invokeSingleAttempt({
            execSpec,
            account: candidate,
            model: primaryModel,
            effort: effectiveEffort,
            workingDir: params.workingDir,
            timeoutMs: firstBudgetMs,
            buildArgs: params.buildArgs,
          });

          if (firstTry.isSuccess) {
            this.pool.recordSuccess(candidate.alias, new Date(), {
              model: primaryModel,
              reasoningEffort: effectiveEffort,
              kind: params.activityKind,
              durationMs: firstTry.durationMs,
              usage: firstTry.tokenUsage,
            });
            return {
              kind: "SUCCESS" as const,
              outputText: firstTry.outputText,
              usedModel: primaryModel,
              durationMs: firstTry.durationMs,
              tokenUsage: firstTry.tokenUsage,
            };
          }

          let finalClassification = firstTry.failure;
          let accumulatedDurationMs = firstTry.durationMs;
          let accumulatedUsage = firstTry.tokenUsage;

          const remainingForDowngradeMs = overallDeadlineMs - Date.now();
          if (
            !isExplicitModel &&
            firstTry.failure.kind === "MODEL_UNSUPPORTED" &&
            primaryModel !== TIER_FALLBACK_MODEL &&
            remainingForDowngradeMs >= MIN_REMAINING_ATTEMPT_MS
          ) {
            const downgradeTry = await this.invokeSingleAttempt({
              execSpec,
              account: candidate,
              model: TIER_FALLBACK_MODEL,
              effort: effectiveEffort,
              workingDir: params.workingDir,
              timeoutMs: remainingForDowngradeMs,
              buildArgs: params.buildArgs,
            });

            accumulatedDurationMs += downgradeTry.durationMs;
            accumulatedUsage = addTokenUsage(
              accumulatedUsage,
              downgradeTry.tokenUsage
            );

            if (downgradeTry.isSuccess) {
              this.pool.recordSuccess(candidate.alias, new Date(), {
                model: TIER_FALLBACK_MODEL,
                reasoningEffort: effectiveEffort,
                kind: params.activityKind,
                durationMs: accumulatedDurationMs,
                usage: accumulatedUsage,
                note: `Tự hạ cấp từ ${primaryModel}`,
              });
              return {
                kind: "SUCCESS" as const,
                outputText: downgradeTry.outputText,
                usedModel: TIER_FALLBACK_MODEL,
                durationMs: accumulatedDurationMs,
                tokenUsage: accumulatedUsage,
              };
            }
            finalClassification = downgradeTry.failure;
          }

          this.pool.recordFailure(
            candidate.alias,
            finalClassification.kind,
            finalClassification.summary,
            new Date(),
            attemptStartMs,
            {
              model: primaryModel,
              reasoningEffort: effectiveEffort,
              kind: params.activityKind,
              durationMs: accumulatedDurationMs,
              usage: accumulatedUsage,
            }
          );

          return {
            kind: "FAILED" as const,
            failure: finalClassification,
          };
        }
      );

      if (candidateOutcome.kind === "SUCCESS") {
        return {
          outputText: candidateOutcome.outputText,
          executedAccount: candidate.alias,
          executedModel: candidateOutcome.usedModel,
          reasoningEffort: effectiveEffort,
          durationMs: candidateOutcome.durationMs,
          tokenUsage: candidateOutcome.tokenUsage,
          failoverHops,
        };
      }

      attemptErrors.push(
        `- [${candidate.alias}]: ${candidateOutcome.failure.summary}`
      );

      if (candidateOutcome.failure.kind === "TIMEOUT") {
        break;
      }

      failoverHops.push({
        fromAlias: candidate.alias,
        reasonKind: candidateOutcome.failure.kind,
        reasonSummary: candidateOutcome.failure.summary,
      });
    }

    const needsLoginHint = failoverHops.some(
      (hop) => hop.reasonKind === "AUTH_EXPIRED"
    );
    const recoveryAdvice = needsLoginHint
      ? '\n\nHướng xử lý ngay: Mở bảng điều khiển `ChatGPT & Codex` hoặc gọi `codex_account_manage` với `action: "login_browser"` để đăng nhập lại.'
      : "";

    throw new Error(
      `Không thể hoàn tất yêu cầu qua dàn tài khoản ChatGPT:\n${attemptErrors.join("\n")}${recoveryAdvice}`
    );
  }

  private async invokeSingleAttempt(params: {
    execSpec: { executablePath: string; prefixArgs: string[] };
    account: AccountRecord;
    model: string;
    effort: ReasoningEffort;
    workingDir: string;
    timeoutMs: number;
    buildArgs: (
      effectiveModel: string,
      effectiveEffort: ReasoningEffort,
      outputFilePath: string
    ) => { cliArgs: string[]; stdinPrompt: string | null };
  }): Promise<
    | {
        isSuccess: true;
        outputText: string;
        durationMs: number;
        tokenUsage: TokenUsageMetrics;
      }
    | {
        isSuccess: false;
        failure: FailureClassification;
        durationMs: number;
        tokenUsage: TokenUsageMetrics;
      }
  > {
    const startMs = Date.now();
    const outputFilePath = path.join(
      os.tmpdir(),
      `codex-msg-${crypto.randomUUID()}.md`
    );
    const { cliArgs, stdinPrompt } = params.buildArgs(
      params.model,
      params.effort,
      outputFilePath
    );

    const outcome = await this.executor({
      executablePath: params.execSpec.executablePath,
      prefixArgs: params.execSpec.prefixArgs,
      cliArgs,
      codexHomePath: params.account.codexHomePath,
      workingDir: params.workingDir,
      stdinPrompt,
      outputFilePath,
      timeoutMs: params.timeoutMs,
    });

    const durationMs = Date.now() - startMs;
    const tokenUsage = outcome.tokenUsage ?? createZeroTokenUsage();
    const cleanStdout = stripAnsiCodes(outcome.stdoutText).trim();
    const finalReply = outcome.lastMessageText ?? cleanStdout;

    if (outcome.exitCode === 0 && finalReply.length > 0) {
      return {
        isSuccess: true,
        outputText: finalReply,
        durationMs,
        tokenUsage,
      };
    }

    const combinedRaw = `${outcome.stdoutText}\n${outcome.stderrText}`;
    const failure = classifyCodexFailure(
      combinedRaw,
      outcome.exitCode === 0 ? 1 : outcome.exitCode,
      outcome.didTimeout
    );

    return {
      isSuccess: false,
      failure,
      durationMs,
      tokenUsage,
    };
  }

  private clampTimeoutMs(
    timeoutSeconds: number | undefined,
    fallbackSec: number
  ): number {
    const sec = timeoutSeconds ?? fallbackSec;
    const clamped = Math.min(Math.max(sec, 15), 600);
    return clamped * 1000;
  }

  private buildNativeReviewScopeArgs(options: CodexReviewOptions): string[] {
    if (options.scope === "base_branch") {
      const branch = options.baseBranch?.trim() || "develop";
      if (!SAFE_BRANCH_REGEX.test(branch)) {
        throw new Error(`Tên nhánh Git '${branch}' không hợp lệ.`);
      }
      return ["--base", branch];
    }
    if (options.scope === "commit") {
      const sha = options.commitSha?.trim();
      if (!sha || !SAFE_COMMIT_SHA_REGEX.test(sha)) {
        throw new Error(
          "Mã commit_sha không hợp lệ (chỉ chấp nhận chuỗi hex 4-64 ký tự)."
        );
      }
      return ["--commit", sha];
    }
    return ["--uncommitted"];
  }

  private describeGitReviewTarget(options: CodexReviewOptions): string {
    if (options.scope === "base_branch") {
      const branch = options.baseBranch?.trim() || "develop";
      if (!SAFE_BRANCH_REGEX.test(branch)) {
        throw new Error(`Tên nhánh Git '${branch}' không hợp lệ.`);
      }
      return `Tất cả thay đổi trên nhánh hiện tại so với nhánh gốc '${branch}' (git diff ${branch}...HEAD)`;
    }
    if (options.scope === "commit") {
      const sha = options.commitSha?.trim();
      if (!sha || !SAFE_COMMIT_SHA_REGEX.test(sha)) {
        throw new Error(
          "Mã commit_sha không hợp lệ (chỉ chấp nhận chuỗi hex 4-64 ký tự)."
        );
      }
      return `Commit cụ thể '${sha}' (git show ${sha})`;
    }
    return "Toàn bộ thay đổi chưa commit trên working tree (staged, unstaged và tệp mới)";
  }
}
