import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { connectMock } = vi.hoisted(() => ({ connectMock: vi.fn() }));

vi.mock('nats', () => ({
  connect: connectMock,
  StringCodec: () => ({ encode: (value: string) => Buffer.from(value) }),
}));

const ENV_KEY = 'NATS_URL';
const original = process.env[ENV_KEY];
// The machine running the tests may carry its own swarm identity.
const AMBIENT = ['NATS_USER', 'NATS_PASSWORD', 'NATS_CLIENT_NAME'] as const;
const ambient = Object.fromEntries(AMBIENT.map((key) => [key, process.env[key]]));

beforeEach(() => {
  for (const key of AMBIENT) delete process.env[key];
});

async function loadPublisher() {
  vi.resetModules();
  const mod = await import('../index');
  return mod.natsPublisher;
}

afterEach(() => {
  connectMock.mockReset();
  if (original === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = original;
  for (const key of AMBIENT) {
    if (ambient[key] === undefined) delete process.env[key];
    else process.env[key] = ambient[key];
  }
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

    expect(connectMock).toHaveBeenCalledWith({ servers: 'nats://localhost:4222', name: '0xscada' });
    expect(publisher.isConnected()).toBe(true);
  });

  it('does not connect when only credentials are set', async () => {
    delete process.env[ENV_KEY];
    process.env.NATS_USER = 'scada_sim';
    process.env.NATS_PASSWORD = 's3cret';
    const publisher = await loadPublisher();
    await publisher.connect();
    expect(connectMock).not.toHaveBeenCalled();
  });

  it('logs the server without userinfo, on success and on failure', async () => {
    process.env[ENV_KEY] = 'nats://u:hunter2@localhost:4222';
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
      lines.push(String(chunk));
      return true;
    });
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => {
      lines.push(String(chunk));
      return true;
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    try {
      connectMock.mockResolvedValueOnce({ isClosed: () => false, publish: vi.fn(), drain: vi.fn(async () => {}) });
      await (await loadPublisher()).connect();
      connectMock.mockRejectedValueOnce(new Error('refused'));
      await (await loadPublisher()).connect();
    } finally {
      spy.mockRestore(); errSpy.mockRestore(); logSpy.mockRestore(); errorSpy.mockRestore();
    }
    const all = lines.join('\n');
    expect(all).toContain('localhost:4222');
    expect(all).not.toContain('hunter2');
  });
});
