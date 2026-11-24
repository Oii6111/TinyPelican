// 小鹈鹕核心 — HTTP 服务装配（静态资源 + 路由注册）
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { createRouter } = require('./router');
const auth = require('../auth');
const { loadConfig } = require('../lib/config');
const { createDshProxy } = require('./dsh-proxy');

const ROOT = path.resolve(__dirname, '..', '..');
const DASHBOARD = path.join(ROOT, 'dashboard');
const LOGO = path.join(ROOT, 'logo2.png');
const PORT = parseInt(process.env.V3_PORT || '18791', 10);
const VERSION = '0.4.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
};

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => {
      d += c;
      if (d.length > 1e6) req.destroy();
    });
    req.on('end', () => resolve(d));
    req.on('error', reject);
  });
}

// 只允许访问 dashboard 目录内的静态文件（防目录穿越）
async function serveStatic(res, relPath) {
  const abs = path.normalize(path.join(DASHBOARD, relPath));
  if (abs !== DASHBOARD && !abs.startsWith(DASHBOARD + path.sep)) return false;
  try {
    if (!fs.statSync(abs).isFile()) return false;
  } catch {
    return false;
  }
  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(await fs.promises.readFile(abs));
  return true;
}

function createRestServer({ config = null, onRestart = null, onEditionChange = null, emailService = null, edition = null, projectRoot = ROOT, stableUserData = '' } = {}) {
  edition = require('../lib/editions').readManifest(projectRoot, 'romance');
  const router = createRouter();
  const ctx = { config, onRestart, onEditionChange, emailService, json, readBody, version: VERSION, edition, projectRoot, stableUserData,
    publicEdition: (manifest) => { const { resourceDir, presetCode, ...safe } = manifest || {}; return safe; } };
  const dshProxy = createDshProxy({ config });

  require('./routes/auth')(router, ctx);
  require('./routes/health')(router, ctx);
  require('./routes/status')(router, ctx);
  require('./routes/edition')(router, ctx);
  require('./routes/contacts')(router, ctx);
  require('./routes/search')(router, ctx);
  require('./routes/web-search')(router, ctx);
  require('./routes/email')(router, ctx);
  require('./routes/intents')(router, ctx);
  require('./routes/tasks')(router, ctx);
  require('./routes/schedules')(router, ctx);
  require('./routes/voice')(router, ctx);
  require('./routes/logs')(router, ctx);
  require('./routes/settings')(router, ctx);
  require('./routes/notify')(router, ctx);
  require('./routes/engine')(router, ctx);
  require('./routes/wechat')(router, ctx);
  require('./routes/chat')(router, ctx);
  require('./routes/agent')(router, ctx);
  require('./routes/dsh-webui')(router, ctx);
  require('./routes/reply-suggestions')(router, ctx);
  require('./routes/romance')(router, ctx);
  require('./routes/daily-actions')(router, ctx);
  require('./routes/daily-action-plans')(router, ctx);
  require('./routes/import')(router, ctx);
  require('./routes/aiworks')(router, ctx);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    try {
      const p = url.pathname;
      const authOn = auth.isEnabled(ctx.config || loadConfig());
      const publicPaths = new Set([
        '/login', '/logo.png',
        '/api/auth/login', '/api/auth/logout', '/api/auth/status',
        '/api/health',
        '/api/reply-suggestions/current', '/api/reply-suggestions/current/refresh-position',
        '/suggestion-card.html', '/suggestion-card.css'
      ]);

      // 未登录时：API 返回 401；页面请求统一显示登录页
      const localSuggestionApi = p.startsWith('/api/reply-suggestions/');
      if (authOn && !publicPaths.has(p) && !localSuggestionApi && !auth.checkRequest(req)) {
        if (p.startsWith('/api/') || p.startsWith('/dsh/')) return json(res, 401, { error: 'unauthorized' });
        const loginHtml = await fs.promises.readFile(path.join(DASHBOARD, 'login.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(loginHtml);
      }

      if (await dshProxy.handle(req, res)) return;

      if (p === '/login') {
        const loginHtml = await fs.promises.readFile(path.join(DASHBOARD, 'login.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(loginHtml);
      }
      if (p === '/' || p === '/index.html') {
        const html = await fs.promises.readFile(path.join(DASHBOARD, 'index.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (p === '/logo.png') {
        const data = await fs.promises.readFile(LOGO);
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(data);
      }
      if (p === '/favicon.ico' || p === '/styles.css' || p === '/sidebar-landscape.svg' ||
          p === '/suggestion-card.html' ||
          p === '/suggestion-card.css' ||
          p.startsWith('/src/') ||
          p.startsWith('/assets/')) {
        if (await serveStatic(res, p.slice(1))) return;
      }
      if (await router.match(req, res, ctx)) return;
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      return json(res, 500, { error: String((e && e.message) || e) });
    }
  });
  server.on('upgrade', (req, socket, head) => {
    if (auth.isEnabled(ctx.config || loadConfig()) && !auth.checkRequest(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    dshProxy.upgrade(req, socket, head);
  });
  server.on('close', () => dshProxy.close());
  const close = server.close;
  server.close = function(...args) {
    dshProxy.close();
    return close.apply(this, args);
  };
  return server;
}

module.exports = { createRestServer, VERSION };
