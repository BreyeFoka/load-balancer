// Vanilla JS on purpose: this is a small admin surface served directly by
// @balancer/control-api with no build step. Reach for a framework once the
// UI actually outgrows this file, not before.

const TOKEN_KEY = 'lb_token';
const DASHBOARD_INTERVAL_MS = 2000;
const EVENTS_INTERVAL_MS = 5000;

const state = {
  activeTab: 'dashboard',
  autoRefresh: true,
  dashboardTimer: null,
  eventsTimer: null,
};

// ---- API client ---------------------------------------------------------

function getToken() {
  return localStorage.getItem(TOKEN_KEY) ?? '';
}

function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

async function api(path, options = {}) {
  const token = getToken();
  const headers = { ...options.headers };
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (options.body) headers['content-type'] = 'application/json';

  const response = await fetch(path, { ...options, headers });

  if (response.status === 401) {
    const provided = window.prompt('Admin token required:');
    if (provided) {
      setToken(provided);
      return api(path, options); // retry once with the new token
    }
    throw new Error('unauthorized');
  }

  setConnStatus(true);
  return response;
}

// ---- Connection indicator ------------------------------------------------

function setConnStatus(ok, label) {
  const el = document.getElementById('conn-status');
  const text = document.getElementById('conn-label');
  el.classList.toggle('ok', ok === true);
  el.classList.toggle('error', ok === false);
  text.textContent = label ?? (ok ? 'connected' : 'unreachable');
}

// ---- Tabs -----------------------------------------------------------------

function initTabs() {
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  }
}

function switchTab(name) {
  state.activeTab = name;
  for (const tab of document.querySelectorAll('.tab')) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  for (const view of document.querySelectorAll('.view')) {
    view.classList.toggle('is-active', view.id === `view-${name}`);
  }

  stopPolling();
  if (name === 'dashboard') startDashboardPolling();
  if (name === 'config') loadConfig();
  if (name === 'events') startEventsPolling();
}

function stopPolling() {
  if (state.dashboardTimer) clearInterval(state.dashboardTimer);
  if (state.eventsTimer) clearInterval(state.eventsTimer);
  state.dashboardTimer = null;
  state.eventsTimer = null;
}

// ---- Dashboard --------------------------------------------------------

function startDashboardPolling() {
  refreshDashboard();
  state.dashboardTimer = setInterval(() => {
    if (state.autoRefresh) refreshDashboard();
  }, DASHBOARD_INTERVAL_MS);
}

async function refreshDashboard() {
  try {
    const response = await api('/api/snapshot');
    const snapshot = await response.json();
    renderPools(snapshot.pools ?? []);
  } catch (error) {
    setConnStatus(false, 'unreachable');
    console.error('snapshot fetch failed', error);
  }
}

function renderPools(pools) {
  const container = document.getElementById('pools');

  if (pools.length === 0) {
    container.innerHTML = '<div class="empty">No pools configured.</div>';
    return;
  }

  container.innerHTML = pools.map(renderPoolCard).join('');

  for (const button of container.querySelectorAll('[data-drain]')) {
    button.addEventListener('click', () => toggleDrain(button.dataset.pool, button.dataset.drain, button.dataset.action));
  }
}

function renderPoolCard(pool) {
  const rows = pool.backends
    .map(
      (backend) => `
      <tr>
        <td>${escapeHtml(backend.address)}</td>
        <td>${renderBadge(backend.health, backend.ejected)}</td>
        <td>${backend.inFlight}</td>
        <td>${backend.latencyEstimateMs === null ? '—' : `${backend.latencyEstimateMs.toFixed(1)} ms`}</td>
        <td>${backend.totalRequests}</td>
        <td>${backend.totalFailures}</td>
        <td class="backend-actions">
          ${
            backend.health === 'draining'
              ? `<button class="link-btn" data-drain="${escapeAttr(backend.id)}" data-pool="${escapeAttr(pool.name)}" data-action="undrain">resume</button>`
              : `<button class="link-btn" data-drain="${escapeAttr(backend.id)}" data-pool="${escapeAttr(pool.name)}" data-action="drain">drain</button>`
          }
        </td>
      </tr>`,
    )
    .join('');

  return `
    <div class="pool-card">
      <div class="pool-card-header">
        <span class="pool-name">${escapeHtml(pool.name)}</span>
        <span class="pool-algorithm">${escapeHtml(pool.algorithm)}</span>
        <span class="pool-count">${pool.backends.length} backend${pool.backends.length === 1 ? '' : 's'}</span>
      </div>
      <table class="backends">
        <thead>
          <tr>
            <th>Address</th>
            <th>Health</th>
            <th>In-flight</th>
            <th>Latency</th>
            <th>Requests</th>
            <th>Failures</th>
            <th></th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function renderBadge(health, ejected) {
  const label = ejected ? 'ejected' : health;
  return `<span class="badge badge-${health}">${escapeHtml(label)}</span>`;
}

async function toggleDrain(backendId, pool, action) {
  const method = action === 'drain' ? 'POST' : 'DELETE';
  try {
    await api(`/api/pools/${encodeURIComponent(pool)}/backends/${encodeURIComponent(backendId)}/drain`, { method });
    refreshDashboard();
  } catch (error) {
    console.error('drain toggle failed', error);
  }
}

// ---- Config editor ------------------------------------------------------

async function loadConfig() {
  const editor = document.getElementById('config-editor');
  try {
    const response = await api('/api/config');
    const data = await response.json();
    editor.value = data.raw;
    document.getElementById('config-format').textContent = data.format;
  } catch (error) {
    showBanner('error', `failed to load config: ${error.message}`);
  }
}

async function validateConfig() {
  await submitConfig('/api/config/validate', 'POST', 'looks valid');
}

async function saveConfig() {
  await submitConfig('/api/config', 'PUT', 'saved and applied');
}

async function submitConfig(path, method, successMessage) {
  const editor = document.getElementById('config-editor');
  const format = document.getElementById('config-format').textContent || 'yaml';
  hideIssues();

  try {
    const response = await api(path, {
      method,
      body: JSON.stringify({ raw: editor.value, format }),
    });
    const data = await response.json();

    if (!response.ok) {
      showBanner('error', data.error ?? 'validation failed');
      if (data.issues) showIssues(data.issues);
      return;
    }

    showBanner('success', successMessage);
  } catch (error) {
    showBanner('error', error.message);
  }
}

function showBanner(kind, message) {
  const banner = document.getElementById('config-banner');
  banner.hidden = false;
  banner.className = `banner banner-${kind}`;
  banner.textContent = message;
}

function showIssues(issues) {
  const list = document.getElementById('config-issues');
  list.hidden = false;
  list.innerHTML = issues
    .map((issue) => `<li><span class="path">${escapeHtml(issue.path || '(document)')}</span>${escapeHtml(issue.message)}</li>`)
    .join('');
}

function hideIssues() {
  const list = document.getElementById('config-issues');
  list.hidden = true;
  list.innerHTML = '';
}

// ---- Events ---------------------------------------------------------------

function startEventsPolling() {
  refreshEvents();
  state.eventsTimer = setInterval(refreshEvents, EVENTS_INTERVAL_MS);
}

async function refreshEvents() {
  try {
    const response = await api('/api/events?limit=100');
    const data = await response.json();
    renderEvents(data.events ?? []);
  } catch (error) {
    console.error('events fetch failed', error);
  }
}

function renderEvents(events) {
  const list = document.getElementById('events');
  if (events.length === 0) {
    list.innerHTML = '<li class="empty">No events yet.</li>';
    return;
  }
  list.innerHTML = events
    .map(
      (event) => `
      <li>
        <time>${new Date(event.at).toLocaleTimeString()}</time>
        <span class="kind">${escapeHtml(event.kind)}</span>
        <span class="detail">${escapeHtml(JSON.stringify(event.detail))}</span>
      </li>`,
    )
    .join('');
}

// ---- Utilities --------------------------------------------------------

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function escapeAttr(value) {
  return escapeHtml(value);
}

// ---- Boot -------------------------------------------------------------

function init() {
  initTabs();

  document.getElementById('auto-refresh').addEventListener('change', (event) => {
    state.autoRefresh = event.target.checked;
  });
  document.getElementById('config-validate').addEventListener('click', validateConfig);
  document.getElementById('config-save').addEventListener('click', saveConfig);

  startDashboardPolling();
}

init();
