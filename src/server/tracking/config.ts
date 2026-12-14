export const TRACKING_CONFIG = {
  tripIntervalSec: 5,
  idleIntervalSec: 20,
  tripHeartbeatSec: 15,
  idleHeartbeatSec: 45,
  accuracyCapTripM: 250,
  accuracyCapIdleM: 250,
  maxFutureSkewSec: 60,
  // 6x multiplier gives 30s active-trip stale cutoff (2x the 15s heartbeat) and 120s idle cutoff
  // so stationary cars at traffic lights or short network dips do not trigger false GPS_LOST.
  maxStaleMultiplier: 6,
  maxBatchSize: 5,
  maxSpeedMps: 150,
} as const;

export type TrackingConfig = typeof TRACKING_CONFIG;
