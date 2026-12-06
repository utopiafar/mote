import type { CollectionMode } from './contracts';

export type ThermalState = 'unknown' | 'nominal' | 'fair' | 'serious' | 'critical';
export type DegradeReason = 'thermal' | 'power_save' | 'low_battery';

export interface PowerDegradeInput {
  readonly pauseOnBattery: boolean;
  readonly batteryPauseBelowPct: number;
  readonly lowPowerDegradeEnabled?: boolean;
  readonly power: {
    readonly onBattery?: boolean;
    readonly batteryPercent?: number;
    readonly charging?: boolean;
  };
  readonly thermalState?: ThermalState;
  readonly powerSave?: boolean;
}

export type PowerDegradeDecision =
  | { readonly action: 'pause'; readonly reason: 'battery_unknown' | 'battery_policy' }
  | { readonly action: 'degrade'; readonly reasons: readonly DegradeReason[]; readonly degraded: true }
  | { readonly action: 'normal'; readonly degraded: false };

const LOW_BATTERY_DEGRADE_THRESHOLD_PCT = 20;

/**
 * Deterministic thermal / low-power policy with hysteresis.
 * Explicit user battery pause settings always take priority over degradation.
 * Degradation may ONLY shrink user-selected channels (disabling screenshots);
 * it never enables channels the user did not choose.
 */
export class PowerDegradePolicy {
  private degraded = false;
  private healthyStreak = 0;
  private lastReasons: readonly DegradeReason[] = [];

  constructor(private readonly recoverySamples = 2) {}

  get isDegraded(): boolean {
    return this.degraded;
  }

  reset(): void {
    this.degraded = false;
    this.healthyStreak = 0;
    this.lastReasons = [];
  }

  /** Clear partial healthy recovery progress on pause while preserving active degradation reasons. */
  notePause(): void {
    this.healthyStreak = 0;
  }

  evaluate(input: PowerDegradeInput): PowerDegradeDecision {
    // 1. Explicit battery pause rules always win; any pause resets partial healthy recovery progress.
    if (input.pauseOnBattery || input.batteryPauseBelowPct > 0) {
      if (
        input.power.onBattery === undefined ||
        (input.batteryPauseBelowPct > 0 && input.power.batteryPercent === undefined)
      ) {
        this.healthyStreak = 0;
        return { action: 'pause', reason: 'battery_unknown' };
      }
      if (
        input.power.onBattery &&
        (input.pauseOnBattery || (input.power.batteryPercent ?? 100) <= input.batteryPauseBelowPct)
      ) {
        this.healthyStreak = 0;
        return { action: 'pause', reason: 'battery_policy' };
      }
    }

    // 2. Optional automatic thermal / low-power degradation (default on).
    if (input.lowPowerDegradeEnabled === false) {
      this.reset();
      return { action: 'normal', degraded: false };
    }

    const reasons: DegradeReason[] = [];
    if (input.thermalState === 'serious' || input.thermalState === 'critical') {
      reasons.push('thermal');
    }
    if (input.powerSave === true) {
      reasons.push('power_save');
    }
    if (
      input.power.onBattery === true &&
      input.power.charging !== true &&
      typeof input.power.batteryPercent === 'number' &&
      input.power.batteryPercent <= LOW_BATTERY_DEGRADE_THRESHOLD_PCT
    ) {
      reasons.push('low_battery');
    }

    if (reasons.length > 0) {
      this.degraded = true;
      this.healthyStreak = 0;
      const merged = new Set<DegradeReason>([...this.lastReasons, ...reasons]);
      // Drop any previously active reason that is now affirmatively cleared.
      if (merged.has('thermal') && !reasons.includes('thermal') && (input.thermalState === 'nominal' || input.thermalState === 'fair')) {
        merged.delete('thermal');
      }
      if (merged.has('power_save') && !reasons.includes('power_save') && input.powerSave === false) {
        merged.delete('power_save');
      }
      if (
        merged.has('low_battery') &&
        !reasons.includes('low_battery') &&
        (input.power.onBattery === false ||
          input.power.charging === true ||
          (typeof input.power.batteryPercent === 'number' && input.power.batteryPercent > LOW_BATTERY_DEGRADE_THRESHOLD_PCT))
      ) {
        merged.delete('low_battery');
      }
      this.lastReasons = [...merged];
      return { action: 'degrade', reasons: this.lastReasons, degraded: true };
    }

    if (this.degraded) {
      const remaining = this.lastReasons.filter(reason => {
        if (reason === 'thermal') return !(input.thermalState === 'nominal' || input.thermalState === 'fair');
        if (reason === 'power_save') return input.powerSave !== false;
        if (reason === 'low_battery') {
          return !(
            input.power.onBattery === false ||
            input.power.charging === true ||
            (typeof input.power.batteryPercent === 'number' && input.power.batteryPercent > LOW_BATTERY_DEGRADE_THRESHOLD_PCT)
          );
        }
        return true;
      });
      // Missing/unknown readings never count as healthy hysteresis samples.
      if (remaining.length > 0) {
        this.healthyStreak = 0;
        return { action: 'degrade', reasons: this.lastReasons, degraded: true };
      }
      this.healthyStreak += 1;
      if (this.healthyStreak < this.recoverySamples) {
        return { action: 'degrade', reasons: this.lastReasons, degraded: true };
      }
      this.reset();
    }

    return { action: 'normal', degraded: false };
  }
}

/**
 * Intersect user-selected channels with the current degradation state.
 * Never adds structured/AX or duration channels that the user did not select.
 */
export function applyDegradedChannels(selected: CollectionMode, degraded: boolean): CollectionMode {
  if (!degraded) return { ...selected };
  return {
    duration: selected.duration,
    screenshots: false,
    structured: selected.structured,
  };
}
