/**
 * Gateway health semantics (#66).
 *
 * The `gateway` entry used to report `blockchainService.isEnabled()` - whether
 * on-chain anchoring was configured - so the default deployment (anchoring off)
 * showed the gateway as unhealthy, and turning anchoring on "healed" it without
 * checking anything. These tests pin the honest contract: the check reports the
 * gateway's own state, and the blockchain-anchoring configuration neither
 * creates a failure nor masks one.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGatewayCheck, type GatewayHealthStatus } from '../health-manager';

const ENV_KEYS = ['ENABLE_BLOCKCHAIN', 'BLOCKCHAIN_ENABLED'] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function check(status: GatewayHealthStatus) {
  return createGatewayCheck(() => status).check();
}

describe('createGatewayCheck', () => {
  it('treats a disabled gateway as healthy-by-intent, not a fault', async () => {
    const result = await check({ enabled: false, running: false });
    expect(result.status).toBe('healthy');
    expect(result.message).toMatch(/disabled/i);
  });

  it('reports unhealthy when the gateway is enabled but down', async () => {
    const result = await check({ enabled: true, running: false });
    expect(result.status).toBe('unhealthy');
    expect(result.message).toMatch(/not running/i);
  });

  it('reports healthy when the gateway is enabled and up', async () => {
    const result = await check({ enabled: true, running: true });
    expect(result.status).toBe('healthy');
  });

  it('is not coupled to the blockchain anchoring configuration', async () => {
    // ENABLE_BLOCKCHAIN is unset here (beforeEach): down is still down, up is up.
    expect((await check({ enabled: true, running: false })).status).toBe('unhealthy');
    expect((await check({ enabled: true, running: true })).status).toBe('healthy');

    // Enabling anchoring neither "heals" a down gateway nor breaks an up one.
    process.env.ENABLE_BLOCKCHAIN = 'true';
    expect((await check({ enabled: true, running: false })).status).toBe('unhealthy');
    expect((await check({ enabled: true, running: true })).status).toBe('healthy');
  });

  it('awaits an async status source', async () => {
    const result = await createGatewayCheck(async () => ({
      enabled: true,
      running: true,
    })).check();
    expect(result.status).toBe('healthy');
  });
});
