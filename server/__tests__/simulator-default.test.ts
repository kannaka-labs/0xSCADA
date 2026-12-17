import { afterEach, describe, expect, it, vi } from 'vitest';

const ENV_KEYS = [
  'SIMULATOR_ENABLED',
  'SIMULATOR_INTERVAL_MS',
  'SIMULATOR_ANALOG_INTERVAL_MS',
  'NODE_ENV',
] as const;

const original = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

async function loadSimulator(
  env: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
) {
  vi.resetModules();
  for (const key of ENV_KEYS) {
    const value = key in env ? env[key] : original[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const { FieldSimulator } = await import('../simulator');
  return new FieldSimulator();
}

afterEach(() => {
  vi.useRealTimers();
  for (const key of ENV_KEYS) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
  vi.resetModules();
});

describe('field simulator defaults (issue #738)', () => {
  it('stays off outside development', async () => {
    vi.useFakeTimers();
    const sim = await loadSimulator({ NODE_ENV: 'test', SIMULATOR_ENABLED: undefined });
    await sim.initialize();
    const baseline = vi.getTimerCount();

    sim.start();

    expect(vi.getTimerCount()).toBe(baseline);
    sim.stop();
  });

  it('runs in development by default', async () => {
    vi.useFakeTimers();
    const sim = await loadSimulator({ NODE_ENV: 'development', SIMULATOR_ENABLED: undefined });
    await sim.initialize();
    const baseline = vi.getTimerCount();

    sim.start();

    expect(vi.getTimerCount()).toBe(baseline + 2);
    sim.stop();
  });

  it('explicit SIMULATOR_ENABLED=true wins outside development', async () => {
    vi.useFakeTimers();
    const sim = await loadSimulator({ NODE_ENV: 'production', SIMULATOR_ENABLED: 'true' });
    await sim.initialize();
    const baseline = vi.getTimerCount();

    sim.start();

    expect(vi.getTimerCount()).toBe(baseline + 2);
    sim.stop();
  });

  it('explicit SIMULATOR_ENABLED=false wins in development', async () => {
    vi.useFakeTimers();
    const sim = await loadSimulator({ NODE_ENV: 'development', SIMULATOR_ENABLED: 'false' });
    await sim.initialize();
    const baseline = vi.getTimerCount();

    sim.start();

    expect(vi.getTimerCount()).toBe(baseline);
    sim.stop();
  });
});
