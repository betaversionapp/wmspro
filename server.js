const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(__dirname, '.data');
const CONFIG_DIR = path.resolve(__dirname, 'config');
const CONFIG_FILE = path.resolve(DATA_DIR, 'sheet-config.json');
const WORKSPACE_CONFIG_FILE = path.resolve(CONFIG_DIR, 'sheet-config.json');

function isValidAppsScriptUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'script.google.com' && host !== 'script.googleusercontent.com') return false;
    if (host === 'script.google.com' && !parsed.pathname.startsWith('/macros/')) return false;
    return true;
  } catch {
    return false;
  }
}

function sanitizeText(val, maxLen = 120) {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function isValidSpreadsheetId(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return /^[A-Za-z0-9_-]{10,120}$/.test(trimmed);
}

function parseConfigFile(filePath, baseDir) {
  if (!filePath.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid config storage path');
  }
  if (!fs.existsSync(filePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const url = sanitizeText(parsed.appsScriptUrl, 500);
  if (url && !isValidAppsScriptUrl(url)) return null;
  const spreadsheetId = sanitizeText(parsed.spreadsheetId, 120);
  return {
    appsScriptUrl: url,
    sheetName: sanitizeText(parsed.sheetName, 120),
    spreadsheetId: isValidSpreadsheetId(spreadsheetId) ? spreadsheetId : '',
    lastUpdated: sanitizeText(parsed.lastUpdated, 80) || '-'
  };
}

function readSharedSheetConfig() {
  const candidates = [
    [WORKSPACE_CONFIG_FILE, CONFIG_DIR],
    [CONFIG_FILE, DATA_DIR]
  ];
  for (const [filePath, baseDir] of candidates) {
    try {
      const cfg = parseConfigFile(filePath, baseDir);
      if (cfg && (cfg.appsScriptUrl || cfg.spreadsheetId)) return cfg;
    } catch {
      // Ignore unreadable candidate
    }
  }

  const envUrl = sanitizeText(process.env.WMS_APPS_SCRIPT_URL || '', 500);
  const envSid = sanitizeText(process.env.WMS_SPREADSHEET_ID || '', 120);
  if ((envUrl && isValidAppsScriptUrl(envUrl)) || (envSid && isValidSpreadsheetId(envSid))) {
    return {
      appsScriptUrl: isValidAppsScriptUrl(envUrl) ? envUrl : '',
      sheetName: sanitizeText(process.env.WMS_SHEET_NAME || '', 120),
      spreadsheetId: isValidSpreadsheetId(envSid) ? envSid : '',
      lastUpdated: 'Server Env'
    };
  }
  return { appsScriptUrl: '', sheetName: '', spreadsheetId: '', lastUpdated: '-' };
}

function writeConfigAtomically(filePath, baseDir, cfg) {
  if (!filePath.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid config storage path');
  }
  fs.mkdirSync(baseDir, { recursive: true });
  const tmpFile = path.resolve(baseDir, 'sheet-config.tmp.json');
  if (!tmpFile.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid temp path');
  }
  fs.writeFileSync(tmpFile, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
}

function writeSharedSheetConfig(cfg) {
  writeConfigAtomically(WORKSPACE_CONFIG_FILE, CONFIG_DIR, cfg);
  try {
    writeConfigAtomically(CONFIG_FILE, DATA_DIR, cfg);
  } catch {
    // Non-fatal mirror to .data
  }
}

app.use('/api/gsheet-bridge', express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  if (req.path === '/api/gsheet-bridge') return next();
  return express.json({ limit: '64kb' })(req, res, next);
});
app.use(express.static(path.join(__dirname, 'public')));

app.get('/favicon.ico', (_req, res) => {
  const pubIcon = path.resolve(__dirname, 'public', 'favicon.ico');
  const rootIcon = path.resolve(__dirname, 'favicon.ico');
  if (fs.existsSync(pubIcon)) return res.sendFile(pubIcon);
  if (fs.existsSync(rootIcon)) return res.sendFile(rootIcon);
  return res.status(204).end();
});

app.get('/vendor/xlsx.full.min.js', (_req, res) => {
  res.sendFile(path.join(__dirname, 'node_modules/xlsx/dist/xlsx.full.min.js'));
});

function readFirebaseConfig() {
  const envApiKey = sanitizeText(process.env.FIREBASE_API_KEY || '', 160);
  const envProjectId = sanitizeText(process.env.FIREBASE_PROJECT_ID || '', 120);
  if (envApiKey && envProjectId) {
    return {
      projectId: envProjectId,
      appId: sanitizeText(process.env.FIREBASE_APP_ID || '', 160),
      apiKey: envApiKey,
      authDomain: sanitizeText(process.env.FIREBASE_AUTH_DOMAIN || `${envProjectId}.firebaseapp.com`, 160),
      storageBucket: sanitizeText(process.env.FIREBASE_STORAGE_BUCKET || '', 160),
      messagingSenderId: sanitizeText(process.env.FIREBASE_MESSAGING_SENDER_ID || '', 80),
      oAuthClientId: sanitizeText(process.env.FIREBASE_OAUTH_CLIENT_ID || '', 180)
    };
  }

  const fbPath = path.resolve(__dirname, 'firebase-applet-config.json');
  if (!fbPath.startsWith(__dirname + path.sep) || !fs.existsSync(fbPath)) {
    return null;
  }
  const raw = JSON.parse(fs.readFileSync(fbPath, 'utf8'));
  return {
    projectId: sanitizeText(raw.projectId, 120),
    appId: sanitizeText(raw.appId, 160),
    apiKey: sanitizeText(raw.apiKey, 160),
    authDomain: sanitizeText(raw.authDomain, 160),
    storageBucket: sanitizeText(raw.storageBucket, 160),
    messagingSenderId: sanitizeText(raw.messagingSenderId, 80),
    oAuthClientId: sanitizeText(raw.oAuthClientId, 180)
  };
}

app.get('/api/firebase-config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const config = readFirebaseConfig();
    if (!config || !config.apiKey) {
      return res.status(404).json({ ok: false, error: 'Firebase config not found' });
    }
    return res.json({ ok: true, config });
  } catch {
    return res.status(500).json({ ok: false, error: 'Invalid Firebase config' });
  }
});

app.get('/api/sheet-config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const config = readSharedSheetConfig();
  res.json({ ok: true, config });
});

app.post('/api/sheet-config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.get('X-Requested-With') !== 'WMSPro') {
    return res.status(403).json({ ok: false, error: 'Missing required header' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const clear = body.clear === true;
  const rawUrl = sanitizeText(body.appsScriptUrl, 500);
  const rawSid = sanitizeText(body.spreadsheetId, 120);

  if (!clear) {
    if (rawUrl && !isValidAppsScriptUrl(rawUrl)) {
      return res.status(400).json({ ok: false, error: 'URL Google Apps Script tidak valid (harus https://script.google.com/macros/...)' });
    }
    if (rawSid && !isValidSpreadsheetId(rawSid)) {
      return res.status(400).json({ ok: false, error: 'Format Spreadsheet ID tidak valid' });
    }
    if (!rawUrl && !rawSid) {
      return res.status(400).json({ ok: false, error: 'Masukkan URL Apps Script atau pilih Google Spreadsheet ID' });
    }
  }

  const nextConfig = clear
    ? { appsScriptUrl: '', sheetName: '', spreadsheetId: '', lastUpdated: '-' }
    : {
        appsScriptUrl: rawUrl,
        sheetName: sanitizeText(body.sheetName, 120),
        spreadsheetId: rawSid,
        lastUpdated: sanitizeText(body.lastUpdated, 80) || new Date().toLocaleString('id-ID')
      };

  try {
    writeSharedSheetConfig(nextConfig);
    return res.json({ ok: true, config: nextConfig });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Gagal menyimpan konfigurasi server' });
  }
});

function parseCsvGrid(csvText) {
  const rows = [];
  let cur = '';
  let inQuotes = false;
  let row = [];
  const src = String(csvText || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '"' && inQuotes && next === '"') {
      cur += '"';
      i++;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      row.push(cur);
      cur = '';
    } else if ((ch === '\n' || (ch === '\r' && next === '\n') || ch === '\r') && !inQuotes) {
      if (ch === '\r' && next === '\n') i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0 || row.length > 0) {
    row.push(cur);
    rows.push(row);
  }
  return rows;
}

function parseTabsFromGSheetHtml(html) {
  const found = [];
  const seenKeys = new Set();
  const pushTab = (name, gid) => {
    const cleanName = String(name || '')
      .replace(/\\u0026/g, '&')
      .replace(/\\u003d/g, '=')
      .replace(/\\x26/g, '&')
      .replace(/\\x3d/g, '=')
      .replace(/\\"/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/<[^>]*>/g, '')
      .trim();
    const cleanGid = gid !== null && gid !== undefined ? String(gid).trim() : '';
    const uniqueKey = cleanGid ? `gid:${cleanGid}` : `name:${cleanName.toLowerCase()}`;
    if (cleanName && !seenKeys.has(uniqueKey)) {
      seenKeys.add(uniqueKey);
      found.push({ name: cleanName, gid: cleanGid || null });
    }
  };

  let m;
  const regex1 = /items\.push\(\{\s*name:\s*"((?:[^"\\]|\\.)*)"\s*,\s*pageUrl:\s*"[^"]*?gid=(\d+)/g;
  while ((m = regex1.exec(html)) !== null) pushTab(m[1], m[2]);

  const itemsBlockRegex = /items\.push\(\{([\s\S]*?)\}\);/g;
  while ((m = itemsBlockRegex.exec(html)) !== null) {
    const block = m[1];
    const nameMatch = block.match(/name:\s*"((?:[^"\\]|\\.)*)"/);
    const gidMatch = block.match(/gid=(\d+)/);
    if (nameMatch) pushTab(nameMatch[1], gidMatch ? gidMatch[1] : null);
  }

  const regex2 = /id=["']sheet-button-(\d+)["'][^>]*>([\s\S]*?)<\/li>/gi;
  while ((m = regex2.exec(html)) !== null) pushTab(m[2], m[1]);

  const regex3 = /"name":"((?:[^"\\]|\\.)*)","index":\d+,"id":"(\d+)"/g;
  while ((m = regex3.exec(html)) !== null) pushTab(m[1], m[2]);

  const regex4 = /\[(\d{1,12}),"((?:[^"\\]|\\.)+)",\d+,\d+/g;
  while ((m = regex4.exec(html)) !== null) {
    if (m[2].length <= 60 && !m[2].includes('http') && !m[2].includes('/')) {
      pushTab(m[2], m[1]);
    }
  }

  return found;
}

app.get('/api/gsheet-tabs', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const spreadsheetId = sanitizeText(String(req.query.spreadsheetId || ''), 120);
  if (!spreadsheetId || !/^[A-Za-z0-9_-]{10,120}$/.test(spreadsheetId)) {
    return res.status(400).json({ ok: false, error: 'Spreadsheet ID tidak valid.' });
  }

  const candidateUrls = [
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/htmlview`,
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit?usp=sharing`,
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/pubhtml`
  ];

  for (const targetUrl of candidateUrls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);
      const resp = await fetch(targetUrl, {
        signal: controller.signal,
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; WMSProGSheetReader/1.0)',
          'Accept': 'text/html,application/xhtml+xml'
        }
      });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const html = await resp.text();
      const tabs = parseTabsFromGSheetHtml(html);
      if (tabs.length > 0) {
        return res.json({ ok: true, tabs });
      }
    } catch {
      // Lanjut ke kandidat URL berikutnya
    }
  }

  return res.status(404).json({ ok: false, error: 'Tidak dapat menemukan daftar tab sheet. Pastikan akses link GSheet diset ke Anyone with the link.' });
});

app.get('/api/gsheet-sheet', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const spreadsheetId = sanitizeText(String(req.query.spreadsheetId || ''), 120);
  const gid = sanitizeText(String(req.query.gid || ''), 40);
  const sheetName = sanitizeText(String(req.query.sheetName || ''), 120);

  if (!spreadsheetId || !/^[A-Za-z0-9_-]{10,120}$/.test(spreadsheetId)) {
    return res.status(400).json({ ok: false, error: 'Spreadsheet ID tidak valid.' });
  }

  const candidateUrls = [];
  if (gid && /^\d+$/.test(gid)) {
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${encodeURIComponent(gid)}`);
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?gid=${encodeURIComponent(gid)}&tqx=out:csv`);
  }
  if (sheetName) {
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?sheet=${encodeURIComponent(sheetName)}&tqx=out:csv`);
  }
  if (candidateUrls.length === 0) {
    candidateUrls.push(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=0`);
  }

  for (const csvUrl of candidateUrls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);
      const resp = await fetch(csvUrl, {
        signal: controller.signal,
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; WMSProGSheetReader/1.0)',
          'Accept': 'text/csv,text/plain,*/*'
        }
      });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const text = await resp.text();
      if (/<!doctype html|<html/i.test(text.slice(0, 300))) continue;
      const grid = parseCsvGrid(text);
      return res.json({ ok: true, grid });
    } catch {
      // Lanjut ke kandidat URL berikutnya
    }
  }

  return res.status(502).json({ ok: false, error: 'Gagal membaca isi tab sheet dari Google Sheets.' });
});

app.post('/api/gsheet-bridge', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.get('X-Requested-With') !== 'WMSPro') {
    return res.status(403).json({ ok: false, error: 'Missing required header' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const webhookUrl = sanitizeText(body.webhookUrl, 500);
  if (!isValidAppsScriptUrl(webhookUrl)) {
    return res.status(400).json({ ok: false, error: 'URL Apps Script Bridge tidak valid (harus https://script.google.com/macros/...).' });
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body.payload || {})
    });
    clearTimeout(timer);
    const respText = await resp.text();
    if (!resp.ok) {
      return res.status(502).json({ ok: false, error: `Bridge merespons HTTP ${resp.status}` });
    }
    return res.json({ ok: true, response: respText.slice(0, 300) });
  } catch (err) {
    return res.status(502).json({ ok: false, error: 'Gagal menghubungi URL Apps Script Bridge.' });
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`WMS Pro server running at http://0.0.0.0:${PORT}`);
});
