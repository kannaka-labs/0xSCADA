/**
 * [12.8] Service Health & Readiness — Wiring
 *
 * Creates a singleton HealthManager, registers concrete checks for
 * every backend dependency, and exports the Express router.
 *
 * Integration: Prometheus metrics are exposed at /healthz/metrics and
 * health status is reported as Prometheus gauges (closes #253).
 */

import { HealthManager, createDatabaseCheck, createBlockchainCheck, createGatewayCheck } from './health-manager';
import { storage } from '../storage';
import { registry, collectProcessMetrics } from '../metrics';
import { fieldSimulator } from '../simulator';
import { storeAndForwardService } from '../gateway/store-and-forward';
import { edgeStoreAndForwardRuntime } from '../gateway/store-and-forward-runtime';
import { getBridgeHealthStatus } from '../bridge';
import { federationRuntime } from '../scaling/federation-runtime';
import { describeBlueprintControlLoopHealth, getBlueprintControlLoop } from '../blueprint/control-loop';
import { publishControlLoopProbeStatus } from '../integrity/latency-probe';
import { getBlueprintProductionSafetyStatus } from '../blueprint/production-safety';
import { zeroDowntimeUpgradeRuntime } from '../scaling/upgrade-runtime';
import type { Response } from 'express';
import { version as packageVersion } from '../../package.json';
// Tick-aware scheduler (#458): surface schedulingMode in /health and append
// blueprint tick telemetry to /metrics.
//
// This module only READS the scheduling posture. Applying real-time scheduling
// is deliberately NOT a health-module import side effect: pinning the process
// that serves Express/WebSocket to SCHED_FIFO can starve the box. Scheduling is
// applied only by an explicit `applyScheduler()` call from a composition root
// that owns a dedicated control process (see server/blueprint/scheduler.ts).
import { createSchedulerCheck, exposeBlueprintMetrics } from '../blueprint';
import { horizontalScaleRuntime } from '../scaling/horizontal-runtime';

// Control-loop latency telemetry (#460): publish the sentinel probe's liveness
// gauge as part of normal server composition so `scada_control_loop_probe_up`
// is a real series on every scrape — 0 while the (opt-in) probe is not running,
// 1 once it is. Without this the "probe absent" alert could never fire because
// the series would simply not exist. This only publishes the current status; it
// never starts a probe (server/bridge/index.ts owns that, behind its opt-in).
publishControlLoopProbeStatus();

// ── Prometheus health gauges ─────────────────────────────────────────────────
// These gauges let Prometheus scrape health status as numeric metrics.

/** 1 = healthy, 0 = unhealthy */
export const healthStatusGauge: any = registry.gauge(
  'health_status',
  'Overall system health (1=healthy, 0=unhealthy)',
);

/** Per-component health: 1 = up, 0 = down */
export const componentHealthGauge: any = registry.gauge(
  'health_component_status',
  'Per-component health status (1=up, 0=down)',
  ['component'],
);

/** Timestamp of the last health check evaluation */
export const healthCheckTimestamp: any = registry.gauge(
  'health_last_check_timestamp_seconds',
  'Unix timestamp of last health evaluation',
);

// ── Singleton ────────────────────────────────────────────────────────────────
// APP_VERSION lets a deploy stamp a build id (e.g. a git sha); otherwise the
// package version. Before this, GET /api/health carried no version at all.
export const healthManager = new HealthManager(
  /* cacheTtlMs */ 10_000,
  /* checkTimeoutMs */ 10_000,
  process.env.APP_VERSION || packageVersion,
);

// ── Register checks ──────────────────────────────────────────────────────────

// 1. Database (required) — must be healthy before anything else
healthManager.register(
  createDatabaseCheck(async () => {
    const h = await storage.healthCheck();
    if (!h.connected) throw new Error('Database not connected');
    return h;
  })
);

// 2. Blockchain RPC (optional, depends on database)
const rpcUrl = process.env.BLOCKCHAIN_RPC_URL || 'http://127.0.0.1:8545';
healthManager.register(createBlockchainCheck(rpcUrl));

// 3. OPC-UA / Field gateway (optional).
// Reports the real OPC-UA server state, never whether on-chain anchoring is
// configured: anchoring is the `blockchain` check's subject. A disabled server
// is not a fault; an enabled server that is not running is. The enabled flag is
// read first so the default (disabled) deployment does not even load the OPC-UA
// module graph.
healthManager.register(
  createGatewayCheck(async () => {
    const { parseEnvBoolean } = await import('../protocols/opcua-server/config');
    const enabled = parseEnvBoolean(
      'OPCUA_SERVER_ENABLED',
      process.env.OPCUA_SERVER_ENABLED,
      false,
    );
    if (!enabled) return { enabled: false, running: false };
    const { getOpcuaServer } = await import('../protocols/opcua-server/runtime');
    const running = getOpcuaServer() !== null;
    return {
      enabled: true,
      running,
      message: running
        ? 'OPC-UA server running'
        : 'OPC-UA Server Mode enabled but the server is not running',
    };
  })
);

// 4. Simulator (optional, non-required)
healthManager.registerSimple(
  'simulator',
  async () => {
    // Just verify the singleton resolves — the simulator self-reports via events
    return fieldSimulator != null;
  },
  /* required */ false,
);

// 5. Agent runtime (optional)
healthManager.registerSimple(
  'agent-runtime',
  async () => {
    try {
      // Report whether the runtime can actually serve agents, not merely
      // whether the module resolves (#217).
      const { agentRuntime } = await import('../agents/runtime');
      return await agentRuntime.isRunning();
    } catch {
      return false;
    }
  },
  false,
);

// 6. Redis cache (optional)
healthManager.registerSimple(
  'redis',
  async () => {
    try {
      const { isRedisHealthy } = await import('../services/cache');
      return isRedisHealthy();
    } catch {
      return false;
    }
  },
  false,
);

// 7. Edge store-and-forward service. Upstream loss is degraded, not unready:
// the durable local queue is specifically required to operate through it.
healthManager.register({
  name: 'store-and-forward',
  required: true,
  check: async () => {
    try {
      const status = await storeAndForwardService.healthCheck();
      return {
        name: 'store-and-forward',
        status: status.healthy
          ? status.degraded
            ? 'degraded'
            : 'healthy'
          : 'unhealthy',
        lastCheck: new Date(),
        message: status.message,
        details: {
          productionBindingsEnabled: edgeStoreAndForwardRuntime.isEnabled(),
          productionBindingsInitialized:
            edgeStoreAndForwardRuntime.isInitialized(),
          ...storeAndForwardService.getStatus(),
        },
      };
    } catch (error) {
      return {
        name: 'store-and-forward',
        status: 'unhealthy',
        lastCheck: new Date(),
        message: error instanceof Error ? error.message : String(error),
      };
    }
  },
});

healthManager.register({
  name: 'horizontal-scaling',
  required: horizontalScaleRuntime.isRequired(),
  check: async () => {
    const health = await horizontalScaleRuntime.health();
    return {
      name: 'horizontal-scaling',
      status: health.healthy
        ? health.degraded
          ? 'degraded'
          : 'healthy'
        : 'unhealthy',
      lastCheck: new Date(),
      message: health.message,
      details: health.details ? { ...health.details } : undefined,
    };
  },
});

// 8. Bridge modules (event-anchor, state-sync)
healthManager.registerSimple(
  'bridges',
  async () => {
    try {
      const status = await getBridgeHealthStatus();
      return status.eventAnchor.healthy && status.stateSync.healthy;
    } catch {
      return false;
    }
  },
  false, // Optional, depends on configuration
);

healthManager.register({
  name: 'multi-site-federation',
  required: federationRuntime.isRequired(),
  check: async () => {
    const health = await federationRuntime.health();
    return {
      name: 'multi-site-federation',
      status: health.healthy
        ? health.degraded
          ? 'degraded'
          : 'healthy'
        : 'unhealthy',
      lastCheck: new Date(),
      message: health.message,
      details: health.details ? { ...health.details } : undefined,
    };
  },
});

// 9. Deterministic blueprint control loop (#457).
//    Optional and OFF by default. "Disabled" is reported as healthy — an
//    intentionally-off subsystem is not a fault — while a fail-closed load error
//    is reported as unhealthy with the reason attached.
healthManager.register({
  name: 'blueprint-control-loop',
  required: false,
  check: async () => {
    const status = getBlueprintControlLoop().status();
    const health = describeBlueprintControlLoopHealth(status);
    return {
      name: 'blueprint-control-loop',
      status: health.status,
      lastCheck: new Date(),
      message: health.message,
      details: status,
    };
  },
});

// 10. Blueprint safe-state binding (#459). Optional for general API readiness.
// Reports the real binding state: `healthy` when nothing is configured (nothing
// is loaded, so nothing is being guarded and nothing is being claimed),
// `healthy` when every armed blueprint is running, and `degraded` when a binding
// was refused or an armed blueprint is not RUNNING. The `message`/`details`
// always say which of those it is.
healthManager.register({
  name: 'blueprint-safety-runtime',
  required: false,
  check: async () => {
    const status = getBlueprintProductionSafetyStatus();
    return {
      name: 'blueprint-safety-runtime',
      status: status.state === 'DEGRADED' ? 'degraded' : 'healthy',
      lastCheck: new Date(),
      message: status.reason,
      details: {
        state: status.state,
        capabilities: status.capabilities,
        registeredBlueprintIds: status.registeredBlueprintIds,
        rejected: status.rejected,
      },
    };
  },
});
// 11. Tick-aware scheduler (#458) — REPORTS schedulingMode (realtime|fallback).
//     Read-only by construction: the check calls healthSummary(), which never
//     probes the kernel and never applies a policy. Real-time scheduling stays
//     off unless a dedicated control process opts in via OXSCADA_RT_ENABLED.
healthManager.register(createSchedulerCheck());

// Zero-downtime upgrade controller. Disabled deployments report healthy;
// enabled deployments expose their real controller/journal health. Operators
// can make this readiness-critical with ZERO_DOWNTIME_UPGRADES_REQUIRED=true.
healthManager.register({
  name: 'zero-downtime-upgrades',
  required: zeroDowntimeUpgradeRuntime.isRequired(),
  check: async () => {
    const status = await zeroDowntimeUpgradeRuntime.health();
    return {
      name: 'zero-downtime-upgrades',
      status: status.healthy
        ? status.degraded
          ? 'degraded'
          : 'healthy'
        : 'unhealthy',
      lastCheck: new Date(),
      message: status.message,
      details: status.details ? { ...status.details } : undefined,
    };
  },
});

// Managed service layer (#10). One entry reporting every service started by
// services/initializeServices(), so the single startup path is also the single
// thing the health surface makes claims about. Imported lazily — like the redis
// check above — so composing the health module never pulls the whole services
// barrel into the graph ahead of server/index.ts. Not readiness-critical: an
// uninitialized or failed optional service is degraded, not unready, and the
// per-service message says which one and why.
healthManager.register({
  name: 'services',
  required: false,
  check: async () => {
    const { getServicesHealthStatus } = await import('../services');
    const statuses = await getServicesHealthStatus();
    const unhealthy = Object.entries(statuses)
      .filter(([, status]) => !status.healthy)
      .map(([name, status]) => `${name} (${status.message})`);
    return {
      name: 'services',
      status: unhealthy.length === 0 ? 'healthy' : 'degraded',
      lastCheck: new Date(),
      message: unhealthy.length === 0
        ? `${Object.keys(statuses).length} managed services healthy`
        : `${unhealthy.length} of ${Object.keys(statuses).length} managed services unhealthy: ${unhealthy.join('; ')}`,
      details: statuses,
    };
  },
});

// ── Sync health → Prometheus after each check cycle ──────────────────────────
healthManager.onCheckComplete((result) => {
  healthStatusGauge.set(result.healthy ? 1 : 0);
  healthCheckTimestamp.setToCurrentTime();

  for (const [name, component] of Object.entries(result.components ?? {})) {
    const up = (component as any).status === 'up' || (component as any).healthy === true ? 1 : 0;
    componentHealthGauge.set(up, { component: name });
  }
});

// ── Export the pre-built router ──────────────────────────────────────────────
export const healthRouter = healthManager.createRouter();

// Expose Prometheus metrics alongside health routes so /metrics works.
// Blueprint tick telemetry (#458) is appended to the same scrape: the shared
// metrics use the `scada_` prefix while the blueprint tick gauges/histogram
// carry their authoritative un-prefixed / `oxscada_` names, so both coexist in
// one exposition document.
healthRouter.get('/metrics', (_req, res: Response) => {
  collectProcessMetrics();
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(`${registry.metrics()}\n${exposeBlueprintMetrics()}`);
});
