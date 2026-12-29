import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  AccountHealthEntry,
  AccountQuotaSnapshot,
  ClaudeAccountHealthEntry,
  LoginLaunchResult,
  OpenAiCompatPreset,
  OpenAiCompatPresetId,
  OpenAiCompatPublicProfile,
  PanelSnapshotPayload,
  ProviderKind,
  RateLimitWindowSnapshot,
  ReasoningEffort,
  RoutingStrategy,
  TokenUsageMetrics,
} from "../src/types.js";

type ActiveTab = "controls" | "accounts" | "activity";
type HistoryFilter = "all" | ProviderKind;

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "Extra",
  max: "Max",
  ultra: "Ultra",
};

const STRATEGY_ITEMS: Array<{ key: RoutingStrategy; label: string; tip: string }> = [
  {
    key: "auto-failover",
    label: "Dự phòng",
    tip: "Khuyên dùng như Codex gốc: giữ cố định 1 tài khoản để ăn 95% cache, hết hạn mức mới tự nhảy tài khoản kế tiếp.",
  },
  {
    key: "round-robin",
    label: "Xoay vòng",
    tip: "Chia đều lần lượt các câu hỏi độc lập qua các tài khoản sẵn sàng (lưu ý nhảy acc sẽ tách cache phiên).",
  },
  {
    key: "pinned",
    label: "Cố định",
    tip: "Chỉ dùng đúng tài khoản đang chọn.",
  },
];

const CODEX_FAVORITES = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"];
const CLAUDE_FAVORITES = ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"];

interface CompatFormDraft {
  id: string;
  name: string;
  preset: OpenAiCompatPresetId;
  baseUrl: string;
  defaultModel: string;
  apiKey: string;
  apiKeyEnvVar: string;
}

interface UiState {
  snapshot: PanelSnapshotPayload | null;
  viewProvider: ProviderKind;
  activeTab: ActiveTab;
  historyFilter: HistoryFilter;
  isBusy: boolean;
  banner: { text: string; isError: boolean } | null;
  pendingLogin: LoginLaunchResult | null;
  isAddOpen: boolean;
  editingProfileId: string | null;
  renamingKey: string | null; // e.g. "codex:default" or "claude:acc-2"
  renameDraft: string;
  confirmKey: string | null; // 2-step inline delete confirmation
  openDropdownId: string | null;
  openDropdownHighlight: number;
  compatDraft: CompatFormDraft;
  canSendMessage: boolean;
  canOpenLinks: boolean;
}

const uiState: UiState = {
  snapshot: null,
  viewProvider: "codex",
  activeTab: "controls",
  historyFilter: "all",
  isBusy: false,
  banner: null,
  pendingLogin: null,
  isAddOpen: false,
  editingProfileId: null,
  renamingKey: null,
  renameDraft: "",
  confirmKey: null,
  openDropdownId: null,
  openDropdownHighlight: 0,
  compatDraft: {
    id: "deepseek",
    name: "DeepSeek",
    preset: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-reasoner",
    apiKey: "",
    apiKeyEnvVar: "DEEPSEEK_API_KEY",
  },
  canSendMessage: false,
  canOpenLinks: false,
};

let confirmTimer: number | undefined;

function armConfirm(key: string): void {
  if (confirmTimer !== undefined) {
    window.clearTimeout(confirmTimer);
  }
  uiState.confirmKey = key;
  renderApp();
  confirmTimer = window.setTimeout(() => {
    if (uiState.confirmKey === key) {
      uiState.confirmKey = null;
      renderApp();
    }
  }, 3500);
}

function clearConfirm(): void {
  if (confirmTimer !== undefined) {
    window.clearTimeout(confirmTimer);
    confirmTimer = undefined;
  }
  uiState.confirmKey = null;
}

const app = new App({ name: "codex-claude-ai-studio", version: "2.4.0" }, {});

function createIcon(paths: string[], size = 14): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

const ICONS = {
  refresh: ["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"],
  pulse: ["M3 12h4l3-7 4 14 3-7h4"],
  plus: ["M12 5v14", "M5 12h14"],
  send: ["M22 2L11 13", "M22 2l-7 20-4-9-9-4 20-7z"],
  copy: ["M8 8h12v12H8z", "M4 16V4h12"],
  chevronDown: ["M6 9l6 6 6-6"],
  check: ["M20 6L9 17l-5-5"],
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fmtNum(v: number): string {
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

function quotaToneClass(remainingPercent: number): "ok" | "warn" | "err" {
  if (remainingPercent <= 10) return "err";
  if (remainingPercent <= 30) return "warn";
  return "ok";
}

function formatPlanLabel(planType: string | null | undefined): string | null {
  if (!planType) return null;
  const lower = planType.trim().toLowerCase();
  if (lower === "team") return "Team";
  if (lower === "business") return "Business";
  if (lower === "plus") return "Plus";
  if (lower === "pro") return "Pro";
  if (lower === "enterprise") return "Enterprise";
  if (lower === "free") return "Free";
  return planType.trim();
}

function formatWindowLabel(mins: number | null, fallback: string): string {
  if (!mins || mins <= 0) return fallback;
  if (mins >= 1440) {
    const days = Math.round(mins / 1440);
    return `${days} ngày`;
  }
  if (mins >= 60) {
    const hours = Math.round(mins / 60);
    return `${hours} giờ`;
  }
  return `${mins}p`;
}

function formatResetHint(resetsAtUtc: string | null): string | null {
  if (!resetsAtUtc) return null;
  const dt = new Date(resetsAtUtc);
  if (Number.isNaN(dt.getTime())) return null;
  const diffMs = dt.getTime() - Date.now();
  if (diffMs <= 0) return "sắp làm mới";
  if (diffMs < 24 * 3600 * 1000) {
    return dt.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
  }
  return dt.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" });
}

interface DropdownOption {
  value: string;
  label: string;
  subLabel?: string;
}

function focusElementById(id: string): void {
  window.setTimeout(() => {
    const target = document.getElementById(id);
    if (target instanceof HTMLElement) {
      target.focus();
    }
  }, 0);
}

function renderCustomDropdown(params: {
  id: string;
  labelId?: string;
  options: DropdownOption[];
  selectedValue: string;
  disabled: boolean;
  onSelect: (value: string) => void;
}): HTMLElement {
  const wrap = el("div", "dropdown");
  const isOpen = uiState.openDropdownId === params.id && !params.disabled;
  const selectedIndex = Math.max(
    0,
    params.options.findIndex((opt) => opt.value === params.selectedValue)
  );
  const current = params.options[selectedIndex] ?? {
    value: params.selectedValue,
    label: params.selectedValue,
  };

  const triggerId = `dd-trigger-${params.id}`;
  const listboxId = `dd-list-${params.id}`;
  const optionDomId = (idx: number): string => `dd-opt-${params.id}-${idx}`;

  const clampIndex = (idx: number): number =>
    Math.max(0, Math.min(Math.max(0, params.options.length - 1), idx));

  const highlightedIndex = isOpen ? clampIndex(uiState.openDropdownHighlight) : selectedIndex;

  const trigger = el("button", "dropdown-trigger");
  trigger.id = triggerId;
  trigger.type = "button";
  trigger.disabled = params.disabled;
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", String(isOpen));
  trigger.setAttribute("aria-controls", listboxId);
  if (params.labelId) {
    trigger.setAttribute("aria-labelledby", params.labelId);
  }
  if (isOpen && params.options.length > 0) {
    trigger.setAttribute("aria-activedescendant", optionDomId(highlightedIndex));
  }

  const labelWrap = el("span", "dropdown-label");
  labelWrap.appendChild(el("span", "dropdown-main", current.label));
  if (current.subLabel && current.subLabel !== current.label) {
    labelWrap.appendChild(el("span", "dropdown-sub mono", current.subLabel));
  }
  const chev = createIcon(ICONS.chevronDown, 13);
  chev.classList.add("dropdown-chevron");
  trigger.append(labelWrap, chev);

  const optionButtons: HTMLButtonElement[] = [];

  const setHighlightedInDom = (nextIdx: number): void => {
    const clamped = clampIndex(nextIdx);
    uiState.openDropdownHighlight = clamped;
    for (let i = 0; i < optionButtons.length; i += 1) {
      optionButtons[i]!.classList.toggle("highlighted", i === clamped);
    }
    const activeBtn = optionButtons[clamped];
    if (activeBtn) {
      trigger.setAttribute("aria-activedescendant", activeBtn.id);
      activeBtn.scrollIntoView({ block: "nearest" });
    }
  };

  const commitOption = (idx: number): void => {
    const chosen = params.options[clampIndex(idx)];
    uiState.openDropdownId = null;
    if (chosen && chosen.value !== params.selectedValue) {
      params.onSelect(chosen.value);
    } else {
      renderApp();
    }
    focusElementById(triggerId);
  };

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (isOpen) {
      uiState.openDropdownId = null;
    } else {
      uiState.openDropdownId = params.id;
      uiState.openDropdownHighlight = selectedIndex;
    }
    renderApp();
    focusElementById(triggerId);
  });

  trigger.addEventListener("keydown", (e) => {
    if (params.options.length === 0) return;

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen) {
        uiState.openDropdownId = params.id;
        uiState.openDropdownHighlight = selectedIndex;
        renderApp();
        focusElementById(triggerId);
        return;
      }
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setHighlightedInDom(uiState.openDropdownHighlight + delta);
    } else if (e.key === "Home" && isOpen) {
      e.preventDefault();
      setHighlightedInDom(0);
    } else if (e.key === "End" && isOpen) {
      e.preventDefault();
      setHighlightedInDom(params.options.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!isOpen) {
        uiState.openDropdownId = params.id;
        uiState.openDropdownHighlight = selectedIndex;
        renderApp();
        focusElementById(triggerId);
      } else {
        commitOption(uiState.openDropdownHighlight);
      }
    } else if (e.key === "Escape" && isOpen) {
      e.preventDefault();
      uiState.openDropdownId = null;
      renderApp();
      focusElementById(triggerId);
    }
  });

  wrap.appendChild(trigger);

  if (isOpen) {
    const menu = el("div", "dropdown-menu");
    menu.id = listboxId;
    menu.setAttribute("role", "listbox");
    if (params.labelId) {
      menu.setAttribute("aria-labelledby", params.labelId);
    }
    // Keep scrollbar dragging and padding clicks inside the menu from closing it
    menu.addEventListener("click", (e) => {
      e.stopPropagation();
    });

    for (let i = 0; i < params.options.length; i += 1) {
      const opt = params.options[i]!;
      const selected = opt.value === params.selectedValue;
      const isHighlighted = i === highlightedIndex;
      const classes = ["dropdown-item"];
      if (selected) classes.push("selected");
      if (isHighlighted) classes.push("highlighted");

      const item = el("button", classes.join(" "));
      item.id = optionDomId(i);
      item.type = "button";
      item.tabIndex = -1;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(selected));

      const txt = el("span", "dropdown-item-text");
      txt.appendChild(el("span", "dropdown-main", opt.label));
      if (opt.subLabel && opt.subLabel !== opt.label) {
        txt.appendChild(el("span", "dropdown-sub mono", opt.subLabel));
      }
      item.appendChild(txt);

      if (selected) {
        const chk = createIcon(ICONS.check, 13);
        chk.classList.add("dropdown-check");
        item.appendChild(chk);
      }

      item.addEventListener("mouseenter", () => {
        setHighlightedInDom(i);
      });
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        commitOption(i);
      });
      optionButtons.push(item);
      menu.appendChild(item);
    }
    wrap.appendChild(menu);
  }

  return wrap;
}

function renderQuotaWindowBlock(
  win: RateLimitWindowSnapshot,
  fallbackLabel: string
): HTMLElement {
  const tone = quotaToneClass(win.remainingPercent);
  const block = el("div", "quota-win num");

  const top = el("div", "quota-win-top");
  const title = formatWindowLabel(win.windowDurationMins, fallbackLabel);
  const reset = formatResetHint(win.resetsAtUtc);
  top.append(
    el("span", "muted", reset ? `${title} · ${reset}` : title),
    el("span", `quota-pct ${tone}`, `còn ${win.remainingPercent}%`)
  );

  const track = el("div", "quota-track");
  const fill = el("div", `quota-fill ${tone}`);
  fill.style.width = `${win.remainingPercent}%`;
  track.appendChild(fill);

  block.append(top, track);
  return block;
}

function renderOverviewQuotaStrip(
  displayName: string,
  quota: AccountQuotaSnapshot
): HTMLElement | null {
  const hasToday = typeof quota.todayTokens === "number" && quota.todayTokens > 0;
  const hasCredits = quota.hasCredits && Boolean(quota.creditBalance);
  if (!quota.primary && !quota.secondary && !hasToday && !hasCredits) {
    return null;
  }

  const strip = el("div", "quota-strip");
  const head = el("div", "quota-head");
  const left = el("div", "quota-head-left");
  left.appendChild(el("span", "label", `Hạn mức · ${displayName}`));

  const plan = formatPlanLabel(quota.planType);
  if (plan) {
    left.appendChild(el("span", "badge", plan));
  }
  if (!quota.ordinaryUsageAllowed) {
    left.appendChild(el("span", "badge err", "Chạm trần"));
  }
  head.appendChild(left);

  const rightParts: string[] = [];
  if (hasToday && quota.todayTokens !== null) {
    rightParts.push(`Hôm nay ${fmtNum(quota.todayTokens)}`);
  }
  if (hasCredits && quota.creditBalance) {
    rightParts.push(`Credit ${quota.creditBalance}`);
  }
  if (rightParts.length > 0) {
    head.appendChild(el("span", "muted num", rightParts.join(" · ")));
  }
  strip.appendChild(head);

  if (quota.primary || quota.secondary) {
    const grid = el("div", "quota-grid");
    if (quota.primary) {
      grid.appendChild(renderQuotaWindowBlock(quota.primary, "5 giờ"));
    }
    if (quota.secondary) {
      grid.appendChild(renderQuotaWindowBlock(quota.secondary, "7 ngày"));
    }
    strip.appendChild(grid);
  }

  return strip;
}

function renderAccountQuotaLine(quota: AccountQuotaSnapshot): HTMLElement | null {
  const wrap = el("div", "acc-quota num");

  const addMini = (win: RateLimitWindowSnapshot, fallback: string): void => {
    const tone = quotaToneClass(win.remainingPercent);
    const item = el("span", "acc-quota-item");
    const mini = el("span", "acc-quota-mini");
    const fill = el("div", `quota-fill ${tone}`);
    fill.style.width = `${win.remainingPercent}%`;
    mini.appendChild(fill);

    const lbl = formatWindowLabel(win.windowDurationMins, fallback);
    const reset = formatResetHint(win.resetsAtUtc);
    const txt = el(
      "span",
      undefined,
      `${lbl}: còn ${win.remainingPercent}%${reset ? ` (${reset})` : ""}`
    );
    item.append(mini, txt);
    wrap.appendChild(item);
  };

  if (quota.primary) addMini(quota.primary, "5 giờ");
  if (quota.secondary) addMini(quota.secondary, "7 ngày");
  if (typeof quota.todayTokens === "number" && quota.todayTokens > 0) {
    wrap.appendChild(el("span", "muted", `Hôm nay ${fmtNum(quota.todayTokens)} tok`));
  }
  if (quota.hasCredits && quota.creditBalance) {
    wrap.appendChild(el("span", "muted", `Credit ${quota.creditBalance}`));
  }
  return wrap.childElementCount > 0 ? wrap : null;
}

function cachePct(u: TokenUsageMetrics): number {
  if (u.inputTokens <= 0) return 0;
  return Math.min(100, Math.round((u.cachedInputTokens / u.inputTokens) * 100));
}

function fmtClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--";
  return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
}

function formatCooldownLabel(cooldownUntilUtc: string | null): string {
  if (!cooldownUntilUtc) return "Hết lượt";
  const remainingMs = Date.parse(cooldownUntilUtc) - Date.now();
  if (Number.isNaN(remainingMs) || remainingMs <= 0) return "Hết lượt";
  const mins = Math.max(1, Math.ceil(remainingMs / 60_000));
  return `Nghỉ ${mins}p`;
}

function getAccountDisplayName(alias: string, rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (
    trimmed.length === 0 ||
    /^Tài khoản ChatGPT/i.test(trimmed) ||
    /^Claude \((?:Mặc định|[^)]+)\)$/i.test(trimmed)
  ) {
    return alias;
  }
  return trimmed;
}

function resolveDisplayByAlias(
  accounts: Array<{ alias: string; label: string }>,
  targetAlias: string | null | undefined
): string | null {
  if (!targetAlias) return null;
  const found = accounts.find((a) => a.alias === targetAlias);
  return found ? getAccountDisplayName(found.alias, found.label) : targetAlias;
}

function codexTone(acc: AccountHealthEntry): { dot: string; badge: string; label: string } {
  if (!acc.isEnabled) return { dot: "dot", badge: "badge", label: "Đã tắt" };
  if (!acc.hasAuthFile) return { dot: "dot warn", badge: "badge warn", label: "Chưa đăng nhập" };
  if (acc.isAuthExpired || acc.liveProbeStatus === "AUTH_EXPIRED") {
    return { dot: "dot err", badge: "badge err", label: "Hết hạn" };
  }
  if (acc.isInCooldown || acc.liveProbeStatus === "RATE_LIMIT") {
    return { dot: "dot warn", badge: "badge warn", label: formatCooldownLabel(acc.cooldownUntilUtc) };
  }
  return { dot: "dot ok", badge: "badge ok", label: "Sẵn sàng" };
}

function claudeTone(acc: ClaudeAccountHealthEntry): { dot: string; badge: string; label: string } {
  if (!acc.isEnabled) return { dot: "dot", badge: "badge", label: "Đã tắt" };
  if (!acc.hasAuthState) return { dot: "dot warn", badge: "badge warn", label: "Chưa đăng nhập" };
  if (acc.isAuthExpired || acc.liveProbeStatus === "AUTH_EXPIRED") {
    return { dot: "dot err", badge: "badge err", label: "Hết hạn" };
  }
  if (acc.isInCooldown || acc.liveProbeStatus === "RATE_LIMIT") {
    return { dot: "dot warn", badge: "badge warn", label: formatCooldownLabel(acc.cooldownUntilUtc) };
  }
  return { dot: "dot ok", badge: "badge ok", label: acc.usesEnvApiKey ? "API Key" : "Sẵn sàng" };
}

function compatTone(p: OpenAiCompatPublicProfile): { dot: string; badge: string; label: string } {
  if (!p.isEnabled) return { dot: "dot", badge: "badge", label: "Đã tắt" };
  if (p.liveProbeStatus === "AUTH_EXPIRED") return { dot: "dot err", badge: "badge err", label: "Sai key" };
  if (p.liveProbeStatus === "RATE_LIMIT") return { dot: "dot warn", badge: "badge warn", label: "429" };
  if (p.liveProbeStatus === "ERROR") return { dot: "dot err", badge: "badge err", label: "Lỗi kết nối" };
  const isLocal = p.preset === "ollama" || p.preset === "lmstudio";
  if (!isLocal && !p.hasApiKey) return { dot: "dot warn", badge: "badge warn", label: "Thiếu key" };
  return { dot: "dot ok", badge: "badge ok", label: isLocal ? "Local" : "Sẵn sàng" };
}

function nextAlias(existing: string[], prefix: string): string {
  const set = new Set(existing);
  for (let i = 2; i <= 20; i += 1) {
    const cand = `${prefix}-${i}`;
    if (!set.has(cand)) return cand;
  }
  return `${prefix}-${existing.length + 1}`;
}

function extractSnapshot(result: unknown): PanelSnapshotPayload | null {
  if (!result || typeof result !== "object") return null;
  const obj = result as {
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  const direct = obj.structuredContent as
    | (PanelSnapshotPayload & { snapshot?: PanelSnapshotPayload })
    | undefined;
  if (direct && Array.isArray(direct.accounts)) return direct;
  if (direct?.snapshot && Array.isArray(direct.snapshot.accounts)) return direct.snapshot;

  const firstText = obj.content?.find((item) => item.type === "text")?.text;
  if (firstText) {
    try {
      const parsed = JSON.parse(firstText) as PanelSnapshotPayload & {
        snapshot?: PanelSnapshotPayload;
      };
      if (Array.isArray(parsed.accounts)) return parsed;
      if (parsed.snapshot && Array.isArray(parsed.snapshot.accounts)) return parsed.snapshot;
    } catch {
      return null;
    }
  }
  return null;
}

async function runAction(
  toolName: string,
  args: Record<string, unknown>,
  successText?: string
): Promise<boolean> {
  clearConfirm();
  uiState.openDropdownId = null;
  uiState.isBusy = true;
  renderApp();
  try {
    const response = await app.callServerTool({ name: toolName, arguments: args });
    if (response.isError) {
      const errText =
        (response.content as Array<{ type?: string; text?: string }>)?.[0]?.text ??
        "Thao tác thất bại.";
      uiState.banner = { text: errText, isError: true };
      return false;
    }

    const fresh = extractSnapshot(response);
    if (fresh) {
      uiState.snapshot = fresh;
      if (fresh.activeProvider) uiState.viewProvider = fresh.activeProvider;
    }

    const loginStructured = response.structuredContent as
      | (LoginLaunchResult & { snapshot?: PanelSnapshotPayload })
      | undefined;
    if (
      loginStructured &&
      (loginStructured.mode === "browser" || loginStructured.mode === "device")
    ) {
      uiState.pendingLogin = loginStructured;
      uiState.activeTab = "accounts";
      uiState.banner = null;
    } else if (successText) {
      uiState.banner = { text: successText, isError: false };
    } else {
      uiState.banner = null;
    }
    return true;
  } catch (err: unknown) {
    uiState.banner = {
      text: err instanceof Error ? err.message : String(err),
      isError: true,
    };
    return false;
  } finally {
    uiState.isBusy = false;
    renderApp();
  }
}

function renderTopBar(snapshot: PanelSnapshotPayload): HTMLElement {
  const bar = el("header", "topbar");
  const pills = el("div", "provider-pills");
  pills.setAttribute("role", "tablist");

  const codexOk =
    Boolean(snapshot.binary) &&
    snapshot.accounts.some((a) => a.isEnabled && a.hasAuthFile && !a.isAuthExpired);
  const claudeOk =
    Boolean(snapshot.claude?.binary) &&
    Boolean(
      snapshot.claude?.accounts.some((a) => a.isEnabled && a.hasAuthState && !a.isAuthExpired)
    );
  const apiOk = Boolean(
    snapshot.openaiCompat?.profiles.some(
      (p) => p.isEnabled && (p.hasApiKey || p.preset === "ollama" || p.preset === "lmstudio")
    )
  );

  const items: Array<{ id: ProviderKind; label: string; dot: string }> = [
    { id: "codex", label: "Codex", dot: codexOk ? "dot ok" : "dot warn" },
    { id: "claude", label: "Claude", dot: claudeOk ? "dot ok" : "dot" },
    { id: "openai-compat", label: "API", dot: apiOk ? "dot ok" : "dot" },
  ];

  for (const item of items) {
    const btn = el(
      "button",
      uiState.viewProvider === item.id ? "provider-pill active" : "provider-pill"
    );
    btn.disabled = uiState.isBusy;
    btn.append(el("span", item.dot), document.createTextNode(item.label));
    btn.addEventListener("click", () => {
      uiState.viewProvider = item.id;
      uiState.isAddOpen = false;
      uiState.editingProfileId = null;
      uiState.renamingKey = null;
      uiState.pendingLogin = null;
      uiState.openDropdownId = null;
      clearConfirm();
      void runAction("provider_manage", {
        action: "set_active_provider",
        provider: item.id,
      });
    });
    pills.appendChild(btn);
  }
  bar.appendChild(pills);

  const actions = el("div", "top-actions");

  const probeBtn = el("button", "btn btn-ghost");
  probeBtn.title = "Kiểm tra kết nối tất cả (Codex 0 token)";
  probeBtn.disabled = uiState.isBusy;
  probeBtn.append(createIcon(ICONS.pulse, 13), document.createTextNode("Kiểm tra"));
  probeBtn.addEventListener("click", () => {
    void runAction("codex_accounts_status", { verify_live: true }, "Đã kiểm tra kết nối.");
  });

  const refreshBtn = el(
    "button",
    uiState.isBusy ? "btn btn-icon spinning" : "btn btn-icon"
  );
  refreshBtn.title = "Làm mới hạn mức và trạng thái";
  refreshBtn.setAttribute("aria-label", "Làm mới");
  refreshBtn.disabled = uiState.isBusy;
  refreshBtn.appendChild(createIcon(ICONS.refresh, 14));
  refreshBtn.addEventListener("click", () => {
    void runAction("codex_accounts_status", { verify_live: false, refresh_quota: true });
  });

  actions.append(probeBtn, refreshBtn);
  bar.appendChild(actions);
  return bar;
}

function renderOverview(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = el("section", "overview");
  const strip = el("div", "chip-strip");

  let usage: TokenUsageMetrics = snapshot.totalUsage;
  let calls = snapshot.totalCalls;
  let readySub = "";
  let outSub = "Phản hồi";

  if (uiState.viewProvider === "codex") {
    for (const acc of snapshot.accounts) {
      const tone = codexTone(acc);
      const displayName = getAccountDisplayName(acc.alias, acc.label);
      const chip = el("button", acc.isActivePrimary ? "chip active" : "chip");
      chip.disabled = uiState.isBusy;
      const planText = formatPlanLabel(acc.quota?.planType);
      const titleParts = [`${displayName} (${acc.alias})`];
      if (planText) titleParts.push(planText);
      if (acc.quota?.primary) {
        const pLbl = formatWindowLabel(acc.quota.primary.windowDurationMins, "5 giờ");
        titleParts.push(`${pLbl}: còn ${acc.quota.primary.remainingPercent}%`);
      }
      if (acc.quota?.secondary) {
        const sLbl = formatWindowLabel(acc.quota.secondary.windowDurationMins, "7 ngày");
        titleParts.push(`${sLbl}: còn ${acc.quota.secondary.remainingPercent}%`);
      }
      chip.title = titleParts.join(" · ");
      chip.append(el("span", tone.dot), el("span", "chip-text", displayName));
      if (acc.quota?.primary) {
        const qTone = quotaToneClass(acc.quota.primary.remainingPercent);
        chip.appendChild(
          el("span", `chip-quota num ${qTone}`, `${acc.quota.primary.remainingPercent}%`)
        );
      }
      chip.addEventListener("click", () => {
        if (acc.isActivePrimary) {
          uiState.activeTab = "accounts";
          renderApp();
          return;
        }
        void runAction("codex_account_manage", { action: "set_active", alias: acc.alias });
      });
      strip.appendChild(chip);
    }
    const ready = snapshot.accounts.filter(
      (a) => a.isEnabled && a.hasAuthFile && !a.isAuthExpired && !a.isInCooldown
    ).length;
    readySub = `${ready}/${snapshot.accounts.length} sẵn sàng`;
    if (usage.reasoningOutputTokens > 0) {
      outSub = `Suy luận ${fmtNum(usage.reasoningOutputTokens)}`;
    }
  } else if (uiState.viewProvider === "claude") {
    const claude = snapshot.claude!;
    usage = claude.totalUsage;
    calls = claude.totalCalls;
    for (const acc of claude.accounts) {
      const tone = claudeTone(acc);
      const displayName = getAccountDisplayName(acc.alias, acc.label);
      const chip = el("button", acc.isActivePrimary ? "chip active" : "chip");
      chip.disabled = uiState.isBusy;
      chip.title = `${displayName} (${acc.alias})`;
      chip.append(el("span", tone.dot), el("span", "chip-text", displayName));
      chip.addEventListener("click", () => {
        if (acc.isActivePrimary) {
          uiState.activeTab = "accounts";
          renderApp();
          return;
        }
        void runAction("claude_account_manage", { action: "set_active", alias: acc.alias });
      });
      strip.appendChild(chip);
    }
    const ready = claude.accounts.filter(
      (a) => a.isEnabled && a.hasAuthState && !a.isAuthExpired && !a.isInCooldown
    ).length;
    readySub = `${ready}/${claude.accounts.length} sẵn sàng`;
    if (claude.totalCostUsd > 0) outSub = `~$${claude.totalCostUsd.toFixed(4)}`;
  } else {
    const compat = snapshot.openaiCompat!;
    usage = compat.totalUsage;
    calls = compat.totalCalls;
    for (const p of compat.profiles) {
      const tone = compatTone(p);
      const chip = el("button", p.isActive ? "chip active" : "chip");
      chip.disabled = uiState.isBusy;
      chip.append(el("span", tone.dot), el("span", "chip-text", p.name));
      chip.addEventListener("click", () => {
        if (p.isActive) {
          uiState.activeTab = "accounts";
          renderApp();
          return;
        }
        void runAction("provider_manage", { action: "set_active_profile", profile_id: p.id });
      });
      strip.appendChild(chip);
    }
    if (compat.profiles.length === 0) {
      strip.appendChild(el("span", "muted", "Chưa kết nối API"));
    }
    readySub = `${compat.profiles.length} kết nối`;
  }

  const addChip = el("button", "chip add");
  addChip.disabled = uiState.isBusy;
  addChip.append(createIcon(ICONS.plus, 13), document.createTextNode("Thêm"));
  addChip.addEventListener("click", () => {
    uiState.activeTab = "accounts";
    uiState.editingProfileId = null;
    uiState.isAddOpen = true;
    renderApp();
  });
  strip.appendChild(addChip);
  card.appendChild(strip);

  const metrics = el("div", "metrics num");
  const pct = cachePct(usage);

  const mIn = el("div", "metric");
  mIn.append(
    el("span", "metric-k", "Input"),
    el("span", "metric-v", fmtNum(usage.inputTokens)),
    el("span", "metric-s", `Cache ${pct}%`)
  );

  const mOut = el("div", "metric");
  mOut.append(
    el("span", "metric-k", "Output"),
    el("span", "metric-v", fmtNum(usage.outputTokens)),
    el("span", "metric-s", outSub)
  );

  const mCalls = el("div", "metric");
  mCalls.append(
    el("span", "metric-k", "Lượt gọi"),
    el("span", "metric-v", String(calls)),
    el("span", "metric-s", readySub)
  );

  metrics.append(mIn, mOut, mCalls);
  card.appendChild(metrics);

  if (uiState.viewProvider === "codex") {
    const activeAcc =
      snapshot.accounts.find((a) => a.isActivePrimary) ?? snapshot.accounts[0];
    if (activeAcc?.quota) {
      const qStrip = renderOverviewQuotaStrip(
        getAccountDisplayName(activeAcc.alias, activeAcc.label),
        activeAcc.quota
      );
      if (qStrip) {
        card.appendChild(qStrip);
        return card;
      }
    }
  }

  const bar = el("div", "cache-bar");
  const fill = el("div", "cache-bar-fill");
  fill.style.width = `${pct}%`;
  bar.appendChild(fill);
  card.appendChild(bar);

  return card;
}

function renderTabs(snapshot: PanelSnapshotPayload): HTMLElement {
  const nav = el("nav", "tabs");
  const accCount =
    uiState.viewProvider === "claude"
      ? (snapshot.claude?.accounts.length ?? 0)
      : uiState.viewProvider === "openai-compat"
        ? (snapshot.openaiCompat?.profiles.length ?? 0)
        : snapshot.accounts.length;

  const tabs: Array<{ id: ActiveTab; label: string; count?: number }> = [
    { id: "controls", label: "Model" },
    {
      id: "accounts",
      label: uiState.viewProvider === "openai-compat" ? "API" : "Tài khoản",
      count: accCount,
    },
    { id: "activity", label: "Lịch sử", count: snapshot.recentActivity.length },
  ];

  for (const t of tabs) {
    const btn = el("button", uiState.activeTab === t.id ? "tab active" : "tab");
    btn.appendChild(document.createTextNode(t.label));
    if (t.count !== undefined && t.count > 0) {
      btn.appendChild(el("span", "tab-num num", String(t.count)));
    }
    btn.addEventListener("click", () => {
      uiState.activeTab = t.id;
      uiState.openDropdownId = null;
      clearConfirm();
      renderApp();
    });
    nav.appendChild(btn);
  }
  return nav;
}

function renderAskBar(placeholder: string, prefixText: string): HTMLElement | null {
  if (!uiState.canSendMessage) return null;
  const row = el("div", "ask-row");
  const input = el("input", "input");
  input.placeholder = placeholder;
  const btn = el("button", "btn btn-primary");
  btn.disabled = uiState.isBusy;
  btn.append(createIcon(ICONS.send, 13), document.createTextNode("Gửi"));

  const send = (): void => {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    void app.sendMessage({
      role: "user",
      content: [{ type: "text", text: `${prefixText}: ${text}` }],
    });
  };
  btn.addEventListener("click", send);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") send();
  });
  row.append(input, btn);
  return row;
}

function renderControlsTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const box = el("section", "surface");

  if (uiState.viewProvider === "codex") {
    if (!snapshot.binary) {
      const n = el("div", "notice");
      n.append(
        el("span", undefined, "Chưa cài OpenAI Codex CLI"),
        el("span", "mono muted", "npm install -g @openai/codex")
      );
      box.appendChild(n);
    }

    const mField = el("div", "row-field");
    const mLbl = el("span", "label", "Model");
    mLbl.id = "lbl-codex-model";
    mField.appendChild(mLbl);
    const codexOptions: DropdownOption[] = snapshot.availableModels.map((m) => ({
      value: m.slug,
      label: m.displayName,
      subLabel: m.slug,
    }));
    if (!codexOptions.some((opt) => opt.value === snapshot.defaultModel)) {
      codexOptions.unshift({
        value: snapshot.defaultModel,
        label: snapshot.defaultModel,
      });
    }
    mField.appendChild(
      renderCustomDropdown({
        id: "codex-model",
        labelId: "lbl-codex-model",
        options: codexOptions,
        selectedValue: snapshot.defaultModel,
        disabled: uiState.isBusy,
        onSelect: (modelSlug) => {
          void runAction("codex_account_manage", {
            action: "set_default_model",
            model: modelSlug,
            reasoning_effort: snapshot.defaultReasoningEffort,
          });
        },
      })
    );

    const favs = snapshot.availableModels.filter((m) => CODEX_FAVORITES.includes(m.slug));
    if (favs.length > 0) {
      const qr = el("div", "quick-row");
      for (const fav of favs) {
        const b = el(
          "button",
          fav.slug === snapshot.defaultModel ? "pill-btn active" : "pill-btn",
          fav.displayName
        );
        b.disabled = uiState.isBusy;
        b.addEventListener("click", () => {
          void runAction("codex_account_manage", {
            action: "set_default_model",
            model: fav.slug,
            reasoning_effort: snapshot.defaultReasoningEffort,
          });
        });
        qr.appendChild(b);
      }
      mField.appendChild(qr);
    }
    box.appendChild(mField);

    const activeModel = snapshot.availableModels.find((m) => m.slug === snapshot.defaultModel);
    const efforts: ReasoningEffort[] = activeModel?.supportedEfforts ?? [
      "low",
      "medium",
      "high",
      "xhigh",
    ];
    const eField = el("div", "row-field");
    eField.appendChild(el("span", "label", "Suy luận"));
    const eSeg = el("div", "seg");
    for (const eff of efforts) {
      const b = el(
        "button",
        eff === snapshot.defaultReasoningEffort ? "seg-btn active" : "seg-btn",
        EFFORT_LABELS[eff]
      );
      b.disabled = uiState.isBusy;
      b.addEventListener("click", () => {
        void runAction("codex_account_manage", {
          action: "set_default_model",
          model: snapshot.defaultModel,
          reasoning_effort: eff,
        });
      });
      eSeg.appendChild(b);
    }
    eField.appendChild(eSeg);
    box.appendChild(eField);

    const sField = el("div", "row-field");
    const sHead = el("div", "row-head");
    sHead.appendChild(el("span", "label", "Chế độ"));
    if (snapshot.routingStrategy === "round-robin") {
      const nextName = resolveDisplayByAlias(snapshot.accounts, snapshot.nextScheduledAccount);
      if (nextName) {
        sHead.appendChild(el("span", "muted", `Kế tiếp: ${nextName}`));
      }
    }
    sField.appendChild(sHead);

    const sSeg = el("div", "seg");
    for (const st of STRATEGY_ITEMS) {
      const b = el(
        "button",
        st.key === snapshot.routingStrategy ? "seg-btn active" : "seg-btn",
        st.label
      );
      b.title = st.tip;
      b.disabled = uiState.isBusy;
      b.addEventListener("click", () => {
        void runAction("codex_account_manage", { action: "set_strategy", strategy: st.key });
      });
      sSeg.appendChild(b);
    }
    sField.appendChild(sSeg);
    box.appendChild(sField);

    const reuseOn = snapshot.reuseSessions !== false;
    const fastOn = Boolean(snapshot.fastMode);
    const openCount = snapshot.activeSessionCount ?? 0;
    const sesField = el("div", "row-field");
    const sesHead = el("div", "row-head");
    sesHead.appendChild(el("span", "label", "Tối ưu quota"));
    const statusParts: string[] = [
      reuseOn
        ? openCount > 0
          ? `Cache · ${openCount} phiên`
          : "Cache 80–95%"
        : "Phiên đơn",
      fastOn ? "1 lượt nhanh" : "Tự đọc repo",
    ];
    sesHead.appendChild(el("span", "muted num", statusParts.join(" · ")));
    sesField.appendChild(sesHead);

    const sesRow = el("div", "quick-row");
    const keepBtn = el("button", reuseOn ? "pill-btn active" : "pill-btn", "Giữ phiên");
    keepBtn.title = "Nối tiếp phiên cùng dự án để tận dụng prompt cache 80–95% như Codex gốc.";
    keepBtn.disabled = uiState.isBusy;
    keepBtn.addEventListener("click", () => {
      void runAction("codex_account_manage", {
        action: "set_reuse_sessions",
        enabled: !reuseOn,
      });
    });

    const fastBtn = el("button", fastOn ? "pill-btn active" : "pill-btn", "1 lượt nhanh");
    fastBtn.title =
      "Trả lời trực tiếp 1 lượt từ câu hỏi + tệp đính kèm (không mở shell quét repo, tiết kiệm 80–95% quota).";
    fastBtn.disabled = uiState.isBusy;
    fastBtn.addEventListener("click", () => {
      void runAction("codex_account_manage", {
        action: "set_fast_mode",
        enabled: !fastOn,
      });
    });

    sesRow.append(keepBtn, fastBtn);

    if (reuseOn && openCount > 0) {
      const resetSesBtn = el("button", "pill-btn", "Phiên mới");
      resetSesBtn.title = "Đóng phiên đang nhớ để bắt đầu chủ đề mới sạch sẽ.";
      resetSesBtn.disabled = uiState.isBusy;
      resetSesBtn.addEventListener("click", () => {
        void runAction(
          "codex_account_manage",
          { action: "reset_sessions" },
          "Đã đặt lại sang phiên hỏi mới."
        );
      });
      sesRow.appendChild(resetSesBtn);
    }

    sesField.appendChild(sesRow);
    box.appendChild(sesField);

    const ask = renderAskBar(
      `Hỏi ${snapshot.defaultModel}...`,
      `Dùng codex_ask (provider=codex, model=${snapshot.defaultModel}, effort=${snapshot.defaultReasoningEffort})`
    );
    if (ask) box.appendChild(ask);
    return box;
  }

  if (uiState.viewProvider === "claude") {
    const claude = snapshot.claude!;
    if (!claude.binary) {
      const n = el("div", "notice");
      n.append(
        el("span", undefined, "Chưa cài Claude Code CLI"),
        el("span", "mono muted", "npm install -g @anthropic-ai/claude-code")
      );
      box.appendChild(n);
    }

    const mField = el("div", "row-field");
    const mLbl = el("span", "label", "Model");
    mLbl.id = "lbl-claude-model";
    mField.appendChild(mLbl);
    const claudeOptions: DropdownOption[] = claude.availableModels.map((m) => ({
      value: m.slug,
      label: m.displayName,
      subLabel: m.slug,
    }));
    if (!claudeOptions.some((opt) => opt.value === claude.defaultModel)) {
      claudeOptions.unshift({ value: claude.defaultModel, label: claude.defaultModel });
    }
    mField.appendChild(
      renderCustomDropdown({
        id: "claude-model",
        labelId: "lbl-claude-model",
        options: claudeOptions,
        selectedValue: claude.defaultModel,
        disabled: uiState.isBusy,
        onSelect: (modelSlug) => {
          void runAction("claude_account_manage", {
            action: "set_default_model",
            model: modelSlug,
          });
        },
      })
    );

    const qr = el("div", "quick-row");
    for (const fav of claude.availableModels.filter((m) => CLAUDE_FAVORITES.includes(m.slug))) {
      const b = el(
        "button",
        fav.slug === claude.defaultModel ? "pill-btn active" : "pill-btn",
        fav.displayName
      );
      b.disabled = uiState.isBusy;
      b.addEventListener("click", () => {
        void runAction("claude_account_manage", {
          action: "set_default_model",
          model: fav.slug,
        });
      });
      qr.appendChild(b);
    }
    mField.appendChild(qr);
    box.appendChild(mField);

    const sField = el("div", "row-field");
    const sHead = el("div", "row-head");
    sHead.appendChild(el("span", "label", "Chế độ"));
    if (claude.routingStrategy === "round-robin") {
      const nextName = resolveDisplayByAlias(claude.accounts, claude.nextScheduledAccount);
      if (nextName) {
        sHead.appendChild(el("span", "muted", `Kế tiếp: ${nextName}`));
      }
    }
    sField.appendChild(sHead);

    const sSeg = el("div", "seg");
    for (const st of STRATEGY_ITEMS) {
      const b = el(
        "button",
        st.key === claude.routingStrategy ? "seg-btn active" : "seg-btn",
        st.label
      );
      b.title = st.tip;
      b.disabled = uiState.isBusy;
      b.addEventListener("click", () => {
        void runAction("claude_account_manage", { action: "set_strategy", strategy: st.key });
      });
      sSeg.appendChild(b);
    }
    sField.appendChild(sSeg);
    box.appendChild(sField);

    const ask = renderAskBar(
      `Hỏi ${claude.defaultModel}...`,
      `Dùng codex_ask (provider=claude, model=${claude.defaultModel})`
    );
    if (ask) box.appendChild(ask);
    return box;
  }

  // OpenAI-Compatible API Controls
  const compat = snapshot.openaiCompat!;
  const active = compat.profiles.find((p) => p.id === compat.activeProfileId);

  if (!active) {
    const n = el("div", "notice");
    n.append(
      el("span", undefined, "Chưa cấu hình API ngoài"),
      el("span", "muted", "Hỗ trợ DeepSeek, OpenRouter, Groq, xAI, Ollama và LM Studio.")
    );
    const go = el("button", "btn btn-primary", "Thêm API");
    go.addEventListener("click", () => {
      uiState.activeTab = "accounts";
      uiState.editingProfileId = null;
      uiState.isAddOpen = true;
      renderApp();
    });
    box.append(n, go);
    return box;
  }

  const pField = el("div", "row-field");
  const pHead = el("div", "row-head");
  const pLbl = el("span", "label", "Kết nối");
  pLbl.id = "lbl-compat-profile";
  pHead.append(pLbl, el("span", "muted mono", active.baseUrl));
  pField.appendChild(pHead);

  pField.appendChild(
    renderCustomDropdown({
      id: "compat-profile",
      labelId: "lbl-compat-profile",
      options: compat.profiles.map((p) => ({
        value: p.id,
        label: p.name,
        subLabel: p.defaultModel,
      })),
      selectedValue: active.id,
      disabled: uiState.isBusy,
      onSelect: (profileId) => {
        void runAction("provider_manage", {
          action: "set_active_profile",
          profile_id: profileId,
        });
      },
    })
  );
  box.appendChild(pField);

  const mField = el("div", "row-field");
  mField.appendChild(el("label", "label", "Model"));
  const mRow = el("div", "ask-row");
  mRow.style.borderTop = "none";
  mRow.style.paddingTop = "0";
  const mInput = el("input", "input mono");
  mInput.value = active.defaultModel;
  const saveM = el("button", "btn", "Lưu");
  saveM.disabled = uiState.isBusy;
  saveM.addEventListener("click", () => {
    const next = mInput.value.trim();
    if (!next) return;
    void runAction("provider_manage", {
      action: "upsert_profile",
      profile_id: active.id,
      name: active.name,
      preset: active.preset,
      base_url: active.baseUrl,
      default_model: next,
    });
  });
  mRow.append(mInput, saveM);
  mField.appendChild(mRow);

  const presetDef = compat.presets.find((pr) => pr.id === active.preset);
  const sugs =
    active.discoveredModels && active.discoveredModels.length > 0
      ? active.discoveredModels.slice(0, 6)
      : (presetDef?.suggestedModels ?? []);
  if (sugs.length > 0) {
    const qr = el("div", "quick-row");
    for (const slug of sugs) {
      const b = el(
        "button",
        slug === active.defaultModel ? "pill-btn active mono" : "pill-btn mono",
        slug
      );
      b.disabled = uiState.isBusy;
      b.addEventListener("click", () => {
        void runAction("provider_manage", {
          action: "upsert_profile",
          profile_id: active.id,
          name: active.name,
          preset: active.preset,
          base_url: active.baseUrl,
          default_model: slug,
        });
      });
      qr.appendChild(b);
    }
    mField.appendChild(qr);
  }
  box.appendChild(mField);

  const ask = renderAskBar(
    `Hỏi ${active.defaultModel}...`,
    `Dùng codex_ask (provider=openai-compat, profile_id=${active.id}, model=${active.defaultModel})`
  );
  if (ask) box.appendChild(ask);
  return box;
}

function renderLoginCallout(container: HTMLElement): void {
  if (!uiState.pendingLogin) return;
  const info = uiState.pendingLogin;
  const callout = el("div", "callout");
  callout.appendChild(el("span", "label", `Đăng nhập '${info.alias}'`));
  if (info.userCode) callout.appendChild(el("div", "code-big", info.userCode));
  if (info.verificationUrl) callout.appendChild(el("div", "url-box", info.verificationUrl));

  const btns = el("div", "list-actions");
  if (info.verificationUrl) {
    const copyBtn = el("button", "btn");
    copyBtn.append(createIcon(ICONS.copy, 12), document.createTextNode("Chép link"));
    copyBtn.addEventListener("click", () => {
      if (navigator.clipboard) {
        void navigator.clipboard.writeText(info.verificationUrl!);
        uiState.banner = {
          text: "Đã chép link — mở Tab Ẩn danh để đăng nhập tài khoản khác.",
          isError: false,
        };
        renderApp();
      }
    });
    btns.appendChild(copyBtn);

    if (uiState.canOpenLinks) {
      const openBtn = el("button", "btn btn-primary", "Mở");
      openBtn.addEventListener("click", () => {
        void app.openLink({ url: info.verificationUrl! });
      });
      btns.appendChild(openBtn);
    }
  }
  const doneBtn = el("button", "btn btn-ghost", "Xong");
  doneBtn.addEventListener("click", () => {
    uiState.pendingLogin = null;
    void runAction("codex_accounts_status", { verify_live: false, refresh_quota: true });
  });
  btns.appendChild(doneBtn);
  callout.appendChild(btns);
  container.appendChild(callout);
}

function renderInlineRenameRow(
  toolName: "codex_account_manage" | "claude_account_manage",
  alias: string
): HTMLElement {
  const row = el("div", "list-row");
  const wrap = el("div", "rename-row");
  const input = el("input", "input");
  input.value = uiState.renameDraft;
  input.placeholder = "Tên gợi nhớ (vd: Business Cty)";
  input.maxLength = 64;
  input.addEventListener("input", () => {
    uiState.renameDraft = input.value;
  });

  const submit = (): void => {
    const nextLabel = input.value.trim();
    if (!nextLabel) return;
    uiState.renamingKey = null;
    void runAction(toolName, { action: "rename_account", alias, label: nextLabel });
  };
  const cancel = (): void => {
    uiState.renamingKey = null;
    renderApp();
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") cancel();
  });

  const saveBtn = el("button", "btn btn-primary", "Lưu");
  saveBtn.disabled = uiState.isBusy;
  saveBtn.addEventListener("click", submit);

  const cancelBtn = el("button", "btn btn-ghost", "Hủy");
  cancelBtn.addEventListener("click", cancel);

  wrap.append(input, saveBtn, cancelBtn);
  row.appendChild(wrap);
  window.setTimeout(() => input.focus(), 0);
  return row;
}

function renderAccountsTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = el("section", "surface flush");

  if (uiState.viewProvider === "codex") {
    for (const acc of snapshot.accounts) {
      const renameKey = `codex:${acc.alias}`;
      if (uiState.renamingKey === renameKey) {
        card.appendChild(renderInlineRenameRow("codex_account_manage", acc.alias));
        continue;
      }

      const tone = codexTone(acc);
      const displayName = getAccountDisplayName(acc.alias, acc.label);
      const row = el("div", "list-row");

      const left = el("div", "list-left");
      const titleLine = el("div", "list-title-line");
      titleLine.append(el("span", tone.dot), el("span", "list-name", displayName));
      if (displayName.toLowerCase() !== acc.alias.toLowerCase()) {
        titleLine.appendChild(el("span", "muted mono", acc.alias));
      }
      const planLabel = formatPlanLabel(acc.quota?.planType);
      if (planLabel) {
        titleLine.appendChild(el("span", "badge", planLabel));
      }
      const isCodexHealthy =
        acc.isEnabled && acc.hasAuthFile && !acc.isAuthExpired && !acc.isInCooldown;
      if (acc.isActivePrimary) {
        titleLine.appendChild(
          el("span", isCodexHealthy ? "badge ok" : "badge", isCodexHealthy ? "Đang dùng" : "Đang chọn")
        );
      }
      if (!isCodexHealthy) {
        titleLine.appendChild(el("span", tone.badge, tone.label));
      }
      left.appendChild(titleLine);

      const detailParts: string[] = [
        `${acc.totalCalls} lượt`,
        `${fmtNum(acc.tokenUsage.inputTokens)} in · ${fmtNum(acc.tokenUsage.outputTokens)} out`,
      ];
      if (acc.liveProbeDetail) detailParts.push(acc.liveProbeDetail);
      else if (acc.lastErrorSummary) detailParts.push(acc.lastErrorSummary);
      left.appendChild(el("span", "list-sub num", detailParts.join(" · ")));

      if (acc.quota) {
        const qLine = renderAccountQuotaLine(acc.quota);
        if (qLine) left.appendChild(qLine);
      }
      row.appendChild(left);

      const actions = el("div", "list-actions");
      const needsLogin = !acc.hasAuthFile || acc.isAuthExpired;

      if (needsLogin) {
        const loginBtn = el("button", "btn btn-primary", "Đăng nhập");
        loginBtn.disabled = uiState.isBusy;
        loginBtn.addEventListener("click", () => {
          void runAction("codex_account_manage", { action: "login_browser", alias: acc.alias });
        });
        actions.appendChild(loginBtn);
      } else {
        if (!acc.isActivePrimary) {
          const useBtn = el("button", "btn btn-soft", "Dùng");
          useBtn.disabled = uiState.isBusy;
          useBtn.addEventListener("click", () => {
            void runAction("codex_account_manage", { action: "set_active", alias: acc.alias });
          });
          actions.appendChild(useBtn);
        }
        const testBtn = el("button", "btn btn-ghost", "Test");
        testBtn.disabled = uiState.isBusy || !acc.isEnabled;
        testBtn.addEventListener("click", () => {
          void runAction(
            "codex_account_manage",
            { action: "probe_account", alias: acc.alias },
            `Đã kiểm tra '${displayName}'.`
          );
        });
        actions.appendChild(testBtn);
      }

      const renameBtn = el("button", "btn btn-ghost", "Đổi tên");
      renameBtn.disabled = uiState.isBusy;
      renameBtn.addEventListener("click", () => {
        uiState.renamingKey = renameKey;
        uiState.renameDraft = displayName;
        renderApp();
      });
      actions.appendChild(renameBtn);

      if (acc.isInCooldown) {
        const clearBtn = el("button", "btn btn-ghost", "Mở lại");
        clearBtn.disabled = uiState.isBusy;
        clearBtn.addEventListener("click", () => {
          void runAction("codex_account_manage", { action: "clear_cooldown", alias: acc.alias });
        });
        actions.appendChild(clearBtn);
      }

      const toggleBtn = el("button", "btn btn-ghost", acc.isEnabled ? "Tắt" : "Bật");
      toggleBtn.disabled = uiState.isBusy;
      toggleBtn.addEventListener("click", () => {
        void runAction("codex_account_manage", {
          action: "toggle_account",
          alias: acc.alias,
          enabled: !acc.isEnabled,
        });
      });
      actions.appendChild(toggleBtn);

      if (acc.alias !== "default") {
        const delKey = `del:codex:${acc.alias}`;
        const armed = uiState.confirmKey === delKey;
        const rmBtn = el(
          "button",
          armed ? "btn btn-confirm-danger" : "btn btn-ghost btn-danger",
          armed ? "Chắc chắn?" : "Xóa"
        );
        rmBtn.disabled = uiState.isBusy;
        rmBtn.addEventListener("click", () => {
          if (!armed) {
            armConfirm(delKey);
            return;
          }
          void runAction("codex_account_manage", { action: "remove_account", alias: acc.alias });
        });
        actions.appendChild(rmBtn);
      }

      row.appendChild(actions);
      card.appendChild(row);
    }

    const suggested = nextAlias(
      snapshot.accounts.map((a) => a.alias),
      "acc"
    );
    if (!uiState.isAddOpen) {
      const addRow = el("button", "list-footer-btn");
      addRow.append(createIcon(ICONS.plus, 13), document.createTextNode("Thêm tài khoản"));
      addRow.addEventListener("click", () => {
        uiState.isAddOpen = true;
        renderApp();
      });
      card.appendChild(addRow);
    } else {
      const form = el("div", "add-form");
      const head = el("div", "row-head");
      head.appendChild(el("span", "label", "Tài khoản mới"));
      const closeBtn = el("button", "btn btn-ghost", "Đóng");
      closeBtn.addEventListener("click", () => {
        uiState.isAddOpen = false;
        renderApp();
      });
      head.appendChild(closeBtn);
      form.appendChild(head);

      const g = el("div", "grid-2");
      const aliasInput = el("input", "input mono");
      aliasInput.value = suggested;
      aliasInput.placeholder = "Mã (vd: acc-2)";
      const labelInput = el("input", "input");
      labelInput.placeholder = "Tên gợi nhớ (vd: Business Cty)";
      g.append(aliasInput, labelInput);
      form.appendChild(g);

      const btns = el("div", "list-actions");
      const bBtn = el("button", "btn btn-primary", "Trình duyệt (Business)");
      bBtn.disabled = uiState.isBusy;
      bBtn.addEventListener("click", () => {
        const v = aliasInput.value.trim();
        if (!v) return;
        uiState.isAddOpen = false;
        void runAction("codex_account_manage", {
          action: "login_browser",
          alias: v,
          label: labelInput.value.trim() || undefined,
        });
      });
      const dBtn = el("button", "btn", "Mã thiết bị (Plus)");
      dBtn.disabled = uiState.isBusy;
      dBtn.addEventListener("click", () => {
        const v = aliasInput.value.trim();
        if (!v) return;
        uiState.isAddOpen = false;
        void runAction("codex_account_manage", {
          action: "login_device",
          alias: v,
          label: labelInput.value.trim() || undefined,
        });
      });
      btns.append(bBtn, dBtn);
      form.appendChild(btns);
      card.appendChild(form);
    }

    renderLoginCallout(card);
    return card;
  }

  if (uiState.viewProvider === "claude") {
    const claude = snapshot.claude!;
    for (const acc of claude.accounts) {
      const renameKey = `claude:${acc.alias}`;
      if (uiState.renamingKey === renameKey) {
        card.appendChild(renderInlineRenameRow("claude_account_manage", acc.alias));
        continue;
      }

      const tone = claudeTone(acc);
      const displayName = getAccountDisplayName(acc.alias, acc.label);
      const row = el("div", "list-row");

      const left = el("div", "list-left");
      const titleLine = el("div", "list-title-line");
      titleLine.append(el("span", tone.dot), el("span", "list-name", displayName));
      if (displayName.toLowerCase() !== acc.alias.toLowerCase()) {
        titleLine.appendChild(el("span", "muted mono", acc.alias));
      }
      const isClaudeHealthy =
        acc.isEnabled && acc.hasAuthState && !acc.isAuthExpired && !acc.isInCooldown;
      if (acc.isActivePrimary) {
        titleLine.appendChild(
          el("span", isClaudeHealthy ? "badge ok" : "badge", isClaudeHealthy ? "Đang dùng" : "Đang chọn")
        );
      }
      if (!isClaudeHealthy) {
        titleLine.appendChild(el("span", tone.badge, tone.label));
      }
      left.appendChild(titleLine);

      const parts = [
        `${acc.totalCalls} lượt`,
        `${fmtNum(acc.tokenUsage.inputTokens)} in · ${fmtNum(acc.tokenUsage.outputTokens)} out`,
      ];
      if (acc.totalCostUsd > 0) parts.push(`$${acc.totalCostUsd.toFixed(4)}`);
      if (acc.liveProbeDetail) parts.push(acc.liveProbeDetail);
      else if (acc.lastErrorSummary) parts.push(acc.lastErrorSummary);
      left.appendChild(el("span", "list-sub num", parts.join(" · ")));
      row.appendChild(left);

      const actions = el("div", "list-actions");
      if (!acc.hasAuthState || acc.isAuthExpired) {
        const loginBtn = el("button", "btn btn-primary", "Đăng nhập");
        loginBtn.disabled = uiState.isBusy || !claude.binary;
        loginBtn.addEventListener("click", () => {
          void runAction("claude_account_manage", { action: "login_browser", alias: acc.alias });
        });
        actions.appendChild(loginBtn);
      } else {
        if (!acc.isActivePrimary) {
          const useBtn = el("button", "btn btn-soft", "Dùng");
          useBtn.disabled = uiState.isBusy;
          useBtn.addEventListener("click", () => {
            void runAction("claude_account_manage", { action: "set_active", alias: acc.alias });
          });
          actions.appendChild(useBtn);
        }
        const testBtn = el("button", "btn btn-ghost", "Test");
        testBtn.disabled = uiState.isBusy || !claude.binary || !acc.isEnabled;
        testBtn.addEventListener("click", () => {
          void runAction(
            "claude_account_manage",
            { action: "probe_account", alias: acc.alias },
            `Đã kiểm tra Claude '${displayName}'.`
          );
        });
        actions.appendChild(testBtn);
      }

      const renameBtn = el("button", "btn btn-ghost", "Đổi tên");
      renameBtn.disabled = uiState.isBusy;
      renameBtn.addEventListener("click", () => {
        uiState.renamingKey = renameKey;
        uiState.renameDraft = displayName;
        renderApp();
      });
      actions.appendChild(renameBtn);

      if (acc.isInCooldown) {
        const clearBtn = el("button", "btn btn-ghost", "Mở lại");
        clearBtn.disabled = uiState.isBusy;
        clearBtn.addEventListener("click", () => {
          void runAction("claude_account_manage", {
            action: "clear_cooldown",
            alias: acc.alias,
          });
        });
        actions.appendChild(clearBtn);
      }

      const toggleBtn = el("button", "btn btn-ghost", acc.isEnabled ? "Tắt" : "Bật");
      toggleBtn.disabled = uiState.isBusy;
      toggleBtn.addEventListener("click", () => {
        void runAction("claude_account_manage", {
          action: "toggle_account",
          alias: acc.alias,
          enabled: !acc.isEnabled,
        });
      });
      actions.appendChild(toggleBtn);

      if (acc.alias !== "default") {
        const delKey = `del:claude:${acc.alias}`;
        const armed = uiState.confirmKey === delKey;
        const rmBtn = el(
          "button",
          armed ? "btn btn-confirm-danger" : "btn btn-ghost btn-danger",
          armed ? "Chắc chắn?" : "Xóa"
        );
        rmBtn.disabled = uiState.isBusy;
        rmBtn.addEventListener("click", () => {
          if (!armed) {
            armConfirm(delKey);
            return;
          }
          void runAction("claude_account_manage", { action: "remove_account", alias: acc.alias });
        });
        actions.appendChild(rmBtn);
      }

      row.appendChild(actions);
      card.appendChild(row);
    }

    const suggested = nextAlias(
      claude.accounts.map((a) => a.alias),
      "claude"
    );
    if (!uiState.isAddOpen) {
      const addRow = el("button", "list-footer-btn");
      addRow.append(createIcon(ICONS.plus, 13), document.createTextNode("Thêm tài khoản Claude"));
      addRow.addEventListener("click", () => {
        uiState.isAddOpen = true;
        renderApp();
      });
      card.appendChild(addRow);
    } else {
      const form = el("div", "add-form");
      const head = el("div", "row-head");
      head.appendChild(el("span", "label", "Tài khoản Claude mới"));
      const closeBtn = el("button", "btn btn-ghost", "Đóng");
      closeBtn.addEventListener("click", () => {
        uiState.isAddOpen = false;
        renderApp();
      });
      head.appendChild(closeBtn);
      form.appendChild(head);

      const g = el("div", "grid-2");
      const aliasInput = el("input", "input mono");
      aliasInput.value = suggested;
      aliasInput.placeholder = "Mã (vd: claude-2)";
      const labelInput = el("input", "input");
      labelInput.placeholder = "Tên gợi nhớ (vd: Claude Pro)";
      g.append(aliasInput, labelInput);
      form.appendChild(g);

      const loginNew = el("button", "btn btn-primary", "Đăng nhập Claude");
      loginNew.disabled = uiState.isBusy || !claude.binary;
      loginNew.addEventListener("click", () => {
        const v = aliasInput.value.trim();
        if (!v) return;
        uiState.isAddOpen = false;
        void runAction("claude_account_manage", {
          action: "login_browser",
          alias: v,
          label: labelInput.value.trim() || undefined,
        });
      });
      form.appendChild(loginNew);
      card.appendChild(form);
    }

    renderLoginCallout(card);
    return card;
  }

  // OpenAI-Compatible API Profiles
  const compat = snapshot.openaiCompat!;
  for (const p of compat.profiles) {
    const tone = compatTone(p);
    const row = el("div", "list-row");

    const left = el("div", "list-left");
    const titleLine = el("div", "list-title-line");
    titleLine.append(el("span", tone.dot), el("span", "list-name", p.name));
    const isLocalCompat = p.preset === "ollama" || p.preset === "lmstudio";
    const isCompatHealthy =
      p.isEnabled &&
      p.liveProbeStatus !== "AUTH_EXPIRED" &&
      p.liveProbeStatus !== "RATE_LIMIT" &&
      p.liveProbeStatus !== "ERROR" &&
      (isLocalCompat || p.hasApiKey);
    if (p.isActive) {
      titleLine.appendChild(
        el("span", isCompatHealthy ? "badge ok" : "badge", isCompatHealthy ? "Đang dùng" : "Đang chọn")
      );
    }
    if (!isCompatHealthy) {
      titleLine.appendChild(el("span", tone.badge, tone.label));
    }
    left.appendChild(titleLine);

    const keyPart = p.apiKeyMasked
      ? p.apiKeyMasked
      : p.apiKeyEnvVar
        ? p.apiKeyEnvVar
        : "Local";
    const subParts = [p.defaultModel, keyPart];
    if (p.liveProbeDetail) subParts.push(p.liveProbeDetail);
    left.appendChild(el("span", "list-sub num", subParts.join(" · ")));
    row.appendChild(left);

    const actions = el("div", "list-actions");
    if (!p.isActive) {
      const useBtn = el("button", "btn btn-soft", "Dùng");
      useBtn.disabled = uiState.isBusy;
      useBtn.addEventListener("click", () => {
        void runAction("provider_manage", { action: "set_active_profile", profile_id: p.id });
      });
      actions.appendChild(useBtn);
    }
    const testBtn = el("button", "btn btn-ghost", "Test");
    testBtn.disabled = uiState.isBusy;
    testBtn.addEventListener("click", () => {
      void runAction("provider_manage", { action: "probe_profile", profile_id: p.id });
    });

    const editBtn = el("button", "btn btn-ghost", "Sửa");
    editBtn.disabled = uiState.isBusy;
    editBtn.addEventListener("click", () => {
      uiState.editingProfileId = p.id;
      uiState.isAddOpen = true;
      uiState.compatDraft = {
        id: p.id,
        name: p.name,
        preset: p.preset,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        apiKey: "",
        apiKeyEnvVar: p.apiKeyEnvVar ?? "",
      };
      renderApp();
    });

    const delKey = `del:api:${p.id}`;
    const armed = uiState.confirmKey === delKey;
    const rmBtn = el(
      "button",
      armed ? "btn btn-confirm-danger" : "btn btn-ghost btn-danger",
      armed ? "Chắc chắn?" : "Xóa"
    );
    rmBtn.disabled = uiState.isBusy;
    rmBtn.addEventListener("click", () => {
      if (!armed) {
        armConfirm(delKey);
        return;
      }
      void runAction("provider_manage", { action: "remove_profile", profile_id: p.id });
    });
    actions.append(testBtn, editBtn, rmBtn);
    row.appendChild(actions);
    card.appendChild(row);
  }

  if (!uiState.isAddOpen && compat.profiles.length > 0) {
    const addRow = el("button", "list-footer-btn");
    addRow.append(createIcon(ICONS.plus, 13), document.createTextNode("Thêm API"));
    addRow.addEventListener("click", () => {
      uiState.editingProfileId = null;
      uiState.isAddOpen = true;
      renderApp();
    });
    card.appendChild(addRow);
  } else {
    const isEdit = Boolean(uiState.editingProfileId);
    const form = el("div", "add-form");
    const head = el("div", "row-head");
    head.appendChild(
      el("span", "label", isEdit ? `Sửa kết nối '${uiState.editingProfileId}'` : "Thêm kết nối API")
    );
    if (compat.profiles.length > 0) {
      const closeBtn = el("button", "btn btn-ghost", "Đóng");
      closeBtn.addEventListener("click", () => {
        uiState.editingProfileId = null;
        uiState.isAddOpen = false;
        renderApp();
      });
      head.appendChild(closeBtn);
    }
    form.appendChild(head);

    if (!isEdit) {
      const presets = el("div", "quick-row");
      for (const pr of compat.presets) {
        const b = el(
          "button",
          uiState.compatDraft.preset === pr.id ? "pill-btn active" : "pill-btn",
          pr.name
        );
        b.addEventListener("click", () => {
          applyPreset(pr);
          renderApp();
        });
        presets.appendChild(b);
      }
      form.appendChild(presets);
    }

    const g1 = el("div", "grid-2");
    const idIn = el("input", "input mono");
    idIn.value = uiState.compatDraft.id;
    idIn.placeholder = "Mã (vd: deepseek)";
    idIn.disabled = isEdit;
    idIn.addEventListener("input", () => {
      uiState.compatDraft.id = idIn.value;
    });
    const nameIn = el("input", "input");
    nameIn.value = uiState.compatDraft.name;
    nameIn.placeholder = "Tên hiển thị (vd: DeepSeek)";
    nameIn.addEventListener("input", () => {
      uiState.compatDraft.name = nameIn.value;
    });
    g1.append(idIn, nameIn);
    form.appendChild(g1);

    const urlIn = el("input", "input mono");
    urlIn.value = uiState.compatDraft.baseUrl;
    urlIn.placeholder = "https://api.deepseek.com/v1";
    urlIn.addEventListener("input", () => {
      uiState.compatDraft.baseUrl = urlIn.value;
    });
    form.appendChild(urlIn);

    const g2 = el("div", "grid-2");
    const modelIn = el("input", "input mono");
    modelIn.value = uiState.compatDraft.defaultModel;
    modelIn.placeholder = "Model";
    modelIn.addEventListener("input", () => {
      uiState.compatDraft.defaultModel = modelIn.value;
    });
    const envIn = el("input", "input mono");
    envIn.value = uiState.compatDraft.apiKeyEnvVar;
    envIn.placeholder = "Biến ENV (vd: DEEPSEEK_API_KEY)";
    envIn.addEventListener("input", () => {
      uiState.compatDraft.apiKeyEnvVar = envIn.value;
    });
    g2.append(modelIn, envIn);
    form.appendChild(g2);

    const keyIn = el("input", "input mono");
    keyIn.type = "password";
    keyIn.value = uiState.compatDraft.apiKey;
    keyIn.placeholder = isEdit
      ? "API Key mới (để trống để giữ key cũ)"
      : "API Key (tùy chọn nếu dùng biến ENV hoặc Ollama)";
    keyIn.addEventListener("input", () => {
      uiState.compatDraft.apiKey = keyIn.value;
    });
    form.appendChild(keyIn);

    const saveBtn = el("button", "btn btn-primary", isEdit ? "Cập nhật" : "Lưu kết nối");
    saveBtn.disabled = uiState.isBusy;
    saveBtn.addEventListener("click", () => {
      const d = uiState.compatDraft;
      if (!d.id.trim() || !d.baseUrl.trim() || !d.defaultModel.trim()) {
        uiState.banner = { text: "Cần nhập Mã, URL và Model.", isError: true };
        renderApp();
        return;
      }
      const keyVal = d.apiKey.trim();
      void runAction(
        "provider_manage",
        {
          action: "upsert_profile",
          profile_id: d.id.trim(),
          name: d.name.trim() || d.id.trim(),
          preset: d.preset,
          base_url: d.baseUrl.trim(),
          default_model: d.defaultModel.trim(),
          api_key: keyVal.length > 0 ? keyVal : undefined,
          api_key_env_var: d.apiKeyEnvVar.trim() || undefined,
          set_active: true,
        },
        isEdit ? `Đã cập nhật ${d.name || d.id}.` : `Đã lưu ${d.name || d.id}.`
      ).then((ok) => {
        if (ok) {
          uiState.compatDraft.apiKey = "";
          uiState.editingProfileId = null;
          uiState.isAddOpen = false;
          renderApp();
        }
      });
    });
    form.appendChild(saveBtn);
    card.appendChild(form);
  }

  return card;
}

function applyPreset(pr: OpenAiCompatPreset): void {
  uiState.compatDraft = {
    id: pr.id === "custom" ? "custom-api" : pr.id,
    name: pr.name,
    preset: pr.id,
    baseUrl: pr.baseUrl,
    defaultModel: pr.defaultModel,
    apiKey: "",
    apiKeyEnvVar: pr.envVarName ?? "",
  };
}

function renderActivityTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = el("section", "surface flush");

  const filterBar = el("div", "filter-bar");
  const filterGroup = el("div", "quick-row");
  const filters: Array<{ id: HistoryFilter; label: string }> = [
    { id: "all", label: "Tất cả" },
    { id: "codex", label: "Codex" },
    { id: "claude", label: "Claude" },
    { id: "openai-compat", label: "API" },
  ];
  for (const f of filters) {
    const b = el(
      "button",
      uiState.historyFilter === f.id ? "pill-btn active" : "pill-btn",
      f.label
    );
    b.addEventListener("click", () => {
      uiState.historyFilter = f.id;
      renderApp();
    });
    filterGroup.appendChild(b);
  }
  filterBar.appendChild(filterGroup);

  if (snapshot.recentActivity.length > 0) {
    const clearKey = "clear:history";
    const armed = uiState.confirmKey === clearKey;
    const clrBtn = el(
      "button",
      armed ? "btn btn-confirm-danger" : "btn btn-ghost btn-danger",
      armed ? "Chắc chắn?" : "Xóa"
    );
    clrBtn.disabled = uiState.isBusy;
    clrBtn.addEventListener("click", () => {
      if (!armed) {
        armConfirm(clearKey);
        return;
      }
      void runAction("provider_manage", { action: "reset_stats" }, "Đã xóa bộ đếm.");
    });
    filterBar.appendChild(clrBtn);
  }
  card.appendChild(filterBar);

  const filtered = snapshot.recentActivity.filter((row) => {
    if (uiState.historyFilter === "all") return true;
    const p: ProviderKind = row.provider ?? "codex";
    return p === uiState.historyFilter;
  });

  if (filtered.length === 0) {
    card.appendChild(el("div", "empty", "Chưa có lịch sử gọi."));
    return card;
  }

  for (const row of filtered.slice(0, 15)) {
    const item = el("div", "log-row num");
    const tag =
      row.provider === "claude" ? "claude" : row.provider === "openai-compat" ? "api" : "codex";

    item.appendChild(el("span", "muted", fmtClock(row.timestampUtc)));

    const main = el("div", "list-left");
    const accDisplay =
      tag === "codex"
        ? (resolveDisplayByAlias(snapshot.accounts, row.accountAlias) ?? row.accountAlias)
        : tag === "claude" && snapshot.claude
          ? (resolveDisplayByAlias(snapshot.claude.accounts, row.accountAlias) ?? row.accountAlias)
          : row.accountAlias;
    main.append(
      el("span", "list-name", `${accDisplay} · ${row.model}`),
      el(
        "span",
        "muted",
        `${tag} · ${fmtNum(row.usage.inputTokens)} in · ${fmtNum(row.usage.outputTokens)} out${
          typeof row.costUsd === "number" && row.costUsd > 0
            ? ` · $${row.costUsd.toFixed(4)}`
            : ""
        }`
      )
    );
    if (row.status === "FAILED" && row.note) {
      main.appendChild(el("span", "log-err", row.note));
    }
    item.appendChild(main);

    const right = el("div", "log-right");
    right.append(
      el("span", "muted", `${(row.durationMs / 1000).toFixed(1)}s`),
      el("span", row.status === "OK" ? "badge ok" : "badge err", row.status)
    );
    item.appendChild(right);
    card.appendChild(item);
  }

  return card;
}

function renderApp(): void {
  const root = document.getElementById("app");
  if (!root) return;
  root.replaceChildren();

  if (uiState.banner) {
    const b = el("div", uiState.banner.isError ? "banner error" : "banner");
    b.appendChild(el("span", undefined, uiState.banner.text));
    const x = el("button", "btn btn-ghost", "Đóng");
    x.addEventListener("click", () => {
      uiState.banner = null;
      renderApp();
    });
    b.appendChild(x);
    root.appendChild(b);
  }

  if (!uiState.snapshot) {
    root.appendChild(el("div", "empty", "Đang tải..."));
    return;
  }

  root.appendChild(renderTopBar(uiState.snapshot));
  root.appendChild(renderOverview(uiState.snapshot));
  root.appendChild(renderTabs(uiState.snapshot));

  if (uiState.activeTab === "controls") {
    root.appendChild(renderControlsTab(uiState.snapshot));
  } else if (uiState.activeTab === "accounts") {
    root.appendChild(renderAccountsTab(uiState.snapshot));
  } else {
    root.appendChild(renderActivityTab(uiState.snapshot));
  }
}

app.ontoolinput = () => {
  if (!uiState.snapshot) renderApp();
};

app.ontoolresult = (result) => {
  const parsed = extractSnapshot(result);
  if (parsed) {
    uiState.snapshot = parsed;
    if (parsed.activeProvider) uiState.viewProvider = parsed.activeProvider;
    renderApp();
  }
};

document.addEventListener("click", () => {
  if (uiState.openDropdownId !== null) {
    uiState.openDropdownId = null;
    renderApp();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && uiState.openDropdownId !== null) {
    const closingId = uiState.openDropdownId;
    uiState.openDropdownId = null;
    renderApp();
    focusElementById(`dd-trigger-${closingId}`);
  }
});

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function initPanel(): Promise<void> {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    const caps = app.getHostCapabilities();
    uiState.canSendMessage = Boolean(caps?.message);
    uiState.canOpenLinks = Boolean(caps?.openLinks);

    if (!uiState.snapshot) {
      await runAction("codex_accounts_status", { verify_live: false });
    } else {
      renderApp();
    }
  } catch (err: unknown) {
    uiState.banner = {
      text: `Không kết nối được host: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
    renderApp();
  }
}

void initPanel();
