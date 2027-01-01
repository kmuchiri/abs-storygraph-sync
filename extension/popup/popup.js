const statusDot = document.getElementById('status-dot');
const statusBanner = document.getElementById('status-banner');
const syncBtn = document.getElementById('sync-btn');
const openSgBtn = document.getElementById('open-sg-btn');
const lastRunTime = document.getElementById('last-run-time');
const resultsSection = document.getElementById('results-section');
const resultsList = document.getElementById('results-list');
const settingsForm = document.getElementById('settings-form');
const serverUrlInput = document.getElementById('server-url');
const apiTokenInput = document.getElementById('api-token');
const autoSyncInput = document.getElementById('auto-sync');
const intervalInput = document.getElementById('interval-min');
const saveMsg = document.getElementById('save-msg');

function renderState({ settings, lastRun, syncState }) {
  if (settings) {
    serverUrlInput.value = settings.serverUrl || 'http://localhost:5465';
    apiTokenInput.value = settings.apiToken || '';
    autoSyncInput.checked = Boolean(settings.autoSync);
    intervalInput.value = settings.intervalMinutes || 15;
  }

  syncBtn.disabled = syncState === 'syncing';
  syncBtn.textContent = syncState === 'syncing' ? 'Syncing…' : 'Sync Now';

  if (!lastRun) {
    statusDot.className = 'logo-dot';
    statusBanner.className = 'banner';
    statusBanner.textContent = '';
    lastRunTime.textContent = 'Never synced';
    resultsSection.hidden = true;
    return;
  }

  const timeStr = lastRun.timestamp ? new Date(lastRun.timestamp).toLocaleTimeString() : '';
  lastRunTime.textContent = timeStr ? `Last run: ${timeStr}` : '';

  if (lastRun.status === 'ok') {
    statusDot.className = 'logo-dot ok';
    statusBanner.className = 'banner ok show';
  } else if (lastRun.status === 'blocked' || lastRun.status === 'unconfigured') {
    statusDot.className = 'logo-dot warn';
    statusBanner.className = 'banner warn show';
  } else {
    statusDot.className = 'logo-dot err';
    statusBanner.className = 'banner err show';
  }
  statusBanner.textContent = lastRun.message || '';

  const results = lastRun.results || [];
  if (results.length > 0) {
    resultsSection.hidden = false;
    resultsList.textContent = '';
    for (const r of results) {
      const row = document.createElement('div');
      row.className = 'result-item';

      const badge = document.createElement('span');
      badge.className = `badge ${r.status || 'error'}`;
      badge.textContent = String(r.status || 'error').replace('_', ' ');

      const title = document.createElement('span');
      title.className = 'result-title';
      title.textContent = r.title || '';
      title.title = r.error ? `${r.title} — ${r.error}` : r.title || '';

      row.appendChild(badge);
      row.appendChild(title);
      resultsList.appendChild(row);
    }
  } else {
    resultsSection.hidden = true;
  }
}

async function refreshState() {
  const state = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  renderState(state || {});
}

openSgBtn.addEventListener('click', async () => {
  await chrome.tabs.create({ url: 'https://app.thestorygraph.com/' });
});

syncBtn.addEventListener('click', async () => {
  syncBtn.disabled = true;
  syncBtn.textContent = 'Syncing…';
  try {
    await chrome.runtime.sendMessage({ type: 'SYNC_NOW' });
  } finally {
    await refreshState();
  }
});

settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  saveMsg.textContent = '';
  const serverUrl = serverUrlInput.value.trim().replace(/\/+$/, '');
  const apiToken = apiTokenInput.value.trim();
  const autoSync = autoSyncInput.checked;
  const intervalMinutes = Math.max(5, Number(intervalInput.value) || 15);

  let parsed;
  try {
    parsed = new URL(serverUrl);
  } catch {
    saveMsg.textContent = 'Invalid URL';
    return;
  }

  // Request optional host permission for non-localhost servers inside the user gesture
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    const originPattern = `${parsed.origin}/*`;
    const granted = await chrome.permissions.request({ origins: [originPattern] });
    if (!granted) {
      saveMsg.textContent = 'Host permission denied';
      return;
    }
  }

  await chrome.runtime.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { serverUrl, apiToken, autoSync, intervalMinutes },
  });
  saveMsg.textContent = '✓ Saved';
  setTimeout(() => {
    saveMsg.textContent = '';
  }, 2500);
});

refreshState();
