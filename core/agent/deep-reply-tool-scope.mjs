// DSH loads this entry only in the deep-reply Agent preset's scope.
export const name = 'deep-reply-tool-scope';
export const inject = ['tools'];

export function apply(ctx, { allow }) {
  const allowed = new Set(allow);
  ctx.tools.presentAs('native');
  // Mask any already-loaded host tools. Keep the two preset registrations so
  // the agent can inherit them, and also deny late additions at dispatch time.
  const deny = ctx.tools.schemas()
    .map(schema => schema.name)
    .filter(tool => tool !== 'run_code' && !allowed.has(tool));
  if (deny.length) ctx.tools.restrict({ deny });
  ctx.tools.guard(({ name }) => allowed.has(name) ? undefined : '深度回复只能查阅当前联系人资料和本机梗百科。');
}
