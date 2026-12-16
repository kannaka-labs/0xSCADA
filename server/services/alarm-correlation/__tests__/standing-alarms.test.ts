/**
 * Standing-alarm retention: where the correlation engine is the only alarm
 * list, an ungrouped alarm must stay until it clears.
 */

import { describe, expect, it } from 'vitest';
import type { CorrelatedAlarm } from '@shared/types/alarm-correlation';
import { AlarmCorrelationEngine } from '../engine';

function alarm(id: string, timestamp: number, tagId = `${id}.PV`): CorrelatedAlarm {
  return {
    id,
    name: id,
    tagId,
    equipmentId: `EQ-${id}`,
    severity: 'high',
    state: 'active',
    message: 'test',
    timestamp,
  };
}

const MINUTE = 60_000;

describe('standalone alarm retention', () => {
  it('by default forgets a standalone alarm too old to pair, even while active', () => {
    const engine = new AlarmCorrelationEngine();
    engine.ingest(alarm('old', 0));
    engine.ingest(alarm('new', 5 * MINUTE));

    expect(engine.getAlarm('old')).toBeUndefined();
    expect(engine.alarmCleared('old').cleared).toBe(false);
  });

  it('keeps an active or acknowledged alarm when retention is on', () => {
    let now = 0;
    const engine = new AlarmCorrelationEngine({ retainStandingAlarms: true, clock: () => now });
    engine.ingest(alarm('standing', 0));
    engine.ingest(alarm('acked', 1000));
    expect(engine.alarmAcknowledged('acked', 'operator')).toBe(true);

    now = 45 * MINUTE;
    engine.ingest(alarm('new', 45 * MINUTE));
    engine.sweep(now);

    expect(engine.getAlarm('standing')?.state).toBe('active');
    expect(engine.getAlarm('acked')?.state).toBe('acknowledged');
    expect(engine.alarmCleared('standing').cleared).toBe(true);
  });

  it('still forgets a cleared alarm once it is old', () => {
    let now = 0;
    const engine = new AlarmCorrelationEngine({ retainStandingAlarms: true, clock: () => now });
    engine.ingest(alarm('gone', 0));
    expect(engine.alarmCleared('gone').cleared).toBe(true);

    now = 10 * MINUTE;
    engine.sweep(now);
    expect(engine.getAlarm('gone')).toBeUndefined();
  });

  it('stays bounded by maxPendingAlarms', () => {
    const engine = new AlarmCorrelationEngine({ retainStandingAlarms: true, maxPendingAlarms: 3 });
    for (let index = 0; index < 6; index++) {
      engine.ingest(alarm(`a${index}`, index * 10 * MINUTE));
    }
    expect(engine.getAlarm('a0')).toBeUndefined();
    expect(engine.getAlarm('a5')?.state).toBe('active');
  });
});
