import { connect, NatsConnection, StringCodec } from "nats";
import { log, logError, logWarn } from "../../logger";
import {
  SCADA_EVENTS_SUBJECT,
  buildScadaEventWire,
  type ScadaEventWire,
} from "../../../shared/wire-schema/scada-event";
import { anchorsToNode } from "../../bridge/anchor-backend";
import { natsConnectOptions, redactNatsUrl } from "./options";

const sc = StringCodec();

class NatsPublisher {
  private nc: NatsConnection | null = null;
  private url: string;

  constructor() {
    // Opt-in: without an explicit URL the shared bus must stay untouched
    // (issue #738 - a local dev server used to publish to the public swarm).
    this.url = natsConnectOptions().servers;
  }

  async connect() {
    const opts = natsConnectOptions();
    if (!opts.servers) {
      log("NATS disabled: NATS_URL not set", "nats");
      return;
    }
    const where = `${redactNatsUrl(opts.servers)} as ${opts.user || "anonymous"}`;
    try {
      this.nc = await connect(opts);
      log(`✅ NATS connected to ${where}`, "nats");
    } catch (err) {
      this.nc = null;
      logError(err, `❌ NATS connection failed (${where})`);
    }
  }

  isConnected(): boolean {
    return this.nc !== null && !this.nc.isClosed();
  }

  publish(subject: string, data: object): boolean {
    if (!this.isConnected() || !this.nc) return false;
    try {
      this.nc.publish(subject, sc.encode(JSON.stringify(data)));
      return true;
    } catch (err) {
      logWarn(`NATS publish failed on ${subject}: ${err}`, "nats");
      return false;
    }
  }

  /**
   * Publish a SCADA event on the canonical `scada.events` wire schema
   * (issue #440). Validation failures are loud: a payload the Rust node
   * cannot parse must never leave this process silently.
   *
   * Respects ANCHOR_BACKEND (#443): when the operator pins anchoring to
   * the legacy L2 path, nothing is published toward the node.
   */
  publishScadaEvent(event: ScadaEventWire): boolean {
    if (!anchorsToNode()) return false;
    let wire: ScadaEventWire;
    try {
      wire = buildScadaEventWire(event);
    } catch (err) {
      logError(err as Error, "NATS scada.events payload violates the wire schema — dropped");
      return false;
    }
    return this.publish(SCADA_EVENTS_SUBJECT, wire);
  }

  async close() {
    if (this.nc) {
      await this.nc.drain();
      this.nc = null;
      log("NATS disconnected", "nats");
    }
  }
}

export const natsPublisher = new NatsPublisher();
