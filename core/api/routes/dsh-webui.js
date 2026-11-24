'use strict';

const dshWeb = require('../../agent/dsh-web-client');
const webAuth = require('../../agent/dsh-web-auth');

// 情感大师只跟真人聊：群聊和群里还没加为联系人的人，都不是它的联系人备选。
function coachCandidate(member) {
  return !!member && member.kind !== 'group' && member.kind !== 'member';
}
const NOT_A_CONTACT = '群聊和群里还没添加的人不会出现在情感大师的联系人里，请先选一个联系人。';

module.exports = (router, ctx) => {
  router.get('/api/agent/coach/contacts', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const chatDb = require('../../memory/chat-db');
    return ctx.json(res, 200, { contacts: chatDb.listMembers().filter(coachCandidate).map(item => ({ name: item.name, label: item.remark || item.name })) });
  });
  router.post('/api/agent/coach/contact', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers['sec-fetch-site'] === 'cross-site'
        || (req.headers.origin && req.headers.origin !== new URL('http://' + req.headers.host).origin)) {
      return ctx.json(res, 403, { error: '请从 AI 情感大师页面选择联系人。' });
    }
    let body;
    try { body = JSON.parse(await ctx.readBody(req)); }
    catch { return ctx.json(res, 400, { error: '联系人请求格式无效。' }); }
    if (typeof body?.contactName !== 'string') return ctx.json(res, 400, { error: '请选择联系人。' });
    const name = body.contactName.trim();
    const target = name ? require('../../memory/chat-db').getMember(name) : null;
    if (name && !target) return ctx.json(res, 404, { error: '联系人不存在，请刷新列表。' });
    if (!coachCandidate(target)) return ctx.json(res, 400, { error: NOT_A_CONTACT });
    try {
      const result = require('../../agent/coach-workspaces').prepareContact(body.contactName, {
        chatDb: require('../../memory/chat-db'),
        relationships: require('../../memory/stores/romance-relationships')
      });
      return ctx.json(res, result ? 200 : 404, result || { error: '联系人不存在，请刷新列表。' });
    } catch {
      return ctx.json(res, 500, { error: '无法准备联系人资料，请重试。' });
    }
  });
  router.post('/api/agent/webui', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const pageUrl = new URL('http://' + req.headers.host);
    if (req.headers['sec-fetch-site'] === 'cross-site'
        || (req.headers.origin && req.headers.origin !== pageUrl.origin)) {
      return ctx.json(res, 403, { error: '请从小鹈鹕对话页面连接 DSH。' });
    }
    const target = new URL(dshWeb.DEFAULT_BASE);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password
        || target.hostname !== pageUrl.hostname) {
      return ctx.json(res, 400, { error: '请使用与 DSH 相同的本机地址打开小鹈鹕（默认 http://127.0.0.1:18791）。' });
    }
    try {
      const ready = await dshWeb.launchWeb({ waitMs: 120000 });
      if (!ready.ok) return ctx.json(res, 503, { error: 'DSH 尚未就绪，请稍后重试。' });
      let cookie = await webAuth.ensureCookie({ base: dshWeb.DEFAULT_BASE, config: ctx.config });
      const check = () => fetch(target, {
        headers: cookie ? { Cookie: cookie } : {},
        redirect: 'manual',
        signal: AbortSignal.timeout(10000)
      });
      let response = await check();
      if (response.status === 401) {
        await response.body?.cancel();
        cookie = await webAuth.ensureCookie({ base: dshWeb.DEFAULT_BASE, config: ctx.config, force: true });
        response = await check();
      }
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        return ctx.json(res, 503, { error: 'DSH 登录已失效，请检查 DSH 登录令牌或重启小鹈鹕后重试。' });
      }
      if (response.status !== 200) return ctx.json(res, 503, { error: 'DSH 页面暂时不可用，请稍后重试。' });
      if (cookie) {
        if (!/^dsh-auth-[A-Za-z0-9_-]+=[A-Za-z0-9._-]+$/.test(cookie)) {
          return ctx.json(res, 503, { error: 'DSH 登录凭据格式异常，请重启小鹈鹕后重试。' });
        }
        const newCookieName = cookie.split('=')[0];
        const oldCookies = String(req.headers.cookie || '')
          .split(';')
          .map(part => part.trim().split('=')[0])
          .filter(name => name.startsWith('dsh-auth-') && name !== newCookieName);
        res.setHeader('Set-Cookie', [
          ...oldCookies.map(name => `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`),
          cookie + '; Path=/; HttpOnly; SameSite=Strict'
        ]);
      }
      return ctx.json(res, 200, { url: new URL('/dsh/', pageUrl).href });
    } catch {
      return ctx.json(res, 503, { error: '无法连接 DSH，请确认服务正常后重试。' });
    }
  });
};
