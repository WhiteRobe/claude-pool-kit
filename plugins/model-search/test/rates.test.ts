import { describe, expect, test } from 'claude-code/testing'

import {
  bytedanceRateProvider,
} from '../hooks/rates-bytedance'
import {
  coreModelName,
  formatMultiplier,
  formatRate,
  parseRateConfig,
  rateKey,
  resolveRate,
  tableProvider,
  type RateProvider,
} from '../hooks/rates'
import { RATE_PROVIDERS } from '../hooks/rates-registry'

describe('rate name normalization', () => {
  test('strips namespace and member prefixes to the bare model name', () => {
    expect(coreModelName('pool/dai:glm-5.4')).toBe('glm-5.4')
    expect(coreModelName('dai:glm-5.4')).toBe('glm-5.4')
    expect(coreModelName('pool/gpt-6.1-sol')).toBe('gpt-6.1-sol')
    expect(coreModelName('df-b')).toBe('df-b')
    expect(coreModelName('  pool/x:kimi-k3.1-pro  ')).toBe('kimi-k3.1-pro')
  })

  test('rateKey ignores case and punctuation for exact matching', () => {
    expect(rateKey('GLM-5.4')).toBe('glm54')
    expect(rateKey('glm_5_4')).toBe('glm54')
    expect(rateKey('DeepSeek-V4.1-Flash-1214')).toBe('deepseekv41flash1214')
  })
})

describe('byteDance multiplier table (2026-12-22 倍率表)', () => {
  const rateOf = (id: string) => bytedanceRateProvider.resolve(id)?.multiplier

  test('maps every transcribed entry to its screenshot coefficient', () => {
    // The user's explicit anchor.
    expect(rateOf('pool/dai:glm-5.4')).toBe(11.5)
    expect(rateOf('glm-5.4')).toBe(11.5)
    // Column 1.
    expect(rateOf('coze-2.2-turbo')).toBe(1.7)
    expect(rateOf('doubao-seed-2.1-lite')).toBe(1.0)
    expect(rateOf('pool/dai:deepseek-v4.1-flash-1214')).toBe(0.6)
    expect(rateOf('gpt-6.1-sol')).toBe(7.5)
    expect(rateOf('gpt-6.2-sol')).toBe(7.5)
    // Column 2.
    expect(rateOf('doubao-seed-2.2-turbo')).toBe(1.7)
    expect(rateOf('doubao-seed-evolving')).toBe(1.7)
    expect(rateOf('pool/kimi-k3.1-pro')).toBe(11.0)
    expect(rateOf('gpt-6-astra')).toBe(45.0)
    expect(rateOf('gpt-6.2-astra')).toBe(28.6)
  })

  test('does not guess models absent from the table', () => {
    // These are live gateway models not present on the 倍率表, so they must be unknown.
    for (const id of [
      'pool/doubao-seed-2.1-pro',
      'pool/dai:minimax-m4',
      'pool/dai:minimax-m3.1-flash',
      'pool/dai:deepseek-v4-pro',
      'pool/gemini-4-neon',
      'pool/gpt-6.1-terra',
      'pool/doubao-seed-code-ultrafast',
      'df-b',
      'pool/dai:junk',
      'pool/dai:armor-deepseek-flash',
    ]) {
      expect(bytedanceRateProvider.resolve(id)).toBeUndefined()
    }
  })
})

describe('resolveRate with a pluggable provider registry', () => {
  test('uses the registered providers and tags the source', () => {
    const r = resolveRate('pool/dai:glm-5.4', undefined, RATE_PROVIDERS)
    expect(r).toMatchObject({ multiplier: 11.5, provider: 'bytedance' })
  })

  test('a vendor swap is just a different provider list', () => {
    const other: RateProvider = tableProvider('other', '另一家计费', { 'glm-5.4': 9.9 })
    const r = resolveRate('pool/dai:glm-5.4', undefined, [other])
    expect(r).toMatchObject({ multiplier: 9.9, provider: 'other' })

    // Config can narrow to one source by id.
    const cfg = { enabled: true, providerIds: ['other'] }
    expect(resolveRate('glm-5.4', cfg, RATE_PROVIDERS)).toBeUndefined()
    expect(resolveRate('glm-5.4', cfg, [other])?.multiplier).toBe(9.9)
  })

  test('inline overrides win over providers and can supply a whole new table', () => {
    const cfg = { enabled: true, inline: { 'df-b': 3.25 } }
    expect(resolveRate('df-b', cfg, RATE_PROVIDERS)).toMatchObject({
      multiplier: 3.25,
      provider: 'custom',
    })
    // Inline also overrides a built-in value.
    expect(resolveRate('glm-5.4', { enabled: true, inline: { glm54: 1 } }, RATE_PROVIDERS)?.multiplier).toBe(1)
  })

  test('disabled config hides rates', () => {
    expect(resolveRate('glm-5.4', { enabled: false }, RATE_PROVIDERS)).toBeUndefined()
  })
})

describe('formatting', () => {
  test('keeps one decimal like the source panel', () => {
    expect(formatMultiplier(11.5)).toBe('11.5')
    expect(formatMultiplier(11)).toBe('11.0')
    expect(formatMultiplier(45)).toBe('45.0')
    expect(formatMultiplier(0.6)).toBe('0.6')
    expect(formatMultiplier(28.6)).toBe('28.6')
    expect(formatMultiplier(1.235)).toBe('1.24')
  })

  test('chip text is x<rate> or x? for unknown', () => {
    expect(formatRate({ multiplier: 11.5, matched: 'glm-5.4', provider: 'bytedance' })).toBe('x11.5')
    expect(formatRate(undefined)).toBe('x?')
  })
})

describe('parseRateConfig', () => {
  test('defaults to enabled with remote on and no block', () => {
    expect(parseRateConfig(undefined, undefined)).toMatchObject({ enabled: true, remoteEnabled: true })
    expect(parseRateConfig('not json', undefined).enabled).toBe(true)
  })

  test('parses remote toggle and url', () => {
    const off = parseRateConfig(JSON.stringify({ modelRates: { remote: false } }))
    expect(off.remoteEnabled).toBe(false)
    const url = parseRateConfig(JSON.stringify({ modelRates: { remoteUrl: 'https://x/r.json' } }))
    expect(url.remoteUrl).toBe('https://x/r.json')
  })

  test('parses provider / providers / rates and enabled', () => {
    const text = JSON.stringify({
      modelRates: { provider: 'bytedance', rates: { 'glm-5.4': 11.5, bad: -2 } },
    })
    const cfg = parseRateConfig(text, undefined)
    expect(cfg.providerIds).toEqual(['bytedance'])
    expect(cfg.inline).toEqual({ 'glm-5.4': 11.5 })

    const multi = parseRateConfig(JSON.stringify({ modelRates: { providers: ['a', 'b'] } }))
    expect(multi.providerIds).toEqual(['a', 'b'])

    const off = parseRateConfig(JSON.stringify({ modelRates: { enabled: false } }))
    expect(off.enabled).toBe(false)
  })

  test('env provider overrides settings', () => {
    const text = JSON.stringify({ modelRates: { provider: 'bytedance' } })
    expect(parseRateConfig(text, 'other-vendor').providerIds).toEqual(['other-vendor'])
  })
})
