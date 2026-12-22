import { tableProvider, type RateProvider } from './rates'

/**
 * ByteDance / Coze internal "预估倍率" table (deduction coefficient),
 * transcribed from the model picker's 倍率表 on 2026-12-22.
 *
 * This is ONE billing source. To switch billing vendors, add another
 * `rates-<vendor>.ts` and register it in `rates.ts` — do not edit the pane.
 *
 * Keys are matched on the normalized bare model name (namespace and
 * `member:` prefixes stripped, punctuation removed), so `pool/dai:glm-5.4`
 * matches `glm-5.4`. `aliases` cover gateway-vs-vendor naming drift only for
 * entries that are genuinely the same model. Models absent from this table
 * (e.g. `doubao-seed-2.1-pro`, `minimax-m4`, `df-b`) resolve to `undefined`
 * and the pane draws `x?` rather than guessing.
 */
const BYTEDANCE_TABLE = {
  'coze-2.2-turbo': { rate: 1.7, name: 'Coze-2.2-turbo' },
  'doubao-seed-2.1-lite': { rate: 1.0, name: 'Doubao-Seed-2.1-lite' },
  'deepseek-v4.1-flash-1214': {
    rate: 0.6,
    name: 'DeepSeek-V4.1-Flash-1214',
    // Gateway id is identical; keep the vendor display name as an alias too.
    aliases: ['DeepSeek-V4.1-Flash-1214'],
  },
  'gpt-6.1-sol': { rate: 7.5, name: 'GPT-6.1-Sol' },
  'gpt-6.2-sol': { rate: 7.5, name: 'GPT-6.2-Sol' },
  'doubao-seed-2.2-turbo': { rate: 1.7, name: 'Doubao-Seed-2.2-turbo' },
  'doubao-seed-evolving': { rate: 1.7, name: 'Doubao-Seed-Evolving' },
  'kimi-k3.1-pro': { rate: 11.0, name: 'Kimi-K3.1-Pro' },
  'glm-5.4': { rate: 11.5, name: 'GLM-5.4' },
  'gpt-6-astra': { rate: 45.0, name: 'GPT-6-Astra' },
  'gpt-6.2-astra': { rate: 28.6, name: 'GPT-6.2-Astra' },
} as const

export const bytedanceRateProvider: RateProvider = tableProvider(
  'bytedance',
  '字节 / Coze 预估倍率',
  BYTEDANCE_TABLE,
)
