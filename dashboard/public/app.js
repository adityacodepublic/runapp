// ---------------------------------------------------------------------------
// Runapp Dashboard Client Logic
// Industrial Scandinavian / Nothing Design System Architecture
// Progressive Disclosure & High-Density Restraint
// ---------------------------------------------------------------------------

let appsData = [];
let activeTab = "apps";
let pollInterval = null;

// Track which app card accordions are open so periodic polling doesn't snap them closed
const openAccordions = new Set();

// DOM Elements
const appsContainer = document.getElementById("apps-container");
const activeAppsCount = document.getElementById("active-apps-count");
const statActiveApps = document.getElementById("stat-active-apps");
const statTotalCommands = document.getElementById("stat-total-commands");
const statTotalWindows = document.getElementById("stat-total-windows");
const connectionStatus = document.getElementById("connection-status");
const appSearch = document.getElementById("app-search");

// Theme Management (Light / Dark)
const btnThemeToggle = document.getElementById("btn-theme-toggle");
const themeToggleIcon = document.getElementById("theme-toggle-icon");
const themeToggleText = document.getElementById("theme-toggle-text");

function initTheme() {
  const savedTheme = localStorage.getItem("runapp-theme") || "dark";
  setTheme(savedTheme);
}

function setTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("runapp-theme", theme);
  if (themeToggleIcon && themeToggleText) {
    if (theme === "light") {
      themeToggleIcon.textContent = "●";
      themeToggleText.textContent = "DARK";
    } else {
      themeToggleIcon.textContent = "☀";
      themeToggleText.textContent = "LIGHT";
    }
  }
}

btnThemeToggle?.addEventListener("click", () => {
  const current = document.documentElement.getAttribute("data-theme") || "dark";
  const next = current === "light" ? "dark" : "light";
  setTheme(next);
});

// Configured Apps Elements
const configuredAppsCount = document.getElementById("configured-apps-count");
const configuredAppsView = document.getElementById("configured-apps-view");
const builderView = document.getElementById("builder-view");
const configuredAppsGrid = document.getElementById("configured-apps-grid");
const configuredSearch = document.getElementById("configured-search");
const btnNewApp = document.getElementById("btn-new-app");
const btnBackToApps = document.getElementById("btn-back-to-apps");
const builderModeTag = document.getElementById("builder-mode-tag");
const builderTitle = document.getElementById("builder-title");

// Generator Elements
const genProjectPath = document.getElementById("gen-project-path");
const btnBrowseFolder = document.getElementById("btn-browse-folder");
const genName = document.getElementById("gen-name");
const genMode = document.getElementById("gen-mode");
const genIcon = document.getElementById("gen-icon");
const btnBrowseIcon = document.getElementById("btn-browse-icon");
const genPreferBrowser = document.getElementById("gen-prefer-browser");
const windowsInputs = document.getElementById("windows-inputs");
const commandsInputs = document.getElementById("commands-inputs");
const btnAddWindow = document.getElementById("btn-add-window");
const btnAddCommand = document.getElementById("btn-add-command");
const codeOutput = document.getElementById("code-output");
const btnCopyScript = document.getElementById("btn-copy-script");
const btnSaveAppAction = document.getElementById("btn-save-app-action");
const btnLaunchNow = document.getElementById("btn-launch-now");
const sectionBrowser = document.getElementById("section-browser");
const genMaxCrashes = document.getElementById("gen-max-crashes");
const genWindowMs = document.getElementById("gen-window-ms");
const genDelayMs = document.getElementById("gen-delay-ms");

// Setup Modal Elements
const setupAppModal = document.getElementById("setup-app-modal");
const setupModalTitle = document.getElementById("setup-modal-title");
const setupModalSubtitle = document.getElementById("setup-modal-subtitle");
const setupOptDesktop = document.getElementById("setup-opt-desktop");
const setupOptRegister = document.getElementById("setup-opt-register");
const btnCloseSetupModal = document.getElementById("btn-close-setup-modal");
const btnCancelSetupModal = document.getElementById("btn-cancel-setup-modal");
const btnConfirmSetupModal = document.getElementById("btn-confirm-setup-modal");

// Delete Modal Elements
const deleteAppModal = document.getElementById("delete-app-modal");
const deleteModalAppName = document.getElementById("delete-modal-app-name");
const btnCloseDeleteModal = document.getElementById("btn-close-delete-modal");
const btnCancelDeleteModal = document.getElementById("btn-cancel-delete-modal");
const btnDeleteUnregister = document.getElementById("btn-delete-unregister");
const btnDeleteFully = document.getElementById("btn-delete-fully");

let currentSetupContext = null;
let currentDeleteTarget = null;


// ---------------------------------------------------------------------------
// Technical Signal Toast Notification Utility
// ---------------------------------------------------------------------------

function showToast(message, type = "success") {
  const container = document.getElementById("toast-container");
  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `
    <span class="toast-symbol">${type === "success" ? "[OK]" : "[ERR]"}</span>
    <span>${escapeHtml(message)}</span>
  `;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(8px)";
    toast.style.transition = "all 0.2s cubic-bezier(0.25, 0.1, 0.25, 1)";
    setTimeout(() => toast.remove(), 220);
  }, 3200);
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeJs(str) {
  if (!str) return "";
  return String(str).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function formatUptime(seconds) {
  if (!seconds || seconds <= 0) return "< 1s";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const parts = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Tab Switching
// ---------------------------------------------------------------------------

document.querySelectorAll(".nav-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-tab").forEach((b) => {
      b.classList.remove("active");
      b.setAttribute("aria-selected", "false");
    });
    document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));

    btn.classList.add("active");
    btn.setAttribute("aria-selected", "true");
    const target = btn.getAttribute("data-tab");
    activeTab = target;
    document.getElementById(`tab-${target}`).classList.add("active");

    if (target === "configured") {
      if (builderView) builderView.style.display = "none";
      if (configuredAppsView) configuredAppsView.style.display = "block";
      fetchConfiguredApps();
    }
  });
});

// ---------------------------------------------------------------------------
// Search Filter
// ---------------------------------------------------------------------------

appSearch.addEventListener("input", () => {
  renderApps();
});


// ---------------------------------------------------------------------------
// API Data Fetching & Rendering
// ---------------------------------------------------------------------------

async function fetchApps(manual = false) {
  try {
    const res = await fetch("/api/apps");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    appsData = data.apps || [];

    connectionStatus.textContent = "[ONLINE]";
    connectionStatus.style.color = "var(--signal-green)";

    updateStats();
    renderApps();

    if (manual) {
      showToast("Polled latest runtime state", "success");
    }
  } catch (err) {
    connectionStatus.textContent = "[OFFLINE]";
    connectionStatus.style.color = "var(--signal-red)";
    if (manual) {
      showToast(`Connection failed: ${err.message}`, "error");
    }
  }
}

function updateStats() {
  const activeCount = appsData.length;
  let totalCommands = 0;
  let totalWindows = 0;

  for (const app of appsData) {
    totalCommands += app.commandCount || 0;
    totalWindows += app.windowCount || 0;
  }

  activeAppsCount.textContent = activeCount;
  statActiveApps.textContent = activeCount;
  statTotalCommands.textContent = totalCommands;
  statTotalWindows.textContent = totalWindows;
}

function getAppPorts(app) {
  const ports = new Set();

  function extractPort(raw) {
    if (!raw) return;
    if (typeof raw === "number") {
      ports.add(String(raw));
      return;
    }
    const str = String(raw).trim();
    if (/^\d{2,5}$/.test(str)) {
      ports.add(str);
      return;
    }
    try {
      const cleanUrl = str.replace(/^port:/i, "");
      const parsed = new URL(cleanUrl);
      if (parsed.port) {
        ports.add(parsed.port);
      }
    } catch {
      const match = str.match(/:(\d{2,5})/);
      if (match && match[1]) {
        ports.add(match[1]);
      }
    }
  }

  if (Array.isArray(app.commands)) {
    for (const cmd of app.commands) {
      if (cmd.port) extractPort(cmd.port);
      if (cmd.identityKey && cmd.identityKey.startsWith("port:")) {
        extractPort(cmd.identityKey);
      }
      if (cmd.portCheck?.url) extractPort(cmd.portCheck.url);
      if (cmd.config?.portCheck?.url) extractPort(cmd.config.portCheck.url);
    }
  }

  if (Array.isArray(app.windows)) {
    for (const win of app.windows) {
      if (win.url) extractPort(win.url);
      if (Array.isArray(win.targets)) {
        for (const t of win.targets) extractPort(t);
      }
    }
  }

  return Array.from(ports);
}

function getAppFingerprint(app) {
  return JSON.stringify({
    name: app.name,
    mutex: app.mutexName,
    pid: app.ownerPid,
    mode: app.mode,
    ports: getAppPorts(app),
    commands: (app.commands || []).map((c) => ({
      k: c.identityKey,
      s: c.state,
      l: c.displayLabel,
    })),
    windows: (app.windows || []).map((w) => ({
      m: w.mode,
      u: w.url,
      t: w.targets,
      s: w.state,
    })),
  });
}

function renderApps() {
  const query = appSearch.value.trim().toLowerCase();

  const filtered = appsData.filter((app) => {
    if (!query) return true;

    const matchName = (app.name || "").toLowerCase().includes(query);
    const matchMutex = (app.mutexName || "").toLowerCase().includes(query);
    const matchPid = String(app.ownerPid || "").includes(query);
    const ports = getAppPorts(app);
    const matchPort = ports.some((p) => p.includes(query) || `:${p}`.includes(query));
    const matchCommand = (app.commands || []).some((c) =>
      (c.displayLabel || "").toLowerCase().includes(query) ||
      (c.identityKey || "").toLowerCase().includes(query)
    );

    return matchName || matchMutex || matchPid || matchPort || matchCommand;
  });

  if (filtered.length === 0) {
    if (appsData.length === 0) {
      appsContainer.innerHTML = `
        <div class="empty-state">
          <div class="empty-bracket">[ 00 ]</div>
          <h3 class="empty-title">No Active Applications</h3>
          <p class="empty-desc">Launch an application via <code>runapp</code> and it will be indexed here automatically with live process lifecycle controls.</p>
          <button class="btn btn-primary" onclick="document.querySelector('[data-tab=\\'configured\\']').click()">
            [VIEW CONFIGURED APPS]
          </button>
        </div>
      `;
    } else {
      appsContainer.innerHTML = `
        <div class="empty-state">
          <div class="empty-bracket">[ // ]</div>
          <h3 class="empty-title">Zero Matching Records</h3>
          <p class="empty-desc">No running instances match your current filter query.</p>
        </div>
      `;
    }
    return;
  }

  // Non-destructive reconciliation to prevent flickering of open accordions during periodic polling
  const existingCards = Array.from(appsContainer.querySelectorAll(".app-card[data-mutex]"));
  const existingMutexes = existingCards.map((c) => c.getAttribute("data-mutex"));
  const filteredMutexes = filtered.map((a) => a.mutexName);

  const sameList =
    existingCards.length === filtered.length &&
    existingMutexes.every((m, idx) => m === filteredMutexes[idx]);

  if (sameList) {
    filtered.forEach((app, idx) => {
      const card = existingCards[idx];
      const newFp = getAppFingerprint(app);
      const oldFp = card.dataset.fingerprint;

      if (oldFp === newFp) {
        // Only update uptime to avoid recreating DOM and reanimating/flickering open accordions
        const uptimeEl = card.querySelector(".app-uptime-val");
        if (uptimeEl) {
          uptimeEl.textContent = formatUptime(app.uptimeSec);
        }
      } else {
        // App structural state changed: replace only this card and preserve open state
        const temp = document.createElement("div");
        temp.innerHTML = renderAppCard(app);
        const newCard = temp.firstElementChild;
        newCard.dataset.fingerprint = newFp;

        card.replaceWith(newCard);
      }
    });
    return;
  }

  // Full re-render when list composition changes
  appsContainer.innerHTML = filtered.map((app) => renderAppCard(app)).join("");
  appsContainer.querySelectorAll(".app-card[data-mutex]").forEach((card, idx) => {
    if (filtered[idx]) {
      card.dataset.fingerprint = getAppFingerprint(filtered[idx]);
    }
  });
}

function renderAppCard(app) {
  const totalSubItems = (app.commands?.length || 0) + (app.windows?.length || 0);
  const isExpanded = openAccordions.has(app.mutexName);

  const commandsHtml = app.commands && app.commands.length > 0
    ? `
      <div class="commands-section">
        <div class="section-title">BACKGROUND SERVICES</div>
        <table class="item-table">
          <thead>
            <tr>
              <th style="width: 110px;">STATUS</th>
              <th>SERVICE</th>
              <th>PORT / TARGET</th>
              <th style="width: 140px; text-align: right;">ACTIONS</th>
            </tr>
          </thead>
          <tbody>
            ${app.commands.map((cmd) => {
              const cmdStatusClass = cmd.state === "running" ? "badge-running" : (cmd.state === "failed" ? "badge-failed" : "badge-stopped");
              const isPort = cmd.identityKey && cmd.identityKey.startsWith("port:");
              const portUrl = isPort ? cmd.identityKey.replace(/^port:/, "") : null;
              
              let dirPath = null;
              if (cmd.identityKey && cmd.identityKey.includes("command:")) {
                const parts = cmd.identityKey.split("|");
                if (parts[0]) dirPath = parts[0].replace(/^command:/, "");
              }

              return `
                <tr>
                  <td>
                    <span class="badge ${cmdStatusClass}">${(cmd.state || "UNKNOWN").toUpperCase()}</span>
                  </td>
                  <td>
                    <div class="command-label">${escapeHtml(cmd.displayLabel || "Service")}</div>
                  </td>
                  <td>
                    ${portUrl ? `<a href="${portUrl}" target="_blank" class="command-code" title="Navigate to local service">${escapeHtml(portUrl)}</a>` : `<span class="command-code">-</span>`}
                  </td>
                  <td style="text-align: right;">
                    <div class="item-actions" style="justify-content: flex-end;">
                      ${dirPath ? `
                        <button class="btn btn-secondary btn-sm" onclick="openFolder('${escapeJs(dirPath)}')" title="Reveal folder in explorer">[DIR]</button>
                        <button class="btn btn-secondary btn-sm" onclick="openFolder('${escapeJs(dirPath)}', true)" title="Open in VS Code">[CODE]</button>
                      ` : ""}
                    </div>
                  </td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
    `
    : "";

  const windowsHtml = app.windows && app.windows.length > 0
    ? `
      <div class="windows-section">
        <div class="section-title">BROWSER SESSIONS</div>
        <table class="item-table">
          <thead>
            <tr>
              <th style="width: 110px;">MODE</th>
              <th>TARGET URI</th>
              <th style="width: 110px; text-align: right;">STATE</th>
            </tr>
          </thead>
          <tbody>
            ${app.windows.map((win) => {
              const winStatusClass = win.state === "open" ? "badge-running" : (win.state === "failed" ? "badge-failed" : "badge-stopped");
              const targets = win.targets && win.targets.length ? win.targets : [win.url || ""];
              return `
                <tr>
                  <td><span class="badge badge-mode">${win.mode.toUpperCase()}</span></td>
                  <td>
                    ${targets.map(t => `<a href="${t}" target="_blank" class="command-code" style="margin-right: 6px;">${escapeHtml(t)}</a>`).join("")}
                  </td>
                  <td style="text-align: right;"><span class="badge ${winStatusClass}">${(win.state || "UNKNOWN").toUpperCase()}</span></td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
    `
    : "";

  const drawerHtml = totalSubItems > 0
    ? `
      <div class="details-content" style="display: ${isExpanded ? 'flex' : 'none'};">
        ${commandsHtml}
        ${windowsHtml}
      </div>
    `
    : "";

  const ports = getAppPorts(app);
  const portLabel = ports.length > 1 ? "PORTS" : "PORT";
  const portDisplay = ports.length > 0 ? ports.join(", ") : "-";

  return `
    <div class="app-card status-running ${isExpanded ? 'is-expanded' : ''}" data-mutex="${escapeHtml(app.mutexName)}">
      <div class="app-header ${totalSubItems > 0 ? 'is-clickable' : ''}" ${totalSubItems > 0 ? `onclick="toggleCardAccordion('${escapeJs(app.mutexName)}', event)" title="Click to toggle services & sessions"` : ''}>
        <div class="app-identity">
          <div>
            <div class="app-name">${escapeHtml(app.name)}</div>
            <div class="app-meta">
              <span>MODE: <code class="badge-mode">${(app.mode || "BROWSER").toUpperCase()}</code></span>
              <span>PID: <code>${app.ownerPid || "N/A"}</code></span>
              <span>UPTIME: <code class="app-uptime-val">${formatUptime(app.uptimeSec)}</code></span>
              <span>${portLabel}: <code>${escapeHtml(portDisplay)}</code></span>
            </div>
          </div>
        </div>
        <div class="app-actions">
          <span class="badge badge-running">ONLINE</span>
          <button class="btn btn-danger btn-sm" onclick="stopApp('${escapeJs(app.mutexName)}', '${escapeJs(app.name)}')">
            [TERMINATE]
          </button>
          ${totalSubItems > 0 ? `<span class="card-chevron">▼</span>` : ''}
        </div>
      </div>
      ${drawerHtml}
    </div>
  `;
}

window.toggleCardAccordion = function(mutexName, event) {
  if (event.target.closest("button, a, input, select, textarea")) {
    return;
  }
  const isNowOpen = !openAccordions.has(mutexName);
  if (isNowOpen) {
    openAccordions.add(mutexName);
  } else {
    openAccordions.delete(mutexName);
  }

  const card = event.currentTarget.closest(".app-card");
  if (card) {
    const drawer = card.querySelector(".details-content");
    if (drawer) {
      if (isNowOpen) {
        card.classList.add("is-expanded");
        drawer.style.display = "flex";
      } else {
        card.classList.remove("is-expanded");
        drawer.style.display = "none";
      }
    }
  }
};

// ---------------------------------------------------------------------------
// Actions: Stop App, Open Folder
// ---------------------------------------------------------------------------

window.stopApp = async function(mutexName, appName) {
  if (!confirm(`Confirm termination of instance '${appName}' and associated process tree?`)) {
    return;
  }

  try {
    const res = await fetch(`/api/apps/${encodeURIComponent(mutexName)}/stop`, {
      method: "POST",
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Failed to stop app");

    showToast(`SIGKILL dispatched to '${appName}'`, "success");
    setTimeout(() => fetchApps(), 600);
  } catch (err) {
    showToast(`Termination failed: ${err.message}`, "error");
  }
};

window.openFolder = async function(folderPath, editor = false) {
  try {
    const res = await fetch("/api/actions/open-folder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: folderPath, editor }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Action failed");

    showToast(editor ? "VS Code workspace opened" : "Explorer directory opened", "success");
  } catch (err) {
    showToast(`Action failed: ${err.message}`, "error");
  }
};

// ---------------------------------------------------------------------------
// Configured Applications Management (Library, Edit, Delete, Launch)
// ---------------------------------------------------------------------------

let configuredApps = [];
let editingAppId = null;

async function fetchConfiguredApps() {
  try {
    const res = await fetch("/api/native-apps");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    configuredApps = data.apps || [];
    if (configuredAppsCount) {
      configuredAppsCount.textContent = configuredApps.length;
    }
    renderConfiguredApps();
  } catch (err) {
    if (configuredAppsGrid) {
      configuredAppsGrid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <div class="empty-bracket">[ ERR ]</div>
          <h3 class="empty-title">Failed to Load Applications</h3>
          <p class="empty-desc">${escapeHtml(err.message)}</p>
        </div>
      `;
    }
  }
}

function renderConfiguredApps() {
  if (!configuredAppsGrid) return;

  const query = configuredSearch ? configuredSearch.value.trim().toLowerCase() : "";

  const filtered = configuredApps.filter((app) => {
    if (!query) return true;
    const matchName = (app.name || "").toLowerCase().includes(query);
    const matchId = (app.id || "").toLowerCase().includes(query);
    const matchCmd = (app.commands || []).some((c) => (c.command || "").toLowerCase().includes(query));
    return matchName || matchId || matchCmd;
  });

  if (filtered.length === 0) {
    if (configuredApps.length === 0) {
      configuredAppsGrid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <div class="empty-bracket">[ 00 ]</div>
          <h3 class="empty-title">No Configured Applications</h3>
          <p class="empty-desc">Create standalone desktop applications with native shortcuts, icons, and automated service orchestration.</p>
          <button type="button" class="btn btn-primary" onclick="openBuilder()">
            <span class="btn-symbol">+</span> CREATE FIRST APP
          </button>
        </div>
      `;
    } else {
      configuredAppsGrid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <div class="empty-bracket">[ // ]</div>
          <h3 class="empty-title">Zero Matching Applications</h3>
          <p class="empty-desc">No saved application matches your search query.</p>
        </div>
      `;
    }
    return;
  }

  configuredAppsGrid.innerHTML = filtered.map((app) => {
    const initialLetter = (app.name || "A").charAt(0).toUpperCase();
    const primaryCmd = app.commands && app.commands.length > 0 ? app.commands[0].command : "No background commands";
    const primaryTarget = app.windows && app.windows.length > 0
      ? (typeof app.windows[0] === "string" ? app.windows[0] : app.windows[0].url)
      : "-";

    const iconHtml = app.icon
      ? `<img src="/api/icon?path=${encodeURIComponent(app.icon)}" alt="" onerror="this.style.display='none'; this.nextElementSibling.style.display='block';"><span class="icon-placeholder" style="display:none;">${initialLetter}</span>`
      : `<span class="icon-placeholder">${initialLetter}</span>`;

    return `
      <div class="configured-card" data-app-id="${escapeHtml(app.id)}">
        <div class="configured-card-header">
          <div class="configured-card-identity">
            <div class="configured-card-icon">
              ${iconHtml}
            </div>
            <div class="configured-card-title-wrap">
              <div class="configured-card-title">${escapeHtml(app.name)}</div>
              <div class="configured-card-meta">
                <span>MODE: <code class="badge-mode">${(app.mode || "WINDOW").toUpperCase()}</code></span>
              </div>
            </div>
          </div>
          <button class="btn btn-danger btn-sm" onclick="promptDeleteNativeApp('${escapeJs(app.id)}', '${escapeJs(app.name)}', '${escapeJs(app.filePath)}')" title="Delete application">
            [🗑]
          </button>
        </div>

        <div class="configured-card-body">
          <div class="configured-card-row">
            <span class="configured-card-label">TARGET</span>
            <span class="configured-card-val"><code>${escapeHtml(primaryTarget)}</code></span>
          </div>
        </div>

        <div class="configured-card-actions">
          <button class="btn btn-secondary btn-sm" onclick="editApp('${escapeJs(app.id)}')" title="Edit application">
            [✎ EDIT]
          </button>
          <button class="btn btn-secondary btn-sm" onclick="launchNativeApp('${escapeJs(app.filePath)}')" title="Launch application">
            [▶ LAUNCH]
          </button>
          <button class="btn btn-secondary btn-sm" onclick="promptSetupFromCard('${escapeJs(app.filePath)}', '${escapeJs(app.name)}')" title="Configure shortcuts and system search">
            [SETUP APP]
          </button>
        </div>
      </div>
    `;
  }).join("");
}

configuredSearch?.addEventListener("input", () => {
  renderConfiguredApps();
});

btnNewApp?.addEventListener("click", () => {
  openBuilder(null);
});

btnBackToApps?.addEventListener("click", async () => {
  clearTimeout(autoSaveTimer);
  if (generatorState.name.trim() && (generatorState.commands.length > 0 || generatorState.windows.length > 0)) {
    await saveCurrentScriptNative(false);
  }
  closeBuilder();
});

window.openBuilder = function(appToEdit = null) {
  isProgrammaticUpdate = true;
  clearTimeout(autoSaveTimer);

  if (appToEdit) {
    editingAppId = appToEdit.id;
    if (builderModeTag) builderModeTag.textContent = "[EDIT]";
    if (builderTitle) builderTitle.textContent = `Edit '${appToEdit.name}'`;
    if (btnSaveAppAction) {
      btnSaveAppAction.textContent = "[UPDATE APP]";
      btnSaveAppAction.title = "Update application launcher with desktop & system options";
    }

    generatorState.name = appToEdit.name || "";
    generatorState.mode = appToEdit.mode || "window";
    generatorState.icon = appToEdit.icon || "";
    generatorState.preferBrowser = appToEdit.config?.browser?.preferBrowser || "";

    const rawWindows = appToEdit.windows || [];
    generatorState.windows = rawWindows.map((w) => {
      if (typeof w === "object") return { mode: w.mode || "app", url: w.url || "" };
      return { mode: "app", url: String(w) };
    });

    const rawCmds = appToEdit.commands || [];
    generatorState.commands = rawCmds.map((c) => ({
      command: c.command || "",
      path: c.path || "./",
      portCheckUrl: c.portCheck?.url || c.portCheckUrl || "",
      portTimeout: c.portCheck?.timeout || c.portTimeout || "",
      showAdvanced: Boolean((c.path && c.path !== "./") || c.portCheck),
    }));

    generatorState.projectPath = generatorState.commands[0]?.path || "";

    // Sync input fields
    if (genProjectPath) genProjectPath.value = generatorState.projectPath;
    if (genName) genName.value = generatorState.name;
    if (genMode) genMode.value = generatorState.mode;
    if (genIcon) genIcon.value = generatorState.icon;
    if (genPreferBrowser) genPreferBrowser.value = generatorState.preferBrowser;

    lastSavedScriptPath = appToEdit.filePath;
  } else {
    editingAppId = null;
    if (builderModeTag) builderModeTag.textContent = "[NEW]";
    if (builderTitle) builderTitle.textContent = "New Application Launcher";
    if (btnSaveAppAction) {
      btnSaveAppAction.textContent = "[CREATE APP]";
      btnSaveAppAction.title = "Save and install application launcher with desktop & system options";
    }

    generatorState.projectPath = "";
    generatorState.name = "";
    generatorState.mode = "window";
    generatorState.icon = "";
    generatorState.preferBrowser = "";
    generatorState.windows = [];
    generatorState.commands = [];

    if (genProjectPath) genProjectPath.value = "";
    if (genName) genName.value = "";
    if (genMode) genMode.value = "window";
    if (genIcon) genIcon.value = "";
    if (genPreferBrowser) genPreferBrowser.value = "";

    lastSavedScriptPath = null;
  }

  if (sectionBrowser) {
    sectionBrowser.style.display = generatorState.mode === "detached" ? "none" : "block";
  }

  renderWindowsInputs();
  renderCommandsInputs();
  updateGeneratedCode();
  isProgrammaticUpdate = false;

  if (configuredAppsView) configuredAppsView.style.display = "none";
  if (builderView) builderView.style.display = "block";
};

window.closeBuilder = function() {
  clearTimeout(autoSaveTimer);
  editingAppId = null;
  lastSavedScriptPath = null;
  if (builderView) builderView.style.display = "none";
  if (configuredAppsView) configuredAppsView.style.display = "block";
  fetchConfiguredApps();
};

window.editApp = function(appId) {
  const app = configuredApps.find((a) => a.id === appId);
  if (!app) {
    showToast(`App '${appId}' not found`, "error");
    return;
  }
  openBuilder(app);
};

window.promptDeleteNativeApp = function(appId, appName, scriptPath) {
  currentDeleteTarget = { appId, appName, scriptPath };
  if (deleteModalAppName) deleteModalAppName.textContent = appName;
  if (deleteAppModal) deleteAppModal.style.display = "flex";
};

window.closeDeleteModal = function() {
  if (deleteAppModal) deleteAppModal.style.display = "none";
  currentDeleteTarget = null;
};

window.promptSetupFromCard = function(scriptPath, appName) {
  openSetupModal({
    source: "card",
    scriptPath,
    name: appName,
    isEdit: true,
  });
};

window.openSetupModal = function(ctx) {
  currentSetupContext = ctx;
  if (setupModalTitle) {
    setupModalTitle.textContent = ctx.source === "card"
      ? "Setup Application"
      : (ctx.isEdit ? "Update Application" : "Create Application");
  }
  if (setupModalSubtitle) {
    setupModalSubtitle.innerHTML = `Shortcut and search options for <code>${escapeHtml(ctx.name || "App")}</code>`;
  }
  if (setupOptDesktop) setupOptDesktop.checked = true;
  if (setupOptRegister) setupOptRegister.checked = true;
  if (btnConfirmSetupModal) {
    btnConfirmSetupModal.textContent = ctx.source === "card"
      ? "[CONFIRM & APPLY]"
      : (ctx.isEdit ? "[CONFIRM & UPDATE]" : "[CONFIRM & CREATE]");
    btnConfirmSetupModal.disabled = false;
  }
  if (setupAppModal) setupAppModal.style.display = "flex";
};

window.closeSetupModal = function() {
  if (setupAppModal) setupAppModal.style.display = "none";
  currentSetupContext = null;
};

window.launchNativeApp = async function(scriptPath) {
  try {
    const res = await fetch("/api/actions/launch-app", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptPath }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Launch failed");

    showToast(`Launched application (PID: ${result.pid})`, "success");
    // Switch to active instances tab
    setTimeout(() => {
      const tabBtn = document.querySelector('[data-tab="apps"]');
      if (tabBtn) tabBtn.click();
      fetchApps(true);
    }, 1200);
  } catch (err) {
    showToast(`Launch failed: ${err.message}`, "error");
  }
};

window.createAppShortcut = async function(scriptPath) {
  try {
    const res = await fetch("/api/actions/create-shortcut", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptPath }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Shortcut failed");

    showToast("App shortcut created", "success");
  } catch (err) {
    showToast(`Shortcut failed: ${err.message}`, "error");
  }
};

window.registerAppCatalog = async function(scriptPath) {
  try {
    const res = await fetch("/api/actions/register-app", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptPath }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Registration failed");

    showToast("App registered in OS application catalog", "success");
  } catch (err) {
    showToast(`Registration failed: ${err.message}`, "error");
  }
};
window.registerAppStartMenu = window.registerAppCatalog;

window.unregisterAppCatalog = async function(scriptPath) {
  try {
    const res = await fetch("/api/actions/unregister-app", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptPath }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Unregistration failed");

    showToast("App unregistered from OS application catalog", "success");
  } catch (err) {
    showToast(`Unregistration failed: ${err.message}`, "error");
  }
};

// ---------------------------------------------------------------------------
// Generator State & Code Builder
// ---------------------------------------------------------------------------

const generatorState = {

  projectPath: "",
  name: "",
  mode: "window",
  icon: "",
  preferBrowser: "",
  windows: [],
  commands: [],
};

let lastSavedScriptPath = null;
let isProgrammaticUpdate = false;
let autoSaveTimer = null;

function scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  const name = generatorState.name.trim();
  const scriptContent = codeOutput?.textContent;
  if (!name || !scriptContent || scriptContent.startsWith("//")) return;

  autoSaveTimer = setTimeout(async () => {
    await saveCurrentScriptNative(false);
  }, 700);
}

function renderWindowsInputs() {
  if (generatorState.windows.length === 0) {
    windowsInputs.innerHTML = `
      <div class="empty-dynamic-notice">
        NO BROWSER WINDOWS CONFIGURED — CLICK <b>+ ADD WINDOW</b> OR SELECT A PROJECT FOLDER TO AUTO-DETECT.
      </div>
    `;
    return;
  }

  windowsInputs.innerHTML = generatorState.windows.map((w, idx) => `
    <div class="dynamic-item-card">
      <div class="dynamic-item-header">
        <span class="dynamic-item-badge">WINDOW #${idx + 1}</span>
        <button type="button" class="btn-remove" onclick="removeWindow(${idx})" title="Remove window">✕ REMOVE</button>
      </div>
      <div class="dynamic-fields-row">
        <div class="form-group dynamic-field-mode">
          <label>DISPLAY TYPE</label>
          <select onchange="updateWindowMode(${idx}, this.value)">
            <option value="app" ${w.mode === "app" ? "selected" : ""}>APP (WINDOW)</option>
            <option value="browser" ${w.mode === "browser" ? "selected" : ""}>BROWSER (TAB)</option>
          </select>
        </div>
        <div class="form-group dynamic-field-url">
          <label>TARGET URL / ADDRESS</label>
          <input type="url" value="${escapeHtml(w.url)}" placeholder="http://localhost:3000" oninput="updateWindowUrl(${idx}, this.value)" spellcheck="false">
        </div>
      </div>
    </div>
  `).join("");
}

function renderCommandsInputs() {
  if (generatorState.commands.length === 0) {
    commandsInputs.innerHTML = `
      <div class="empty-dynamic-notice">
        NO BACKGROUND SERVICES CONFIGURED — CLICK <b>+ ADD COMMAND</b> OR SELECT A PROJECT FOLDER TO AUTO-DETECT.
      </div>
    `;
    return;
  }

  commandsInputs.innerHTML = generatorState.commands.map((cmd, idx) => `
    <div class="dynamic-item-card">
      <div class="dynamic-item-header">
        <span class="dynamic-item-badge">SERVICE #${idx + 1}</span>
        <div class="dynamic-item-actions">
          <button type="button" class="btn-toggle-options" onclick="toggleCommandOptions(${idx})">
            ${cmd.showAdvanced ? "[-] HIDE OPTIONS" : "[+] OPTIONS"}
          </button>
          <button type="button" class="btn-remove" onclick="removeCommand(${idx})" title="Remove command">✕ REMOVE</button>
        </div>
      </div>
      <div class="dynamic-fields-row">
        <div class="form-group dynamic-field-cmd">
          <label>EXECUTION COMMAND</label>
          <input type="text" value="${escapeHtml(cmd.command)}" placeholder="e.g. pnpm dev" oninput="updateCommandField(${idx}, 'command', this.value)" spellcheck="false">
        </div>
        <div class="form-group dynamic-field-dir">
          <label>WORKING DIRECTORY</label>
          <input type="text" value="${escapeHtml(cmd.path)}" placeholder="./" oninput="updateCommandField(${idx}, 'path', this.value)" spellcheck="false">
        </div>
      </div>
      ${cmd.showAdvanced ? `
        <div class="dynamic-secondary-grid">
          <div class="form-group">
            <label>
              PORT CHECK URL
              <span class="label-help-icon" title="Runs only when this port is free. If a service is already running on this port, execution is skipped.">i</span>
            </label>
            <input type="url" value="${escapeHtml(cmd.portCheckUrl || '')}" placeholder="http://localhost:3000" oninput="updateCommandField(${idx}, 'portCheckUrl', this.value)" spellcheck="false" title="Runs only when this port is free. If a service is already running on this port, execution is skipped.">
          </div>
          <div class="form-group">
            <label>READINESS TIMEOUT (MS)</label>
            <input type="number" value="${cmd.portTimeout != null && cmd.portTimeout !== '' ? cmd.portTimeout : ''}" step="5000" placeholder="60000" oninput="updateCommandField(${idx}, 'portTimeout', this.value ? Number(this.value) : '')">
          </div>
        </div>
      ` : ""}
    </div>
  `).join("");
}

window.toggleCommandOptions = function(index) {
  generatorState.commands[index].showAdvanced = !generatorState.commands[index].showAdvanced;
  renderCommandsInputs();
};

window.removeWindow = function(index) {
  generatorState.windows.splice(index, 1);
  renderWindowsInputs();
  updateGeneratedCode();
};

window.updateWindowMode = function(index, mode) {
  generatorState.windows[index].mode = mode;
  updateGeneratedCode();
};

window.updateWindowUrl = function(index, url) {
  generatorState.windows[index].url = url;
  updateGeneratedCode();
};

window.removeCommand = function(index) {
  generatorState.commands.splice(index, 1);
  renderCommandsInputs();
  updateGeneratedCode();
};

window.updateCommandField = function(index, field, value) {
  generatorState.commands[index][field] = value;
  updateGeneratedCode();
};

btnAddWindow?.addEventListener("click", () => {
  generatorState.windows.push({ mode: "app", url: "http://localhost:3000" });
  renderWindowsInputs();
  updateGeneratedCode();
});

btnAddCommand?.addEventListener("click", () => {
  generatorState.commands.push({
    command: "",
    path: generatorState.projectPath || "./",
    portCheckUrl: "",
    portTimeout: "",
    showAdvanced: false,
  });
  renderCommandsInputs();
  updateGeneratedCode();
});

// Cross-Platform Filesystem Picker Modal
const fsPickerModal = document.getElementById("fs-picker-modal");
const fsPickerTitle = document.getElementById("fs-picker-title");
const fsPickerSubtitle = document.getElementById("fs-picker-subtitle");
const btnCloseFsPicker = document.getElementById("btn-close-fs-picker");
const btnCancelFsPicker = document.getElementById("btn-cancel-fs-picker");
const btnConfirmFsPicker = document.getElementById("btn-confirm-fs-picker");
const fsPickerUp = document.getElementById("fs-picker-up");
const fsPickerHome = document.getElementById("fs-picker-home");
const fsPickerRoots = document.getElementById("fs-picker-roots");
const fsPickerHidden = document.getElementById("fs-picker-hidden");
const fsPickerPathInput = document.getElementById("fs-picker-path-input");
const fsPickerGo = document.getElementById("fs-picker-go");
const fsPickerFilter = document.getElementById("fs-picker-filter");
const fsPickerList = document.getElementById("fs-picker-list");
const fsPickerSelection = document.getElementById("fs-picker-selection");

const fsPickerState = {
  mode: "folder",
  currentPath: "",
  parentPath: null,
  homePath: "",
  selectedFile: "",
  entries: [],
  resolve: null,
  lastFolder: "",
  sep: "/",
};

function renderFsPickerEntries() {
  if (!fsPickerList) return;
  const q = (fsPickerFilter?.value || "").trim().toLowerCase();
  const visible = q
    ? fsPickerState.entries.filter((e) => e.name.toLowerCase().includes(q))
    : fsPickerState.entries;

  if (visible.length === 0) {
    fsPickerList.innerHTML = `<div class="fs-picker-empty">${q ? "No matching entries" : "Empty folder"}</div>`;
    return;
  }

  fsPickerList.innerHTML = visible.map((entry) => {
    const isDir = entry.type === "dir";
    const isSelected = !isDir && fsPickerState.selectedFile === entry.path;
    const iconHtml = isDir
      ? `<span class="fs-entry-icon">▸</span>`
      : `<img class="fs-entry-thumb" src="/api/icon?path=${encodeURIComponent(entry.path)}" alt="" onerror="this.style.visibility='hidden'">`;
    const badgeHtml = isDir && entry.hasPackageJson ? `<span class="fs-entry-badge">PKG</span>` : "";
    return `
      <button type="button" class="fs-entry${isSelected ? " selected" : ""}" data-type="${entry.type}" data-path="${escapeHtml(entry.path)}" role="option" aria-selected="${isSelected}">
        ${iconHtml}
        <span class="fs-entry-name">${escapeHtml(entry.name)}</span>
        ${badgeHtml}
      </button>
    `;
  }).join("");

  fsPickerList.querySelectorAll(".fs-entry").forEach((btn) => {
    btn.addEventListener("click", () => {
      const type = btn.dataset.type;
      const p = btn.dataset.path;
      if (type === "dir") {
        loadFsPickerDir(p);
      } else {
        fsPickerState.selectedFile = p;
        if (fsPickerSelection) fsPickerSelection.textContent = p;
        if (btnConfirmFsPicker) btnConfirmFsPicker.disabled = false;
        renderFsPickerEntries();
      }
    });
    btn.addEventListener("dblclick", () => {
      if (btn.dataset.type === "file") {
        closeFsPicker(btn.dataset.path);
      }
    });
  });
}

async function loadFsPickerDir(targetPath) {
  if (!fsPickerList) return;
  fsPickerList.innerHTML = `<div class="fs-picker-empty">Loading...</div>`;
  try {
    const params = new URLSearchParams({
      mode: fsPickerState.mode,
      hidden: fsPickerHidden?.checked ? "1" : "0",
    });
    if (targetPath) params.set("path", targetPath);

    const res = await fetch(`/api/fs/list?${params.toString()}`);
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Cannot open folder");
    }

    fsPickerState.currentPath = data.path;
    fsPickerState.parentPath = data.parent || null;
    fsPickerState.homePath = data.home || "";
    fsPickerState.entries = Array.isArray(data.entries) ? data.entries : [];
    fsPickerState.sep = data.sep || "/";
    fsPickerState.selectedFile = "";
    fsPickerState.lastFolder = data.path;

    if (fsPickerPathInput) fsPickerPathInput.value = data.path;
    if (fsPickerFilter) fsPickerFilter.value = "";
    if (fsPickerUp) fsPickerUp.disabled = !fsPickerState.parentPath;

    if (fsPickerRoots && Array.isArray(data.roots)) {
      fsPickerRoots.innerHTML = data.roots.map((r) => {
        const active = data.path.toLowerCase().startsWith(r.toLowerCase());
        return `<button type="button" class="fs-root-btn${active ? " active" : ""}" data-root="${escapeHtml(r)}">${escapeHtml(r)}</button>`;
      }).join("");
      fsPickerRoots.querySelectorAll(".fs-root-btn").forEach((b) => {
        b.addEventListener("click", () => loadFsPickerDir(b.dataset.root));
      });
    }

    if (fsPickerState.mode === "folder") {
      if (fsPickerSelection) fsPickerSelection.textContent = data.path;
      if (btnConfirmFsPicker) btnConfirmFsPicker.disabled = false;
    } else {
      if (fsPickerSelection) fsPickerSelection.textContent = "Select an image file...";
      if (btnConfirmFsPicker) btnConfirmFsPicker.disabled = true;
    }

    renderFsPickerEntries();
  } catch (err) {
    fsPickerList.innerHTML = `<div class="fs-picker-empty">${escapeHtml(err.message)}</div>`;
    showToast(`Browse failed: ${err.message}`, "error");
  }
}

function closeFsPicker(result = "") {
  if (fsPickerModal) fsPickerModal.style.display = "none";
  const resolver = fsPickerState.resolve;
  fsPickerState.resolve = null;
  if (resolver) resolver(result);
}

function openFsPicker({ mode = "folder", initialPath = "" } = {}) {
  if (!fsPickerModal) return Promise.resolve("");
  if (fsPickerState.resolve) closeFsPicker("");

  fsPickerState.mode = mode;
  fsPickerState.selectedFile = "";
  if (fsPickerTitle) {
    fsPickerTitle.textContent = mode === "file" ? "Select Application Icon" : "Select Project Folder";
  }
  if (fsPickerSubtitle) {
    fsPickerSubtitle.textContent = mode === "file"
      ? "Choose a PNG, ICO, SVG, JPG, or WEBP file"
      : "Navigate to your project folder — PKG marks package.json";
  }
  if (btnConfirmFsPicker) {
    btnConfirmFsPicker.textContent = mode === "file" ? "[SELECT FILE]" : "[SELECT FOLDER]";
  }

  fsPickerModal.style.display = "flex";
  const start = initialPath || fsPickerState.lastFolder || "";
  loadFsPickerDir(start);

  return new Promise((resolve) => {
    fsPickerState.resolve = resolve;
  });
}

btnCloseFsPicker?.addEventListener("click", () => closeFsPicker(""));
btnCancelFsPicker?.addEventListener("click", () => closeFsPicker(""));
fsPickerModal?.addEventListener("click", (e) => {
  if (e.target === fsPickerModal) closeFsPicker("");
});
btnConfirmFsPicker?.addEventListener("click", () => {
  if (fsPickerState.mode === "file") {
    closeFsPicker(fsPickerState.selectedFile);
  } else {
    closeFsPicker(fsPickerState.currentPath);
  }
});
fsPickerUp?.addEventListener("click", () => {
  if (fsPickerState.parentPath) loadFsPickerDir(fsPickerState.parentPath);
});
fsPickerHome?.addEventListener("click", () => {
  if (fsPickerState.homePath) loadFsPickerDir(fsPickerState.homePath);
});
fsPickerHidden?.addEventListener("change", () => {
  loadFsPickerDir(fsPickerState.currentPath);
});
fsPickerGo?.addEventListener("click", () => {
  const val = (fsPickerPathInput?.value || "").trim();
  if (val) loadFsPickerDir(val);
});
fsPickerPathInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    const val = (fsPickerPathInput.value || "").trim();
    if (val) loadFsPickerDir(val);
  }
});
fsPickerFilter?.addEventListener("input", renderFsPickerEntries);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && fsPickerModal?.style.display === "flex") {
    closeFsPicker("");
  }
});

// Project folder picker & detection
btnBrowseFolder?.addEventListener("click", async () => {
  const selected = await openFsPicker({
    mode: "folder",
    initialPath: genProjectPath?.value?.trim() || "",
  });
  if (!selected) return;

  genProjectPath.value = selected;
  generatorState.projectPath = selected;
  try {
    const res = await fetch("/api/actions/analyze-project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: selected }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Analysis failed");
    applyProjectAnalysis(data);
    showToast(`Detected: ${data.appName || data.name || "Project"}`, "success");
  } catch (err) {
    showToast(`Analysis failed: ${err.message}`, "error");
  }
});

genProjectPath?.addEventListener("change", async () => {
  const p = genProjectPath.value.trim();
  if (!p) return;
  try {
    const res = await fetch("/api/actions/analyze-project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: p }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Analysis failed");

    generatorState.projectPath = p;
    applyProjectAnalysis(data);
    showToast(`Detected: ${data.name || "Project"}`, "success");
  } catch (err) {
    showToast(`Analysis failed: ${err.message}`, "error");
  }
});

function applyProjectAnalysis(data) {
  const appName = data.appName || data.name;
  if (appName) {
    generatorState.name = appName;
    genName.value = appName;
  }
  if (data.icon) {
    generatorState.icon = data.icon;
    genIcon.value = data.icon;
  }
  if (Array.isArray(data.commands) && data.commands.length > 0) {
    generatorState.commands = data.commands.map((c) => ({
      command: c.command,
      path: c.path || generatorState.projectPath || "./",
      portCheckUrl: c.portCheckUrl || "",
      portTimeout: c.portTimeout || "",
      showAdvanced: false,
    }));
  } else if (data.suggestedCommand) {
    generatorState.commands = [{
      command: data.suggestedCommand,
      path: data.path || generatorState.projectPath || "./",
      portCheckUrl: "",
      portTimeout: "",
      showAdvanced: false,
    }];
  }

  if (Array.isArray(data.windows) && data.windows.length > 0) {
    generatorState.windows = data.windows.map((w) => ({
      mode: typeof w === "object" && w.mode ? w.mode : "app",
      url: typeof w === "object" && w.url ? w.url : String(w),
    }));
  } else if (data.suggestedPort) {
    generatorState.windows = [{
      mode: "app",
      url: `http://localhost:${data.suggestedPort}`,
    }];
  } else if (generatorState.windows.length === 0) {
    generatorState.windows = [{
      mode: "app",
      url: "http://localhost:3000",
    }];
  }

  renderCommandsInputs();
  renderWindowsInputs();
  updateGeneratedCode();
}

btnBrowseIcon?.addEventListener("click", async () => {
  const currentIcon = genIcon?.value?.trim() || "";
  const iconDir = currentIcon
    ? currentIcon.replace(/[\\/][^\\/]+$/, "")
    : (genProjectPath?.value?.trim() || "");
  const selected = await openFsPicker({
    mode: "file",
    initialPath: iconDir,
  });
  if (!selected) return;

  genIcon.value = selected;
  generatorState.icon = selected;
  updateGeneratedCode();
  showToast("Icon path updated", "success");
});

genIcon?.addEventListener("input", (e) => {
  generatorState.icon = e.target.value.trim();
  updateGeneratedCode();
});

genName?.addEventListener("input", (e) => {
  generatorState.name = e.target.value.trim();
  updateGeneratedCode();
});

genMode?.addEventListener("change", (e) => {
  generatorState.mode = e.target.value;
  sectionBrowser.style.display = generatorState.mode === "detached" ? "none" : "block";
  updateGeneratedCode();
});

genPreferBrowser?.addEventListener("change", (e) => {
  generatorState.preferBrowser = e.target.value;
  updateGeneratedCode();
});

genMaxCrashes?.addEventListener("input", updateGeneratedCode);
genWindowMs?.addEventListener("input", updateGeneratedCode);
genDelayMs?.addEventListener("input", updateGeneratedCode);

function buildConfigObject() {
  const config = {
    name: generatorState.name || "MyApplication",
    mode: generatorState.mode,
  };

  if (generatorState.icon) {
    config.icon = generatorState.icon;
  }

  if (generatorState.mode !== "detached" && generatorState.windows.length > 0) {
    config.browser = {};
    if (generatorState.preferBrowser) {
      config.browser.preferBrowser = generatorState.preferBrowser;
    }
    config.browser.windows = generatorState.windows.map((w) => {
      if (w.mode === "app") {
        return w.url || "http://localhost:3000";
      }
      return {
        mode: "browser",
        url: w.url || "http://localhost:3000",
      };
    });
  }

  if (generatorState.commands.length > 0) {
    config.commands = generatorState.commands.map((cmd) => {
      const item = {
        command: cmd.command.trim(),
      };
      if (cmd.path && cmd.path !== "./") {
        item.path = cmd.path;
      }
      if (cmd.portCheckUrl) {
        item.portCheck = {
          url: cmd.portCheckUrl,
          timeout: cmd.portTimeout || 60000,
        };
      }
      return item;
    });
  }

  const maxCrashes = Number(genMaxCrashes?.value || 10);
  const windowMs = Number(genWindowMs?.value || 60000);
  const delayMs = Number(genDelayMs?.value || 1000);

  if (maxCrashes !== 10 || windowMs !== 60000 || delayMs !== 1000) {
    config.retry = {
      maxCrashes,
      windowMs,
      restartDelayMs: delayMs,
    };
  }

  return config;
}

function updateGeneratedCode() {
  if (generatorState.commands.some((cmd) => !cmd.command?.trim())) {
    clearTimeout(autoSaveTimer);
    codeOutput.textContent = "// Enter a command for every service before saving or copying.";
    return;
  }
  if (!generatorState.name && generatorState.commands.length === 0 && generatorState.windows.length === 0) {
    codeOutput.textContent = `// Target a project directory above or enter application details to generate recipe.`;
    return;
  }

  const config = buildConfigObject();
  const jsonString = JSON.stringify(config, null, 2);

  const script = [
    `import { launchApp } from "@gitcodepublic/runapp";`,
    ``,
    `await launchApp(${jsonString});`,
    ``,
  ].join("\n");

  codeOutput.textContent = script;

  if (!isProgrammaticUpdate) {
    scheduleAutoSave();
  }
}

btnCopyScript?.addEventListener("click", async (e) => {
  e?.stopPropagation();
  if (codeOutput.textContent.startsWith("//")) {
    showToast("Complete the application configuration before copying", "error");
    return;
  }
  try {
    await navigator.clipboard.writeText(codeOutput.textContent);
    showToast("Script copied to clipboard", "success");
  } catch (err) {
    showToast("Failed to copy script", "error");
  }
});

btnSaveAppAction?.addEventListener("click", async () => {
  clearTimeout(autoSaveTimer);
  if (generatorState.commands.some((cmd) => !cmd.command?.trim())) {
    showToast("Enter a command for every service", "error");
    return;
  }
  if (!generatorState.name.trim() || (generatorState.commands.length === 0 && generatorState.windows.length === 0)) {
    showToast("Please enter an APP NAME and configure at least one service or window", "error");
    return;
  }
  openSetupModal({
    source: "builder",
    name: generatorState.name.trim(),
    isEdit: Boolean(editingAppId),
  });
});

// Setup Modal event handlers
btnCloseSetupModal?.addEventListener("click", () => closeSetupModal());
btnCancelSetupModal?.addEventListener("click", () => closeSetupModal());

btnConfirmSetupModal?.addEventListener("click", async () => {
  if (!currentSetupContext) return;

  const wantDesktop = Boolean(setupOptDesktop?.checked);
  const wantRegister = Boolean(setupOptRegister?.checked);

  try {
    btnConfirmSetupModal.disabled = true;
    btnConfirmSetupModal.textContent = "[PROCESSING...]";

    if (currentSetupContext.source === "builder") {
      const saved = await saveCurrentScriptNative(false);
      if (!saved) {
        throw new Error("Failed to save application script");
      }
      const targetScript = lastSavedScriptPath;

      if (wantDesktop) {
        await fetch("/api/actions/create-shortcut", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scriptPath: targetScript }),
        });
      }

      if (wantRegister) {
        await fetch("/api/actions/register-app", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scriptPath: targetScript }),
        });
      } else if (currentSetupContext.isEdit) {
        await fetch("/api/actions/unregister-app", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scriptPath: targetScript }),
        });
      }

      let msg = "Application saved!";
      if (wantDesktop && wantRegister) {
        msg = "Saved with desktop shortcut and system search!";
      } else if (wantDesktop) {
        msg = "Saved with desktop shortcut!";
      } else if (wantRegister) {
        msg = "Saved and registered in system search!";
      }

      showToast(msg, "success");
      closeSetupModal();
      fetchConfiguredApps();
    } else if (currentSetupContext.source === "card") {
      const targetScript = currentSetupContext.scriptPath;

      if (wantDesktop) {
        await fetch("/api/actions/create-shortcut", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scriptPath: targetScript }),
        });
      }

      if (wantRegister) {
        await fetch("/api/actions/register-app", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scriptPath: targetScript }),
        });
      } else {
        await fetch("/api/actions/unregister-app", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scriptPath: targetScript }),
        });
      }

      let msg = "Settings updated!";
      if (wantDesktop && wantRegister) {
        msg = "Desktop shortcut and system search updated!";
      } else if (wantDesktop) {
        msg = "Desktop shortcut updated!";
      } else if (wantRegister) {
        msg = "Registered in system search!";
      } else {
        msg = "Unregistered from system search!";
      }

      showToast(msg, "success");
      closeSetupModal();
      fetchConfiguredApps();
    }
  } catch (err) {
    showToast(`Setup failed: ${err.message}`, "error");
  } finally {
    if (btnConfirmSetupModal) {
      btnConfirmSetupModal.disabled = false;
      btnConfirmSetupModal.textContent = currentSetupContext?.source === "card"
        ? "[CONFIRM & APPLY]"
        : (currentSetupContext?.isEdit ? "[CONFIRM & UPDATE]" : "[CONFIRM & CREATE]");
    }
  }
});

// Delete Modal event handlers
btnCloseDeleteModal?.addEventListener("click", () => closeDeleteModal());
btnCancelDeleteModal?.addEventListener("click", () => closeDeleteModal());

btnDeleteUnregister?.addEventListener("click", async () => {
  if (!currentDeleteTarget) return;
  const { appName, scriptPath } = currentDeleteTarget;

  try {
    btnDeleteUnregister.disabled = true;
    btnDeleteUnregister.textContent = "[UNREGISTERING...]";

    const res = await fetch("/api/actions/unregister-app", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptPath }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Unregister failed");

    showToast(`'${appName}' unregistered from system search`, "success");
    closeDeleteModal();
  } catch (err) {
    showToast(`Unregister failed: ${err.message}`, "error");
  } finally {
    btnDeleteUnregister.disabled = false;
    btnDeleteUnregister.textContent = "[UNREGISTER ONLY]";
  }
});

btnDeleteFully?.addEventListener("click", async () => {
  if (!currentDeleteTarget) return;
  const { appId, appName } = currentDeleteTarget;

  try {
    btnDeleteFully.disabled = true;
    btnDeleteFully.textContent = "[DELETING...]";

    const res = await fetch(`/api/native-apps/${encodeURIComponent(appId)}?unregister=true`, {
      method: "DELETE",
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Delete failed");

    showToast(`'${appName}' deleted completely`, "success");
    closeDeleteModal();
    fetchConfiguredApps();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, "error");
  } finally {
    btnDeleteFully.disabled = false;
    btnDeleteFully.textContent = "[DELETE FULLY]";
  }
});

// Close modals on backdrop click or Escape key
setupAppModal?.addEventListener("click", (e) => {
  if (e.target === setupAppModal) closeSetupModal();
});
deleteAppModal?.addEventListener("click", (e) => {
  if (e.target === deleteAppModal) closeDeleteModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeSetupModal();
    closeDeleteModal();
  }
});

btnLaunchNow?.addEventListener("click", async () => {
  clearTimeout(autoSaveTimer);
  const saved = await saveCurrentScriptNative(false);
  if (!saved) {
    showToast("Please enter an APP NAME and configure at least one service or window", "error");
    return;
  }

  try {
    btnLaunchNow.disabled = true;
    btnLaunchNow.textContent = "[LAUNCHING...]";

    const res = await fetch("/api/actions/launch-app", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scriptPath: lastSavedScriptPath }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Launch failed");

    showToast(`Application launched (PID: ${result.pid})`, "success");
    setTimeout(() => {
      const tabBtn = document.querySelector('[data-tab="apps"]');
      if (tabBtn) tabBtn.click();
      fetchApps(true);
    }, 1500);
  } catch (err) {
    showToast(`Launch error: ${err.message}`, "error");
  } finally {
    btnLaunchNow.disabled = false;
    btnLaunchNow.textContent = "[▶ LAUNCH APP]";
  }
});

async function saveCurrentScriptNative(notify = true) {
  clearTimeout(autoSaveTimer);
  const name = generatorState.name.trim();
  if (!name) {
    if (notify) {
      showToast("Please enter an APP NAME before saving", "error");
      genName.focus();
    }
    return false;
  }

  const scriptContent = codeOutput.textContent;
  if (!scriptContent || scriptContent.startsWith("//")) {
    if (notify) {
      showToast("Please configure at least one service or window", "error");
    }
    return false;
  }

  try {
    const res = await fetch("/api/actions/save-native-app", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        content: scriptContent,
        oldId: editingAppId,
      }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Save failed");

    lastSavedScriptPath = result.scriptPath;
    if (result.app) {
      editingAppId = result.app.id;
    }

    fetchConfiguredApps();

    if (notify) {
      showToast(`Saved to ~/.runapp/apps/${pathBasename(result.scriptPath)}`, "success");
    }
    return true;
  } catch (err) {
    if (notify) {
      showToast(`Save failed: ${err.message}`, "error");
    }
    return false;
  }
}

function pathBasename(fullPath) {
  if (!fullPath) return "";
  return fullPath.split(/[\/\\]/).pop();
}

// ---------------------------------------------------------------------------
// Initialization & Polling Cycle
// ---------------------------------------------------------------------------

function init() {
  initTheme();
  renderWindowsInputs();
  renderCommandsInputs();
  updateGeneratedCode();

  fetchApps();
  fetchConfiguredApps();
  // Poll every 5 seconds for live runtime updates
  pollInterval = setInterval(() => {
    fetchApps();
  }, 5000);
}

init();
