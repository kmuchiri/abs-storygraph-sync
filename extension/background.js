const STORYGRAPH_BASE = 'https://app.thestorygraph.com';
const ALARM_NAME = 'abs-storygraph-sync';

const DEFAULT_SETTINGS = {
  serverUrl: 'http://localhost:5465',
  apiToken: '',
  autoSync: true,
  intervalMinutes: 15,
};

const STATUS_LABELS = {
  'to-read': 'to read',
  'currently-reading': 'currently reading',
  'read': 'read',
};

// ── Storage & Alarm Helpers ──────────────────────────────────────────────────

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function scheduleAlarm() {
  const settings = await getSettings();
  await chrome.alarms.clear(ALARM_NAME);
  if (settings.autoSync && settings.serverUrl && settings.apiToken) {
    const periodInMinutes = Math.max(5, Number(settings.intervalMinutes) || 15);
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes });
  }
}

async function setBadge(text, color = '#8b5cf6') {
  await chrome.action.setBadgeText({ text });
  if (text) {
    await chrome.action.setBadgeBackgroundColor({ color });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── StoryGraph HTML Helpers (Service-Worker safe, no DOMParser) ──────────────

function isCloudflareChallenge(resp, html) {
  const cfMitigated = (resp.headers.get('cf-mitigated') || '').toLowerCase();
  if (cfMitigated.includes('challenge')) return true;
  if (resp.status === 403 || resp.status === 503) {
    const snippet = (html || '').slice(0, 4000);
    if (
      snippet.includes('Just a moment...') ||
      snippet.includes('challenges.cloudflare.com') ||
      snippet.includes('cf-browser-verification')
    ) {
      return true;
    }
  }
  return false;
}

function extractCsrf(html) {
  const m =
    html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i) ||
    html.match(/<input[^>]+name=["']authenticity_token["'][^>]+value=["']([^"']+)["']/i);
  return m ? m[1] : null;
}

function extractFirstBookId(html) {
  let m = html.match(/<a[^>]+class=["'][^"']*book-title-link[^"']*["'][^>]+href=["']\/books\/([^/?#"']+)/i);
  if (m) return m[1];
  m = html.match(/<a[^>]+href=["']\/books\/([^/?#"']+)["'][^>]+class=["'][^"']*book-title-link[^"']*["']/i);
  if (m) return m[1];

  const containerIdx = html.indexOf('book-title-author-and-series');
  if (containerIdx !== -1) {
    const slice = html.slice(containerIdx, containerIdx + 1500);
    m = slice.match(/href=["']\/books\/([^/?#"']+)/i);
    if (m) return m[1];
  }
  return null;
}

function extractCurrentStatus(html) {
  const m = html.match(/class=["'][^"']*read-status-label[^"']*["'][^>]*>([^<]+)</i);
  return m ? m[1].trim().toLowerCase() : '';
}

function extractCurrentProgress(html) {
  const m = html.match(
    /(?:name=["']read_status\[progress_number\]["']|class=["'][^"']*read-status-progress-number[^"']*["'])[^>]*value=["']([^"']*)["']/i
  );
  if (!m || !m[1]) return null;
  const parsed = Number.parseFloat(m[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractBookPages(html) {
  const m = html.match(
    /(?:name=["']read_status\[book_num_of_pages\]["']|class=["'][^"']*read-status-book-num-of-pages[^"']*["'])[^>]*value=["']([^"']*)["']/i
  );
  return m && m[1] ? m[1] : '0';
}

class StoryGraphBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoryGraphBlockedError';
  }
}

class StoryGraphAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoryGraphAuthError';
  }
}

// ── StoryGraph Requests (uses browser's own logged-in cookies) ───────────────

async function sgGet(path) {
  const resp = await fetch(`${STORYGRAPH_BASE}${path}`, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
  });
  const html = await resp.text();
  if (isCloudflareChallenge(resp, html)) {
    throw new StoryGraphBlockedError(
      `Cloudflare verification required (HTTP ${resp.status}). Open StoryGraph in a tab to verify.`
    );
  }
  if (resp.url.includes('sign_in')) {
    throw new StoryGraphAuthError('Not signed in to StoryGraph. Open StoryGraph in a tab and sign in.');
  }
  return { resp, html, csrf: extractCsrf(html) };
}

async function sgPost(path, paramsObj, csrf) {
  const body = new URLSearchParams(paramsObj);
  const resp = await fetch(`${STORYGRAPH_BASE}${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-CSRF-Token': csrf || '',
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'text/javascript, application/javascript, */*; q=0.01',
    },
    body: body.toString(),
  });
  const text = await resp.text();
  if (isCloudflareChallenge(resp, text)) {
    throw new StoryGraphBlockedError(
      `Cloudflare verification required (HTTP ${resp.status} on POST ${path}). Open StoryGraph in a tab.`
    );
  }
  return resp;
}

async function searchStoryGraphBook(book) {
  const candidates = [];
  if (book.isbn) candidates.push(book.isbn.trim());
  if (book.clean_title) candidates.push(`${book.clean_title} ${book.author || ''}`.trim());
  if (book.base_title && book.base_title !== book.clean_title) {
    candidates.push(`${book.base_title} ${book.author || ''}`.trim());
  }
  if (book.base_title && book.author) candidates.push(book.base_title.trim());
  if (book.title && book.title !== book.clean_title) {
    candidates.push(`${book.title} ${book.author || ''}`.trim());
  }

  const seen = new Set();
  for (const term of candidates) {
    if (!term || seen.has(term)) continue;
    seen.add(term);
    const { resp, html } = await sgGet(`/browse?search_term=${encodeURIComponent(term)}`);
    if (resp.status !== 200) continue;
    const bookId = extractFirstBookId(html);
    if (bookId) return bookId;
  }
  return null;
}

async function syncSingleBook(book) {
  const bookId = book.book_id || (await searchStoryGraphBook(book));
  if (!bookId) {
    return {
      title: book.title,
      status: 'not_found',
      target_status: book.target_status,
      progress_percent: book.progress_percent,
      current_minutes: book.current_minutes,
    };
  }

  let { html, csrf } = await sgGet(`/books/${bookId}`);
  if (!csrf) {
    throw new StoryGraphAuthError('Missing CSRF token on StoryGraph book page — please sign in again.');
  }

  const targetStatus = book.target_status;
  const targetLabel = STATUS_LABELS[targetStatus] || targetStatus;
  const currentStatus = extractCurrentStatus(html);
  const alreadyMatched =
    currentStatus.includes(targetLabel) ||
    (targetStatus === 'currently-reading' && currentStatus.includes('rereading'));

  let ok = true;
  let statusChanged = false;
  if (!alreadyMatched) {
    const r = await sgPost(
      `/update-status.js?book_id=${encodeURIComponent(bookId)}&status=${encodeURIComponent(targetStatus)}`,
      { authenticity_token: csrf },
      csrf
    );
    ok = r.ok || r.status === 302;
    statusChanged = true;
  }

  const targetPct = targetStatus === 'read' ? 100 : book.progress_percent;
  const currentPct = alreadyMatched ? extractCurrentProgress(html) : null;
  const skipProgress =
    targetStatus === 'to-read' ||
    (alreadyMatched &&
      (targetStatus === 'read' || (currentPct !== null && Math.abs(currentPct - targetPct) < 0.5)));

  if (ok && !skipProgress) {
    if (statusChanged) {
      const refreshed = await sgGet(`/books/${bookId}`);
      html = refreshed.html;
      if (refreshed.csrf) csrf = refreshed.csrf;
    }
    const bookPages = extractBookPages(html);
    const r = await sgPost(
      '/update-progress',
      {
        'read_status[progress_number]': String(Math.round(targetPct * 10) / 10),
        'read_status[progress_type]': 'percentage',
        'read_status[book_num_of_pages]': bookPages,
        book_id: bookId,
        on_book_page: 'true',
        authenticity_token: csrf,
      },
      csrf
    );
    ok = r.ok || r.status === 302;
  }

  return {
    title: book.title,
    status: ok ? 'success' : 'failed',
    book_id: bookId,
    target_status: targetStatus,
    progress_percent: book.progress_percent,
    current_minutes: book.current_minutes,
  };
}

// ── Main Sync Runner ─────────────────────────────────────────────────────────

async function reportToServer(serverUrl, apiToken, payload) {
  try {
    await fetch(`${serverUrl}/api/ext/report`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn('Failed to report sync results to server:', err);
  }
}

async function runSync({ force = false } = {}) {
  const { syncState = 'idle' } = await chrome.storage.session.get('syncState');
  if (syncState === 'syncing') {
    return { status: 'busy', message: 'Sync already in progress' };
  }

  const settings = await getSettings();
  const serverUrl = (settings.serverUrl || '').replace(/\/+$/, '');
  const apiToken = (settings.apiToken || '').trim();

  if (!serverUrl || !apiToken) {
    const run = {
      timestamp: new Date().toISOString(),
      status: 'unconfigured',
      message: 'Configure your server URL and Extension API Token first.',
      results: [],
    };
    await chrome.storage.local.set({ lastRun: run });
    return run;
  }

  await chrome.storage.session.set({ syncState: 'syncing' });
  await setBadge('…', '#8b5cf6');

  try {
    const pendingResp = await fetch(`${serverUrl}/api/ext/pending${force ? '?force=1' : ''}`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    if (pendingResp.status === 401) {
      throw new Error('Invalid Extension API Token (HTTP 401). Copy the token from the web UI.');
    }
    if (!pendingResp.ok) {
      const errData = await pendingResp.json().catch(() => ({}));
      throw new Error(errData.error || `Server returned HTTP ${pendingResp.status}`);
    }
    const { pending = [], total_books = 0 } = await pendingResp.json();

    if (pending.length === 0) {
      await reportToServer(serverUrl, apiToken, { results: [], sg_status: 'ok', sg_error: '' });
      const run = {
        timestamp: new Date().toISOString(),
        status: 'ok',
        message: `All ${total_books} books already up to date.`,
        synced: 0,
        pending: 0,
        totalBooks: total_books,
        results: [],
      };
      await chrome.storage.local.set({ lastRun: run });
      await setBadge('');
      return run;
    }

    // Verify StoryGraph session first before looping
    const home = await sgGet('/');
    if (!home.csrf) {
      throw new StoryGraphAuthError('Not signed in to StoryGraph. Open StoryGraph in a tab and sign in.');
    }

    const results = [];
    for (let i = 0; i < pending.length; i++) {
      const book = pending[i];
      try {
        const res = await syncSingleBook(book);
        results.push(res);
      } catch (err) {
        if (err instanceof StoryGraphBlockedError || err instanceof StoryGraphAuthError) {
          const st = err instanceof StoryGraphBlockedError ? 'blocked' : 'auth_error';
          for (let j = i; j < pending.length; j++) {
            results.push({
              title: pending[j].title,
              status: st,
              error: err.message,
              progress_percent: pending[j].progress_percent,
              current_minutes: pending[j].current_minutes,
            });
          }
          await reportToServer(serverUrl, apiToken, {
            results,
            sg_status: st,
            sg_error: err.message,
          });
          const run = {
            timestamp: new Date().toISOString(),
            status: st,
            message: err.message,
            synced: results.filter((r) => r.status === 'success').length,
            pending: pending.length,
            totalBooks: total_books,
            results,
          };
          await chrome.storage.local.set({ lastRun: run });
          await setBadge('!', '#fbbf24');
          return run;
        }
        results.push({
          title: book.title,
          status: 'error',
          error: err.message || String(err),
          progress_percent: book.progress_percent,
          current_minutes: book.current_minutes,
        });
      }
      if (i < pending.length - 1) {
        await sleep(400);
      }
    }

    const syncedCount = results.filter((r) => r.status === 'success').length;
    await reportToServer(serverUrl, apiToken, {
      results,
      sg_status: 'ok',
      sg_error: '',
    });

    const run = {
      timestamp: new Date().toISOString(),
      status: 'ok',
      message: `Synced ${syncedCount}/${pending.length} pending books.`,
      synced: syncedCount,
      pending: pending.length,
      totalBooks: total_books,
      results,
    };
    await chrome.storage.local.set({ lastRun: run });
    await setBadge('');
    return run;
  } catch (err) {
    const isBlocked = err instanceof StoryGraphBlockedError;
    const isAuth = err instanceof StoryGraphAuthError;
    const status = isBlocked ? 'blocked' : isAuth ? 'auth_error' : 'error';
    if (isBlocked || isAuth) {
      await reportToServer(serverUrl, apiToken, {
        results: [],
        sg_status: status,
        sg_error: err.message,
      });
    }
    const run = {
      timestamp: new Date().toISOString(),
      status,
      message: err.message || String(err),
      results: [],
    };
    await chrome.storage.local.set({ lastRun: run });
    await setBadge('!', isBlocked ? '#fbbf24' : '#f87171');
    return run;
  } finally {
    await chrome.storage.session.set({ syncState: 'idle' });
  }
}

// ── Event Listeners ──────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async () => {
  await scheduleAlarm();
});

chrome.runtime.onStartup.addListener(async () => {
  await scheduleAlarm();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    await runSync();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === 'SYNC_NOW') {
      const result = await runSync({ force: Boolean(message.force) });
      sendResponse(result);
    } else if (message?.type === 'UPDATE_SETTINGS') {
      await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...(message.settings || {}) } });
      await scheduleAlarm();
      sendResponse({ ok: true });
    } else if (message?.type === 'GET_STATE') {
      const settings = await getSettings();
      const { lastRun = null } = await chrome.storage.local.get('lastRun');
      const { syncState = 'idle' } = await chrome.storage.session.get('syncState');
      sendResponse({ settings, lastRun, syncState });
    } else {
      sendResponse({ error: 'Unknown message type' });
    }
  })();
  return true;
});
