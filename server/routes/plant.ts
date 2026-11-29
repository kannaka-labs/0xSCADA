/**
 * Operator actions for the plant operations screen.
 *
 *   POST /api/v2/plant/alarms/:alarmId/acknowledge   (scope `alarms.acknowledge`)
 *
 * The standard acknowledge route records the API key's name as the
 * acknowledging principal. A plant screen embedded in another application is
 * usually served through one shared key, so this route also records which
 * operator pressed the button. The key name stays the authenticated part of
 * the identity; the operator name is a label supplied by the caller and is
 * recorded as such, never used for authorization.
 */

import { Router } from "express";
import { z } from "zod";
import { fromZodError } from "zod-validation-error/v3";
import {
  controlPlanePrincipal,
  requireControlPlaneAccess,
} from "../middleware/control-plane-auth";
import { alarmCorrelationService } from "../services/alarm-correlation";

const router = Router();

const requireAlarmAcknowledge = requireControlPlaneAccess({
  scopes: ["alarms.acknowledge"],
});

/**
 * Letters, digits, spaces and a little punctuation. The name is shown on
 * operator screens and written to logs, so markup and control characters are
 * refused here instead of being escaped at every place it is displayed.
 */
export const OperatorNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u, "must be letters, digits, spaces, '.', '_', ''' or '-'");

const AcknowledgeSchema = z.object({ operator: OperatorNameSchema.optional() }).strict();

/** `key-name` alone, or `key-name/operator` when the caller named one. */
export function acknowledgingPrincipal(keyName: string, operator?: string): string {
  return operator ? `${keyName}/${operator}` : keyName;
}

router.post("/alarms/:alarmId/acknowledge", requireAlarmAcknowledge, async (req, res) => {
  const body =
    req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const parsed = AcknowledgeSchema.safeParse(body);
  if (!parsed.success) {
    return res.status(400).json({ error: fromZodError(parsed.error).message });
  }

  const principal = acknowledgingPrincipal(
    controlPlanePrincipal(req).name,
    parsed.data.operator,
  );
  const acknowledged = await alarmCorrelationService.acknowledge(
    req.params.alarmId,
    principal,
  );
  if (!acknowledged) {
    return res.status(404).json({ error: "Alarm is not tracked or is not active" });
  }
  res.json({ acknowledged: true, acknowledgedBy: principal });
});

export { router as plantRoutes };
