// Test-only stand-in for shell-bridge's `shellCapabilities` in a headless DSH: the organization model forwarder's
// address and key, as main passes them through the bootstrap pipe (harness/shell-bridge). Never in the product.
export const name = 'fig-test-cowork-capabilities'
export function apply(ctx, config) {
  ctx.provide('shellCapabilities', Object.freeze({ coworkModels: Object.freeze({ baseUrl: config.baseUrl, apiKey: config.apiKey }) }))
}
