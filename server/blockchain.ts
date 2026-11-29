/**
 * Blockchain integration module
 */
import { createHash } from 'crypto';

export interface BlockchainHealth {
  connected: boolean;
  blockNumber?: number;
  networkId?: string;
  error?: string;
}

export const getBlockchainHealth = async (): Promise<BlockchainHealth> => {
  // TODO: Implement actual blockchain health check
  return {
    connected: false,
    error: 'Not implemented'
  };
};

/**
 * On-chain anchoring is not wired into this module: event anchoring runs
 * through the bridge and the node backend instead. The registration and
 * anchoring calls below exist because the REST handlers for sites, assets,
 * events and maintenance records call them after a successful database write.
 * They resolve without a transaction hash, so the stored row is reported as
 * created and unanchored rather than the request failing with a 500.
 */
const notAnchored = async (..._args: unknown[]): Promise<string | null> => null;

// Export service as expected by health/index.ts
export const blockchainService = {
  isConnected: () => false,
  /**
   * Whether on-chain anchoring is enabled. Blockchain integration is optional
   * and opt-in via configuration; disabled by default.
   */
  isEnabled: () =>
    process.env.ENABLE_BLOCKCHAIN === 'true' || process.env.BLOCKCHAIN_ENABLED === 'true',
  getHealth: getBlockchainHealth,
  registerSite: notAnchored,
  registerAsset: notAnchored,
  anchorEvent: notAnchored,
  anchorMaintenance: notAnchored,
  /**
   * Content hash stored with an event. Deterministic for a given payload so a
   * later anchor can be checked against the stored row.
   */
  hashPayload: (payload: unknown): string =>
    `0x${createHash('sha256').update(JSON.stringify(payload) ?? 'null').digest('hex')}`,
};
