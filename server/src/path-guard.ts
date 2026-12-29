import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_CONTEXT_FILES = 10;
export const MAX_SINGLE_CONTEXT_FILE_BYTES = 64 * 1024;
export const MAX_TOTAL_CONTEXT_BYTES = 200 * 1024;

const SENSITIVE_BASENAME_PATTERNS: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^auth\.json$/i,
  /^pool\.json$/i,
  /^providers\.json$/i,
  /^\.?credentials(?:\..+)?\.json$/i,
  /^\.claude(?:\..+)?\.json$/i,
  /^secrets?(?:\..+)?$/i,
  /^id_rsa(?:\..+)?$/i,
  /^id_ed25519(?:\..+)?$/i,
  /^id_ecdsa(?:\..+)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^\.git-credentials$/i,
  /^appsettings(?:\..+)?\.json$/i,
  /^service[-_]?account.*\.json$/i,
];

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
  ".ppk",
]);

const SENSITIVE_PATH_SEGMENTS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube"]);

const CROSS_PROVIDER_SECRET_ENV_REGEX =
  /^(?:DEEPSEEK|OPENROUTER|GROQ|XAI|TOGETHER|MISTRAL|FIREWORKS|CEREBRAS|PERPLEXITY|STRIPE|AWS|CLOUDFLARE|GITHUB|GH|NPM|PYPI|DATABASE|POSTGRES|REDIS|AZURE|GOOGLE|GEMINI)_(?:API_KEY|SECRET|TOKEN|PASSWORD|ACCESS_KEY|SECRET_ACCESS_KEY)$/i;

export function buildFilteredChildEnv(
  target: "codex" | "claude",
  extraOverrides: Record<string, string>
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    // Prevent nested Claude Code session conflicts
    if (upper === "CLAUDECODE" || upper.startsWith("CLAUDE_CODE_")) {
      continue;
    }
    // Strip unrelated provider credentials from child CLI environments
    if (target === "codex" && upper === "ANTHROPIC_API_KEY") {
      continue;
    }
    if (target === "claude" && upper === "OPENAI_API_KEY") {
      continue;
    }
    if (CROSS_PROVIDER_SECRET_ENV_REGEX.test(upper)) {
      continue;
    }
    filtered[key] = value;
  }

  for (const [key, value] of Object.entries(extraOverrides)) {
    filtered[key] = value;
  }
  return filtered;
}

export function canonicalizePathForComparison(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let canonical: string;

  if (fs.existsSync(resolved)) {
    // Fail-closed: if realpathSync throws on an existing path, propagate error instead of bypassing check
    canonical = fs.realpathSync(resolved);
  } else {
    const parentDir = path.dirname(resolved);
    if (fs.existsSync(parentDir)) {
      canonical = path.join(fs.realpathSync(parentDir), path.basename(resolved));
    } else {
      canonical = resolved;
    }
  }

  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function isSameOrInsidePath(childCandidate: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, childCandidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

let cachedIsolatedWorkingDir: string | null = null;

export function getIsolatedFallbackWorkingDir(): string {
  if (cachedIsolatedWorkingDir && fs.existsSync(cachedIsolatedWorkingDir)) {
    const stat = fs.lstatSync(cachedIsolatedWorkingDir);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      return cachedIsolatedWorkingDir;
    }
  }
  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-mcp-cwd-"));
  try {
    fs.chmodSync(freshDir, 0o700);
  } catch {
    // chmod is best-effort on Windows
  }
  cachedIsolatedWorkingDir = freshDir;
  return freshDir;
}

export function cleanupIsolatedFallbackWorkingDir(): void {
  if (!cachedIsolatedWorkingDir) {
    return;
  }
  const dirToClean = cachedIsolatedWorkingDir;
  cachedIsolatedWorkingDir = null;
  try {
    fs.rmSync(dirToClean, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on exit
  }
}

export function assertWorkspaceDirectorySafe(
  dirPath: string | undefined,
  protectedDirs: string[],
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
  for (const rawSecretDir of protectedDirs) {
    const secretDir = canonicalizePathForComparison(rawSecretDir);
    if (
      isSameOrInsidePath(canonicalWorkspace, secretDir) ||
      isSameOrInsidePath(secretDir, canonicalWorkspace)
    ) {
      throw new Error(
        "Từ chối truy cập: workspace_dir không được trỏ vào hoặc bao trùm thư mục lưu trữ phiên xác thực (.codex / .claude / .codex-accounts)."
      );
    }
  }

  return resolved;
}

export function isSensitiveFilename(filePath: string): boolean {
  const normalizedSegments = filePath
    .replace(/\\/g, "/")
    .split("/")
    .map((seg) => seg.trim().toLowerCase());

  for (const segment of normalizedSegments) {
    if (SENSITIVE_PATH_SEGMENTS.has(segment)) {
      return true;
    }
  }

  const base = path.basename(filePath);
  const ext = path.extname(base).toLowerCase();
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
}

export function assertValidImageMagicBytes(filePath: string): void {
  const fd = fs.openSync(filePath, "r");
  const header = Buffer.alloc(12);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, header, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }

  if (bytesRead < 4) {
    throw new Error(`Tệp hình ảnh '${path.basename(filePath)}' không hợp lệ hoặc quá nhỏ.`);
  }

  const isPng =
    bytesRead >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47;
  const isJpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  const isGif =
    bytesRead >= 6 &&
    header.subarray(0, 6).toString("ascii").startsWith("GIF8");
  const isWebp =
    bytesRead >= 12 &&
    header.subarray(0, 4).toString("ascii") === "RIFF" &&
    header.subarray(8, 12).toString("ascii") === "WEBP";

  if (!isPng && !isJpeg && !isGif && !isWebp) {
    throw new Error(
      `Tệp '${path.basename(filePath)}' không có chữ ký định dạng ảnh hợp lệ (PNG/JPEG/WEBP/GIF).`
    );
  }
}

export interface LoadedContextFile {
  displayPath: string;
  content: string;
}

export function loadSafeContextFiles(
  contextFiles: string[] | undefined,
  workspaceDir: string | undefined,
  protectedDirs: string[]
): LoadedContextFile[] {
  if (!contextFiles || contextFiles.length === 0) {
    return [];
  }

  if (contextFiles.length > MAX_CONTEXT_FILES) {
    throw new Error(`Tối đa chỉ được đính kèm ${MAX_CONTEXT_FILES} tệp ngữ cảnh mỗi lần gọi.`);
  }

  const validWorkspace = assertWorkspaceDirectorySafe(workspaceDir, protectedDirs, true)!;
  const canonicalWorkspace = canonicalizePathForComparison(validWorkspace);
  const canonicalProtected = protectedDirs.map(canonicalizePathForComparison);

  const loaded: LoadedContextFile[] = [];
  let totalBytes = 0;

  for (const rawEntry of contextFiles) {
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0) {
      throw new Error("Đường dẫn tệp trong context_files không được để rỗng.");
    }

    const candidate = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(validWorkspace, trimmed);

    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      throw new Error(`Tệp ngữ cảnh không tồn tại hoặc không phải tệp thường: '${rawEntry}'.`);
    }

    const canonicalFile = canonicalizePathForComparison(candidate);

    if (!isSameOrInsidePath(canonicalFile, canonicalWorkspace)) {
      throw new Error(
        `Từ chối truy cập: tệp '${rawEntry}' nằm ngoài thư mục workspace_dir đã chỉ định.`
      );
    }

    for (const secretDir of canonicalProtected) {
      if (isSameOrInsidePath(canonicalFile, secretDir)) {
        throw new Error(
          `Từ chối truy cập: tệp '${rawEntry}' nằm trong thư mục lưu trữ xác thực được bảo vệ.`
        );
      }
    }

    if (isSensitiveFilename(canonicalFile) || isSensitiveFilename(candidate)) {
      throw new Error(
        `Từ chối gửi tệp nhạy cảm '${path.basename(canonicalFile)}' (.env, khóa bí mật, .git, auth.json...) ra API ngoài.`
      );
    }

    const stat = fs.statSync(candidate);
    if (stat.size > MAX_SINGLE_CONTEXT_FILE_BYTES) {
      throw new Error(
        `Tệp '${rawEntry}' vượt giới hạn ${Math.round(MAX_SINGLE_CONTEXT_FILE_BYTES / 1024)} KB mỗi tệp.`
      );
    }

    // Bounded read (guard against concurrent file growth / virtual files)
    const fd = fs.openSync(candidate, "r");
    let buffer: Buffer;
    try {
      const capBuf = Buffer.alloc(MAX_SINGLE_CONTEXT_FILE_BYTES + 1);
      const readLen = fs.readSync(fd, capBuf, 0, capBuf.length, 0);
      if (readLen > MAX_SINGLE_CONTEXT_FILE_BYTES) {
        throw new Error(
          `Tệp '${rawEntry}' vượt giới hạn ${Math.round(MAX_SINGLE_CONTEXT_FILE_BYTES / 1024)} KB khi đọc thực tế.`
        );
      }
      buffer = capBuf.subarray(0, readLen);
    } finally {
      fs.closeSync(fd);
    }

    totalBytes += buffer.byteLength;
    if (totalBytes > MAX_TOTAL_CONTEXT_BYTES) {
      throw new Error(
        `Tổng dung lượng context_files vượt giới hạn ${Math.round(MAX_TOTAL_CONTEXT_BYTES / 1024)} KB.`
      );
    }

    if (buffer.includes(0)) {
      throw new Error(`Tệp '${rawEntry}' là tệp nhị phân, không thể đính kèm làm ngữ cảnh văn bản.`);
    }

    const relativeLabel = path.relative(validWorkspace, candidate).replace(/\\/g, "/");
    loaded.push({
      displayPath: relativeLabel,
      content: buffer.toString("utf8"),
    });
  }

  return loaded;
}
