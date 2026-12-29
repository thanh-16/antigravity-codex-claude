import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  AccountHealthEntry,
  LoginLaunchResult,
  PanelSnapshotPayload,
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
    hint: "Hết hạn mức 429 hoặc 401 ở acc hiện tại sẽ tự chuyển sang acc kế tiếp trong cùng câu hỏi.",
  },
  {
    key: "round-robin",
    label: "Xoay vòng",
    hint: "Chia đều lần lượt từng câu hỏi qua tất cả các tài khoản đã đăng nhập.",
  },
  {
    key: "pinned",
    label: "Cố định",
    hint: "Chỉ dùng đúng tài khoản bạn đang chọn trên thanh đỉnh, không tự nhảy sang acc khác.",
  },
];

const FAVORITE_SLUGS = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"];

interface UiState {
  snapshot: PanelSnapshotPayload | null;
  activeTab: ActiveTab;
  isBusy: boolean;
  banner: { text: string; isError: boolean } | null;
  pendingLogin: LoginLaunchResult | null;
  isAddOpen: boolean;
  canSendMessage: boolean;
  canOpenLinks: boolean;
}

const uiState: UiState = {
  snapshot: null,
  activeTab: "controls",
  isBusy: false,
  banner: null,
  pendingLogin: null,
  isAddOpen: false,
  canSendMessage: false,
  canOpenLinks: false,
};

const app = new App({ name: "chatgpt-codex-panel", version: "1.2.0" }, {});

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
  copy: [
    "M8 8h12v12H8z",
    "M4 16V4h12",
  ],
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

function getAccountTone(acc: AccountHealthEntry): {
  dotClass: string;
  tagClass: string;
  label: string;
} {
  if (!acc.isEnabled) {
    return { dotClass: "status-dot", tagClass: "tag", label: "Tạm tắt" };
  }
  if (!acc.hasAuthFile) {
    return { dotClass: "status-dot warn", tagClass: "tag warn", label: "Chưa login" };
  }
  if (acc.isAuthExpired || acc.liveProbeStatus === "AUTH_EXPIRED") {
    return { dotClass: "status-dot err", tagClass: "tag err", label: "Hết hạn 401" };
  }
  if (acc.isInCooldown || acc.liveProbeStatus === "RATE_LIMIT") {
    return { dotClass: "status-dot warn", tagClass: "tag warn", label: "Hết lượt 429" };
  }
  return { dotClass: "status-dot ok", tagClass: "tag ok", label: "Sẵn sàng" };
}

function suggestNextAlias(accounts: AccountHealthEntry[]): string {
  const existing = new Set(accounts.map((acc) => acc.alias));
  for (let idx = 2; idx <= 20; idx += 1) {
    const candidate = `acc-${idx}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  return `acc-${accounts.length + 1}`;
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
): Promise<void> {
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
      return;
    }

    const fresh = extractSnapshot(response);
    if (fresh) {
      uiState.snapshot = fresh;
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
  } catch (err: unknown) {
    uiState.banner = {
      text: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  } finally {
    uiState.isBusy = false;
    renderApp();
  }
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
    createEl("h1", "brand-title", "ChatGPT & Codex"),
    createEl("span", "tag mono", "read-only")
  );
  copy.appendChild(titleRow);
  const versionText = snapshot.binary.detectedVersion?.replace(/^codex-cli\s+/i, "v") ?? "Codex";
  copy.appendChild(
    createEl(
      "p",
      "brand-meta mono",
      `${snapshot.defaultModel} · ${EFFORT_LABELS[snapshot.defaultReasoningEffort]} · ${versionText}`
    )
  );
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
    void runAction("codex_accounts_status", { verify_live: false }, "Đã cập nhật dữ liệu mới nhất.");
  });

  const probeBtn = createEl("button", "btn btn-sm");
  probeBtn.title = "Kiểm tra kết nối sống tới OpenAI cho dàn tài khoản";
  probeBtn.disabled = uiState.isBusy;
  probeBtn.append(createSvgIcon(ICON_PATHS.pulse, 14), document.createTextNode("Kiểm tra"));
  probeBtn.addEventListener("click", () => {
    void runAction(
      "codex_accounts_status",
      { verify_live: true },
      "Đã hoàn tất kiểm tra kết nối trực tiếp tới OpenAI."
    );
  });

  actions.append(refreshBtn, probeBtn);
  bar.appendChild(actions);
  return bar;
}

function renderQuickAccountBar(snapshot: PanelSnapshotPayload): HTMLElement {
  const strip = createEl("div", "account-bar");
  strip.setAttribute("role", "group");
  strip.setAttribute("aria-label", "Chuyển nhanh tài khoản ChatGPT");

  for (const acc of snapshot.accounts) {
    const tone = getAccountTone(acc);
    const chip = createEl("button", acc.isActivePrimary ? "acc-chip active" : "acc-chip");
    chip.disabled = uiState.isBusy;
    chip.title = `${acc.label} (${tone.label}) — bấm để chọn dùng ngay`;
    chip.append(
      createEl("span", tone.dotClass),
      document.createTextNode(acc.alias)
    );
    chip.addEventListener("click", () => {
      if (acc.isActivePrimary) {
        uiState.activeTab = "accounts";
        renderApp();
        return;
      }
      void runAction(
        "codex_account_manage",
        { action: "set_active", alias: acc.alias },
        `Đã chuyển sang dùng tài khoản '${acc.alias}'.`
      );
    });
    strip.appendChild(chip);
  }

  const addChip = createEl("button", "acc-chip add-chip");
  addChip.disabled = uiState.isBusy;
  addChip.append(createSvgIcon(ICON_PATHS.plus, 13), document.createTextNode("Thêm acc"));
  addChip.addEventListener("click", () => {
    uiState.activeTab = "accounts";
    uiState.isAddOpen = true;
    renderApp();
  });
  strip.appendChild(addChip);

  return strip;
}

function renderMetricsStrip(snapshot: PanelSnapshotPayload): HTMLElement {
  const strip = createEl("section", "metrics-strip");
  const usage = snapshot.totalUsage;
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
    createEl(
      "span",
      "metric-sub tabular",
      usage.reasoningOutputTokens > 0
        ? `Reasoning ${formatCompactNum(usage.reasoningOutputTokens)}`
        : "Phản hồi sinh ra"
    )
  );

  const callCell = createEl("div", "metric-cell");
  const readyCount = snapshot.accounts.filter(
    (acc) => acc.isEnabled && acc.hasAuthFile && !acc.isAuthExpired && !acc.isInCooldown
  ).length;
  callCell.append(
    createEl("span", "metric-label", "Lượt gọi · Sẵn sàng"),
    createEl("span", "metric-val mono", String(snapshot.totalCalls)),
    createEl("span", "metric-sub tabular", `${readyCount}/${snapshot.accounts.length} acc sẵn sàng`)
  );

  strip.append(inCell, outCell, callCell);
  return strip;
}

function renderOverviewCard(snapshot: PanelSnapshotPayload): HTMLElement {
  const overview = createEl("section", "overview-card");
  overview.appendChild(renderQuickAccountBar(snapshot));
  overview.appendChild(renderMetricsStrip(snapshot));

  const cachePct = calcCacheRate(snapshot.totalUsage);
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
  const tabs: Array<{ id: ActiveTab; label: string; count?: number }> = [
    { id: "controls", label: "Điều khiển" },
    { id: "accounts", label: "Tài khoản", count: snapshot.accounts.length },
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

function renderControlsTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = createEl("section", "panel-card");

  // 1. Model picker (compact select + 3 quick favorite chips)
  const modelGroup = createEl("div", "field-group");
  const modelHead = createEl("div", "field-header");
  modelHead.append(
    createEl("label", "field-label", "Model ChatGPT mặc định"),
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
    FAVORITE_SLUGS.includes(item.slug)
  );
  if (quickFavs.length > 0) {
    const favRow = createEl("div", "quick-models");
    for (const fav of quickFavs) {
      const isSelected = fav.slug === snapshot.defaultModel;
      const btn = createEl(
        "button",
        isSelected ? "choice-btn active" : "choice-btn",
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

  // 2. Reasoning effort segmented bar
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

  // 3. Multi-account routing strategy
  const stratGroup = createEl("div", "field-group");
  const activeStratObj =
    STRATEGY_ITEMS.find((item) => item.key === snapshot.routingStrategy) ??
    STRATEGY_ITEMS[0]!;
  const stratHead = createEl("div", "field-header");
  stratHead.appendChild(createEl("span", "field-label", "Điều phối khi dùng nhiều tài khoản"));
  stratGroup.appendChild(stratHead);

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
        `Đã chuyển chế độ sang: ${strat.label}.`
      );
    });
    stratSeg.appendChild(btn);
  }
  stratGroup.appendChild(stratSeg);
  stratGroup.appendChild(createEl("span", "field-hint", activeStratObj.hint));
  card.appendChild(stratGroup);

  // 4. Optional quick ask bar (only when host supports sending messages)
  if (uiState.canSendMessage) {
    const promptRow = createEl("div", "prompt-bar");
    const input = createEl("input", "input-ctrl");
    input.placeholder = `Hỏi ${snapshot.defaultModel} (acc: ${snapshot.activePrimaryAccount})...`;
    const sendBtn = createEl("button", "btn btn-primary");
    sendBtn.disabled = uiState.isBusy;
    sendBtn.append(createSvgIcon(ICON_PATHS.send, 14), document.createTextNode("Gửi"));

    const sendNow = (): void => {
      const text = input.value.trim();
      if (!text) {
        return;
      }
      input.value = "";
      void app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `Dùng ChatGPT (${snapshot.defaultModel}, mức ${snapshot.defaultReasoningEffort}, tài khoản ${snapshot.activePrimaryAccount}): ${text}`,
          },
        ],
      });
    };

    sendBtn.addEventListener("click", sendNow);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        sendNow();
      }
    });
    promptRow.append(input, sendBtn);
    card.appendChild(promptRow);
  }

  return card;
}

function renderAccountsTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = createEl("section", "panel-card");

  const head = createEl("div", "field-header");
  head.append(
    createEl("span", "field-label", "Dàn tài khoản ChatGPT đã đăng nhập sẵn"),
    createEl("span", "field-hint", "Cô lập riêng từng thư mục phiên")
  );
  card.appendChild(head);

  const rows = createEl("div", "account-rows");
  for (const acc of snapshot.accounts) {
    const tone = getAccountTone(acc);
    const row = createEl("div", acc.isActivePrimary ? "acc-row is-primary" : "acc-row");

    const top = createEl("div", "acc-row-top");
    const idGroup = createEl("div", "acc-id");
    idGroup.append(
      createEl("span", tone.dotClass),
      createEl("span", "acc-name mono", acc.alias),
      createEl("span", tone.tagClass, tone.label)
    );
    if (acc.isActivePrimary) {
      idGroup.appendChild(createEl("span", "tag ok", "Đang dùng"));
    }
    top.appendChild(idGroup);
    top.appendChild(createEl("span", "field-hint", acc.label));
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
    if (acc.liveProbeDetail) {
      stats.appendChild(createEl("span", undefined, acc.liveProbeDetail));
    } else if (acc.lastErrorSummary) {
      stats.appendChild(createEl("span", undefined, acc.lastErrorSummary));
    }
    row.appendChild(stats);

    const actions = createEl("div", "acc-actions");

    const modelSel = createEl("select", "acc-model-select");
    modelSel.disabled = uiState.isBusy;
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "__default__";
    defaultOpt.textContent = `Model: mặc định`;
    modelSel.appendChild(defaultOpt);
    for (const modelInfo of snapshot.availableModels) {
      const opt = document.createElement("option");
      opt.value = modelInfo.slug;
      opt.textContent = modelInfo.displayName;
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
          `Đã chuyển sang dùng '${acc.alias}'.`
        );
      });
      btns.appendChild(useBtn);
    }

    const loginBtn = createEl("button", "btn btn-sm", "Đăng nhập");
    loginBtn.disabled = uiState.isBusy;
    loginBtn.addEventListener("click", () => {
      void runAction("codex_account_manage", {
        action: "login_browser",
        alias: acc.alias,
      });
    });
    btns.appendChild(loginBtn);

    if (acc.isInCooldown || acc.isAuthExpired) {
      const clearBtn = createEl("button", "btn btn-sm", "Gỡ nghỉ");
      clearBtn.disabled = uiState.isBusy;
      clearBtn.addEventListener("click", () => {
        void runAction(
          "codex_account_manage",
          { action: "clear_cooldown", alias: acc.alias },
          `Đã gỡ trạng thái tạm nghỉ cho '${acc.alias}'.`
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
          `Đã gỡ tài khoản '${acc.alias}'.`
        );
      });
      btns.appendChild(rmBtn);
    }

    actions.appendChild(btns);
    row.appendChild(actions);
    rows.appendChild(row);
  }
  card.appendChild(rows);

  // Add new account box (always reachable in 1 click)
  if (!uiState.isAddOpen) {
    const openAddBtn = createEl("button", "btn");
    openAddBtn.append(
      createSvgIcon(ICON_PATHS.plus, 14),
      document.createTextNode(`Thêm tài khoản mới (${suggestNextAlias(snapshot.accounts)})`)
    );
    openAddBtn.addEventListener("click", () => {
      uiState.isAddOpen = true;
      renderApp();
    });
    card.appendChild(openAddBtn);
  } else {
    const addBox = createEl("div", "add-box");
    const boxHead = createEl("div", "field-header");
    boxHead.appendChild(createEl("span", "field-label", "Đăng nhập sẵn tài khoản phụ"));
    const closeAdd = createEl("button", "btn btn-ghost btn-sm", "Đóng");
    closeAdd.addEventListener("click", () => {
      uiState.isAddOpen = false;
      renderApp();
    });
    boxHead.appendChild(closeAdd);
    addBox.appendChild(boxHead);

    const grid = createEl("div", "form-2col");
    const aliasInput = createEl("input", "input-ctrl");
    aliasInput.value = suggestNextAlias(snapshot.accounts);
    aliasInput.placeholder = "Mã acc (vd: acc-2)";
    const labelInput = createEl("input", "input-ctrl");
    labelInput.placeholder = "Ghi chú (vd: Business 2)";
    grid.append(aliasInput, labelInput);
    addBox.appendChild(grid);

    const actionRow = createEl("div", "acc-btn-group");
    const browserBtn = createEl("button", "btn btn-primary", "Đăng nhập Trình duyệt (Business)");
    browserBtn.disabled = uiState.isBusy;
    browserBtn.addEventListener("click", () => {
      const aliasVal = aliasInput.value.trim();
      if (!aliasVal) {
        uiState.banner = { text: "Nhập mã tài khoản trước khi đăng nhập.", isError: true };
        renderApp();
        return;
      }
      void runAction("codex_account_manage", {
        action: "login_browser",
        alias: aliasVal,
        label: labelInput.value.trim() || undefined,
      });
    });

    const deviceBtn = createEl("button", "btn", "Mã thiết bị (Plus / Ẩn danh)");
    deviceBtn.disabled = uiState.isBusy;
    deviceBtn.addEventListener("click", () => {
      const aliasVal = aliasInput.value.trim();
      if (!aliasVal) {
        uiState.banner = { text: "Nhập mã tài khoản trước khi lấy mã.", isError: true };
        renderApp();
        return;
      }
      void runAction("codex_account_manage", {
        action: "login_device",
        alias: aliasVal,
        label: labelInput.value.trim() || undefined,
      });
    });

    actionRow.append(browserBtn, deviceBtn);
    addBox.appendChild(actionRow);
    addBox.appendChild(
      createEl(
        "span",
        "field-hint",
        "Mẹo đăng nhập nhiều acc Business: mở Chrome ở Profile khác hoặc Tab Ẩn danh rồi dán link OAuth để không văng acc 1."
      )
    );
    card.appendChild(addBox);
  }

  if (uiState.pendingLogin) {
    const info = uiState.pendingLogin;
    const callout = createEl("div", "login-callout");
    callout.appendChild(
      createEl("span", "field-label", `Đang chờ xác nhận cho '${info.alias}'`)
    );
    if (info.userCode) {
      callout.appendChild(createEl("div", "code-display", info.userCode));
    }
    callout.appendChild(createEl("span", "field-hint", info.instructions));
    if (info.verificationUrl) {
      callout.appendChild(createEl("div", "oauth-url-box", info.verificationUrl));
    }

    const calloutBtns = createEl("div", "acc-btn-group");
    if (info.verificationUrl) {
      const copyBtn = createEl("button", "btn btn-sm");
      copyBtn.append(createSvgIcon(ICON_PATHS.copy, 13), document.createTextNode("Sao chép link"));
      copyBtn.addEventListener("click", () => {
        if (navigator.clipboard) {
          void navigator.clipboard.writeText(info.verificationUrl!);
          uiState.banner = { text: "Đã sao chép link đăng nhập — dán vào Tab Ẩn danh hoặc Profile khác.", isError: false };
          renderApp();
        }
      });
      calloutBtns.appendChild(copyBtn);

      if (uiState.canOpenLinks) {
        const openBtn = createEl("button", "btn btn-sm btn-primary", "Mở link");
        openBtn.addEventListener("click", () => {
          void app.openLink({ url: info.verificationUrl! });
        });
        calloutBtns.appendChild(openBtn);
      }
    }

    const doneBtn = createEl("button", "btn btn-sm btn-ghost", "Đã xong, kiểm tra");
    doneBtn.addEventListener("click", () => {
      uiState.pendingLogin = null;
      void runAction("codex_accounts_status", { verify_live: false }, "Đã cập nhật danh sách tài khoản.");
    });
    calloutBtns.appendChild(doneBtn);
    callout.appendChild(calloutBtns);
    card.appendChild(callout);
  }

  return card;
}

function renderActivityTab(snapshot: PanelSnapshotPayload): HTMLElement {
  const card = createEl("section", "panel-card");

  const head = createEl("div", "field-header");
  head.appendChild(createEl("span", "field-label", "Lịch sử tiêu thụ Token gần nhất"));
  const resetBtn = createEl("button", "btn btn-sm btn-ghost", "Đặt lại bộ đếm");
  resetBtn.disabled = uiState.isBusy;
  resetBtn.addEventListener("click", () => {
    void runAction(
      "codex_account_manage",
      { action: "reset_stats" },
      "Đã xóa bộ đếm token và lịch sử."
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
  for (const row of snapshot.recentActivity.slice(0, 12)) {
    const item = createEl("div", "log-row");
    const cachePct = calcCacheRate(row.usage);

    item.appendChild(createEl("span", "mono field-hint", formatClock(row.timestampUtc)));

    const main = createEl("div", "log-main");
    main.append(
      createEl("span", "log-title mono", `${row.accountAlias} · ${row.model} (${EFFORT_LABELS[row.reasoningEffort]})`),
      createEl(
        "span",
        "log-sub mono",
        `${formatCompactNum(row.usage.inputTokens)} in (${cachePct}% cache) · ${formatCompactNum(row.usage.outputTokens)} out`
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
  if (!root) {
    return;
  }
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
    root.appendChild(
      createEl("div", "loading-box", "Đang tải trạng thái ChatGPT & Codex...")
    );
    return;
  }

  root.appendChild(renderTopBar(uiState.snapshot));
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
  if (!uiState.snapshot) {
    renderApp();
  }
};

app.ontoolresult = (result) => {
  const parsed = extractSnapshot(result);
  if (parsed) {
    uiState.snapshot = parsed;
    renderApp();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
};

async function initPanel(): Promise<void> {
  await app.connect();
  const hostContext = app.getHostContext();
  if (hostContext?.theme) {
    applyDocumentTheme(hostContext.theme);
  }
  if (hostContext?.styles?.variables) {
    applyHostStyleVariables(hostContext.styles.variables);
  }
  const caps = app.getHostCapabilities();
  uiState.canSendMessage = Boolean(caps?.message);
  uiState.canOpenLinks = Boolean(caps?.openLinks);

  if (!uiState.snapshot) {
    await runAction("codex_accounts_status", { verify_live: false });
  } else {
    renderApp();
  }
}

void initPanel();
