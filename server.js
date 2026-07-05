const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const RD_BASE = 'http://127.0.0.1:8899';
const PORT = 3456;
const POLL_INTERVAL = 2000; // poll resources every 2s
const MAX_CONSECUTIVE_FAILURES = 3; // stop polling after this many failures
const HEALTH_CHECK_INTERVAL = 10000; // re-check connectivity every 10s when paused

// Serve static frontend
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// --- Connection health tracking ---
let consecutiveFailures = 0;
let pollingPaused = false;
let healthTimer = null;

function onConnectionFailure(err) {
  consecutiveFailures++;
  console.error(`[RD-API] Connection failure #${consecutiveFailures}: ${err?.message || err}`);
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && !pollingPaused) {
    pollingPaused = true;
    console.warn(`[RD-API] ⚠️  ${MAX_CONSECUTIVE_FAILURES} consecutive failures — PAUSING polling to prevent ENOBUFS`);
    broadcast({ type: 'backend-status', status: 'disconnected', message: 'res-downloader backend unreachable, polling paused' });
    // Start periodic health checks at slower interval
    startHealthCheck();
  }
}

function onConnectionSuccess() {
  if (consecutiveFailures > 0) {
    console.log('[RD-API] ✅ Connection restored');
  }
  consecutiveFailures = 0;
  if (pollingPaused) {
    pollingPaused = false;
    stopHealthCheck();
    broadcast({ type: 'backend-status', status: 'connected', message: 'res-downloader backend reconnected' });
    console.log('[RD-API] ✅ Polling resumed');
  }
}

function startHealthCheck() {
  if (healthTimer) return;
  healthTimer = setInterval(async () => {
    try {
      await rdApiRaw('GET', '/api/is-proxy');
      onConnectionSuccess();
    } catch (e) {
      // still down, stay paused
    }
  }, HEALTH_CHECK_INTERVAL);
}

function stopHealthCheck() {
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
}

// --- Helper: call res-downloader API ---
// Raw version that throws on connection errors (for health checking)
async function rdApiRaw(method, apiPath, body) {
  const url = `${RD_BASE}${apiPath}`;
  const opts = { method, signal: AbortSignal.timeout(5000) };
  if (body) {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(url, opts);
  return await resp.json();
}

// Safe version that catches errors and tracks health
async function rdApi(method, apiPath, body) {
  try {
    const result = await rdApiRaw(method, apiPath, body);
    onConnectionSuccess();
    return result;
  } catch (e) {
    onConnectionFailure(e);
    return { code: 0, message: e.message };
  }
}

// --- REST endpoints for frontend ---

// Proxy status + toggle
app.get('/api/status', async (_req, res) => {
  const [proxyRes, configRes] = await Promise.all([
    rdApi('GET', '/api/is-proxy'),
    rdApi('GET', '/api/get-config'),
  ]);
  res.json({
    proxy: proxyRes.data?.value ?? false,
    saveDir: configRes.data?.SaveDirectory ?? '',
    version: '3.1.3-mod',
  });
});

app.post('/api/proxy/:action', async (req, res) => {
  const action = req.params.action; // on | off
  const endpoint = action === 'on' ? '/api/proxy-open' : '/api/proxy-unset';
  const result = await rdApi('GET', endpoint);
  res.json(result);
});

// Smart filter: remove likely-invalid video resources
function isValidResource(item) {
  const url = (item.Url || '').toLowerCase();
  const domain = (item.Domain || '').toLowerCase();
  const size = item.Size || 0;
  const classify = item.Classify || '';
  const suffix = (item.Suffix || '').toLowerCase();

  // 1. Tracking/ad pixels disguised as media
  const trackingPatterns = ['/se.jpg', '/v.gif', '/mwb2.gif', '/beacon', '/tracker', '/pixel', 'tuidIndex=', 'iframeLoadStatus', 'baiduDomShowMonitor', '/abdr?', '/ztbox?', 'perf&info'];
  if (trackingPatterns.some(p => url.includes(p))) return false;

  // 2. Known tracking domains
  const trackingDomains = ['eclick.baidu.com', 'hpd.baidu.com', 'wn.pos.baidu.com', 'sp1.baidu.com', 'miao.baidu.com', 'h2tcbox.baidu.com'];
  if (trackingDomains.some(d => domain.includes(d))) return false;

  // 3. Size thresholds by type
  if (classify === 'video' && size < 512000) return false;       // < 500KB video is likely invalid
  if (classify === 'audio' && size < 50000) return false;         // < 50KB audio
  if (classify === 'image' && size < 1000) return false;          // < 1KB image (tracking pixel)
  if (classify === 'image' && size > 0 && size < 5000 && (suffix === '.gif')) return false; // tiny gif tracker

  // 4. Suspicious content types for video
  if (classify === 'video' && (url.endsWith('.jpg') || url.endsWith('.gif') || url.endsWith('.png'))) return false;

  // 5. Zero-size resources (unknown/incomplete)
  if (size === 0 && classify !== 'live' && classify !== 'm3u8') return false;

  return true;
}

// Deduplicate: keep highest quality (largest size) per unique media file
function deduplicateResources(items) {
  const valid = items.filter(isValidResource);
  const groups = new Map();

  for (const item of valid) {
    // Primary key: filename without extension (e.g. "mda-sf74rk399f56aaxx")
    // This catches same video served from different CDN hosts / paths / resolutions
    let key;
    try {
      const u = new URL(item.Url);
      const parts = u.pathname.split('/');
      const filename = parts[parts.length - 1] || '';
      // Strip extension and query-like suffixes
      const baseName = filename.replace(/\.[^.]+$/, '').split('_')[0];
      if (baseName && baseName.length > 5) {
        key = baseName;
      } else {
        // Fallback: host + cleaned path
        let pathname = u.pathname.replace(/\/(360p|480p|720p|1080p|cae_h264|sc|wzdash|dash-[^/]+)\//gi, '/');
        key = u.host + pathname;
      }
    } catch {
      key = item.Url.split('?')[0].split('/').pop() || item.Url;
    }

    // Keep the largest (highest quality) version
    if (!groups.has(key) || (item.Size || 0) > (groups.get(key).Size || 0)) {
      groups.set(key, item);
    }
  }

  return Array.from(groups.values());
}

// Title cache: vid -> {title, ts}
// Successful titles cached forever; failed lookups retry after 30s
const titleCache = new Map();
const RETRY_MS = 30000;

function extractVid(item) {
  let vid = null;
  try {
    const u = new URL(item.Url);
    vid = u.searchParams.get('vid');
  } catch {}
  if (!vid && item.OtherData?.headers) {
    try {
      const headers = typeof item.OtherData.headers === 'string' ? JSON.parse(item.OtherData.headers) : item.OtherData.headers;
      const referer = headers.Referer || headers.referer || '';
      const m = referer.match(/vid=(\d+)/);
      if (m) vid = m[1];
    } catch {}
  }
  return vid;
}

async function resolveVideoTitle(item) {
  const vid = extractVid(item);
  if (!vid) return null;

  const cached = titleCache.get(vid);
  if (cached && cached.title) return cached.title;
  if (cached && !cached.title && Date.now() - cached.ts < RETRY_MS) return null; // recently failed, skip

  // Mark as fetching
  titleCache.set(vid, { title: null, ts: Date.now() });

  try {
    const pageUrl = `https://haokan.baidu.com/v?vid=${vid}`;
    const resp = await fetch(pageUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/150.0.0.0',
        'Referer': 'https://haokan.baidu.com/',
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(8000),
    });
    const html = await resp.text();
    const match = html.match(/<title>([^<]+)<\/title>/);
    if (match) {
      let title = match[1].replace(/,[^,]*,[^,]*,好看视频$/, '').trim();
      titleCache.set(vid, { title, ts: Date.now() });
      return title;
    }
  } catch {}

  // Failed — timestamp already set above, will retry after RETRY_MS
  return null;
}

// Enrich titles in background (don't block response)
let lastEnrichedItems = [];

function enrichTitlesBackground(items) {
  const videoItems = items.filter(i => i.Classify === 'video');
  for (const item of videoItems) {
    const vid = extractVid(item);
    if (vid) {
      const cached = titleCache.get(vid);
      if (cached && cached.title) {
        item.title = cached.title;
      } else if (!cached || (Date.now() - cached.ts >= RETRY_MS)) {
        // Start fetching but don't wait
        resolveVideoTitle(item).then(title => {
          if (title) item.title = title;
        });
      }
    }
  }
}

// Resources list
app.get('/api/resources', async (_req, res) => {
  const data = await getFilteredResources();
  res.json(data);
});

// Download
app.post('/api/download', async (req, res) => {
  const mediaInfo = req.body;
  const result = await rdApi('POST', '/api/download', mediaInfo);
  res.json(result);
});

// Clear resources
app.post('/api/clear', async (_req, res) => {
  const result = await rdApi('GET', '/api/clear');
  res.json(result);
});

// Set resource type filter
app.post('/api/set-type', async (req, res) => {
  const result = await rdApi('POST', '/api/set-type', { type: req.body.type });
  res.json(result);
});

// Clear all: memory list + browser cache (not downloaded files)
const fs = require('fs');
const os = require('os');
const pathMod = require('path');

app.post('/api/clear-all', async (_req, res) => {
  const results = {};

  // 1. Clear in-memory resource list
  try {
    const r = await rdApi('GET', '/api/clear');
    results.memory = r.code === 1 ? 'ok' : r.message;
  } catch (e) {
    results.memory = e.message;
  }

  // 2. Clear WebView2 cache directories (not downloads)
  const appData = process.env.APPDATA || pathMod.join(os.homedir(), 'AppData', 'Roaming');
  const cacheBase = pathMod.join(appData, 'res-downloader');
  const cacheDirs = ['Cache', 'Code Cache', 'DawnCache', 'GPUCache', 'blob_storage'];
  let totalFreed = 0;

  for (const dir of cacheDirs) {
    const fullPath = pathMod.join(cacheBase, dir);
    try {
      if (fs.existsSync(fullPath)) {
        const size = getDirSize(fullPath);
        fs.rmSync(fullPath, { recursive: true, force: true });
        fs.mkdirSync(fullPath, { recursive: true });
        totalFreed += size;
        results[dir] = `cleared (${(size / 1048576).toFixed(1)} MB)`;
      }
    } catch (e) {
      results[dir] = `error: ${e.message}`;
    }
  }

  results.freedMB = (totalFreed / 1048576).toFixed(1);
  lastTotal = 0; // reset poll counter
  broadcast({ type: 'resources', data: { total: 0, items: [] } });
  res.json({ code: 1, data: results });
});

function getDirSize(dirPath) {
  let total = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = pathMod.join(dirPath, entry.name);
      if (entry.isFile()) {
        total += fs.statSync(full).size;
      } else if (entry.isDirectory()) {
        total += getDirSize(full);
      }
    }
  } catch {}
  return total;
}

// --- WebSocket: push resource updates + download progress ---
let lastTotal = 0;
const downloadStatus = new Map(); // id -> {status, progress, savePath}

// Shared: get filtered + enriched resources (same logic as /api/resources)
async function getFilteredResources() {
  const result = await rdApi('GET', '/api/resources');
  const raw = result.data || { total: 0, items: [] };
  const filtered = deduplicateResources(raw.items || []);
  enrichTitlesBackground(filtered);
  const display = filtered.filter(item => {
    if (item.Classify !== 'video') return true;
    if (!item.title) return false;
    if (/^mda-[a-z0-9]+\.mp4$/i.test(item.title)) return false;
    if (/^[a-f0-9]{8,}\.mp4$/i.test(item.title)) return false;
    if (item.title.length < 4) return false;
    return true;
  });
  return { total: display.length, items: display, rawTotal: raw.total };
}

// Poll resources and broadcast changes
let lastBroadcastSig = '';
let pollTimer = null;

async function pollResources() {
  if (pollingPaused) return; // skip when backend is down
  try {
    const data = await getFilteredResources();
    const sig = data.items.map(i => i.Id + ':' + (i.title||'')).join('|');
    if (sig !== lastBroadcastSig) {
      lastBroadcastSig = sig;
      broadcast({ type: 'resources', data });
    }
  } catch (e) {
    // error already tracked by rdApi -> onConnectionFailure
  }
}

// Use adaptive polling: setTimeout instead of setInterval so we can pause/resume
function scheduleNextPoll() {
  pollTimer = setTimeout(async () => {
    await pollResources();
    scheduleNextPoll();
  }, pollingPaused ? HEALTH_CHECK_INTERVAL : POLL_INTERVAL);
}

scheduleNextPoll();

function broadcast(msg) {
  const payload = JSON.stringify(msg);
  wss.clients.forEach((client) => {
    if (client.readyState === 1) {
      client.send(payload);
    }
  });
}

wss.on('connection', async (ws) => {
  console.log('[WS] Client connected');

  // Send initial state including backend health
  try {
    const [proxyRes, resourcesData] = await Promise.all([
      rdApi('GET', '/api/is-proxy'),
      getFilteredResources(),
    ]);
    ws.send(JSON.stringify({
      type: 'init',
      proxy: proxyRes.data?.value ?? false,
      resources: resourcesData,
      backendStatus: pollingPaused ? 'disconnected' : 'connected',
    }));
  } catch (e) {
    ws.send(JSON.stringify({ type: 'error', message: e.message }));
  }

  ws.on('close', () => console.log('[WS] Client disconnected'));
});

// --- Safety: auto-disable proxy if backend is down ---
const { execSync } = require('child_process');

function checkAndFixProxy() {
  try {
    // Check if res-downloader process is running
    const procs = execSync('tasklist /FI "IMAGENAME eq res-downloader.exe" /NH', { encoding: 'utf8', timeout: 5000 });
    const rdRunning = procs.includes('res-downloader.exe');

    // Check if system proxy is enabled
    const regOut = execSync(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable',
      { encoding: 'utf8', timeout: 5000 }
    );
    const proxyEnabled = regOut.includes('0x1');

    if (proxyEnabled && !rdRunning) {
      console.warn('[SAFETY] ⚠️  System proxy is ON but res-downloader is NOT running — auto-disabling proxy!');
      execSync(
        'reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /t REG_DWORD /d 0 /f',
        { timeout: 5000 }
      );
      broadcast({ type: 'safety-alert', message: 'Auto-disabled orphaned system proxy (res-downloader not running)' });
    }
  } catch (e) {
    // ignore check errors
  }
}

// Run safety check every 60 seconds
setInterval(checkAndFixProxy, 60000);
// Also run on startup
setTimeout(checkAndFixProxy, 5000);

server.listen(PORT, () => {
  console.log(`res-downloader web UI: http://localhost:${PORT}`);
  console.log('[SAFETY] Proxy watchdog active (checks every 60s)');
});
