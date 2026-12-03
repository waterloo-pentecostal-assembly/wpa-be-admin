// Client for the feature flag endpoints (src/routes/featureFlagRoutes.js).
// Every request carries the signed-in admin's ID token; every write names
// the environment the page shows (the server refuses it if it switched).
import { authed } from './usersApi';

const BASE = '/api/feature-flags';
const url = (key, action = '') => `${BASE}/${encodeURIComponent(key)}${action}`;

/** { env, flags, users, knownFlags } */
export const listFlags = () => authed(BASE);

/** `flag`: { key, enabled, rollout_percentage, user_ids, admins, description } */
export const createFlag = (flag, env) => authed(BASE, { method: 'POST', json: { ...flag, env } });

/** `flag`: { enabled, rollout_percentage, user_ids, admins, description } */
export const updateFlag = (key, flag, env) => authed(url(key), { method: 'PUT', json: { ...flag, env } });

export const setFlagEnabled = (key, enabled, env) => authed(url(key, '/enabled'), { method: 'POST', json: { enabled, env } });

export const deleteFlag = (key, env) => authed(url(key), { method: 'DELETE', json: { env } });

/** { uid, name, enabled, reason, bucket, rolloutPercentage, appVersion, minAppVersion } */
export const checkFlag = (key, uid, appVersion = '') => authed(url(key,
    `/check?uid=${encodeURIComponent(uid)}${appVersion.trim() ? `&appVersion=${encodeURIComponent(appVersion.trim())}` : ''}`));
