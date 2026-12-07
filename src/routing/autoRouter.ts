/**
 * `model: "auto"`: classify the request, then build one fallback chain over the tier models'
 * routes: the chosen tier first, then the tiers above it, then the tiers below (last resort).
 * Routes that cannot serve the request (context window, tools, vision, JSON mode) are left out,
 * which moves a request upward when the cheap model is too small. The chain runs through the
 * normal fallback runner, so circuit-open or failing providers move on to the next tier.
 */
import type { ModelRecord, ModelRoute } from '../db/store.js';
import { ApiError } from '../errors.js';
import type { CandidateRoute } from '../reliability/fallback.js';
import type { ChatRequest } from '../validation/chatRequest.js';
import { checkRoute, noRouteCanServe, type Rejection, type RequestNeeds } from './capabilities.js';
import { TIERS, type RouteClassifier, type RouteDecision, type Tier } from './classifier.js';

export type TierModels = Record<Tier, string[]>;

export interface AutoCandidate extends CandidateRoute {
  modelId: string;
  tier: Tier;
}

export interface AutoPlan {
  decision: RouteDecision;
  candidates: AutoCandidate[];
  /** The tier of the first candidate (differs from decision.tier if that tier cannot serve). */
  plannedTier: Tier;
  /** Why tiers were skipped before any call, e.g. "cheap: context window". */
  skipped: string[];
}

export const AUTO_MODEL = 'auto';

export const routingErrors = {
  notConfigured: () =>
    new ApiError(400, "Cost routing (model: 'auto') is not configured on this gateway.", 'invalid_request_error', 'auto_routing_not_configured', 'model'),
};

export const isRoutingConfigured = (tiers: TierModels): boolean => TIERS.some((t) => tiers[t].length > 0);

/** Tier order to try: chosen, then upward, then downward. */
export function tierOrder(chosen: Tier): Tier[] {
  const i = TIERS.indexOf(chosen);
  return [...TIERS.slice(i), ...TIERS.slice(0, i).reverse()];
}

const REASON_LABEL: Record<Rejection['reason'], string> = {
  context_window: 'context window',
  max_output: 'output limit',
  tools: 'no tools',
  vision: 'no vision',
  json_mode: 'no JSON mode',
};

export function planAuto(input: {
  request: ChatRequest;
  needs: RequestNeeds;
  classifier: RouteClassifier;
  tiers: TierModels;
  /** Enabled models by id (from the registry). */
  models: Map<string, ModelRecord>;
  /** The key's allow-list check. */
  allowed: (modelId: string) => boolean;
}): AutoPlan {
  const decision = input.classifier.classify(input.request, input.needs);
  const candidates: AutoCandidate[] = [];
  const skipped: string[] = [];
  const rejections: { route: ModelRoute; rejection: Rejection }[] = [];
  const seen = new Set<string>();

  for (const tier of tierOrder(decision.tier)) {
    const before = candidates.length;
    const reasons = new Set<string>();
    for (const modelId of input.tiers[tier]) {
      if (seen.has(modelId)) continue;
      seen.add(modelId);
      const model = input.models.get(modelId);
      if (!model || !input.allowed(modelId)) continue;
      for (const route of model.routes) {
        const rejection = checkRoute(route, input.needs);
        if (rejection) {
          rejections.push({ route, rejection });
          reasons.add(REASON_LABEL[rejection.reason]);
          continue;
        }
        candidates.push({ route, position: candidates.length, modelId, tier });
      }
    }
    if (candidates.length === before && input.tiers[tier].length > 0) skipped.push(`${tier}: ${reasons.size > 0 ? [...reasons].join(', ') : 'no usable model'}`);
  }

  const first = candidates[0];
  if (!first) {
    if (rejections.length > 0) throw noRouteCanServe(AUTO_MODEL, rejections);
    throw new ApiError(403, "No model in the routing tiers is available to this API key.", 'permission_error', 'model_not_allowed', 'model');
  }
  return { decision, candidates, plannedTier: first.tier, skipped };
}

/** Header-safe reason: ASCII, single line, bounded. */
export function routeReason(plan: AutoPlan, finalTier: Tier): string {
  const parts = [plan.decision.reason];
  if (plan.plannedTier !== plan.decision.tier) parts.push(`moved to ${plan.plannedTier} (${plan.skipped.join('; ')})`);
  if (finalTier !== plan.plannedTier) parts.push(`served by ${finalTier}: ${plan.plannedTier} unavailable`);
  return parts
    .join('; ')
    .replace(/[^\x20-\x7e]/g, '')
    .slice(0, 300);
}

export function routeHeaders(plan: AutoPlan, tier: Tier): Record<string, string> {
  return { 'x-tokenguard-route-tier': tier, 'x-tokenguard-route-reason': routeReason(plan, tier) };
}
