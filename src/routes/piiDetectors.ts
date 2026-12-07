/**
 * Custom PII detectors (Team plan), added to the accounts routers:
 *
 *   GET    /api/app/orgs/:orgId/pii-detectors        any member
 *   POST   /api/app/orgs/:orgId/pii-detectors        admin; Team plan; examples must pass
 *   PATCH  /api/app/orgs/:orgId/pii-detectors/:id    admin; Team plan (disabling is always allowed)
 *   DELETE /api/app/orgs/:orgId/pii-detectors/:id    admin (any plan: nothing is lost by deleting)
 *   POST   /api/app/orgs/:orgId/pii-detectors/test   admin; runs RE2 exactly as redaction does
 *
 * On a plan without custom detectors, stored ones are kept (and listed) but not applied.
 */
import type { Request } from 'express';
import type { AccountsStore } from '../accounts/store.js';
import { limitsOf } from '../billing/plans.js';
import { detectorBody, detectorPatchBody, detectorTestBody, testDetector, type CustomPiiDetector, type DetectorTest, type NewCustomPiiDetector } from '../pii/custom.js';
import { ApiError, errors } from '../errors.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { store, type AccountsKit } from './accounts.js';
import { parse } from './admin.js';

export interface PiiDetectorRouteDeps {
  accounts: AccountsStore;
  /** Drops the org's compiled detectors from the request-path cache. */
  invalidate: (tenantId: string) => void;
}

const detectorJson = (d: CustomPiiDetector) => ({
  id: d.id,
  name: d.name,
  placeholder: `[[PII_CUSTOM_${d.name}_1]]`,
  pattern: d.pattern,
  case_insensitive: d.caseInsensitive,
  should_match: d.shouldMatch,
  should_not_match: d.shouldNotMatch,
  enabled: d.enabled,
  created_at: d.createdAt.toISOString(),
  updated_at: d.updatedAt.toISOString(),
});

const testJson = (t: DetectorTest) => ({
  valid: t.valid,
  error: t.error,
  passed: t.passed,
  examples: t.examples.map((e) => ({ text: e.text, expected: e.expected, matched: e.matched, ok: e.ok, matches: e.matches })),
});

const planRequired = () => new ApiError(403, 'Custom PII detectors are part of the Team plan.', 'permission_error', 'plan_required');

/** Refuses to save a detector whose examples do not behave as declared. */
function requirePassing(d: Pick<NewCustomPiiDetector, 'pattern' | 'caseInsensitive' | 'shouldMatch' | 'shouldNotMatch'>): void {
  const result = testDetector(d);
  if (result.passed) return;
  const message = result.error ?? 'Some examples do not behave as expected. Fix the pattern or the examples, then save again.';
  throw new ApiError(400, message, 'invalid_request_error', result.valid ? 'detector_examples_failed' : 'invalid_pattern', 'pattern', {}, { test: testJson(result) });
}

export function piiDetectorRoutes(deps: PiiDetectorRouteDeps) {
  return (kit: AccountsKit): void => {
    const { app, orgPath: o, org, need } = kit;
    const path = `${o}/pii-detectors`;
    const maxFor = (req: Request) => limitsOf(org(req).org).customPiiDetectors;

    app.get(
      path,
      asyncHandler(async (req, res) => {
        const max = maxFor(req);
        const list = await deps.accounts.listPiiDetectors(org(req).tenantId);
        res.json({ object: 'list', data: list.map(detectorJson), limit: max, applied: max > 0 });
      }),
    );

    app.post(
      `${path}/test`,
      asyncHandler(async (req, res) => {
        need(req, 'ADMIN');
        await kit.limit(`pii-test:${org(req).tenantId}`, 240, 60_000);
        const b = parse(detectorTestBody, req.body);
        res.json(testJson(testDetector({ pattern: b.pattern, caseInsensitive: b.case_insensitive, shouldMatch: b.should_match, shouldNotMatch: b.should_not_match })));
      }),
    );

    app.post(
      path,
      asyncHandler(async (req, res) => {
        need(req, 'ADMIN');
        const max = maxFor(req);
        if (max === 0) throw planRequired();
        const b = parse(detectorBody, req.body);
        const detector: NewCustomPiiDetector = { name: b.name, pattern: b.pattern, caseInsensitive: b.case_insensitive, shouldMatch: b.should_match, shouldNotMatch: b.should_not_match, enabled: b.enabled };
        requirePassing(detector);
        const { tenantId } = org(req);
        const created = await store(deps.accounts.createPiiDetector(tenantId, detector, max));
        deps.invalidate(tenantId);
        await kit.audit(req, { tenantId, action: 'pii_detector.create', targetType: 'pii_detector', targetId: created.id, metadata: { name: created.name } });
        res.status(201).json(detectorJson(created));
      }),
    );

    app.patch(
      `${path}/:detectorId`,
      asyncHandler(async (req, res) => {
        need(req, 'ADMIN');
        const b = parse(detectorPatchBody, req.body);
        const { tenantId } = org(req);
        const onlyDisabling = b.enabled === false && Object.entries(b).every(([k, v]) => k === 'enabled' || v === undefined);
        const current = (await deps.accounts.listPiiDetectors(tenantId)).find((d) => d.id === req.params.detectorId);
        if (!current) throw errors.notFound('PII detector not found.', 'pii_detector_not_found');
        if (maxFor(req) === 0 && !onlyDisabling) throw planRequired();
        const patch: Partial<NewCustomPiiDetector> = {
          ...(b.name !== undefined ? { name: b.name } : {}),
          ...(b.pattern !== undefined ? { pattern: b.pattern } : {}),
          ...(b.case_insensitive !== undefined ? { caseInsensitive: b.case_insensitive } : {}),
          ...(b.should_match !== undefined ? { shouldMatch: b.should_match } : {}),
          ...(b.should_not_match !== undefined ? { shouldNotMatch: b.should_not_match } : {}),
          ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
        };
        // The detector as it would be saved must still pass its examples.
        requirePassing({ ...current, ...patch });
        const updated = await store(deps.accounts.updatePiiDetector(tenantId, current.id, patch));
        if (!updated) throw errors.notFound('PII detector not found.', 'pii_detector_not_found');
        deps.invalidate(tenantId);
        await kit.audit(req, { tenantId, action: 'pii_detector.update', targetType: 'pii_detector', targetId: updated.id, metadata: { name: updated.name, enabled: updated.enabled, fields: Object.keys(patch).sort().join(',') } });
        res.json(detectorJson(updated));
      }),
    );

    app.delete(
      `${path}/:detectorId`,
      asyncHandler(async (req, res) => {
        need(req, 'ADMIN');
        const { tenantId } = org(req);
        const id = req.params.detectorId ?? '';
        if (!(await deps.accounts.deletePiiDetector(tenantId, id))) throw errors.notFound('PII detector not found.', 'pii_detector_not_found');
        deps.invalidate(tenantId);
        await kit.audit(req, { tenantId, action: 'pii_detector.delete', targetType: 'pii_detector', targetId: id });
        res.status(204).end();
      }),
    );
  };
}
