#!/usr/bin/env node
// ── TriageSah Media Server — Render Edition ──────────────
// Replaces uguu.se for local audio file hosting
// Includes keep-alive ping to prevent Render free tier sleep

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const PORT      = process.env.PORT || 3001;
const MEDIA_DIR = path.join(__dirname, 'media');
const BASE_URL  = process.env.BASE_URL || `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`;
const MAX_SIZE  = 10 * 1024 * 1024; // 10MB
const ALLOWED   = ['.mp3', '.ogg', '.jpg', '.jpeg', '.png'];
const CLEANUP_MS = 2 * 60 * 60 * 1000; // 2 hours

fs.mkdirSync(MEDIA_DIR, { recursive: true });

// ── Keep-alive ping (prevents Render free tier sleep) ─────
// Pings both this service and n8n every 10 minutes
const N8N_URL = process.env.N8N_URL || '';
function keepAlive() {
  const targets = [
    `http://localhost:${PORT}/health`,
    N8N_URL ? `${N8N_URL}/healthz` : null
  ].filter(Boolean);

  targets.forEach(url => {
    try {
      const mod = url.startsWith('https') ? require('https') : http;
      mod.get(url, r => console.log(`[ping] ${url} → ${r.statusCode}`))
         .on('error', e => console.log(`[ping] ${url} failed:`, e.message));
    } catch(e) {}
  });
}
setInterval(keepAlive, 10 * 60 * 1000); // every 10 min

// ── Multipart parser ──────────────────────────────────────
function parseMultipart(buffer, boundary) {
  const boundaryBuf = Buffer.from('--' + boundary);
  const parts = [];
  let start = 0;

  while (start < buffer.length) {
    const bStart = buffer.indexOf(boundaryBuf, start);
    if (bStart === -1) break;
    const headerStart = bStart + boundaryBuf.length + 2;
    const headerEnd   = buffer.indexOf(Buffer.from('\r\n\r\n'), headerStart);
    if (headerEnd === -1) break;

    const headerStr = buffer.slice(headerStart, headerEnd).toString();
    const dataStart = headerEnd + 4;
    const nextBound = buffer.indexOf(boundaryBuf, dataStart);
    const dataEnd   = nextBound === -1 ? buffer.length : nextBound - 2;

    const nameMatch     = headerStr.match(/name="([^"]+)"/);
    const filenameMatch = headerStr.match(/filename="([^"]+)"/);
    const ctMatch       = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);

    parts.push({
      name:        nameMatch     ? nameMatch[1]     : '',
      filename:    filenameMatch ? filenameMatch[1] : '',
      contentType: ctMatch       ? ctMatch[1].trim(): 'application/octet-stream',
      data:        buffer.slice(dataStart, dataEnd)
    });
    start = nextBound === -1 ? buffer.length : nextBound;
  }
  return parts;
}

function respond(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(body));
}

// ── HTTP Server ───────────────────────────────────────────
const server = http.createServer((req, res) => {

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  // ── GET /health ─────────────────────────────────────────
  if (req.method === 'GET' && req.url === '/health') {
    const files = fs.readdirSync(MEDIA_DIR).length;
    respond(res, 200, { status: 'ok', files, uptime: Math.floor(process.uptime()) });
    return;
  }

  // ── GET /media/:file ────────────────────────────────────
  if (req.method === 'GET' && req.url.startsWith('/media/')) {
    const filename = path.basename(req.url);
    const filepath = path.join(MEDIA_DIR, filename);
    const ext = path.extname(filename).toLowerCase();

    if (!ALLOWED.includes(ext) || !fs.existsSync(filepath)) {
      res.writeHead(404); res.end('Not found'); return;
    }

    const mimeMap = {
      '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png'
    };

    res.writeHead(200, {
      'Content-Type': mimeMap[ext] || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600'
    });
    fs.createReadStream(filepath).pipe(res);
    return;
  }

  // ── POST /upload ────────────────────────────────────────
  if (req.method === 'POST' && req.url.startsWith('/upload')) {
    const contentType = req.headers['content-type'] || '';
    const boundaryMatch = contentType.match(/boundary=([^\s;]+)/);
    if (!boundaryMatch) { respond(res, 400, { error: 'No boundary' }); return; }

    const boundary = boundaryMatch[1];
    const chunks = [];
    let totalSize = 0;

    req.on('data', chunk => {
      totalSize += chunk.length;
      if (totalSize > MAX_SIZE) { req.destroy(); return; }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const buffer = Buffer.concat(chunks);
        const parts  = parseMultipart(buffer, boundary);
        const file   = parts.find(p => p.filename);

        if (!file) { respond(res, 400, { error: 'No file' }); return; }

        const ext = path.extname(file.filename).toLowerCase() || '.mp3';
        if (!ALLOWED.includes(ext)) { respond(res, 415, { error: 'Type not allowed' }); return; }

        const id       = crypto.randomBytes(8).toString('hex');
        const filename = id + ext;
        const filepath = path.join(MEDIA_DIR, filename);

        fs.writeFile(filepath, file.data, err => {
          if (err) { respond(res, 500, { error: 'Save failed' }); return; }

          // Render hostname changes on each deploy so we use env var
          const host = process.env.RENDER_EXTERNAL_HOSTNAME
            ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`
            : BASE_URL;

          const url = `${host}/media/${filename}`;
          console.log(`[upload] ${filename} (${file.data.length} bytes) → ${url}`);

          // Auto-delete after 2h
          setTimeout(() => {
            fs.unlink(filepath, () => console.log(`[cleanup] ${filename}`));
          }, CLEANUP_MS);

          // Match uguu.se response format — n8n node unchanged
          respond(res, 200, {
            success: true,
            files: [{ url, name: filename, size: file.data.length }]
          });
        });
      } catch(e) {
        console.error('[upload] error:', e);
        respond(res, 500, { error: 'Server error' });
      }
    });

    req.on('error', () => respond(res, 500, { error: 'Request error' }));
    return;
  }

  respond(res, 404, { error: 'Not found' });
});

// Startup cleanup
function cleanupOldFiles() {
  const now = Date.now();
  try {
    fs.readdirSync(MEDIA_DIR).forEach(f => {
      const fp = path.join(MEDIA_DIR, f);
      if (now - fs.statSync(fp).mtimeMs > CLEANUP_MS) {
        fs.unlinkSync(fp);
        console.log(`[startup-cleanup] ${f}`);
      }
    });
  } catch(e) {}
}

cleanupOldFiles();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ TriageSah media server on port ${PORT}`);
  console.log(`   Media dir : ${MEDIA_DIR}`);
  console.log(`   Base URL  : ${BASE_URL}`);
  console.log(`   n8n ping  : ${N8N_URL || '(not set)'}`);
});
