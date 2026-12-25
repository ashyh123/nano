/**
 * Self-contained, zero-CDN dark-mode HTML dashboard for Nano 2.0 Mission Control.
 * All dynamic values rendered in the browser use DOM `textContent` (plus an
 * explicit `escapeHtml` helper) so untrusted snapshot payloads cannot inject HTML.
 */
export function renderMissionControlHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Nano Mission Control</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0a0d12;
      --surface: #121721;
      --surface-elevated: #181f2c;
      --border: #252e3f;
      --border-strong: #334056;
      --text: #e6edf5;
      --text-muted: #8b98ad;
      --accent: #38bdf8;
      --accent-soft: rgba(56, 189, 248, 0.14);
      --green: #34d399;
      --green-soft: rgba(52, 211, 153, 0.14);
      --amber: #fbbf24;
      --amber-soft: rgba(251, 191, 36, 0.14);
      --rose: #fb7185;
      --rose-soft: rgba(251, 113, 133, 0.14);
      --radius: 12px;
      --radius-sm: 8px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }

    *,
    *::before,
    *::after {
      box-sizing: border-box;
    }

    html,
    body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.5;
      min-height: 100%;
    }

    .shell {
      max-width: 1240px;
      margin: 0 auto;
      padding: 20px clamp(16px, 3vw, 28px) 40px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }

    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .brand-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 12px rgba(56, 189, 248, 0.65);
      flex: 0 0 auto;
    }

    .brand h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 650;
      letter-spacing: -0.02em;
    }

    .brand-sub {
      color: var(--text-muted);
      font-size: 12px;
    }

    .topbar-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 550;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-muted);
      white-space: nowrap;
    }

    .pill-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }

    .pill.live {
      color: var(--green);
      background: var(--green-soft);
      border-color: rgba(52, 211, 153, 0.35);
    }

    .pill.fallback {
      color: var(--amber);
      background: var(--amber-soft);
      border-color: rgba(251, 191, 36, 0.35);
    }

    .pill.error {
      color: var(--rose);
      background: var(--rose-soft);
      border-color: rgba(251, 113, 133, 0.35);
    }

    button {
      font: inherit;
      color: var(--text);
      background: var(--surface-elevated);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 550;
      cursor: pointer;
      transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
    }

    button:hover:not(:disabled) {
      background: #20293a;
      border-color: #465773;
    }

    button:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    button.btn-muted-active {
      color: var(--amber);
      background: var(--amber-soft);
      border-color: rgba(251, 191, 36, 0.45);
    }

    .banner {
      display: none;
      padding: 10px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid rgba(251, 113, 133, 0.4);
      background: var(--rose-soft);
      color: #fecdd3;
      font-size: 13px;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .banner.visible {
      display: flex;
    }

    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 12px;
    }

    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }

    .kpi-label {
      color: var(--text-muted);
      font-size: 12px;
      font-weight: 500;
    }

    .kpi-value {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
    }

    .kpi-note {
      color: var(--text-muted);
      font-size: 11px;
      overflow-wrap: anywhere;
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
    }

    @media (max-width: 860px) {
      .grid {
        grid-template-columns: minmax(0, 1fr);
      }
    }

    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .panel-wide {
      grid-column: 1 / -1;
    }

    .panel-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
    }

    .panel-title {
      margin: 0;
      font-size: 14px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }

    .panel-meta {
      color: var(--text-muted);
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }

    .panel-body {
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-width: 0;
    }

    .list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .item {
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }

    .item-top {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
    }

    .item-title {
      font-weight: 600;
      color: var(--text);
      overflow-wrap: anywhere;
    }

    .item-sub {
      color: var(--text-muted);
      font-size: 12px;
      overflow-wrap: anywhere;
    }

    .item-preview {
      color: #cbd5e1;
      font-size: 12.5px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      margin: 0;
    }

    .hint-bar {
      color: var(--accent);
      font-family: var(--mono);
      font-size: 11.5px;
      background: var(--accent-soft);
      border: 1px solid rgba(56, 189, 248, 0.28);
      border-radius: 6px;
      padding: 5px 8px;
      overflow-wrap: anywhere;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      font-family: var(--mono);
      background: rgba(139, 152, 173, 0.14);
      color: var(--text-muted);
      border: 1px solid var(--border);
      white-space: nowrap;
    }

    .badge.watch {
      color: var(--text-muted);
      background: rgba(139, 152, 173, 0.12);
    }

    .badge.assist {
      color: var(--amber);
      background: var(--amber-soft);
      border-color: rgba(251, 191, 36, 0.35);
    }

    .badge.autonomous,
    .badge.running,
    .badge.active,
    .badge.completed {
      color: var(--green);
      background: var(--green-soft);
      border-color: rgba(52, 211, 153, 0.35);
    }

    .badge.pending {
      color: var(--accent);
      background: var(--accent-soft);
      border-color: rgba(56, 189, 248, 0.35);
    }

    .badge.failed,
    .badge.error {
      color: var(--rose);
      background: var(--rose-soft);
      border-color: rgba(251, 113, 133, 0.35);
    }

    .dial-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 10px 12px;
    }

    .dial-name {
      font-family: var(--mono);
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text);
      overflow-wrap: anywhere;
    }

    .dial-group {
      display: inline-flex;
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      overflow: hidden;
      background: var(--bg);
    }

    .dial-btn {
      border: 0;
      border-right: 1px solid var(--border);
      border-radius: 0;
      background: transparent;
      color: var(--text-muted);
      padding: 5px 10px;
      font-size: 11.5px;
      font-family: var(--mono);
      text-transform: lowercase;
    }

    .dial-btn:last-child {
      border-right: 0;
    }

    .dial-btn[aria-pressed="true"].lvl-watch {
      background: rgba(139, 152, 173, 0.22);
      color: var(--text);
    }

    .dial-btn[aria-pressed="true"].lvl-assist {
      background: var(--amber-soft);
      color: var(--amber);
    }

    .dial-btn[aria-pressed="true"].lvl-autonomous {
      background: var(--green-soft);
      color: var(--green);
    }

    .empty {
      color: var(--text-muted);
      font-size: 13px;
      padding: 14px 6px;
      text-align: center;
      border: 1px dashed var(--border);
      border-radius: var(--radius-sm);
    }

    .footer {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      color: var(--text-muted);
      font-size: 11.5px;
      padding-top: 6px;
    }

    .mono {
      font-family: var(--mono);
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <span class="brand-dot" aria-hidden="true"></span>
        <div>
          <h1>Nano Mission Control</h1>
          <div class="brand-sub">Loopback operations deck · SSE live feed</div>
        </div>
      </div>
      <div class="topbar-controls">
        <span id="conn-pill" class="pill">
          <span class="pill-dot" aria-hidden="true"></span>
          <span id="conn-label">Connecting…</span>
        </span>
        <span id="mute-status" class="pill" hidden></span>
        <button id="mute-btn" type="button">Mute 2h</button>
        <button id="refresh-btn" type="button">Refresh</button>
      </div>
    </header>

    <div id="error-banner" class="banner" role="alert">
      <span id="error-text"></span>
      <button id="dismiss-error" type="button">Dismiss</button>
    </div>

    <section class="kpis" aria-label="Mission metrics">
      <div class="kpi">
        <div class="kpi-label">Active Tasks</div>
        <div id="kpi-tasks" class="kpi-value">0</div>
        <div id="kpi-tasks-note" class="kpi-note">Supervisor queue</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Pending Drafts</div>
        <div id="kpi-drafts" class="kpi-value">0</div>
        <div class="kpi-note">Awaiting approval</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Today's Spend</div>
        <div id="kpi-spend" class="kpi-value">$0.0000</div>
        <div id="kpi-spend-note" class="kpi-note">USD across routed models</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">KV-Cache Hit Rate</div>
        <div id="kpi-cache" class="kpi-value">—</div>
        <div id="kpi-cache-note" class="kpi-note">Prompt prefix reuse</div>
      </div>
    </section>

    <main class="grid">
      <section class="panel" aria-labelledby="tasks-heading">
        <div class="panel-header">
          <h2 id="tasks-heading" class="panel-title">Active Tasks</h2>
          <span id="tasks-count" class="panel-meta">0 items</span>
        </div>
        <div class="panel-body">
          <div id="tasks-list" class="list">
            <div class="empty">Waiting for snapshot…</div>
          </div>
        </div>
      </section>

      <section class="panel" aria-labelledby="drafts-heading">
        <div class="panel-header">
          <h2 id="drafts-heading" class="panel-title">Pending Staged Drafts</h2>
          <span id="drafts-count" class="panel-meta">0 items</span>
        </div>
        <div class="panel-body">
          <div class="hint-bar">Approve staged drafts in Feishu or CLI via /draft approve &lt;id&gt;</div>
          <div id="drafts-list" class="list">
            <div class="empty">Waiting for snapshot…</div>
          </div>
        </div>
      </section>

      <section class="panel" aria-labelledby="autonomy-heading">
        <div class="panel-header">
          <h2 id="autonomy-heading" class="panel-title">Autonomy Dials</h2>
          <span class="panel-meta">watch · assist · autonomous</span>
        </div>
        <div class="panel-body">
          <div id="autonomy-list" class="list">
            <div class="empty">No autonomy policies reported yet.</div>
          </div>
        </div>
      </section>

      <section class="panel" aria-labelledby="activity-heading">
        <div class="panel-header">
          <h2 id="activity-heading" class="panel-title">While You Were Away</h2>
          <span id="activity-count" class="panel-meta">0 events</span>
        </div>
        <div class="panel-body">
          <div id="activity-list" class="list">
            <div class="empty">No recent activity recorded.</div>
          </div>
        </div>
      </section>
    </main>

    <footer class="footer">
      <span>Local-only console · zero external assets</span>
      <span id="last-updated" class="mono">Last updated: never</span>
    </footer>
  </div>

  <script>
    (() => {
      "use strict";

      const LEVELS = ["watch", "assist", "autonomous"];
      const FALLBACK_POLL_MS = 10000;

      let latestSnapshot = null;
      let fallbackTimer = null;
      let eventSource = null;

      const els = {
        connPill: document.getElementById("conn-pill"),
        connLabel: document.getElementById("conn-label"),
        muteStatus: document.getElementById("mute-status"),
        muteBtn: document.getElementById("mute-btn"),
        refreshBtn: document.getElementById("refresh-btn"),
        errorBanner: document.getElementById("error-banner"),
        errorText: document.getElementById("error-text"),
        dismissError: document.getElementById("dismiss-error"),
        kpiTasks: document.getElementById("kpi-tasks"),
        kpiDrafts: document.getElementById("kpi-drafts"),
        kpiSpend: document.getElementById("kpi-spend"),
        kpiCache: document.getElementById("kpi-cache"),
        tasksCount: document.getElementById("tasks-count"),
        tasksList: document.getElementById("tasks-list"),
        draftsCount: document.getElementById("drafts-count"),
        draftsList: document.getElementById("drafts-list"),
        autonomyList: document.getElementById("autonomy-list"),
        activityCount: document.getElementById("activity-count"),
        activityList: document.getElementById("activity-list"),
        lastUpdated: document.getElementById("last-updated"),
      };

      function escapeHtml(value) {
        return String(value ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      // Expose helper reference for safe serialization if needed by extensions.
      window.__nanoEscapeHtml = escapeHtml;

      function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function showError(message) {
        els.errorText.textContent = String(message || "Unknown error");
        els.errorBanner.classList.add("visible");
      }

      function clearError() {
        els.errorText.textContent = "";
        els.errorBanner.classList.remove("visible");
      }

      function setConnState(mode, label) {
        els.connPill.className = "pill " + mode;
        els.connLabel.textContent = label;
      }

      function formatTime(iso) {
        if (!iso) return "";
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return String(iso);
        return date.toLocaleString();
      }

      function pickNumber(candidates) {
        for (const value of candidates) {
          if (typeof value === "number" && Number.isFinite(value)) return value;
        }
        return null;
      }

      function formatUsd(amount) {
        if (amount === null) return "$0.0000";
        return "$" + amount.toFixed(amount >= 1 ? 2 : 4);
      }

      function formatHitRate(rate) {
        if (rate === null) return "—";
        const pct = rate <= 1 ? rate * 100 : rate;
        return pct.toFixed(1) + "%";
      }

      function getMuteUntil(snapshot) {
        if (!snapshot || typeof snapshot !== "object") return null;
        const raw = snapshot.muteUntil || (snapshot.quiet && snapshot.quiet.muteUntil) || null;
        if (!raw || typeof raw !== "string") return null;
        const ms = Date.parse(raw);
        if (!Number.isFinite(ms) || ms <= Date.now()) return null;
        return raw;
      }

      function normalizeAutonomyPolicies(snapshot) {
        const raw =
          (snapshot && (snapshot.autonomy || snapshot.autonomyPolicies || snapshot.policies)) || null;
        const list = [];
        if (Array.isArray(raw)) {
          for (const entry of raw) {
            if (!entry || typeof entry !== "object") continue;
            const capability = String(entry.capability || entry.key || entry.name || "").trim();
            if (!capability) continue;
            const level = LEVELS.includes(entry.level)
              ? entry.level
              : LEVELS.includes(entry.autonomyLevel)
                ? entry.autonomyLevel
                : null;
            list.push({ capability, level });
          }
        } else if (raw && typeof raw === "object") {
          for (const [capability, value] of Object.entries(raw)) {
            const level =
              typeof value === "string" && LEVELS.includes(value)
                ? value
                : value && typeof value === "object" && LEVELS.includes(value.level)
                  ? value.level
                  : null;
            list.push({ capability, level });
          }
        }
        return list;
      }

      function renderMute(snapshot) {
        const muteUntil = getMuteUntil(snapshot);
        if (muteUntil) {
          els.muteStatus.hidden = false;
          els.muteStatus.className = "pill fallback";
          els.muteStatus.textContent = "Muted until " + formatTime(muteUntil);
          els.muteBtn.textContent = "Unmute";
          els.muteBtn.classList.add("btn-muted-active");
          els.muteBtn.dataset.muted = "true";
        } else {
          els.muteStatus.hidden = true;
          els.muteStatus.textContent = "";
          els.muteBtn.textContent = "Mute 2h";
          els.muteBtn.classList.remove("btn-muted-active");
          els.muteBtn.dataset.muted = "false";
        }
      }

      function renderTasks(tasks) {
        els.tasksList.replaceChildren();
        els.kpiTasks.textContent = String(tasks.length);
        els.tasksCount.textContent = tasks.length + (tasks.length === 1 ? " item" : " items");

        if (tasks.length === 0) {
          els.tasksList.appendChild(el("div", "empty", "No active tasks."));
          return;
        }

        for (const task of tasks) {
          const card = el("div", "item");
          const top = el("div", "item-top");
          const title = task.title || task.goal || task.summary || task.id || "Task";
          top.appendChild(el("span", "item-title", title));

          const status = String(task.status || task.state || "active").toLowerCase();
          top.appendChild(el("span", "badge " + status, status));
          card.appendChild(top);

          const metaParts = [];
          if (task.id) metaParts.push("id: " + task.id);
          if (task.workerKind || task.worker) metaParts.push("worker: " + (task.workerKind || task.worker));
          if (task.updatedAt || task.createdAt) metaParts.push(formatTime(task.updatedAt || task.createdAt));
          if (metaParts.length > 0) {
            card.appendChild(el("div", "item-sub mono", metaParts.join(" · ")));
          }
          if (task.detail || task.description) {
            card.appendChild(el("p", "item-preview", task.detail || task.description));
          }
          els.tasksList.appendChild(card);
        }
      }

      function renderDrafts(drafts) {
        els.draftsList.replaceChildren();
        els.kpiDrafts.textContent = String(drafts.length);
        els.draftsCount.textContent = drafts.length + (drafts.length === 1 ? " item" : " items");

        if (drafts.length === 0) {
          els.draftsList.appendChild(el("div", "empty", "No pending staged drafts."));
          return;
        }

        for (const draft of drafts) {
          const card = el("div", "item");
          const top = el("div", "item-top");
          top.appendChild(el("span", "item-title", draft.title || draft.id || "Staged draft"));

          const level = String(draft.autonomyLevel || draft.status || "pending").toLowerCase();
          top.appendChild(el("span", "badge " + level, level));
          card.appendChild(top);

          const metaParts = [];
          if (draft.source) metaParts.push(draft.source);
          if (draft.actionKind) metaParts.push(draft.actionKind);
          if (draft.createdAt) metaParts.push(formatTime(draft.createdAt));
          if (metaParts.length > 0) {
            card.appendChild(el("div", "item-sub", metaParts.join(" · ")));
          }
          if (draft.triggerSummary) {
            card.appendChild(el("div", "item-sub", "Trigger: " + draft.triggerSummary));
          }
          if (draft.preview) {
            card.appendChild(el("p", "item-preview", draft.preview));
          }
          const id = draft.id || "<id>";
          card.appendChild(el("div", "hint-bar", "Approve via /draft approve " + id));
          els.draftsList.appendChild(card);
        }
      }

      function renderAutonomy(snapshot) {
        els.autonomyList.replaceChildren();
        const reported = normalizeAutonomyPolicies(snapshot);
        const rows = reported.length > 0 ? reported : [{ capability: "default", level: null }];

        if (reported.length === 0) {
          els.autonomyList.appendChild(
            el(
              "div",
              "item-sub",
              "No capability policies reported by daemon yet — dial below writes the default capability.",
            ),
          );
        }

        for (const row of rows) {
          const container = el("div", "dial-row");
          container.appendChild(el("span", "dial-name", row.capability));

          const group = el("div", "dial-group");
          group.setAttribute("role", "group");
          group.setAttribute("aria-label", "Autonomy level for " + row.capability);

          for (const level of LEVELS) {
            const btn = el("button", "dial-btn lvl-" + level, level);
            btn.type = "button";
            btn.setAttribute("aria-pressed", row.level === level ? "true" : "false");
            btn.addEventListener("click", () => {
              void updateAutonomy(row.capability, level, group);
            });
            group.appendChild(btn);
          }

          container.appendChild(group);
          els.autonomyList.appendChild(container);
        }
      }

      function renderActivity(entries) {
        els.activityList.replaceChildren();
        els.activityCount.textContent = entries.length + (entries.length === 1 ? " event" : " events");

        if (entries.length === 0) {
          els.activityList.appendChild(el("div", "empty", "No recent activity recorded."));
          return;
        }

        for (const entry of entries) {
          const card = el("div", "item");
          const top = el("div", "item-top");
          top.appendChild(el("span", "item-title", entry.decision || entry.trigger || entry.id || "Event"));

          const level = String(entry.autonomyLevel || "watch").toLowerCase();
          top.appendChild(el("span", "badge " + level, level));
          card.appendChild(top);

          const metaParts = [];
          if (entry.trigger) metaParts.push("trigger: " + entry.trigger);
          if (entry.createdAt) metaParts.push(formatTime(entry.createdAt));
          if (metaParts.length > 0) {
            card.appendChild(el("div", "item-sub", metaParts.join(" · ")));
          }
          if (entry.rationale) {
            card.appendChild(el("p", "item-preview", entry.rationale));
          }
          if (entry.undoTaskId) {
            card.appendChild(el("div", "item-sub mono", "undoTaskId: " + entry.undoTaskId));
          }
          els.activityList.appendChild(card);
        }
      }

      function renderSnapshot(snapshot) {
        if (!snapshot || typeof snapshot !== "object") return;
        latestSnapshot = snapshot;

        const tasks = Array.isArray(snapshot.tasks)
          ? snapshot.tasks
          : Array.isArray(snapshot.activeTasks)
            ? snapshot.activeTasks
            : [];
        const drafts = Array.isArray(snapshot.drafts)
          ? snapshot.drafts
          : Array.isArray(snapshot.pendingDrafts)
            ? snapshot.pendingDrafts
            : [];
        const activity = Array.isArray(snapshot.activity)
          ? snapshot.activity
          : Array.isArray(snapshot.activityLedger)
            ? snapshot.activityLedger
            : Array.isArray(snapshot.recentActivity)
              ? snapshot.recentActivity
              : [];

        const metrics = snapshot.metrics && typeof snapshot.metrics === "object" ? snapshot.metrics : {};
        const cost = snapshot.cost && typeof snapshot.cost === "object" ? snapshot.cost : {};
        const telemetry =
          snapshot.telemetry && typeof snapshot.telemetry === "object" ? snapshot.telemetry : {};
        const spend = pickNumber([
          telemetry.totalCostUsd,
          telemetry.spendUsd,
          snapshot.spendUsd,
          snapshot.todaySpendUsd,
          metrics.spendUsd,
          metrics.todaySpendUsd,
          cost.todayUsd,
        ]);
        const hitRate = pickNumber([
          telemetry.cacheHitRate,
          telemetry.kvCacheHitRate,
          snapshot.kvCacheHitRate,
          snapshot.cacheHitRate,
          metrics.kvCacheHitRate,
          metrics.cacheHitRate,
        ]);

        els.kpiSpend.textContent = formatUsd(spend);
        els.kpiCache.textContent = formatHitRate(hitRate);

        renderMute(snapshot);
        renderTasks(tasks);
        renderDrafts(drafts);
        renderAutonomy(snapshot);
        renderActivity(activity);

        els.lastUpdated.textContent = "Last updated: " + new Date().toLocaleTimeString();
      }

      async function fetchSnapshot() {
        try {
          const res = await fetch("/api/mission/snapshot", { cache: "no-store" });
          if (!res.ok) {
            throw new Error("Snapshot request failed (" + res.status + ")");
          }
          const data = await res.json();
          clearError();
          renderSnapshot(data);
        } catch (err) {
          showError(err instanceof Error ? err.message : "Failed to load mission snapshot");
        }
      }

      async function updateAutonomy(capability, level, groupEl) {
        const buttons = Array.from(groupEl.querySelectorAll("button"));
        for (const b of buttons) b.disabled = true;
        try {
          const res = await fetch("/api/mission/autonomy", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ capability, level }),
          });
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.error || "Failed to update autonomy (" + res.status + ")");
          }
          clearError();
          await fetchSnapshot();
        } catch (err) {
          showError(err instanceof Error ? err.message : "Failed to update autonomy");
        } finally {
          for (const b of buttons) b.disabled = false;
        }
      }

      async function toggleMute() {
        const currentlyMuted = els.muteBtn.dataset.muted === "true";
        const minutes = currentlyMuted ? 0 : 120;
        els.muteBtn.disabled = true;
        try {
          const res = await fetch("/api/mission/mute", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ minutes }),
          });
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.error || "Failed to update mute (" + res.status + ")");
          }
          const data = await res.json();
          clearError();
          if (latestSnapshot) {
            renderSnapshot(Object.assign({}, latestSnapshot, { muteUntil: data.muteUntil ?? null }));
          } else {
            await fetchSnapshot();
          }
        } catch (err) {
          showError(err instanceof Error ? err.message : "Failed to update mute");
        } finally {
          els.muteBtn.disabled = false;
        }
      }

      function startFallbackPolling() {
        if (fallbackTimer !== null) return;
        fallbackTimer = window.setInterval(() => {
          void fetchSnapshot();
        }, FALLBACK_POLL_MS);
      }

      function stopFallbackPolling() {
        if (fallbackTimer === null) return;
        window.clearInterval(fallbackTimer);
        fallbackTimer = null;
      }

      function connectStream() {
        if (typeof window.EventSource !== "function") {
          setConnState("fallback", "Snapshot polling");
          void fetchSnapshot();
          startFallbackPolling();
          return;
        }

        if (eventSource) {
          eventSource.close();
        }

        eventSource = new EventSource("/api/mission/stream");

        eventSource.onopen = () => {
          stopFallbackPolling();
          setConnState("live", "SSE live");
        };

        eventSource.addEventListener("snapshot", (ev) => {
          try {
            const parsed = JSON.parse(ev.data);
            clearError();
            stopFallbackPolling();
            setConnState("live", "SSE live");
            renderSnapshot(parsed);
          } catch {
            void fetchSnapshot();
          }
        });

        for (const eventName of ["update", "task", "draft", "activity", "autonomy", "mute"]) {
          eventSource.addEventListener(eventName, () => {
            void fetchSnapshot();
          });
        }

        eventSource.onerror = () => {
          setConnState("fallback", "Snapshot fallback");
          void fetchSnapshot();
          startFallbackPolling();
        };
      }

      els.refreshBtn.addEventListener("click", () => {
        void fetchSnapshot();
      });
      els.muteBtn.addEventListener("click", () => {
        void toggleMute();
      });
      els.dismissError.addEventListener("click", clearError);

      window.addEventListener("beforeunload", () => {
        stopFallbackPolling();
        if (eventSource) {
          eventSource.close();
          eventSource = null;
        }
      });

      void fetchSnapshot();
      connectStream();
    })();
  </script>
</body>
</html>
`;
}
