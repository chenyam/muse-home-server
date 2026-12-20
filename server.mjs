// muse-home proxy: zero-dependency Node HTTP server.
import http from 'node:http';

const PORT = process.env.PORT || 8080;

const ALLOWED_HOSTS = new Set([
  'open.bigmodel.cn',
  'api.deepseek.com',
  'api.moonshot.cn',
  'dashscope.aliyuncs.com',
  'api.siliconflow.cn',
  'openrouter.ai',
  'api.groq.com',
  'generativelanguage.googleapis.com',
]);

const ALLOWED_ORIGINS = new Set([
  'https://tgh.rth1.xyz',
  'https://muse.excaon.dpdns.org',
]);

const MAX_BODY = 5 * 1024 * 1024;

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  if (!ALLOWED_ORIGINS.has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function originRejected(req) {
  const origin = req.headers.origin;
  return Boolean(origin) && !ALLOWED_ORIGINS.has(origin);
}

function sendJson(req, res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(req) });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleProxy(req, res) {
  if (originRejected(req)) {
    sendJson(req, res, 403, { ok: false, error: 'origin not allowed' });
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    sendJson(req, res, 405, { ok: false, error: 'method not allowed' });
    return;
  }
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    sendJson(req, res, 400, { ok: false, error: 'invalid JSON body' });
    return;
  }
  let target;
  try {
    target = new URL(String(payload.url || ''));
  } catch {
    sendJson(req, res, 400, { ok: false, error: 'invalid url' });
    return;
  }
  if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
    sendJson(req, res, 403, { ok: false, error: 'host not allowed' });
    return;
  }
  const method = String(payload.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    sendJson(req, res, 400, { ok: false, error: 'method must be GET or POST' });
    return;
  }
  const headers = {};
  if (payload.headers && typeof payload.headers === 'object') {
    for (const [k, v] of Object.entries(payload.headers)) {
      const key = k.toLowerCase();
      if (['host', 'content-length', 'connection', 'origin', 'referer'].includes(key)) continue;
      headers[k] = String(v);
    }
  }
  let body;
  if (method === 'POST' && payload.body !== undefined && payload.body !== null) {
    body = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
  }
  try {
    const upstream = await fetch(target, { method, headers, body, signal: AbortSignal.timeout(120000) });
    const buf = Buffer.from(await upstream.arrayBuffer());
    const ct = upstream.headers.get('content-type') || 'application/octet-stream';
    res.writeHead(upstream.status, { 'Content-Type': ct, ...corsHeaders(req) });
    res.end(buf);
  } catch (e) {
    sendJson(req, res, 502, { ok: false, error: 'upstream request failed: ' + String((e && e.message) || e) });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/health') {
    if (req.method !== 'GET') {
      sendJson(req, res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    sendJson(req, res, 200, { ok: true, service: 'muse-home' });
    return;
  }
  if (url.pathname === '/') {
    if (req.method !== 'GET') {
      sendJson(req, res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders(req) });
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>muse-home</title></head><body><h1>muse-home proxy is running</h1><p>POST /proxy to forward requests to allowed AI API hosts.</p></body></html>');
    return;
  }
  if (url.pathname === '/proxy') {
    await handleProxy(req, res);
    return;
  }
  sendJson(req, res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('muse-home listening on 0.0.0.0:' + PORT);
});
