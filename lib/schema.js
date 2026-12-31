/**
 * Official DSH 0.4.x Cordis Config schema for `@aoinyanko/dsh-provider-headers`.
 *
 * Every setting is declared `.volatile()` so edits from the DSH Web UI (via
 * `ctx.configForms`) persist directly into `cordis.patch.yml` and take effect
 * immediately on the next inference request without restarting DSH.
 */
import z from '@deepseek-ai/schemastery'

export const RuleMatchSchema = z.object({
  providers: z.array(z.string()).default([]).description('DSH provider route IDs to match (empty = match any when URL/model filter is set)'),
  baseUrlPattern: z.string().default('').description('Substring or /regex/ matched against provider baseURL'),
  modelPattern: z.string().default('').description('Substring or /regex/ matched against model ID'),
  purposes: z.array(z.string()).default([]).description('Optional request purpose filter (e.g. agent, compact)'),
})

export const RuleDynamicSchema = z.object({
  sessionIdHeader: z.string().default('').description('Header name receiving the session UUID (e.g. session-id)'),
  threadIdHeader: z.string().default('').description('Header name receiving a stable per-session thread UUID (e.g. thread-id)'),
  turnMetadataHeader: z.string().default('').description('Header name receiving per-turn JSON metadata (e.g. x-codex-turn-metadata)'),
})

export const ProviderHeaderRuleSchema = z.object({
  id: z.string().required().description('Stable unique rule identifier'),
  name: z.string().default('').description('Display name shown in DSH Web settings'),
  enabled: z.boolean().default(true).description('Whether this rule is active'),
  match: RuleMatchSchema.default({ providers: [], baseUrlPattern: '', modelPattern: '', purposes: [] }),
  profile: z.union(['custom', 'openai-codex-compat']).default('custom')
    .description('Dynamic client header profile ("custom" or "openai-codex-compat")'),
  transportHeaderPolicy: z.union(['follow-profile', 'clean-fetch-defaults', 'preserve']).default('follow-profile')
    .description('Control Node fetch/undici default headers (accept-language, sec-fetch-mode); defaults to following ClientProfile'),
  clean: z.array(z.string()).default([])
    .description('Header names, wildcard globs (e.g. x-stainless-*), or /regex/ patterns to remove'),
  set: z.dict(z.string()).default({})
    .description('Headers to set (supports {{sessionId}}, {{sessionUuid}}, {{threadId}}, {{turnId}}, {{turnIndex}}, {{provider}}, {{model}}, {{requestId}})'),
  dynamic: RuleDynamicSchema.default({ sessionIdHeader: '', threadIdHeader: '', turnMetadataHeader: '' }),
  transformModule: z.string().default('')
    .description('Optional local ESM module path or registered transform ID exporting transform(ctx, headers)'),
  transportId: z.string().default('auto')
    .description('Transport ID ("auto", "default", "node-http", or a custom registered HttpTransport ID)'),
})

export const CaptureConfigSchema = z.object({
  enabled: z.boolean().default(false).description('Record redacted outgoing header snapshots in memory for diagnostics'),
  maxEntries: z.number().min(1).max(500).default(50).description('Maximum number of captured requests kept in ring buffer'),
})

export const Config = z.object({
  enabled: z.boolean().default(true).volatile().description('Master switch for provider header processing'),
  capture: CaptureConfigSchema.default({ enabled: false, maxEntries: 50 }).volatile()
    .description('Diagnostic capture of redacted outgoing headers'),
  rules: z.array(ProviderHeaderRuleSchema).default([]).volatile()
    .description('Ordered per-provider header transformation rules'),
})

/**
 * Safely read the live volatile config snapshot from a Cordis `config` object.
 * @param {any} config
 */
export function readLiveConfig(config) {
  const enabled = typeof config?.enabled?.get === 'function' ? config.enabled.get() : (config?.enabled ?? true)
  const capture = typeof config?.capture?.get === 'function' ? config.capture.get() : (config?.capture ?? { enabled: false, maxEntries: 50 })
  const rules = typeof config?.rules?.get === 'function' ? config.rules.get() : (config?.rules ?? [])
  return {
    enabled: Boolean(enabled),
    capture: {
      enabled: Boolean(capture?.enabled),
      maxEntries: Number.isFinite(capture?.maxEntries) ? Math.max(1, Math.min(500, Number(capture.maxEntries))) : 50,
    },
    rules: Array.isArray(rules) ? rules : [],
  }
}
