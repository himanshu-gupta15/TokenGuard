import { Router } from 'express';
import type { Authenticator } from '../auth/authenticator.js';
import type { ModelRecord } from '../db/store.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { getAuth, requireApiKey } from '../middleware/auth.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { AUTO_MODEL } from '../routing/autoRouter.js';
import { isModelAllowed, modelErrors } from './chat.js';

const toOpenAIModel = (m: ModelRecord) => ({
  id: m.id,
  object: 'model' as const,
  created: Math.floor(m.createdAt.getTime() / 1000),
  owned_by: m.routes[0]?.provider ?? 'tokenguard',
});

/** Lists only enabled models this key may use. */
/** The virtual "auto" model (cost routing), listed when routing is configured. */
const autoModel = { id: AUTO_MODEL, object: 'model' as const, created: 0, owned_by: 'tokenguard' };

export function modelsRouter(deps: { authenticator: Authenticator; registry: ProviderRegistry; routingConfigured?: boolean }): Router {
  const router = Router();
  router.use('/v1/models', requireApiKey(deps.authenticator));

  router.get(
    '/v1/models',
    asyncHandler(async (req, res) => {
      const { allowedModels } = getAuth(req);
      const models = (await deps.registry.listModels()).filter((m) => isModelAllowed(allowedModels, m.id));
      const auto = deps.routingConfigured && isModelAllowed(allowedModels, AUTO_MODEL) ? [autoModel] : [];
      res.json({ object: 'list', data: [...auto, ...models.map(toOpenAIModel)] });
    }),
  );

  // Model ids may contain "/" (OpenRouter style, e.g. "meta-llama/llama-3.3-70b"), sent either
  // raw (/v1/models/a/b) or encoded (/v1/models/a%2Fb, which the OpenAI SDK does). Express
  // decodes the captured value in both cases.
  router.get(
    /^\/v1\/models\/(.+)$/,
    asyncHandler(async (req, res) => {
      const { allowedModels } = getAuth(req);
      const id = (req.params as Record<string, string | undefined>)[0] ?? '';
      if (id === AUTO_MODEL && deps.routingConfigured && isModelAllowed(allowedModels, AUTO_MODEL)) {
        res.json(autoModel);
        return;
      }
      const model = await deps.registry.getModel(id);
      // A model the key cannot use looks the same as a missing one here.
      if (!model || !isModelAllowed(allowedModels, model.id)) throw modelErrors.notFound(id);
      res.json(toOpenAIModel(model));
    }),
  );

  return router;
}
