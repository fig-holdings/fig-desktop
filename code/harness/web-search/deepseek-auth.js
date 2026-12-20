/**
 * Whether one of a request's DeepSeek credentials is there, in the order ctx.deepseekAuth would release them. A kind
 * whose connection does not resolve ends the check, as it ends the request (DSH's own search does the same).
 * @param {any} ctx @param {any} request
 */
export async function deepseekConfigured(ctx, request) {
  for (const candidate of ctx.deepseekAuth.candidates(request)) {
    if ('unresolved' in candidate) return false
    if (await candidate.configured().catch(() => false)) return true
  }
  return false
}
