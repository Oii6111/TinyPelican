'use strict';

module.exports = (router, ctx, service = require('../../romance/daily-actions')) => {
  const sameOrigin = req => {
    const headers = req.headers || {};
    return headers['sec-fetch-site'] !== 'cross-site'
      && (!headers.origin || headers.origin === new URL('http://' + headers.host).origin);
  };
  router.get('/api/romance/daily-actions', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ctx.json(res, 200, service.list());
  });
  router.post('/api/romance/daily-actions/generate', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!sameOrigin(req)) return ctx.json(res, 403, { error: '请从首页生成今日行动推荐。' });
    let body;
    try { body = JSON.parse((await ctx.readBody(req)) || '{}'); }
    catch { return ctx.json(res, 400, { error: '请求格式无效。' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body) || (body.relationshipId !== undefined && typeof body.relationshipId !== 'string')
      || (body.force !== undefined && typeof body.force !== 'boolean') || (body.force && !body.relationshipId)) {
      return ctx.json(res, 400, { error: '请指定要更新的联系人。' });
    }
    const result = service.generate({ relationshipId: body.relationshipId || '', force: body.force === true });
    return ctx.json(res, result.ok ? 202 : result.status || 400, result);
  });
  router.post('/api/romance/daily-actions/:id/feedback', async (req, res, context, params) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!sameOrigin(req)) return ctx.json(res, 403, { error: '请从首页处理今日行动推荐。' });
    let body;
    try { body = JSON.parse((await ctx.readBody(req)) || '{}'); }
    catch { return ctx.json(res, 400, { error: '请求格式无效。' }); }
    const result = service.feedback(params.id, body?.status);
    return ctx.json(res, result.ok ? 200 : result.status || 400, result);
  });
};
