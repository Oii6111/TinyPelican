// Scope the model effort change to the DSH deep reply preset. The Agent's
// model selection still owns the provider and model for this conversation.
export const name = 'deep-reply-reasoning';
export const inject = ['llm'];

export function apply(ctx) {
  ctx.on('agent/request', async ({ signal }, next) => {
    const request = await next();
    if (!request.provider || !request.model) return request;
    let reasoning;
    try {
      ({ reasoning } = await ctx.llm.resolveModelInfo(request.provider, request.model, signal));
    } catch {
      signal.throwIfAborted();
      // Route discovery is optional. DSH still resolves and submits its
      // original request with the model's normal defaults.
      return request;
    }
    const efforts = reasoning?.efforts?.map(effort => effort.id) || [];
    // DSH guarantees adapter efforts are ordered from least to greatest.
    const target = efforts.includes('high') ? 'high' : efforts.at(-1);
    if (!target || ['none', 'off', 'disabled'].includes(target)) return request;
    const selected = request.reasoningEffort ?? reasoning.defaultEffort;
    if (efforts.indexOf(selected) >= efforts.indexOf(target)) return request;
    return { ...request, reasoningEffort: target };
  }, { prepend: true });
}
