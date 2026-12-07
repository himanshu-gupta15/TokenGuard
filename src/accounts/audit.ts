/**
 * Audit writes happen after the change they describe has been saved. If the write fails, the
 * change stands and the request still succeeds (a 500 would invite a retry that repeats the
 * change, e.g. a second key); the failure is logged as an error with the action and target ids
 * only, so it can be alerted on and reconstructed from the logs.
 */
import type { Logger } from '../logger.js';
import type { AccountsStore, AuditEntry } from './store.js';

export type AuditSink = (entry: AuditEntry) => Promise<void>;

export function auditSink(accounts: Pick<AccountsStore, 'audit'>, logger: Logger): AuditSink {
  return async (entry) => {
    try {
      await accounts.audit(entry);
    } catch (err) {
      logger.error(
        { error: err instanceof Error ? err.message : String(err), action: entry.action, actor_type: entry.actor.type, tenant_id: entry.tenantId, target_id: entry.targetId ?? null },
        'audit log write failed',
      );
    }
  };
}
