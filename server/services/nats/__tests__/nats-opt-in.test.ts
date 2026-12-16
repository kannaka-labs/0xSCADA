import { afterEach, describe, expect, it, vi } from 'vitest';

const { connectMock } = vi.hoisted(() => ({ connectMock: vi.fn() }));

vi.mock('nats', () => ({
  connect: connectMock,
  StringCodec: () => ({ encode: (value: string) => Buffer.from(value) }),
}));

const ENV_KEY = 'NATS_URL';
const original = process.env[ENV_KEY];

async function loadPublisher() {
  vi.resetModules();
  const mod = await import('../index');
  return mod.natsPublisher;
}

afterEach(() => {
  connectMock.mockReset();
  if (original === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = original;
  vi.resetModules();
});

describe('NATS publisher is opt-in (issue #738)', () => {
  it('does not connect when NATS_URL is unset', async () => {
    delete process.env[ENV_KEY];
    const publisher = await loadPublisher();

    await publisher.connect();

    expect(connectMock).not.toHaveBeenCalled();
    expect(publisher.isConnected()).toBe(false);
    expect(publisher.publish('scada.events', {})).toBe(false);
  });

  it('connects to the configured URL', async () => {
    process.env[ENV_KEY] = 'nats://localhost:4222';
    connectMock.mockResolvedValue({
      isClosed: () => false,
      publish: vi.fn(),
      drain: vi.fn(async () => {}),
    });
    const publisher = await loadPublisher();

    await publisher.connect();

    expect(connectMock).toHaveBeenCalledWith({ servers: 'nats://localhost:4222' });
    expect(publisher.isConnected()).toBe(true);
  });
});
