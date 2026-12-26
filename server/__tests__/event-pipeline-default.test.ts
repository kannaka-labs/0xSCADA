/**
 * getDefaultEventPipeline singleton tests (#68)
 *
 * The default pipeline is a module-level singleton. Once constructed, later
 * calls must not silently discard a config or bridge argument - that would
 * make "no bridge was given" indistinguishable from "a bridge was given and
 * dropped". These tests pin the bridge, the config, and the no-argument path.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { EventPipeline, BatchBridge } from "../pipeline/event-pipeline";
import type { Event, EventBatch } from "../kernel/event-batcher";
import crypto from "crypto";

const FAST_CONFIG = {
  batcher: { max_events_per_batch: 3, max_batch_time_ms: 1000, log_level: "error" as const },
  pipeline: { enable_bridge_forwarding: true, min_bridge_batch_size: 2 },
};

function makeEvent(sequence: number): Event {
  return {
    timestamp: new Date().toISOString(),
    source_id: "default-pipeline-test",
    event_type: "test-event",
    payload_hash: crypto.createHash("sha256").update(`payload-${sequence}`).digest("hex"),
    sequence_number: sequence,
    payload: { sequence },
  };
}

describe("getDefaultEventPipeline", () => {
  let created: EventPipeline | null = null;

  beforeEach(() => {
    // Each test gets a fresh module instance so the module-level singleton
    // does not leak between tests.
    vi.resetModules();
    created = null;
  });

  afterEach(async () => {
    // The constructor arms timers (dedup cleanup interval, batch timeout):
    // every singleton created in a test must be shut down or the suite leaks
    // handles and can hang.
    if (created) {
      await created.shutdown();
      created = null;
    }
  });

  it("throws when a bridge is passed after the singleton already exists", async () => {
    const { getDefaultEventPipeline } = await import("../pipeline/event-pipeline");
    created = getDefaultEventPipeline();

    const lateBridge: BatchBridge = { forwardBatch: () => {} };
    expect(() => getDefaultEventPipeline(undefined, lateBridge)).toThrow(/already initialized/i);
  });

  it("throws when a config is passed after the singleton already exists", async () => {
    const { getDefaultEventPipeline } = await import("../pipeline/event-pipeline");
    created = getDefaultEventPipeline();

    expect(() => getDefaultEventPipeline({ batcher: { log_level: "error" } })).toThrow(/already initialized/i);
  });

  it("throws when both config and bridge are passed after the singleton already exists", async () => {
    const { getDefaultEventPipeline } = await import("../pipeline/event-pipeline");
    created = getDefaultEventPipeline();

    const lateBridge: BatchBridge = { forwardBatch: () => {} };
    expect(() => getDefaultEventPipeline(FAST_CONFIG, lateBridge)).toThrow(/already initialized/i);
    // Deliberately blunt: an empty object is still "a config was provided".
    expect(() => getDefaultEventPipeline({})).toThrow(/already initialized/i);
  });

  it("returns the same singleton without throwing when called again without arguments", async () => {
    const { getDefaultEventPipeline } = await import("../pipeline/event-pipeline");
    const first = getDefaultEventPipeline();
    created = first;

    const second = getDefaultEventPipeline();
    expect(second).toBe(first);
  });

  it("uses the bridge and config passed on the first call, then rejects any later argument", async () => {
    const { getDefaultEventPipeline } = await import("../pipeline/event-pipeline");
    const delivered: EventBatch[] = [];
    const bridge: BatchBridge = {
      forwardBatch: (batch) => {
        delivered.push(batch);
      },
    };
    const pipeline = getDefaultEventPipeline(FAST_CONFIG, bridge);
    created = pipeline;

    for (let i = 0; i < 3; i++) {
      await pipeline.processEvent(makeEvent(i));
    }

    // The bridge passed on the first call is wired in, and FAST_CONFIG was
    // applied (3 events flush a batch only because max_events_per_batch = 3).
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.events).toHaveLength(3);

    // No argument is still fine; any argument (even {}) is rejected.
    expect(() => getDefaultEventPipeline()).not.toThrow();
    expect(() => getDefaultEventPipeline({})).toThrow(/already initialized/i);
    expect(() => getDefaultEventPipeline(undefined, { forwardBatch: () => {} })).toThrow(/already initialized/i);
  });
});
