import { describe, expect, it } from 'vitest';
import { applyDegradedChannels, PowerDegradePolicy } from '../src/power-degrade';

describe('PowerDegradePolicy', () => {
  it('gives explicit pauseOnBattery and batteryPauseBelowPct priority over degradation', () => {
    const policy = new PowerDegradePolicy();
    expect(policy.evaluate({
      pauseOnBattery: true,
      batteryPauseBelowPct: 0,
      power: { onBattery: true, batteryPercent: 10, charging: false },
      thermalState: 'critical',
      powerSave: true,
    })).toEqual({ action: 'pause', reason: 'battery_policy' });

    expect(policy.evaluate({
      pauseOnBattery: false,
      batteryPauseBelowPct: 25,
      power: { onBattery: true, batteryPercent: 20, charging: false },
      thermalState: 'nominal',
    })).toEqual({ action: 'pause', reason: 'battery_policy' });

    expect(policy.evaluate({
      pauseOnBattery: true,
      batteryPauseBelowPct: 0,
      power: {},
      thermalState: 'nominal',
    })).toEqual({ action: 'pause', reason: 'battery_unknown' });
  });

  it('degrades on serious/critical thermal state, powerSave, or unplugged battery <= 20%', () => {
    const thermal = new PowerDegradePolicy();
    expect(thermal.evaluate({
      pauseOnBattery: false, batteryPauseBelowPct: 0,
      power: { onBattery: false, charging: true, batteryPercent: 100 },
      thermalState: 'serious',
    })).toEqual({ action: 'degrade', reasons: ['thermal'], degraded: true });

    const powerSave = new PowerDegradePolicy();
    expect(powerSave.evaluate({
      pauseOnBattery: false, batteryPauseBelowPct: 0,
      power: { onBattery: false, charging: true, batteryPercent: 100 },
      thermalState: 'nominal', powerSave: true,
    })).toEqual({ action: 'degrade', reasons: ['power_save'], degraded: true });

    const lowBattery = new PowerDegradePolicy();
    expect(lowBattery.evaluate({
      pauseOnBattery: false, batteryPauseBelowPct: 0,
      power: { onBattery: true, charging: false, batteryPercent: 20 },
      thermalState: 'nominal',
    })).toEqual({ action: 'degrade', reasons: ['low_battery'], degraded: true });

    // Charging at 15% does not trigger unplugged low-battery degradation.
    const chargingLow = new PowerDegradePolicy();
    expect(chargingLow.evaluate({
      pauseOnBattery: false, batteryPauseBelowPct: 0,
      power: { onBattery: true, charging: true, batteryPercent: 15 },
      thermalState: 'nominal',
    })).toEqual({ action: 'normal', degraded: false });
  });

  it('requires consecutive healthy samples (hysteresis) before recovering from degradation', () => {
    const policy = new PowerDegradePolicy(2);
    const healthy = {
      pauseOnBattery: false, batteryPauseBelowPct: 0,
      power: { onBattery: false, charging: true, batteryPercent: 90 },
      thermalState: 'nominal' as const, powerSave: false,
    };
    const hot = { ...healthy, thermalState: 'critical' as const };

    expect(policy.evaluate(hot)).toMatchObject({ action: 'degrade', degraded: true });
    // First healthy sample still stays degraded.
    expect(policy.evaluate(healthy)).toMatchObject({ action: 'degrade', degraded: true });
    // A transient spike resets the healthy streak.
    expect(policy.evaluate(hot)).toMatchObject({ action: 'degrade', degraded: true });
    expect(policy.evaluate(healthy)).toMatchObject({ action: 'degrade', degraded: true });
    // Second consecutive healthy sample recovers cleanly.
    expect(policy.evaluate(healthy)).toEqual({ action: 'normal', degraded: false });
    expect(policy.isDegraded).toBe(false);
  });

  it('respects lowPowerDegradeEnabled: false while preserving explicit pause rules', () => {
    const policy = new PowerDegradePolicy();
    expect(policy.evaluate({
      pauseOnBattery: false, batteryPauseBelowPct: 0, lowPowerDegradeEnabled: false,
      power: { onBattery: true, charging: false, batteryPercent: 10 },
      thermalState: 'critical', powerSave: true,
    })).toEqual({ action: 'normal', degraded: false });

    expect(policy.evaluate({
      pauseOnBattery: true, batteryPauseBelowPct: 0, lowPowerDegradeEnabled: false,
      power: { onBattery: true, charging: false, batteryPercent: 80 },
      thermalState: 'nominal',
    })).toEqual({ action: 'pause', reason: 'battery_policy' });
  });

  it('does not count unknown or missing readings as healthy hysteresis samples', () => {
    const policy = new PowerDegradePolicy(2);
    // Enter thermal + low_battery degradation.
    expect(policy.evaluate({
      pauseOnBattery: false, batteryPauseBelowPct: 0,
      power: { onBattery: true, charging: false, batteryPercent: 15 },
      thermalState: 'serious', powerSave: false,
    })).toEqual({ action: 'degrade', reasons: ['thermal', 'low_battery'], degraded: true });

    // Unknown thermal + missing power must NOT advance healthy streak even repeatedly.
    for (let i = 0; i < 4; i++) {
      expect(policy.evaluate({
        pauseOnBattery: false, batteryPauseBelowPct: 0,
        power: {}, thermalState: 'unknown', powerSave: false,
      })).toMatchObject({ action: 'degrade', degraded: true });
    }

    // Only one reason cleared (thermal nominal, power still unknown) -> still degraded.
    expect(policy.evaluate({
      pauseOnBattery: false, batteryPauseBelowPct: 0,
      power: {}, thermalState: 'nominal', powerSave: false,
    })).toMatchObject({ action: 'degrade', degraded: true });

    // Both affirmatively cleared for 2 consecutive samples -> recovers.
    const affirmativeHealthy = {
      pauseOnBattery: false, batteryPauseBelowPct: 0,
      power: { onBattery: false, charging: true, batteryPercent: 80 },
      thermalState: 'nominal' as const, powerSave: false,
    };
    expect(policy.evaluate(affirmativeHealthy)).toMatchObject({ action: 'degrade', degraded: true });
    expect(policy.evaluate(affirmativeHealthy)).toEqual({ action: 'normal', degraded: false });

    // An early battery-policy unknown pause must reset partial healthy recovery streak.
    expect(policy.evaluate({
      pauseOnBattery: true, batteryPauseBelowPct: 0,
      power: { onBattery: false, charging: true, batteryPercent: 90 },
      thermalState: 'serious', powerSave: false,
    })).toMatchObject({ action: 'degrade', degraded: true });
    expect(policy.evaluate({
      pauseOnBattery: true, batteryPauseBelowPct: 0,
      power: { onBattery: false, charging: true, batteryPercent: 90 },
      thermalState: 'nominal', powerSave: false,
    })).toMatchObject({ action: 'degrade', degraded: true }); // streak = 1
    expect(policy.evaluate({
      pauseOnBattery: true, batteryPauseBelowPct: 0,
      power: {}, thermalState: 'nominal', powerSave: false,
    })).toEqual({ action: 'pause', reason: 'battery_unknown' }); // resets streak to 0
    expect(policy.evaluate({
      pauseOnBattery: true, batteryPauseBelowPct: 0,
      power: { onBattery: false, charging: true, batteryPercent: 90 },
      thermalState: 'nominal', powerSave: false,
    })).toMatchObject({ action: 'degrade', degraded: true }); // streak = 1 again (NOT recovered yet!)
    expect(policy.evaluate({
      pauseOnBattery: true, batteryPauseBelowPct: 0,
      power: { onBattery: false, charging: true, batteryPercent: 90 },
      thermalState: 'nominal', powerSave: false,
    })).toEqual({ action: 'normal', degraded: false }); // streak = 2 -> recovered
  });

  it('applyDegradedChannels only shrinks screenshots and never enables unselected channels', () => {
    expect(applyDegradedChannels({ duration: true, screenshots: true, structured: false }, true))
      .toEqual({ duration: true, screenshots: false, structured: false });
    expect(applyDegradedChannels({ duration: false, screenshots: true, structured: false }, true))
      .toEqual({ duration: false, screenshots: false, structured: false });
    expect(applyDegradedChannels({ duration: true, screenshots: true, structured: true }, true))
      .toEqual({ duration: true, screenshots: false, structured: true });
    expect(applyDegradedChannels({ duration: true, screenshots: true, structured: false }, false))
      .toEqual({ duration: true, screenshots: true, structured: false });
  });
});
