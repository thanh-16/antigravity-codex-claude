import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalizePathForComparison, isSameOrInsidePath } from "./path-guard.js";
import type { BinarySource, ResolvedBinary } from "./types.js";

interface ExtensionCandidate {
  executablePath: string;
  source: BinarySource;
  versionNumbers: number[];
}

interface DirectExecutableSpec {
  executablePath: string;
  prefixArgs: string[];
}

let cachedDefaultBinary: ResolvedBinary | null = null;
let cachedEnvOverrideValue: string | undefined;

export function clearBinaryResolverCache(): void {
  cachedDefaultBinary = null;
  cachedEnvOverrideValue = undefined;
}

export function parseVersionTuple(folderName: string): number[] {
  const match = /openai\.chatgpt-([0-9]+(?:\.[0-9]+)*)/i.exec(folderName);
  if (!match) {
    return [0];
  }
  return match[1].split(".").map((segment) => {
    const parsed = Number.parseInt(segment, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });
}

export function compareVersionTuplesDescending(
  leftTuple: number[],
  rightTuple: number[]
): number {
  const maxLength = Math.max(leftTuple.length, rightTuple.length);
  for (let index = 0; index < maxLength; index += 1) {
    const leftVal = leftTuple[index] ?? 0;
    const rightVal = rightTuple[index] ?? 0;
    if (leftVal !== rightVal) {
      return rightVal - leftVal;
    }
  }
  return 0;
}

function getPlatformBinaryRelativePaths(): string[] {
  if (process.platform === "win32") {
    return [
      path.join("bin", "windows-x86_64", "codex.exe"),
      path.join("bin", "windows-aarch64", "codex.exe"),
    ];
  }
  if (process.platform === "darwin") {
    return [
      path.join("bin", "macos-aarch64", "codex"),
      path.join("bin", "macos-x86_64", "codex"),
    ];
  }
  return [
    path.join("bin", "linux-x86_64", "codex"),
    path.join("bin", "linux-aarch64", "codex"),
  ];
}

function scanExtensionRoot(
  extensionsRoot: string,
  source: BinarySource
): ExtensionCandidate[] {
  if (!fs.existsSync(extensionsRoot)) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(extensionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const relativeBinPaths = getPlatformBinaryRelativePaths();
  const candidates: ExtensionCandidate[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.toLowerCase().startsWith("openai.chatgpt-")) {
      continue;
    }
    for (const relBin of relativeBinPaths) {
      const candidatePath = path.join(extensionsRoot, entry.name, relBin);
      if (fs.existsSync(candidatePath)) {
        candidates.push({
          executablePath: candidatePath,
          source,
          versionNumbers: parseVersionTuple(entry.name),
        });
        break;
      }
    }
  }

  return candidates;
}

export type ShimTargetKind = "codex" | "claude";

/**
 * Resolves a Windows npm .cmd shim to a direct shell-free executable spec
 * (either node.exe + entry js or an underlying native .exe) without ever spawning a shell.
 */
export function resolveNpmShimWithoutShell(
  shimPath: string,
  expectedKind?: ShimTargetKind
): DirectExecutableSpec | null {
  const lower = shimPath.toLowerCase();
  if (!lower.endsWith(".cmd") && !lower.endsWith(".bat")) {
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
      return { executablePath: process.execPath, prefixArgs: [shimPath] };
    }
    return { executablePath: shimPath, prefixArgs: [] };
  }

  const baseName = path.basename(lower);
  const inferredKind: ShimTargetKind | null =
    expectedKind ??
    (baseName.startsWith("claude")
      ? "claude"
      : baseName.startsWith("codex")
        ? "codex"
        : null);

  const shimDir = path.dirname(shimPath);
  const standardNpmJsCandidates: string[] = [];

  if (inferredKind === "codex") {
    standardNpmJsCandidates.push(
      path.join(shimDir, "node_modules", "@openai", "codex", "bin", "codex.js"),
      path.join(shimDir, "..", "node_modules", "@openai", "codex", "bin", "codex.js")
    );
  } else if (inferredKind === "claude") {
    standardNpmJsCandidates.push(
      path.join(shimDir, "node_modules", "@anthropic-ai", "claude-code", "cli.js"),
      path.join(shimDir, "..", "node_modules", "@anthropic-ai", "claude-code", "cli.js")
    );
  }

  for (const candidateJs of standardNpmJsCandidates) {
    const resolvedJs = path.resolve(candidateJs);
    if (fs.existsSync(resolvedJs)) {
      return { executablePath: process.execPath, prefixArgs: [resolvedJs] };
    }
  }

  try {
    const shimContent = fs.readFileSync(shimPath, "utf8").slice(0, 4096);
    const relativeScriptMatch =
      /"%(?:~dp0|dp0%)\\([^"\r\n]+\.(?:js|mjs|cjs|exe))"/i.exec(shimContent);
    if (relativeScriptMatch?.[1]) {
      const extractedTarget = path.resolve(shimDir, relativeScriptMatch[1]);
      if (fs.existsSync(extractedTarget)) {
        const canonicalTarget = canonicalizePathForComparison(extractedTarget);
        const canonicalShimDir = canonicalizePathForComparison(shimDir);
        const canonicalParentDir = canonicalizePathForComparison(path.dirname(shimDir));
        if (
          !isSameOrInsidePath(canonicalTarget, canonicalShimDir) &&
          !isSameOrInsidePath(canonicalTarget, canonicalParentDir)
        ) {
          return null;
        }
        if (extractedTarget.toLowerCase().endsWith(".exe")) {
          return { executablePath: extractedTarget, prefixArgs: [] };
        }
        return { executablePath: process.execPath, prefixArgs: [extractedTarget] };
      }
    }
  } catch {
    return null;
  }

  return null;
}

function findOnSystemPath(): DirectExecutableSpec | null {
  const pathEnv = process.env.PATH ?? "";
  const pathDirs = pathEnv.split(path.delimiter).filter((dir) => dir.trim().length > 0);
  const binaryNames =
    process.platform === "win32"
      ? ["codex.exe", "codex.cmd"]
      : ["codex"];

  for (const dir of pathDirs) {
    for (const binName of binaryNames) {
      const fullPath = path.join(dir.trim(), binName);
      if (!fs.existsSync(fullPath)) {
        continue;
      }
      const resolvedSpec = resolveNpmShimWithoutShell(fullPath, "codex");
      if (resolvedSpec) {
        return resolvedSpec;
      }
    }
  }
  return null;
}

export function probeBinaryVersion(
  executablePath: string,
  prefixArgs: string[] = []
): string | null {
  try {
    const probe = spawnSync(executablePath, [...prefixArgs, "--version"], {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
      shell: false,
    });
    const combined = `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`.trim();
    if (probe.status === 0 && combined.length > 0) {
      return combined.split(/\r?\n/)[0]?.trim() ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

function isCachedBinaryStillValid(cached: ResolvedBinary | null): cached is ResolvedBinary {
  if (!cached) {
    return false;
  }
  if (!fs.existsSync(cached.executablePath)) {
    return false;
  }
  return cached.prefixArgs.every((argPath) => fs.existsSync(argPath));
}

export function resolveCodexBinary(customHomeDir?: string): ResolvedBinary {
  const envOverride = process.env.CODEX_BIN_PATH?.trim();

  if (
    !customHomeDir &&
    envOverride === cachedEnvOverrideValue &&
    isCachedBinaryStillValid(cachedDefaultBinary)
  ) {
    return cachedDefaultBinary;
  }

  let resolvedResult: ResolvedBinary | null = null;

  if (envOverride && fs.existsSync(envOverride)) {
    const directSpec = resolveNpmShimWithoutShell(envOverride, "codex");
    if (!directSpec) {
      throw new Error(
        `CODEX_BIN_PATH ('${envOverride}') trỏ tới tệp batch (.cmd/.bat) không an toàn. Hãy trỏ trực tiếp tới codex.exe hoặc codex.js.`
      );
    }
    resolvedResult = {
      executablePath: directSpec.executablePath,
      prefixArgs: directSpec.prefixArgs,
      source: "env_override",
      detectedVersion: probeBinaryVersion(
        directSpec.executablePath,
        directSpec.prefixArgs
      ),
    };
  }

  if (!resolvedResult) {
    const systemSpec = findOnSystemPath();
    if (systemSpec) {
      resolvedResult = {
        executablePath: systemSpec.executablePath,
        prefixArgs: systemSpec.prefixArgs,
        source: "system_path",
        detectedVersion: probeBinaryVersion(
          systemSpec.executablePath,
          systemSpec.prefixArgs
        ),
      };
    }
  }

  if (!resolvedResult) {
    const userHome = customHomeDir ?? os.homedir();
    const extensionCandidates: ExtensionCandidate[] = [
      ...scanExtensionRoot(
        path.join(userHome, ".vscode", "extensions"),
        "vscode_extension"
      ),
      ...scanExtensionRoot(
        path.join(userHome, ".antigravity", "extensions"),
        "antigravity_extension"
      ),
    ];

    extensionCandidates.sort((leftItem, rightItem) =>
      compareVersionTuplesDescending(leftItem.versionNumbers, rightItem.versionNumbers)
    );

    const bestCandidate = extensionCandidates[0];
    if (bestCandidate) {
      resolvedResult = {
        executablePath: bestCandidate.executablePath,
        prefixArgs: [],
        source: bestCandidate.source,
        detectedVersion: probeBinaryVersion(bestCandidate.executablePath, []),
      };
    }
  }

  if (!resolvedResult) {
    throw new Error(
      "Không tìm thấy tệp thực thi OpenAI Codex CLI (codex / codex.exe) trên máy. Hãy cài đặt qua 'npm install -g @openai/codex' hoặc cài extension chính thức OpenAI Codex trên VS Code / Antigravity."
    );
  }

  if (!customHomeDir) {
    cachedDefaultBinary = resolvedResult;
    cachedEnvOverrideValue = envOverride;
  }

  return resolvedResult;
}

export function resolveCodexBinarySafe(): {
  binary: ResolvedBinary | null;
  error: string | null;
} {
  try {
    return { binary: resolveCodexBinary(), error: null };
  } catch (err: unknown) {
    return {
      binary: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
