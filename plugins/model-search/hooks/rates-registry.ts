import type { RateProvider } from './rates'
import { bytedanceRateProvider } from './rates-bytedance'

/**
 * Single registration point for billing sources.
 *
 * When the user switches to a different billing vendor, add its provider here
 * (and create `rates-<vendor>.ts`). The pane resolves every provider through
 * `resolveRate`, so no rendering or filtering code changes.
 *
 * Order matters only as the fallback order when `modelRates.provider` /
 * `MODEL_RATE_PROVIDER` does not narrow the selection.
 */
export const RATE_PROVIDERS: readonly RateProvider[] = [bytedanceRateProvider]
