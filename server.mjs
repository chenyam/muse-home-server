// Altare 版合并应用：团干会工作台 glm-proxy + 龙运城研学站 /lyc/ 静态托管
// 零依赖 Node 22 原生 http 服务，可跑在 Altare App Hosting（GitHub 部署）或 Sandbox（tmux/nohup）。
// 安全设计（针对 Altare 条款“禁止公开代理”）：
//   1. 只允许工作台发布站与本地调试来源的跨域调用（Origin 白名单）；
//   2. 只转发白名单厂商与白名单模型，API Key 随请求传来、不保存、不记录；
//   3. 每 IP 限流 + 请求体大小上限，避免被当成开放代理滥用。
// 接口与云开发 glm-proxy / Worker 版一致：POST JSON { vendor, apiKey, model, messages, temperature, maxTokens }
// 返回：{ ok: true, data: { reply, model, usage } } 或 { ok: false, code, message, detail }

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');
const PORT = Number(process.env.PORT || process.argv[2] || 8080);

const VENDORS = {
  zhipu: {
    label: '智谱',
    url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    models: ['glm-4.7-flash', 'glm-4.6v-flash', 'glm-4.5-flash'],
  },
  deepseek: {
    label: 'DeepSeek',
    url: 'https://api.deepseek.com/v1/chat/completions',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  qwen: {
    label: '通义千问',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    models: ['qwen-plus', 'qwen-turbo', 'qwen-max'],
  },
  kimi: {
    label: 'Kimi',
    url: 'https://api.moonshot.cn/v1/chat/completions',
    models: ['kimi-k2', 'kimi-k2-thinking', 'moonshot-v1-8k', 'moonshot-v1-32k'],
  },
  doubao: {
    label: '豆包',
    url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    models: null,
    modelPattern: /^ep-[A-Za-z0-9-]+$/,
  },
  openai: {
    label: 'OpenAI',
    url: 'https://api.openai.com/v1/chat/completions',
    models: ['gpt-5', 'gpt-5-mini', 'gpt-4o'],
  },
  gemini: {
    label: 'Gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  },
  siliconflow: {
    label: '硅基流动',
    url: 'https://api.siliconflow.cn/v1/chat/completions',
    models: ['Qwen/Qwen3-32B', 'deepseek-ai/DeepSeek-V3.1', 'zai-org/GLM-4.6'],
  },
};

const ALLOWED_ORIGINS = ['https://tgh.rth1.xyz', 'http://localhost', 'http://127.0.0.1'];
const MAX_BODY = 256 * 1024;
const RATE_LIMIT = 30; // 每 IP 每分钟最多 30 次代理请求
const rateBuckets = new Map();

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  const allowed = ALLOWED_ORIGINS.some((o) => origin === o || origin.startsWith(o + ':'));
  return {
    'Access-Control-Allow-Origin': allowed ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function sendJson(req, res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(req) });
  res.end(JSON.stringify(obj));
}

function modelAllowed(vendor, model) {
  if (Array.isArray(vendor.models)) return vendor.models.indexOf(model) >= 0;
  if (vendor.modelPattern) return vendor.modelPattern.test(model);
  return false;
}

function rateOk(ip) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || [];
  const fresh = bucket.filter((t) => now - t < 60000);
  if (fresh.length >= RATE_LIMIT) {
    rateBuckets.set(ip, fresh);
    return false;
  }
  fresh.push(now);
  rateBuckets.set(ip, fresh);
  return true;
}

async function handleProxy(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    sendJson(req, res, { ok: false, code: 'METHOD', message: '只支持 POST' }, 405);
    return;
  }
  const ip = req.socket.remoteAddress || 'unknown';
  if (!rateOk(ip)) {
    sendJson(req, res, { ok: false, code: 'RATE_LIMIT', message: '请求太频繁，稍后再试' }, 429);
    return;
  }
  let raw = '';
  let tooBig = false;
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) {
      tooBig = true;
      break;
    }
  }
  if (tooBig) {
    sendJson(req, res, { ok: false, code: 'TOO_BIG', message: '请求体过大' }, 413);
    return;
  }
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    sendJson(req, res, { ok: false, code: 'BAD_JSON', message: '请求不是合法 JSON' }, 400);
    return;
  }

  const vendorId = String(event.vendor || 'zhipu');
  const vendor = VENDORS[vendorId];
  const apiKey = String(event.apiKey || '').trim();
  const model = String(event.model || '');
  const messages = Array.isArray(event.messages) ? event.messages : [];
  const temperature = typeof event.temperature === 'number' ? event.temperature : 0.7;
  const maxTokens =
    typeof event.maxTokens === 'number' && event.maxTokens > 0 ? event.maxTokens : undefined;

  if (!vendor) return sendJson(req, res, { ok: false, code: 'INVALID_VENDOR', message: '不支持的厂商：' + vendorId });
  if (!apiKey) return sendJson(req, res, { ok: false, code: 'NO_KEY', message: '请先在设置里填写 API Key' });
  if (!messages.length) return sendJson(req, res, { ok: false, code: 'NO_MESSAGES', message: '消息为空' });
  if (!model || !modelAllowed(vendor, model)) {
    return sendJson(req, res, { ok: false, code: 'BAD_MODEL', message: '模型不在白名单内（' + vendor.label + '）' });
  }

  const body = { model, messages, temperature, stream: false };
  if (maxTokens) body.max_tokens = maxTokens;

  try {
    const r = await fetch(vendor.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (r.status !== 200 || !data) {
      return sendJson(req, res, {
        ok: false,
        code: 'UPSTREAM_' + r.status,
        message: vendor.label + '返回 HTTP ' + r.status,
        detail: (text || '').slice(0, 300),
      });
    }
    if (data.error) {
      const code = data.error.code || 'ERR';
      return sendJson(req, res, {
        ok: false,
        code: 'UPSTREAM_' + code,
        message: data.error.message || vendor.label + '返回错误',
        detail: JSON.stringify(data.error).slice(0, 300),
      });
    }
    const reply =
      (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    return sendJson(req, res, { ok: true, data: { reply, model: data.model || model, usage: data.usage || null } });
  } catch (e) {
    return sendJson(req, res, {
      ok: false,
      code: 'PROXY_ERROR',
      message: '代理请求失败：' + String((e && e.message) || e),
    });
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function handleStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/lyc') rel = '/lyc/';
  if (rel.endsWith('/')) rel += 'index.html';
  const filePath = normalize(join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/health') {
    sendJson(req, res, { ok: true, service: 'altare-glm-proxy+lyc', time: new Date().toISOString() });
    return;
  }
  if (url.pathname === '/glm-proxy' || url.pathname === '/') {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>Altare 落脚点</title><p>glm-proxy 在 /glm-proxy（POST），研学站在 <a href="/lyc/">/lyc/</a>。</p>');
      return;
    }
    await handleProxy(req, res);
    return;
  }
  if (url.pathname.startsWith('/lyc')) {
    await handleStatic(req, res, url.pathname);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('altare-app listening on 0.0.0.0:' + PORT);
});
