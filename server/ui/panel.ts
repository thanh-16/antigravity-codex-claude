import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  AccountHealthEntry,
  ClaudeAccountHealthEntry,
  LoginLaunchResult,
  OpenAiCompatPreset,
  OpenAiCompatPresetId,
  OpenAiCompatPublicProfile,
  PanelSnapshotPayload,
  ProviderKind,
  ReasoningEffort,
  RoutingStrategy,
  TokenUsageMetrics,
} from "../src/types.js";

type ActiveTab = "controls" | "accounts" | "activity";

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "Extra",
  max: "Max",
  ultra: "Ultra",
};

const STRATEGY_ITEMS: Array<{ key: RoutingStrategy; label: string; hint: string }> = [
  {
    key: "auto-failover",
    label: "Dự phòng",
    hint: "Chạm hạn mức 429 hoặc 401 ở acc hiện tại sẽ tự chuyển sang acc kế tiếp trong cùng lượt hỏi.",
  },
  {
    key: "round-robin",
    label: "Xoay vòng",
    hint: "Chia đều lần lượt từng lượt hỏi qua tất cả các tài khoản đã bật.",
  },
  {
    key: "pinned",
    label: "Cố định",
    hint: "Chỉ dùng đúng tài khoản đang chọn trên thanh đỉnh, không tự nhảy sang acc khác.",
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
  isBusy: boolean;
  banner: { text: string; isError: boolean } | null;
  pendingLogin: LoginLaunchResult | null;
  isAddOpen: boolean;
  compatDraft: CompatFormDraft;
  canSendMessage: boolean;
  canOpenLinks: boolean;
}

const uiState: UiState = {
  snapshot: null,
  viewProvider: "codex",
  activeTab: "controls",
  isBusy: false,
  banner: null,
  pendingLogin: null,
  isAddOpen: false,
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

const app = new App({ name: "codex-claude-ai-studio", version: "2.0.0" }, {});

function createSvgIcon(paths: string[], size = 14): SVGSVGElement {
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
    const pathEl = document.createElementNS(ns, "path");
    pathEl.setAttribute("d", d);
    svg.appendChild(pathEl);
  }
  return svg;
}

const ICON_PATHS = {
  bridge: [
    "M8 6a4 4 0 1 0 0 8",
    "M16 10a4 4 0 1 1 0 8",
    "M8 10h8",
    "M8 14h8",
  ],
  refresh: [
    "M21 12a9 9 0 1 1-2.64-6.36",
    "M21 3v6h-6",
  ],
  pulse: ["M3 12h4l3-7 4 14 3-7h4"],
  plus: ["M12 5v14", "M5 12h14"],
  send: ["M22 2L11 13", "M22 2l-7 20-4-9-9-4 20-7z"],
  copy: ["M8 8h12v12H8z", "M4 16V4h12"],
};

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) {
    el.className = className;
  }
  if (textContent !== undefined) {
    el.textContent = textContent;
  }
  return el;
}

function formatCompactNum(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }
  return String(value);
}

function calcCacheRate(usage: TokenUsageMetrics): number {
  if (usage.inputTokens <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((usage.cachedInputTokens / usage.inputTokens) * 100));
}

function formatClock(isoUtc: string): string {
  const parsed = new Date(isoUtc);
  if (Number.isNaN(parsed.getTime())) {
    return "--:--";
  }
  return parsed.toLocaleTimeString("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getCodexAccountTone(acc: AccountHealthEntry): {
  dotClass: string;
  tagClass: string;
  label: string;
} {
  if (!acc.isEnabled) return { dotClass: "status-dot", tagClass: "tag", label: "Tạm tắt" };
  if (!acc.hasAuthFile) return { dotClass: "status-dot warn", tagClass: "tag warn", label: "Chưa login" };
  if (acc.isAuthExpired || acc.liveProbeStatus === "AUTH_EXPIRED") {
    return { dotClass: "status-dot err", tagClass: "tag err", label: "Hết hạn 401" };
  }
  if (acc.isInCooldown || acc.liveProbeStatus === "RATE_LIMIT") {
    return { dotClass: "status-dot warn", tagClass: "tag warn", label: "Hết lượt 429" };
  }
  return { dotClass: "status-dot ok", tagClass: "tag ok", label: "Sẵn sàng" };
}

function getClaudeAccountTone(acc: ClaudeAccountHealthEntry): {
  dotClass: string;
  tagClass: string;
  label: string;
} {
  if (!acc.isEnabled) return { dotClass: "status-dot", tagClass: "tag", label: "Tạm tắt" };
  if (!acc.hasAuthState) return { dotClass: "status-dot warn", tagClass: "tag warn", label: "Chưa login" };
  if (acc.isAuthExpired || acc.liveProbeStatus === "AUTH_EXPIRED") {
    return { dotClass: "status-dot err", tagClass: "tag err", label: "Hết hạn 401" };
  }
  if (acc.isInCooldown || acc.liveProbeStatus === "RATE_LIMIT") {
    return { dotClass: "status-dot warn", tagClass: "tag warn", label: "Hết lượt 429" };
  }
  return {
    dotClass: "status-dot ok",
    tagClass: "tag ok",
    label: acc.usesEnvApiKey ? "API Key" : "Sẵn sàng",
  };
}

function getCompatProfileTone(p: OpenAiCompatPublicProfile): {
  dotClass: string;
  tagClass: string;
  label: string;
} {
  if (!p.isEnabled) return { dotClass: "status-dot", tagClass: "tag", label: "Tạm tắt" };
  if (p.liveProbeStatus === "AUTH_EXPIRED") {
    return { dotClass: "status-dot err", tagClass: "tag err", label: "Sai Key" };
  }
  if (p.liveProbeStatus === "RATE_LIMIT") {
    return { dotClass: "status-dot warn", tagClass: "tag warn", label: "429" };
  }
  if (p.liveProbeStatus === "ERROR") {
    return { dotClass: "status-dot err", tagClass: "tag err", label: "Lỗi mạng" };
  }
  const isLocal = p.preset === "ollama" || p.preset === "lmstudio";
  if (!isLocal && !p.hasApiKey) {
    return { dotClass: "status-dot warn", tagClass: "tag warn", label: "Thiếu Key" };
  }
  return {
    dotClass: "status-dot ok",
    tagClass: "tag ok",
    label: isLocal ? "Local" : "Sẵn sàng",
  };
}

function suggestNextAlias(existingAliases: string[], prefix: string): string {
  const set = new Set(existingAliases);
  for (let i = 2; i <= 20; i += 1) {
    const candidate = `${prefix}-${i}`;
    if (!set.has(candidate)) {
      return candidate;
    }
  }
  return `${prefix}-${existingAliases.length + 1}`;
}

function extractSnapshot(result: unknown): PanelSnapshotPayload | null {
  if (!result || typeof result !== "object") {
    return null;
  }
  const obj = result as {
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };

  const direct = obj.structuredContent as
    | (PanelSnapshotPayload & { snapshot?: PanelSnapshotPayload })
    | undefined;
  if (direct && Array.isArray(direct.accounts)) {
    return direct;
  }
  if (direct?.snapshot && Array.isArray(direct.snapshot.accounts)) {
    return direct.snapshot;
  }

  const firstText = obj.content?.find((item) => item.type === "text")?.text;
  if (firstText) {
    try {
      const parsed = JSON.parse(firstText) as PanelSnapshotPayload & {
        snapshot?: PanelSnapshotPayload;
      };
      if (Array.isArray(parsed.accounts)) {
        return parsed;
      }
      if (parsed.snapshot && Array.isArray(parsed.snapshot.accounts)) {
        return parsed.snapshot;
      }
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
  uiState.isBusy = true;
  renderApp();
  try {
    const response = await app.callServerTool({
      name: toolName,
      arguments: args,
    });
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
      if (fresh.activeProvider) {
        uiState.viewProvider = fresh.activeProvider;
      }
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
      uiState.banner = {
        text: `Đang mở đăng nhập cho '${loginStructured.alias}'. Hoàn tất trên trình duyệt rồi bấm Làm mới.`,
        isError: false,
      };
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

function getProviderMetaLine(snapshot: PanelSnapshotPayload): string {
  if (uiState.viewProvider === "claude") {
    const claude = snapshot.claude;
    const ver = claude?.binary?.detectedVersion ?? "Chưa cài Claude CLI";
    return `${claude?.defaultModel ?? "claude-sonnet-4-5"} · ${ver}`;
  }
  if (uiState.viewProvider === "openai-compat") {
    const compat = snapshot.openaiCompat;
    const active = compat?.profiles.find((p) => p.id === compat.activeProfileId);
    return active
      ? `${active.name} · ${active.defaultModel}`
      : "DeepSeek · OpenRouter · Groq · Ollama";
  }
  const versionText =
    snapshot.binary?.detectedVersion?.replace(/^codex-cli\s+/i, "v") ??
    "Chưa cài Codex CLI";
  return `${snapshot.defaultModel} · ${EFFORT_LABELS[snapshot.defaultReasoningEffort]} · ${versionText}`;
}

function renderTopBar(snapshot: PanelSnapshotPayload): HTMLElement {
  const bar = createEl("header", "topbar");
  const brand = createEl("div", "brand");

  const mark = createEl("div", "brand-mark");
  mark.appendChild(createSvgIcon(ICON_PATHS.bridge, 16));
  brand.appendChild(mark);

  const copy = createEl("div", "brand-copy");
  const titleRow = createEl("div", "brand-title-row");
  titleRow.append(
    createEl("h1", "brand-title", "Codex · Claude · AI Bridge"),
    createEl("span", "tag mono", "read-only")
  );
  copy.appendChild(titleRow);
  copy.appendChild(createEl("p", "brand-meta mono", getProviderMetaLine(snapshot)));
  brand.appendChild(copy);
  bar.appendChild(brand);

  const actions = createEl("div", "icon-actions");

  const refreshBtn = createEl(
    "button",
    uiState.isBusy ? "btn btn-icon is-spinning" : "btn btn-icon"
  );
  refreshBtn.title = "Làm mới trạng thái";
  refreshBtn.setAttribute("aria-label", "Làm mới trạng thái");
  refreshBtn.disabled = uiState.isBusy;
  refreshBtn.appendChild(createSvgIcon(ICON_PATHS.refresh, 15));
  refreshBtn.addEventListener("click", () => {
    void runAction("codex_accounts_status", { verify_live: false }, "Đã cập nhật trạng thái.");
  });

  const probeBtn = createEl("button", "btn btn-sm");
  probeBtn.title = "Kiểm tra kết nối sống tới các nhà cung cấp đang bật";
  probeBtn.disabled = uiState.isBusy;
  probeBtn.append(createSvgIcon(ICON_PATHS.pulse, 14), document.createTextNode("Kiểm tra"));
  probeBtn.addEventListener("click", () => {
    void runAction(
      "codex_accounts_status",
      { verify_live: true },
      "Đã kiểm tra kết nối sống các nhà cung cấp."
    );
  });

  actions.append(refreshBtn, probeBtn);
  bar.appendChild(actions);
  return bar;
}

function renderProviderBar(snapshot: PanelSnapshotPayload): HTMLElement {
  const bar = createEl("div", "provider-bar");
  bar.setAttribute("role", "tablist");
  bar.setAttribute("aria-label", "Chọn nhà cung cấp AI");

  const codexReady =
    Boolean(snapshot.binary) &&
    snapshot.accounts.some((a) => a.isEnabled && a.hasAuthFile && !a.isAuthExpired);
  const claudeReady =
    Boolean(snapshot.claude?.binary) &&
    Boolean(snapshot.claude?.accounts.some((a) => a.isEnabled && a.hasAuthState && !a.isAuthExpired));
  const compatReady = Boolean(
    snapshot.openaiCompat?.profiles.some(
      (p) => p.isEnabled && (p.hasApiKey || p.preset === "ollama" || p.preset === "lmstudio")
    )
  );

  const providers: Array<{ id: ProviderKind; label: string; dot: string }> = [
    { id: "codex", label: "OpenAI Codex", dot: codexReady ? "status-dot ok" : "status-dot warn" },
    { id: "claude", label: "Claude Code", dot: claudeReady ? "status-dot ok" : "status-dot" },
    { id: "openai-compat", label: "API / Ollama", dot: compatReady ? "status-dot ok" : "status-dot" },
  ];

  for (const item of providers) {
    const isActive = uiState.viewProvider === item.id;
    const btn = createEl("button", isActive ? "provider-btn active" : "provider-btn");
    btn.disabled = uiState.isBusy;
    btn.append(createEl("span", item.dot), document.createTextNode(item.label));
    btn.addEventListener("click", () => {
      uiState.viewProvider = item.id;
      uiState.isAddOpen = false;
      uiState.pendingLogin = null;
      void runAction(
        "provider_manage",
        { action: "set_active_provider", provider: item.id },
        `Đang dùng nhà cung cấp: ${item.label}.`
      );
    });
    bar.appendChild(btn);
  }
  return bar;
}

function renderOverviewCard(snapshot: PanelSnapshotPayload): HTMLElement {
  const overview = createEl("section", "overview-card");

  // Top 1-click account / profile switcher strip
  const strip = createEl("div", "account-bar");
  let usage: TokenUsageMetrics = snapshot.totalUsage;
  let totalCalls = snapshot.totalCalls;
  let readySub = "";
  let outSub = "Phản hồi sinh ra";

  if (uiState.viewProvider === "codex") {
    for (const acc of snapshot.accounts) {
      const tone = getCodexAccountTone(acc);
      const chip = createEl("button", acc.isActivePrimary ? "acc-chip active" : "acc-chip");
      chip.disabled = uiState.isBusy;
      chip.append(createEl("span", tone.dotClass), document.createTextNode(acc.alias));
      chip.addEventListener("click", () => {
        if (acc.isActivePrimary) {
          uiState.activeTab = "accounts";
          renderApp();
          return;
        }
        void runAction(
          "codex_account_manage",
          { action: "set_active", alias: acc.alias },
          `Đã chọn Codex '${acc.alias}'.`
        );
      });
      strip.appendChild(chip);
    }
    const readyCount = snapshot.accounts.filter(
      (a) => a.isEnabled && a.hasAuthFile && !a.isAuthExpired && !a.isInCooldown
    ).length;
    readySub = `${readyCount}/${snapshot.accounts.length} acc sẵn sàng`;
    if (usage.reasoningOutputTokens > 0) {
      outSub = `Reasoning ${formatCompactNum(usage.reasoningOutputTokens)}`;
    }
  } else if (uiState.viewProvider === "claude") {
    const claude = snapshot.claude;
    if (claude) {
      usage = claude.totalUsage;
      totalCalls = claude.totalCalls;
      for (const acc of claude.accounts) {
        const tone = getClaudeAccountTone(acc);
        const chip = createEl("button", acc.isActivePrimary ? "acc-chip active" : "acc-chip");
        chip.disabled = uiState.isBusy;
        chip.append(createEl("span", tone.dotClass), document.createTextNode(acc.alias));
        chip.addEventListener("click", () => {
          if (acc.isActivePrimary) {
            uiState.activeTab = "accounts";
            renderApp();
            return;
          }
          void runAction(
            "claude_account_manage",
            { action: "set_active", alias: acc.alias },
            `Đã chọn Claude '${acc.alias}'.`
          );
        });
        strip.appendChild(chip);
      }
      const readyCount = claude.accounts.filter(
        (a) => a.isEnabled && a.hasAuthState && !a.isAuthExpired && !a.isInCooldown
      ).length;
      readySub = `${readyCount}/${claude.accounts.length} acc sẵn sàng`;
      if (claude.totalCostUsd > 0) {
        outSub = `Chi phí ~$${claude.totalCostUsd.toFixed(4)}`;
      }
    }
  } else {
    const compat = snapshot.openaiCompat;
    if (compat) {
      usage = compat.totalUsage;
      totalCalls = compat.totalCalls;
      for (const p of compat.profiles) {
        const tone = getCompatProfileTone(p);
        const chip = createEl("button", p.isActive ? "acc-chip active" : "acc-chip");
        chip.disabled = uiState.isBusy;
        chip.append(createEl("span", tone.dotClass), document.createTextNode(p.name));
        chip.addEventListener("click", () => {
          if (p.isActive) {
            uiState.activeTab = "accounts";
            renderApp();
            return;
          }
          void runAction(
            "provider_manage",
            { action: "set_active_profile", profile_id: p.id },
            `Đã chọn API '${p.name}'.`
          );
        });
        strip.appendChild(chip);
      }
      if (compat.profiles.length === 0) {
        strip.appendChild(createEl("span", "field-hint", "Chưa có profile API"));
      }
      readySub = `${compat.profiles.length} profile API`;
    }
  }

  const addChip = createEl("button", "acc-chip add-chip");
  addChip.disabled = uiState.isBusy;
  addChip.append(
    createSvgIcon(ICON_PATHS.plus, 13),
    document.createTextNode(uiState.viewProvider === "openai-compat" ? "Thêm API" : "Thêm acc")
  );
  addChip.addEventListener("click", () => {
    uiState.activeTab = "accounts";
    uiState.isAddOpen = true;
    renderApp();
  });
  strip.appendChild(addChip);
  overview.appendChild(strip);

  // Metrics strip
  const metrics = createEl("div", "metrics-strip");
  const cachePct = calcCacheRate(usage);

  const inCell = createEl("div", "metric-cell");
  inCell.append(
    createEl("span", "metric-label", "Input tokens"),
    createEl("span", "metric-val mono", formatCompactNum(usage.inputTokens)),
    createEl("span", "metric-sub tabular", `Cache ${cachePct}% (${formatCompactNum(usage.cachedInputTokens)})`)
  );

  const outCell = createEl("div", "metric-cell");
  outCell.append(
    createEl("span", "metric-label", "Output tokens"),
    createEl("span", "metric-val mono", formatCompactNum(usage.outputTokens)),
    createEl("span", "metric-sub tabular", outSub)
  );

  const callCell = createEl("div", "metric-cell");
  callCell.append(
    createEl("span", "metric-label", "Lượt gọi"),
    createEl("span", "metric-val mono", String(totalCalls)),
    createEl("span", "metric-sub tabular", readySub)
  );

  metrics.append(inCell, outCell, callCell);
  overview.appendChild(metrics);

  const meter = createEl("div", "cache-meter");
  meter.title = `Prompt cache hit rate: ${cachePct}%`;
  const fill = createEl("div", "cache-meter-fill");
  fill.style.width = `${cachePct}%`;
  meter.appendChild(fill);
  overview.appendChild(meter);

  return overview;
}

function renderNavTabs(snapshot: PanelSnapshotPayload): HTMLElement {
  const nav = createEl("nav", "nav-tabs");
  const countAcc =
    uiState.viewProvider === "claude"
      ? (snapshot.claude?.accounts.length ?? 0)
      : uiState.viewProvider === "openai-compat"
        ? (snapshot.openaiCompat?.profiles.length ?? 0)
        : snapshot.accounts.length;

  const tabs: Array<{ id: ActiveTab; label: string; count?: number }> = [
    { id: "controls", label: "Điều khiển" },
    {
      id: "accounts",
      label: uiState.viewProvider === "openai-compat" ? "Cấu hình API" : "Tài khoản",
      count: countAcc,
    },
    { id: "activity", label: "Lịch sử", count: snapshot.recentActivity.length },
  ];

  for (const tab of tabs) {
    const btn = createEl(
      "button",
      uiState.activeTab === tab.id ? "tab-btn active" : "tab-btn"
    );
    btn.appendChild(document.createTextNode(tab.label));
    if (tab.count !== undefined) {
      btn.appendChild(createEl("span", "tab-count tabular", String(tab.count)));
    }
    btn.addEventListener("click", () => {
      uiState.activeTab = tab.id;
      renderApp();
    });
    nav.appendChild(btn);
  }
  return nav;
}

function renderQuickPromptBar(placeholder: string, prefixText: string): HTMLElement | null {
  if (!uiState.canSendMessage) {
    return null;
  }
  const promptRow = createEl("div", "prompt-bar");
  const input = createEl("input", "input-ctrl");
  input.placeholder = placeholder;
  const sendBtn = createEl("button", "btn btn-primary");
  sendBtn.disabled = uiState.isBusy;
  sendBtn.append(createSvgIcon(ICON_PATHS.send, 14), document.createTextNode("Gửi"));

  const sendNow = (): void => {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    void app.sendMessage({
      role: "user",
      content: [{ type: "text", text: `${prefixText}: ${text}` }],
    });
  };
  sendBtn.addEventListener("click", sendNow);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") sendNow();
  });
  promptRow.append(input, sendBtn);
  return promptRow;
}

function renderControlsTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = createEl("section", "panel-card");

  if (uiState.viewProvider === "codex") {
    if (!snapshot.binary) {
      const notice = createEl("div", "notice-box");
      notice.append(
        createEl("strong", undefined, "Chưa phát hiện OpenAI Codex CLI trên máy"),
        createEl("span", "mono", "npm install -g @openai/codex")
      );
      card.appendChild(notice);
    }

    const modelGroup = createEl("div", "field-group");
    const modelHead = createEl("div", "field-header");
    modelHead.append(
      createEl("label", "field-label", "Model OpenAI Codex mặc định"),
      createEl("span", "field-hint mono", snapshot.defaultModel)
    );
    modelGroup.appendChild(modelHead);

    const select = createEl("select", "select-ctrl");
    select.disabled = uiState.isBusy;
    for (const item of snapshot.availableModels) {
      const opt = document.createElement("option");
      opt.value = item.slug;
      opt.textContent = `${item.displayName} (${item.slug})`;
      select.appendChild(opt);
    }
    if (!snapshot.availableModels.some((item) => item.slug === snapshot.defaultModel)) {
      const customOpt = document.createElement("option");
      customOpt.value = snapshot.defaultModel;
      customOpt.textContent = snapshot.defaultModel;
      select.appendChild(customOpt);
    }
    select.value = snapshot.defaultModel;
    select.addEventListener("change", () => {
      void runAction(
        "codex_account_manage",
        {
          action: "set_default_model",
          model: select.value,
          reasoning_effort: snapshot.defaultReasoningEffort,
        },
        `Đã chọn model ${select.value}.`
      );
    });
    modelGroup.appendChild(select);

    const quickFavs = snapshot.availableModels.filter((item) =>
      CODEX_FAVORITES.includes(item.slug)
    );
    if (quickFavs.length > 0) {
      const favRow = createEl("div", "quick-models");
      for (const fav of quickFavs) {
        const btn = createEl(
          "button",
          fav.slug === snapshot.defaultModel ? "choice-btn active" : "choice-btn",
          fav.displayName
        );
        btn.disabled = uiState.isBusy;
        btn.addEventListener("click", () => {
          void runAction(
            "codex_account_manage",
            {
              action: "set_default_model",
              model: fav.slug,
              reasoning_effort: snapshot.defaultReasoningEffort,
            },
            `Đã chọn model ${fav.displayName}.`
          );
        });
        favRow.appendChild(btn);
      }
      modelGroup.appendChild(favRow);
    }
    card.appendChild(modelGroup);

    const activeModel = snapshot.availableModels.find(
      (item) => item.slug === snapshot.defaultModel
    );
    const efforts: ReasoningEffort[] = activeModel?.supportedEfforts ?? [
      "low",
      "medium",
      "high",
      "xhigh",
    ];
    const effortGroup = createEl("div", "field-group");
    const effortHead = createEl("div", "field-header");
    effortHead.append(
      createEl("span", "field-label", "Độ sâu suy luận"),
      createEl("span", "field-hint", "Low nhanh · High/Extra sâu")
    );
    effortGroup.appendChild(effortHead);
    const effortSeg = createEl("div", "segmented");
    for (const eff of efforts) {
      const itemBtn = createEl(
        "button",
        eff === snapshot.defaultReasoningEffort ? "seg-item active" : "seg-item",
        EFFORT_LABELS[eff]
      );
      itemBtn.disabled = uiState.isBusy;
      itemBtn.addEventListener("click", () => {
        void runAction(
          "codex_account_manage",
          {
            action: "set_default_model",
            model: snapshot.defaultModel,
            reasoning_effort: eff,
          },
          `Đã chuyển mức suy luận sang ${EFFORT_LABELS[eff]}.`
        );
      });
      effortSeg.appendChild(itemBtn);
    }
    effortGroup.appendChild(effortSeg);
    card.appendChild(effortGroup);

    const stratGroup = createEl("div", "field-group");
    const activeStrat =
      STRATEGY_ITEMS.find((s) => s.key === snapshot.routingStrategy) ?? STRATEGY_ITEMS[0]!;
    stratGroup.appendChild(createEl("span", "field-label", "Điều phối nhiều tài khoản Codex"));
    const stratSeg = createEl("div", "segmented nowrap-3");
    for (const strat of STRATEGY_ITEMS) {
      const btn = createEl(
        "button",
        strat.key === snapshot.routingStrategy ? "seg-item active" : "seg-item",
        strat.label
      );
      btn.disabled = uiState.isBusy;
      btn.addEventListener("click", () => {
        void runAction(
          "codex_account_manage",
          { action: "set_strategy", strategy: strat.key },
          `Đã chuyển chế độ Codex: ${strat.label}.`
        );
      });
      stratSeg.appendChild(btn);
    }
    stratGroup.append(stratSeg, createEl("span", "field-hint", activeStrat.hint));
    card.appendChild(stratGroup);

    const promptBar = renderQuickPromptBar(
      `Hỏi ${snapshot.defaultModel} (acc: ${snapshot.activePrimaryAccount})...`,
      `Dùng codex_ask (provider=codex, model=${snapshot.defaultModel}, effort=${snapshot.defaultReasoningEffort}, account=${snapshot.activePrimaryAccount})`
    );
    if (promptBar) card.appendChild(promptBar);
    return card;
  }

  if (uiState.viewProvider === "claude") {
    const claude = snapshot.claude!;
    if (!claude.binary) {
      const notice = createEl("div", "notice-box");
      notice.append(
        createEl("strong", undefined, "Chưa phát hiện Claude Code CLI trên máy"),
        createEl("span", "mono", "npm install -g @anthropic-ai/claude-code"),
        createEl(
          "span",
          "field-hint",
          "Sau khi cài, bấm tab Tài khoản để đăng nhập gói Claude Pro/Max/Team hoặc đặt ANTHROPIC_API_KEY."
        )
      );
      card.appendChild(notice);
    }

    const modelGroup = createEl("div", "field-group");
    const modelHead = createEl("div", "field-header");
    modelHead.append(
      createEl("label", "field-label", "Model Claude Code mặc định"),
      createEl("span", "field-hint mono", claude.defaultModel)
    );
    modelGroup.appendChild(modelHead);

    const select = createEl("select", "select-ctrl");
    select.disabled = uiState.isBusy;
    for (const item of claude.availableModels) {
      const opt = document.createElement("option");
      opt.value = item.slug;
      opt.textContent = `${item.displayName} (${item.slug})`;
      select.appendChild(opt);
    }
    select.value = claude.defaultModel;
    select.addEventListener("change", () => {
      void runAction(
        "claude_account_manage",
        { action: "set_default_model", model: select.value },
        `Đã chọn model Claude ${select.value}.`
      );
    });
    modelGroup.appendChild(select);

    const favRow = createEl("div", "quick-models");
    for (const item of claude.availableModels.filter((m) =>
      CLAUDE_FAVORITES.includes(m.slug)
    )) {
      const btn = createEl(
        "button",
        item.slug === claude.defaultModel ? "choice-btn active" : "choice-btn",
        item.displayName
      );
      btn.disabled = uiState.isBusy;
      btn.addEventListener("click", () => {
        void runAction(
          "claude_account_manage",
          { action: "set_default_model", model: item.slug },
          `Đã chọn model ${item.displayName}.`
        );
      });
      favRow.appendChild(btn);
    }
    modelGroup.appendChild(favRow);
    card.appendChild(modelGroup);

    const stratGroup = createEl("div", "field-group");
    const activeStrat =
      STRATEGY_ITEMS.find((s) => s.key === claude.routingStrategy) ?? STRATEGY_ITEMS[0]!;
    stratGroup.appendChild(createEl("span", "field-label", "Điều phối nhiều tài khoản Claude"));
    const stratSeg = createEl("div", "segmented nowrap-3");
    for (const strat of STRATEGY_ITEMS) {
      const btn = createEl(
        "button",
        strat.key === claude.routingStrategy ? "seg-item active" : "seg-item",
        strat.label
      );
      btn.disabled = uiState.isBusy;
      btn.addEventListener("click", () => {
        void runAction(
          "claude_account_manage",
          { action: "set_strategy", strategy: strat.key },
          `Đã chuyển chế độ Claude: ${strat.label}.`
        );
      });
      stratSeg.appendChild(btn);
    }
    stratGroup.append(stratSeg, createEl("span", "field-hint", activeStrat.hint));
    card.appendChild(stratGroup);

    const promptBar = renderQuickPromptBar(
      `Hỏi ${claude.defaultModel} (acc: ${claude.activePrimaryAccount})...`,
      `Dùng codex_ask (provider=claude, model=${claude.defaultModel}, account=${claude.activePrimaryAccount})`
    );
    if (promptBar) card.appendChild(promptBar);
    return card;
  }

  // OpenAI-Compatible Controls
  const compat = snapshot.openaiCompat!;
  const activeProfile = compat.profiles.find((p) => p.id === compat.activeProfileId);

  if (!activeProfile) {
    const notice = createEl("div", "notice-box");
    notice.append(
      createEl("strong", undefined, "Chưa thêm cấu hình API / Ollama nào"),
      createEl(
        "span",
        "field-hint",
        "Hỗ trợ DeepSeek, OpenRouter, Groq, xAI Grok, Ollama & LM Studio cục bộ (không cài thêm package)."
      )
    );
    const goAdd = createEl("button", "btn btn-primary", "Thêm cấu hình API ngay");
    goAdd.addEventListener("click", () => {
      uiState.activeTab = "accounts";
      uiState.isAddOpen = true;
      renderApp();
    });
    card.append(notice, goAdd);
    return card;
  }

  const profGroup = createEl("div", "field-group");
  const profHead = createEl("div", "field-header");
  profHead.append(
    createEl("label", "field-label", "Profile API đang dùng"),
    createEl("span", "field-hint mono", activeProfile.baseUrl)
  );
  profGroup.appendChild(profHead);

  const profSel = createEl("select", "select-ctrl");
  profSel.disabled = uiState.isBusy;
  for (const p of compat.profiles) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = `${p.name} — ${p.defaultModel}`;
    profSel.appendChild(opt);
  }
  profSel.value = activeProfile.id;
  profSel.addEventListener("change", () => {
    void runAction(
      "provider_manage",
      { action: "set_active_profile", profile_id: profSel.value },
      `Đã chuyển sang API '${profSel.value}'.`
    );
  });
  profGroup.appendChild(profSel);
  card.appendChild(profGroup);

  const modelGroup = createEl("div", "field-group");
  modelGroup.appendChild(createEl("label", "field-label", "Model mặc định của profile"));
  const modelRow = createEl("div", "prompt-bar");
  modelRow.style.borderTop = "none";
  modelRow.style.paddingTop = "0";
  const modelInput = createEl("input", "input-ctrl mono");
  modelInput.value = activeProfile.defaultModel;
  const saveModelBtn = createEl("button", "btn", "Lưu model");
  saveModelBtn.disabled = uiState.isBusy;
  saveModelBtn.addEventListener("click", () => {
    const nextModel = modelInput.value.trim();
    if (!nextModel) return;
    void runAction(
      "provider_manage",
      {
        action: "upsert_profile",
        profile_id: activeProfile.id,
        name: activeProfile.name,
        preset: activeProfile.preset,
        base_url: activeProfile.baseUrl,
        default_model: nextModel,
      },
      `Đã đổi model của ${activeProfile.name} sang ${nextModel}.`
    );
  });
  modelRow.append(modelInput, saveModelBtn);
  modelGroup.appendChild(modelRow);

  const presetDef = compat.presets.find((pr) => pr.id === activeProfile.preset);
  const suggestions =
    activeProfile.discoveredModels && activeProfile.discoveredModels.length > 0
      ? activeProfile.discoveredModels.slice(0, 6)
      : (presetDef?.suggestedModels ?? []);
  if (suggestions.length > 0) {
    const sugRow = createEl("div", "quick-models");
    for (const slug of suggestions) {
      const btn = createEl(
        "button",
        slug === activeProfile.defaultModel ? "choice-btn active mono" : "choice-btn mono",
        slug
      );
      btn.disabled = uiState.isBusy;
      btn.addEventListener("click", () => {
        void runAction(
          "provider_manage",
          {
            action: "upsert_profile",
            profile_id: activeProfile.id,
            name: activeProfile.name,
            preset: activeProfile.preset,
            base_url: activeProfile.baseUrl,
            default_model: slug,
          },
          `Đã chọn model ${slug}.`
        );
      });
      sugRow.appendChild(btn);
    }
    modelGroup.appendChild(sugRow);
  }
  card.appendChild(modelGroup);

  const promptBar = renderQuickPromptBar(
    `Hỏi ${activeProfile.defaultModel} (${activeProfile.name})...`,
    `Dùng codex_ask (provider=openai-compat, profile_id=${activeProfile.id}, model=${activeProfile.defaultModel})`
  );
  if (promptBar) card.appendChild(promptBar);
  return card;
}

function renderPendingLoginCallout(card: HTMLElement): void {
  if (!uiState.pendingLogin) return;
  const info = uiState.pendingLogin;
  const callout = createEl("div", "login-callout");
  callout.appendChild(
    createEl("span", "field-label", `Đang chờ đăng nhập cho '${info.alias}'`)
  );
  if (info.userCode) {
    callout.appendChild(createEl("div", "code-display", info.userCode));
  }
  callout.appendChild(createEl("span", "field-hint", info.instructions));
  if (info.verificationUrl) {
    callout.appendChild(createEl("div", "oauth-url-box", info.verificationUrl));
  }

  const btns = createEl("div", "acc-btn-group");
  if (info.verificationUrl) {
    const copyBtn = createEl("button", "btn btn-sm");
    copyBtn.append(createSvgIcon(ICON_PATHS.copy, 13), document.createTextNode("Sao chép link"));
    copyBtn.addEventListener("click", () => {
      if (navigator.clipboard) {
        void navigator.clipboard.writeText(info.verificationUrl!);
        uiState.banner = {
          text: "Đã sao chép link OAuth — dán vào Tab Ẩn danh để thêm tài khoản phụ.",
          isError: false,
        };
        renderApp();
      }
    });
    btns.appendChild(copyBtn);

    if (uiState.canOpenLinks) {
      const openBtn = createEl("button", "btn btn-sm btn-primary", "Mở link");
      openBtn.addEventListener("click", () => {
        void app.openLink({ url: info.verificationUrl! });
      });
      btns.appendChild(openBtn);
    }
  }
  const doneBtn = createEl("button", "btn btn-sm btn-ghost", "Đã xong, làm mới");
  doneBtn.addEventListener("click", () => {
    uiState.pendingLogin = null;
    void runAction("codex_accounts_status", { verify_live: false }, "Đã cập nhật trạng thái.");
  });
  btns.appendChild(doneBtn);
  callout.appendChild(btns);
  card.appendChild(callout);
}

function renderAccountsTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = createEl("section", "panel-card");

  if (uiState.viewProvider === "codex") {
    const head = createEl("div", "field-header");
    head.append(
      createEl("span", "field-label", "Dàn tài khoản OpenAI ChatGPT Codex"),
      createEl("span", "field-hint", "Cô lập theo CODEX_HOME")
    );
    card.appendChild(head);

    const rows = createEl("div", "account-rows");
    for (const acc of snapshot.accounts) {
      const tone = getCodexAccountTone(acc);
      const row = createEl("div", acc.isActivePrimary ? "acc-row is-primary" : "acc-row");
      const top = createEl("div", "acc-row-top");
      const idGroup = createEl("div", "acc-id");
      idGroup.append(
        createEl("span", tone.dotClass),
        createEl("span", "acc-name mono", acc.alias),
        createEl("span", tone.tagClass, tone.label)
      );
      if (acc.isActivePrimary) idGroup.appendChild(createEl("span", "tag ok", "Đang dùng"));
      top.append(idGroup, createEl("span", "field-hint", acc.label));
      row.appendChild(top);

      const cachePct = calcCacheRate(acc.tokenUsage);
      const stats = createEl("div", "acc-stats tabular");
      stats.append(
        createEl("span", undefined, `${acc.totalCalls} lượt`),
        createEl(
          "span",
          "mono",
          `${formatCompactNum(acc.tokenUsage.inputTokens)} in (${cachePct}%) · ${formatCompactNum(acc.tokenUsage.outputTokens)} out`
        )
      );
      if (acc.liveProbeDetail || acc.lastErrorSummary) {
        stats.appendChild(createEl("span", undefined, acc.liveProbeDetail ?? acc.lastErrorSummary ?? ""));
      }
      row.appendChild(stats);

      const actions = createEl("div", "acc-actions");
      const modelSel = createEl("select", "acc-model-select");
      modelSel.disabled = uiState.isBusy;
      const defOpt = document.createElement("option");
      defOpt.value = "__default__";
      defOpt.textContent = "Model: mặc định";
      modelSel.appendChild(defOpt);
      for (const m of snapshot.availableModels) {
        const opt = document.createElement("option");
        opt.value = m.slug;
        opt.textContent = m.displayName;
        modelSel.appendChild(opt);
      }
      modelSel.value = acc.preferredModel ?? "__default__";
      modelSel.addEventListener("change", () => {
        void runAction(
          "codex_account_manage",
          { action: "set_default_model", alias: acc.alias, model: modelSel.value },
          `Đã cập nhật model cho '${acc.alias}'.`
        );
      });
      actions.appendChild(modelSel);

      const btns = createEl("div", "acc-btn-group");
      if (!acc.isActivePrimary) {
        const useBtn = createEl("button", "btn btn-sm btn-primary", "Chọn dùng");
        useBtn.disabled = uiState.isBusy;
        useBtn.addEventListener("click", () => {
          void runAction(
            "codex_account_manage",
            { action: "set_active", alias: acc.alias },
            `Đã chọn '${acc.alias}'.`
          );
        });
        btns.appendChild(useBtn);
      }
      const loginBtn = createEl("button", "btn btn-sm", "Đăng nhập");
      loginBtn.disabled = uiState.isBusy;
      loginBtn.addEventListener("click", () => {
        void runAction("codex_account_manage", { action: "login_browser", alias: acc.alias });
      });
      btns.appendChild(loginBtn);

      if (acc.isInCooldown || acc.isAuthExpired) {
        const clearBtn = createEl("button", "btn btn-sm", "Gỡ nghỉ");
        clearBtn.disabled = uiState.isBusy;
        clearBtn.addEventListener("click", () => {
          void runAction(
            "codex_account_manage",
            { action: "clear_cooldown", alias: acc.alias },
            `Đã gỡ tạm nghỉ cho '${acc.alias}'.`
          );
        });
        btns.appendChild(clearBtn);
      }

      const toggleBtn = createEl("button", "btn btn-sm btn-ghost", acc.isEnabled ? "Tắt" : "Bật");
      toggleBtn.disabled = uiState.isBusy;
      toggleBtn.addEventListener("click", () => {
        void runAction(
          "codex_account_manage",
          { action: "toggle_account", alias: acc.alias, enabled: !acc.isEnabled },
          `Đã ${acc.isEnabled ? "tắt" : "bật"} '${acc.alias}'.`
        );
      });
      btns.appendChild(toggleBtn);

      if (acc.alias !== "default") {
        const rmBtn = createEl("button", "btn btn-sm btn-ghost btn-danger-text", "Gỡ");
        rmBtn.disabled = uiState.isBusy;
        rmBtn.addEventListener("click", () => {
          void runAction(
            "codex_account_manage",
            { action: "remove_account", alias: acc.alias },
            `Đã gỡ '${acc.alias}'.`
          );
        });
        btns.appendChild(rmBtn);
      }
      actions.appendChild(btns);
      row.appendChild(actions);
      rows.appendChild(row);
    }
    card.appendChild(rows);

    const nextAlias = suggestNextAlias(
      snapshot.accounts.map((a) => a.alias),
      "acc"
    );
    if (!uiState.isAddOpen) {
      const openAddBtn = createEl("button", "btn");
      openAddBtn.append(
        createSvgIcon(ICON_PATHS.plus, 14),
        document.createTextNode(`Thêm tài khoản Codex (${nextAlias})`)
      );
      openAddBtn.addEventListener("click", () => {
        uiState.isAddOpen = true;
        renderApp();
      });
      card.appendChild(openAddBtn);
    } else {
      const addBox = createEl("div", "add-box");
      const boxHead = createEl("div", "field-header");
      boxHead.appendChild(createEl("span", "field-label", "Thêm tài khoản ChatGPT phụ"));
      const closeBtn = createEl("button", "btn btn-ghost btn-sm", "Đóng");
      closeBtn.addEventListener("click", () => {
        uiState.isAddOpen = false;
        renderApp();
      });
      boxHead.appendChild(closeBtn);
      addBox.appendChild(boxHead);

      const grid = createEl("div", "form-2col");
      const aliasInput = createEl("input", "input-ctrl");
      aliasInput.value = nextAlias;
      aliasInput.placeholder = "Mã acc (vd: acc-2)";
      const labelInput = createEl("input", "input-ctrl");
      labelInput.placeholder = "Ghi chú (vd: Business 2)";
      grid.append(aliasInput, labelInput);
      addBox.appendChild(grid);

      const btnGroup = createEl("div", "acc-btn-group");
      const bBtn = createEl("button", "btn btn-primary", "Trình duyệt (Business)");
      bBtn.disabled = uiState.isBusy;
      bBtn.addEventListener("click", () => {
        if (!aliasInput.value.trim()) return;
        void runAction("codex_account_manage", {
          action: "login_browser",
          alias: aliasInput.value.trim(),
          label: labelInput.value.trim() || undefined,
        });
      });
      const dBtn = createEl("button", "btn", "Mã thiết bị (Plus)");
      dBtn.disabled = uiState.isBusy;
      dBtn.addEventListener("click", () => {
        if (!aliasInput.value.trim()) return;
        void runAction("codex_account_manage", {
          action: "login_device",
          alias: aliasInput.value.trim(),
          label: labelInput.value.trim() || undefined,
        });
      });
      btnGroup.append(bBtn, dBtn);
      addBox.appendChild(btnGroup);
      card.appendChild(addBox);
    }

    renderPendingLoginCallout(card);
    return card;
  }

  if (uiState.viewProvider === "claude") {
    const claude = snapshot.claude!;
    const head = createEl("div", "field-header");
    head.append(
      createEl("span", "field-label", "Dàn tài khoản Anthropic Claude Code"),
      createEl("span", "field-hint", "Cô lập theo CLAUDE_CONFIG_DIR")
    );
    card.appendChild(head);

    const rows = createEl("div", "account-rows");
    for (const acc of claude.accounts) {
      const tone = getClaudeAccountTone(acc);
      const row = createEl("div", acc.isActivePrimary ? "acc-row is-primary" : "acc-row");
      const top = createEl("div", "acc-row-top");
      const idGroup = createEl("div", "acc-id");
      idGroup.append(
        createEl("span", tone.dotClass),
        createEl("span", "acc-name mono", acc.alias),
        createEl("span", tone.tagClass, tone.label)
      );
      if (acc.isActivePrimary) idGroup.appendChild(createEl("span", "tag ok", "Đang dùng"));
      top.append(idGroup, createEl("span", "field-hint", acc.label));
      row.appendChild(top);

      const stats = createEl("div", "acc-stats tabular");
      stats.append(
        createEl("span", undefined, `${acc.totalCalls} lượt`),
        createEl(
          "span",
          "mono",
          `${formatCompactNum(acc.tokenUsage.inputTokens)} in · ${formatCompactNum(acc.tokenUsage.outputTokens)} out`
        )
      );
      if (acc.totalCostUsd > 0) {
        stats.appendChild(createEl("span", "mono", `$${acc.totalCostUsd.toFixed(4)}`));
      }
      if (acc.liveProbeDetail || acc.lastErrorSummary) {
        stats.appendChild(createEl("span", undefined, acc.liveProbeDetail ?? acc.lastErrorSummary ?? ""));
      }
      row.appendChild(stats);

      const actions = createEl("div", "acc-actions");
      const modelSel = createEl("select", "acc-model-select");
      modelSel.disabled = uiState.isBusy;
      const defOpt = document.createElement("option");
      defOpt.value = "__default__";
      defOpt.textContent = "Model: mặc định";
      modelSel.appendChild(defOpt);
      for (const m of claude.availableModels) {
        const opt = document.createElement("option");
        opt.value = m.slug;
        opt.textContent = m.displayName;
        modelSel.appendChild(opt);
      }
      modelSel.value = acc.preferredModel ?? "__default__";
      modelSel.addEventListener("change", () => {
        void runAction(
          "claude_account_manage",
          { action: "set_default_model", alias: acc.alias, model: modelSel.value },
          `Đã cập nhật model cho Claude '${acc.alias}'.`
        );
      });
      actions.appendChild(modelSel);

      const btns = createEl("div", "acc-btn-group");
      if (!acc.isActivePrimary) {
        const useBtn = createEl("button", "btn btn-sm btn-primary", "Chọn dùng");
        useBtn.disabled = uiState.isBusy;
        useBtn.addEventListener("click", () => {
          void runAction(
            "claude_account_manage",
            { action: "set_active", alias: acc.alias },
            `Đã chọn Claude '${acc.alias}'.`
          );
        });
        btns.appendChild(useBtn);
      }
      const loginBtn = createEl("button", "btn btn-sm", "Đăng nhập");
      loginBtn.disabled = uiState.isBusy || !claude.binary;
      loginBtn.addEventListener("click", () => {
        void runAction("claude_account_manage", { action: "login_browser", alias: acc.alias });
      });
      btns.appendChild(loginBtn);

      if (acc.isInCooldown || acc.isAuthExpired) {
        const clearBtn = createEl("button", "btn btn-sm", "Gỡ nghỉ");
        clearBtn.disabled = uiState.isBusy;
        clearBtn.addEventListener("click", () => {
          void runAction(
            "claude_account_manage",
            { action: "clear_cooldown", alias: acc.alias },
            `Đã gỡ tạm nghỉ Claude '${acc.alias}'.`
          );
        });
        btns.appendChild(clearBtn);
      }

      const toggleBtn = createEl("button", "btn btn-sm btn-ghost", acc.isEnabled ? "Tắt" : "Bật");
      toggleBtn.disabled = uiState.isBusy;
      toggleBtn.addEventListener("click", () => {
        void runAction(
          "claude_account_manage",
          { action: "toggle_account", alias: acc.alias, enabled: !acc.isEnabled },
          `Đã ${acc.isEnabled ? "tắt" : "bật"} Claude '${acc.alias}'.`
        );
      });
      btns.appendChild(toggleBtn);

      if (acc.alias !== "default") {
        const rmBtn = createEl("button", "btn btn-sm btn-ghost btn-danger-text", "Gỡ");
        rmBtn.disabled = uiState.isBusy;
        rmBtn.addEventListener("click", () => {
          void runAction(
            "claude_account_manage",
            { action: "remove_account", alias: acc.alias },
            `Đã gỡ Claude '${acc.alias}'.`
          );
        });
        btns.appendChild(rmBtn);
      }
      actions.appendChild(btns);
      row.appendChild(actions);
      rows.appendChild(row);
    }
    card.appendChild(rows);

    const nextClaude = suggestNextAlias(
      claude.accounts.map((a) => a.alias),
      "claude"
    );
    if (!uiState.isAddOpen) {
      const addBtn = createEl("button", "btn");
      addBtn.append(
        createSvgIcon(ICON_PATHS.plus, 14),
        document.createTextNode(`Thêm tài khoản Claude (${nextClaude})`)
      );
      addBtn.addEventListener("click", () => {
        uiState.isAddOpen = true;
        renderApp();
      });
      card.appendChild(addBtn);
    } else {
      const addBox = createEl("div", "add-box");
      const boxHead = createEl("div", "field-header");
      boxHead.appendChild(createEl("span", "field-label", "Thêm tài khoản Claude phụ"));
      const closeBtn = createEl("button", "btn btn-ghost btn-sm", "Đóng");
      closeBtn.addEventListener("click", () => {
        uiState.isAddOpen = false;
        renderApp();
      });
      boxHead.appendChild(closeBtn);
      addBox.appendChild(boxHead);

      const grid = createEl("div", "form-2col");
      const aliasInput = createEl("input", "input-ctrl");
      aliasInput.value = nextClaude;
      const labelInput = createEl("input", "input-ctrl");
      labelInput.placeholder = "Ghi chú (vd: Claude Pro 2)";
      grid.append(aliasInput, labelInput);
      addBox.appendChild(grid);

      const loginNewBtn = createEl("button", "btn btn-primary", "Mở claude auth login");
      loginNewBtn.disabled = uiState.isBusy || !claude.binary;
      loginNewBtn.addEventListener("click", () => {
        if (!aliasInput.value.trim()) return;
        void runAction("claude_account_manage", {
          action: "login_browser",
          alias: aliasInput.value.trim(),
          label: labelInput.value.trim() || undefined,
        });
      });
      addBox.appendChild(loginNewBtn);
      card.appendChild(addBox);
    }

    renderPendingLoginCallout(card);
    return card;
  }

  // OpenAI-Compatible Profiles Management
  const compat = snapshot.openaiCompat!;
  const head = createEl("div", "field-header");
  head.append(
    createEl("span", "field-label", "OpenAI-Compatible API & Local LLM"),
    createEl("span", "field-hint", "Key lưu cục bộ (khuyên dùng biến môi trường)")
  );
  card.appendChild(head);

  if (compat.profiles.length > 0) {
    const rows = createEl("div", "account-rows");
    for (const p of compat.profiles) {
      const tone = getCompatProfileTone(p);
      const row = createEl("div", p.isActive ? "acc-row is-primary" : "acc-row");
      const top = createEl("div", "acc-row-top");
      const idGroup = createEl("div", "acc-id");
      idGroup.append(
        createEl("span", tone.dotClass),
        createEl("span", "acc-name", p.name),
        createEl("span", tone.tagClass, tone.label)
      );
      if (p.isActive) idGroup.appendChild(createEl("span", "tag ok", "Đang dùng"));
      top.append(idGroup, createEl("span", "field-hint mono", p.defaultModel));
      row.appendChild(top);

      const stats = createEl("div", "acc-stats tabular");
      stats.append(
        createEl("span", "mono", p.baseUrl),
        createEl(
          "span",
          "mono",
          p.apiKeyMasked
            ? `Key: ${p.apiKeyMasked} (${p.apiKeySource})`
            : p.apiKeyEnvVar
              ? `Env: ${p.apiKeyEnvVar}`
              : "Không cần key"
        )
      );
      if (p.liveProbeDetail || p.lastErrorSummary) {
        stats.appendChild(createEl("span", undefined, p.liveProbeDetail ?? p.lastErrorSummary ?? ""));
      }
      row.appendChild(stats);

      const actions = createEl("div", "acc-actions");
      actions.appendChild(
        createEl(
          "span",
          "field-hint mono",
          `${p.totalCalls} lượt · ${formatCompactNum(p.tokenUsage.inputTokens)} in · ${formatCompactNum(p.tokenUsage.outputTokens)} out`
        )
      );
      const btns = createEl("div", "acc-btn-group");
      if (!p.isActive) {
        const useBtn = createEl("button", "btn btn-sm btn-primary", "Chọn dùng");
        useBtn.disabled = uiState.isBusy;
        useBtn.addEventListener("click", () => {
          void runAction(
            "provider_manage",
            { action: "set_active_profile", profile_id: p.id },
            `Đã chọn '${p.name}'.`
          );
        });
        btns.appendChild(useBtn);
      }
      const probeBtn = createEl("button", "btn btn-sm", "Test");
      probeBtn.disabled = uiState.isBusy;
      probeBtn.addEventListener("click", () => {
        void runAction(
          "provider_manage",
          { action: "probe_profile", profile_id: p.id },
          `Đã kiểm tra kết nối '${p.name}'.`
        );
      });
      btns.appendChild(probeBtn);

      const rmBtn = createEl("button", "btn btn-sm btn-ghost btn-danger-text", "Xóa");
      rmBtn.disabled = uiState.isBusy;
      rmBtn.addEventListener("click", () => {
        void runAction(
          "provider_manage",
          { action: "remove_profile", profile_id: p.id },
          `Đã xóa '${p.name}'.`
        );
      });
      btns.appendChild(rmBtn);
      actions.appendChild(btns);
      row.appendChild(actions);
      rows.appendChild(row);
    }
    card.appendChild(rows);
  }

  // Add / Update API profile box with 1-click presets
  if (!uiState.isAddOpen && compat.profiles.length > 0) {
    const openBtn = createEl("button", "btn");
    openBtn.append(
      createSvgIcon(ICON_PATHS.plus, 14),
      document.createTextNode("Thêm DeepSeek / OpenRouter / Groq / Ollama")
    );
    openBtn.addEventListener("click", () => {
      uiState.isAddOpen = true;
      renderApp();
    });
    card.appendChild(openBtn);
  } else {
    const addBox = createEl("div", "add-box");
    const boxHead = createEl("div", "field-header");
    boxHead.appendChild(createEl("span", "field-label", "Thêm nhanh theo mẫu có sẵn"));
    if (compat.profiles.length > 0) {
      const closeBtn = createEl("button", "btn btn-ghost btn-sm", "Đóng");
      closeBtn.addEventListener("click", () => {
        uiState.isAddOpen = false;
        renderApp();
      });
      boxHead.appendChild(closeBtn);
    }
    addBox.appendChild(boxHead);

    const presetRow = createEl("div", "preset-row");
    for (const pr of compat.presets) {
      const pBtn = createEl(
        "button",
        uiState.compatDraft.preset === pr.id ? "choice-btn active" : "choice-btn",
        pr.name
      );
      pBtn.addEventListener("click", () => {
        applyPresetToDraft(pr);
        renderApp();
      });
      presetRow.appendChild(pBtn);
    }
    addBox.appendChild(presetRow);

    const row1 = createEl("div", "form-2col");
    const idInput = createEl("input", "input-ctrl mono");
    idInput.value = uiState.compatDraft.id;
    idInput.placeholder = "Mã profile (vd: deepseek)";
    idInput.addEventListener("input", () => {
      uiState.compatDraft.id = idInput.value;
    });
    const nameInput = createEl("input", "input-ctrl");
    nameInput.value = uiState.compatDraft.name;
    nameInput.placeholder = "Tên hiển thị";
    nameInput.addEventListener("input", () => {
      uiState.compatDraft.name = nameInput.value;
    });
    row1.append(idInput, nameInput);
    addBox.appendChild(row1);

    const urlInput = createEl("input", "input-ctrl mono");
    urlInput.value = uiState.compatDraft.baseUrl;
    urlInput.placeholder = "https://api.deepseek.com/v1 (hoặc http://127.0.0.1:11434/v1)";
    urlInput.addEventListener("input", () => {
      uiState.compatDraft.baseUrl = urlInput.value;
    });
    addBox.appendChild(urlInput);

    const row2 = createEl("div", "form-2col");
    const modelInput = createEl("input", "input-ctrl mono");
    modelInput.value = uiState.compatDraft.defaultModel;
    modelInput.placeholder = "Mã model (vd: deepseek-reasoner)";
    modelInput.addEventListener("input", () => {
      uiState.compatDraft.defaultModel = modelInput.value;
    });
    const envInput = createEl("input", "input-ctrl mono");
    envInput.value = uiState.compatDraft.apiKeyEnvVar;
    envInput.placeholder = "Biến môi trường (vd: DEEPSEEK_API_KEY)";
    envInput.addEventListener("input", () => {
      uiState.compatDraft.apiKeyEnvVar = envInput.value;
    });
    row2.append(modelInput, envInput);
    addBox.appendChild(row2);

    const keyInput = createEl("input", "input-ctrl mono");
    keyInput.type = "password";
    keyInput.value = uiState.compatDraft.apiKey;
    keyInput.placeholder = "API Key (bỏ trống nếu dùng biến môi trường hoặc Ollama local)";
    keyInput.addEventListener("input", () => {
      uiState.compatDraft.apiKey = keyInput.value;
    });
    addBox.appendChild(keyInput);

    const saveBtn = createEl("button", "btn btn-primary", "Lưu cấu hình API");
    saveBtn.disabled = uiState.isBusy;
    saveBtn.addEventListener("click", () => {
      const d = uiState.compatDraft;
      if (!d.id.trim() || !d.baseUrl.trim() || !d.defaultModel.trim()) {
        uiState.banner = {
          text: "Cần nhập đủ Mã profile, Base URL và Model mặc định.",
          isError: true,
        };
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
        `Đã lưu cấu hình API '${d.name || d.id}'.`
      ).then((ok) => {
        if (ok) {
          uiState.compatDraft.apiKey = "";
          uiState.isAddOpen = false;
          renderApp();
        }
      });
    });
    addBox.appendChild(saveBtn);
    card.appendChild(addBox);
  }

  return card;
}

function applyPresetToDraft(preset: OpenAiCompatPreset): void {
  uiState.compatDraft = {
    id: preset.id === "custom" ? "custom-api" : preset.id,
    name: preset.name,
    preset: preset.id,
    baseUrl: preset.baseUrl,
    defaultModel: preset.defaultModel,
    apiKey: "",
    apiKeyEnvVar: preset.envVarName ?? "",
  };
}

function renderActivityTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = createEl("section", "panel-card");

  const head = createEl("div", "field-header");
  head.appendChild(createEl("span", "field-label", "Lịch sử tiêu thụ Token đa nhà cung cấp"));
  const resetBtn = createEl("button", "btn btn-sm btn-ghost", "Đặt lại tất cả");
  resetBtn.disabled = uiState.isBusy;
  resetBtn.addEventListener("click", () => {
    void runAction(
      "provider_manage",
      { action: "reset_stats" },
      "Đã đặt lại toàn bộ bộ đếm token và lịch sử."
    );
  });
  head.appendChild(resetBtn);
  card.appendChild(head);

  if (snapshot.recentActivity.length === 0) {
    card.appendChild(
      createEl(
        "div",
        "empty-state",
        "Chưa có lượt gọi nào. Bấm Kiểm tra ở góc trên hoặc gửi câu hỏi để ghi nhận token."
      )
    );
    return card;
  }

  const list = createEl("div", "log-list");
  for (const row of snapshot.recentActivity.slice(0, 15)) {
    const item = createEl("div", "log-row");
    const cachePct = calcCacheRate(row.usage);
    const providerTag =
      row.provider === "claude"
        ? "claude"
        : row.provider === "openai-compat"
          ? "api"
          : "codex";

    item.appendChild(createEl("span", "mono field-hint", formatClock(row.timestampUtc)));

    const main = createEl("div", "log-main");
    const costLabel =
      typeof row.costUsd === "number" && row.costUsd > 0
        ? ` · $${row.costUsd.toFixed(4)}`
        : "";
    main.append(
      createEl("span", "log-title mono", `[${providerTag}] ${row.accountAlias} · ${row.model}`),
      createEl(
        "span",
        "log-sub mono",
        `${formatCompactNum(row.usage.inputTokens)} in (${cachePct}% cache) · ${formatCompactNum(row.usage.outputTokens)} out${costLabel}`
      )
    );
    item.appendChild(main);

    const right = createEl("div", "log-right");
    right.append(
      createEl("span", "log-sub mono", `${(row.durationMs / 1000).toFixed(1)}s`),
      createEl("span", row.status === "OK" ? "tag ok" : "tag err", row.status)
    );
    item.appendChild(right);
    list.appendChild(item);
  }
  card.appendChild(list);
  return card;
}

function renderApp(): void {
  const root = document.getElementById("app");
  if (!root) return;
  root.replaceChildren();

  if (uiState.banner) {
    const bannerEl = createEl(
      "div",
      uiState.banner.isError ? "banner error" : "banner"
    );
    bannerEl.appendChild(createEl("span", undefined, uiState.banner.text));
    const closeBtn = createEl("button", "btn btn-ghost btn-sm", "Đóng");
    closeBtn.addEventListener("click", () => {
      uiState.banner = null;
      renderApp();
    });
    bannerEl.appendChild(closeBtn);
    root.appendChild(bannerEl);
  }

  if (!uiState.snapshot) {
    root.appendChild(createEl("div", "loading-box", "Đang tải AI Model Bridge..."));
    return;
  }

  root.appendChild(renderTopBar(uiState.snapshot));
  root.appendChild(renderProviderBar(uiState.snapshot));
  root.appendChild(renderOverviewCard(uiState.snapshot));
  root.appendChild(renderNavTabs(uiState.snapshot));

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
    if (parsed.activeProvider) {
      uiState.viewProvider = parsed.activeProvider;
    }
    renderApp();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function initPanel(): Promise<void> {
  try {
    await app.connect();
    const hostContext = app.getHostContext();
    if (hostContext?.theme) applyDocumentTheme(hostContext.theme);
    if (hostContext?.styles?.variables) applyHostStyleVariables(hostContext.styles.variables);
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
      text: `Không kết nối được với Antigravity host: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
    renderApp();
  }
}

void initPanel();
