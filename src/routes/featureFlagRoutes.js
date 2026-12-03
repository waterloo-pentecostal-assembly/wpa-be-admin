import express from 'express';
import { FeatureFlagError, KNOWN_FLAGS } from '../services/featureFlags.js';

/**
 * Feature flags for the app (selected environment). Mount at
 * `/api/feature-flags` behind the admin check.
 *
 *   GET    /                -> { env, flags: Flag[], users: UserRef[], knownFlags: KNOWN_FLAGS }
 *   POST   /                { env, key, enabled, rollout_percentage, user_ids, admins, blocked_user_ids?, min_app_version?, description } -> the new Flag (201)
 *   PUT    /:key            { env, enabled, rollout_percentage, user_ids, admins, blocked_user_ids?, min_app_version?, description } -> the Flag
 *   POST   /:key/enabled    { env, enabled } -> the Flag (the kill switch)
 *   DELETE /:key            { env } -> { success: true }
 *   GET    /:key/check?uid=&appVersion= -> { uid, name, enabled, reason, bucket, rolloutPercentage, appVersion, minAppVersion }
 *          (appVersion is optional; it only matters when the flag has a min_app_version)
 *
 * Writes must name the environment the page is showing (`env`), so a switch
 * made elsewhere can't send them to the other project (409). Validation
 * errors are 400 with `error` (and `missing` user IDs when users don't exist,
 * or `conflicting` IDs that are both listed and blocked).
 * See src/services/featureFlags.js for the fields and how a flag is evaluated.
 *
 * @param {() => { service: import('../services/featureFlags.js').FeatureFlagsService|null, env: string }} getFlags
 */
export function createFeatureFlagRouter(getFlags) {
    const router = express.Router();

    const handle = (handler, { write = false, status = 200 } = {}) => async (req, res) => {
        const { service, env } = getFlags();
        if (!service) return res.status(503).json({ error: 'Feature flags are not available for the selected environment' });
        try {
            if (write && req.body?.env !== env) {
                throw new FeatureFlagError(`The server is now working on ${env}, not ${req.body?.env ?? 'the environment this page shows'}. Reload the page.`, 409);
            }
            const actor = req.admin?.uid ?? null;
            const result = await handler(service, req, { env, actor });
            if (write) console.log(`[feature-flags] ${req.admin?.email ?? actor ?? 'unknown'} ${req.method} ${req.originalUrl} (${env})`);
            return res.status(status).json(result ?? { success: true });
        } catch (error) {
            if (error instanceof FeatureFlagError) return res.status(error.status).json({ error: error.message, ...(error.details ?? {}) });
            console.error('Feature flags error:', error);
            return res.status(500).json({ error: error.message || 'Feature flags error' });
        }
    };

    router.get('/', handle(async (service, req, { env }) => ({ env, ...(await service.list()), knownFlags: KNOWN_FLAGS })));
    router.post('/', handle((service, req, { actor }) => service.create(req.body, actor), { write: true, status: 201 }));
    router.put('/:key', handle((service, req, { actor }) => service.update(req.params.key, req.body, actor), { write: true }));
    router.post('/:key/enabled', handle((service, req, { actor }) => service.setEnabled(req.params.key, req.body?.enabled, actor), { write: true }));
    router.delete('/:key', handle(async (service, req) => { await service.remove(req.params.key); }, { write: true }));
    router.get('/:key/check', handle((service, req) => service.check(req.params.key, req.query.uid, req.query.appVersion ?? '')));

    return router;
}
