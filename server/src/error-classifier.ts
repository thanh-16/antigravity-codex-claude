import type { DeviceAuthChallenge, FailureClassification } from "./types.js";

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;]*[a-zA-Z]/g;

export function stripAnsiCodes(rawText: string): string {
  return rawText.replace(ANSI_ESCAPE_PATTERN, "");
}

const RATE_LIMIT_PATTERNS: RegExp[] = [
  /\bstatus\s*=\s*429\b/i,
  /\bHTTP\s+429\b/i,
  /\brate[_\s-]limit/i,
  /\busage[_\s-]limit/i,
  /\bquota\s+exceeded\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\bhit\s+your\s+usage\s+limit\b/i,
  /\breached\s+your\s+usage\s+limit\b/i,
  /\bexceeded\s+your\s+current\s+quota\b/i,
  /\boverloaded_error\b/i,
  /\b5-hour\s+limit\b/i,
  /\bcredit\s+balance\s+is\s+too\s+low\b/i,
];

const AUTH_EXPIRED_PATTERNS: RegExp[] = [
  /\bstatus\s*=\s*401\b/i,
  /\bHTTP\s+401\b/i,
  /\b401\s+Unauthorized\b/i,
  /Failed\s+to\s+refresh\s+token/i,
  /Could\s+not\s+parse\s+your\s+authentication\s+token/i,
  /unauthorized_unknown/i,
  /Please\s+log\s+out\s+and\s+sign\s+in\s+again/i,
  /Please\s+try\s+signing\s+in\s+again/i,
  /\bnot\s+logged\s+in\b/i,
  /\btoken\s+has\s+expired\b/i,
  /\bauthentication\s+required\b/i,
  /\bInvalid\s+API\s+key\b/i,
  /\bauthentication_error\b/i,
  /Please\s+run\s+\/login/i,
  /\bsession\s+has\s+expired\b/i,
  /\bOAuth\s+token\b.*\b(?:expired|invalid|revoked)\b/i,
];

const MODEL_UNSUPPORTED_PATTERNS: RegExp[] = [
  /\bmodel_not_found\b/i,
  /does\s+not\s+exist\s+or\s+you\s+do\s+not\s+have\s+access/i,
  /\bunsupported\s+model\b/i,
  /model\s+is\s+not\s+supported/i,
  /not\s+available\s+on\s+your\s+plan/i,
];

function extractConciseErrorLine(
  cleanOutput: string,
  provider: "codex" | "claude"
): string {
  const lines = cleanOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const explicitErrorLine = lines.find((line) => /^ERROR:/i.test(line));
  if (explicitErrorLine) {
    return explicitErrorLine.slice(0, 280);
  }

  const markedErrorLine = lines.find((line) => /\bERROR\b/.test(line));
  if (markedErrorLine) {
    return markedErrorLine.slice(0, 280);
  }

  const tailLines = lines.slice(-3).join(" | ");
  const cliLabel = provider === "claude" ? "Claude Code CLI" : "Codex CLI";
  return tailLines.length > 0
    ? tailLines.slice(0, 280)
    : `Tiến trình ${cliLabel} kết thúc với lỗi không xác định.`;
}

export function classifyCodexFailure(
  rawOutput: string,
  exitCode: number | null,
  didTimeout: boolean,
  provider: "codex" | "claude" = "codex"
): FailureClassification {
  const cliLabel = provider === "claude" ? "Claude Code CLI" : "Codex CLI";
  const accountLabel = provider === "claude" ? "Claude" : "ChatGPT";

  if (didTimeout) {
    return {
      kind: "TIMEOUT",
      summary: `Quá thời gian chờ phản hồi từ ${cliLabel}.`,
    };
  }

  const cleanOutput = stripAnsiCodes(rawOutput);

  if (exitCode === 0) {
    return {
      kind: "NONE",
      summary: "",
    };
  }

  if (AUTH_EXPIRED_PATTERNS.some((pattern) => pattern.test(cleanOutput))) {
    return {
      kind: "AUTH_EXPIRED",
      summary: `Phiên đăng nhập ${accountLabel} đã hết hạn hoặc khóa xác thực không hợp lệ (401 Unauthorized).`,
    };
  }

  if (RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(cleanOutput))) {
    return {
      kind: "RATE_LIMIT",
      summary: `Tài khoản ${accountLabel} chạm giới hạn lượt sử dụng / hạn mức khung giờ (429 Rate Limit).`,
    };
  }

  if (MODEL_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(cleanOutput))) {
    return {
      kind: "MODEL_UNSUPPORTED",
      summary: extractConciseErrorLine(cleanOutput, provider),
    };
  }

  return {
    kind: "PROCESS_ERROR",
    summary: extractConciseErrorLine(cleanOutput, provider),
  };
}

export function extractDeviceAuthChallenge(rawOutput: string): DeviceAuthChallenge | null {
  const cleanOutput = stripAnsiCodes(rawOutput);
  const urlMatch = /(https:\/\/auth\.openai\.com\/[^\s]+)/i.exec(cleanOutput);
  const codeMatch = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/.exec(cleanOutput);

  if (!urlMatch || !codeMatch) {
    return null;
  }

  return {
    verificationUrl: urlMatch[1].trim(),
    userCode: codeMatch[1].trim(),
  };
}

export function extractBrowserOAuthUrl(rawOutput: string): string | null {
  const cleanOutput = stripAnsiCodes(rawOutput);
  const match = /(https:\/\/auth\.openai\.com\/[^\s"'<>]+)/i.exec(cleanOutput);
  return match?.[1]?.trim() ?? null;
}
