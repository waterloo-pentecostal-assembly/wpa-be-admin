/** @typedef {import("@google-cloud/firestore").Firestore} Firestore */
/** @typedef {import("firebase-admin").messaging.Messaging} Messaging */
import { ADMIN_TOPICS } from './userAdminService.js';
import { changeTopicSubscription } from './fcmTopics.js';

/**
 * Subscribes every registered device to the FCM topics its user should get,
 * the way wpa-be-firebase's newDeviceEngagementSub does when a device
 * registers:
 *
 * - each of NOTIFICATION_TOPICS whose `notification_settings` flag is `true`
 *   (users/{uid}/notification_settings, first document; no document = none)
 * - ADMIN_TOPICS for users with `is_admin: true`
 *
 * Devices are users/{uid}/devices/{token} (the `token` field, or the
 * document id). Topic notifications (daily reminder, new prayer requests,
 * testimonies, forum threads, and the admin topics) are sent to these
 * topics, so a device that never joined them gets none of these.
 *
 * Why this exists: from firebase-admin 14 (wpa-be-firebase, deployed Nov 13,
 * 2026) every topic subscription made by the functions failed with a
 * permission error (the service account lacked
 * cloudmessaging.topicSubscriptions.create), so no device joined any topic. Subscribing again is harmless: FCM ignores
 * a device that is already subscribed. Nothing is unsubscribed, and
 * Firestore isn't written.
 */

/** User-toggleable topics; each matches a notification_settings field (wpa-be-firebase utils.js). */
export const NOTIFICATION_TOPICS = [
    'daily_engagement_reminder',
    'new_forum_thread',
    'new_prayer_request',
    'new_testimony',
];

/** FCM accepts up to 1000 tokens per subscribe call. */
const BATCH_SIZE = 1000;

/** FCM error codes meaning the token will never work again (the device was uninstalled or reset). */
const DEAD_TOKEN_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
    'messaging/invalid-argument',
]);

/**
 * The topics a user should be subscribed to.
 * @param {{ settings: object|null, isAdmin: boolean }} user
 * @returns {string[]}
 */
export function topicsFor({ settings, isAdmin }) {
    const topics = settings ? NOTIFICATION_TOPICS.filter((topic) => settings[topic] === true) : [];
    return isAdmin ? [...topics, ...ADMIN_TOPICS] : topics;
}

async function mapConcurrent(items, concurrency, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index], index);
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return results;
}

/**
 * Reads every user's devices, settings and admin flag, and works out which
 * tokens go in which topic. Nothing is written.
 *
 * @returns {Promise<{ users: number, usersWithDevices: number, usersWithoutSettings: number,
 *   admins: number, devices: number, byTopic: Map<string, string[]> }>}
 *   `usersWithoutSettings` counts users with devices but no notification_settings
 *   document (they get no user topics, like newDeviceEngagementSub)
 */
export async function planTopicSubscriptions(firestore, { concurrency = 20 } = {}) {
    const users = await firestore.collection('users').select('is_admin').get();
    const byTopic = new Map([...NOTIFICATION_TOPICS, ...ADMIN_TOPICS].map((topic) => [topic, new Set()]));
    const totals = { users: users.docs.length, usersWithDevices: 0, usersWithoutSettings: 0, admins: 0, devices: 0 };

    await mapConcurrent(users.docs, concurrency, async (userDoc) => {
        const ref = firestore.collection('users').doc(userDoc.id);
        const [devices, settings] = await Promise.all([
            ref.collection('devices').get(),
            ref.collection('notification_settings').get(),
        ]);
        const tokens = [...new Set(devices.docs
            .map((d) => (typeof d.data().token === 'string' && d.data().token) || d.id)
            .filter(Boolean))];
        if (!tokens.length) return;
        const isAdmin = userDoc.data().is_admin === true;
        totals.usersWithDevices++;
        totals.devices += tokens.length;
        if (isAdmin) totals.admins++;
        if (settings.empty) totals.usersWithoutSettings++;
        const topics = topicsFor({ settings: settings.empty ? null : settings.docs[0].data(), isAdmin });
        for (const topic of topics) for (const token of tokens) byTopic.get(topic).add(token);
    });

    return { ...totals, byTopic: new Map([...byTopic].map(([topic, set]) => [topic, [...set]])) };
}

/**
 * Subscribes `tokens` to `topic` in batches, through the v1 API with the
 * legacy fallback (fcmTopics.js).
 *
 * @returns {Promise<{ succeeded: number, failed: number, dead: string[], errors: Map<string, number> }>}
 *   `dead`: tokens FCM says will never work; `errors`: other failures by code
 */
export async function subscribeTokens(messaging, tokens, topic, { batchSize = BATCH_SIZE } = {}) {
    const subscribe = (batch) => changeTopicSubscription(messaging, batch, topic, true);
    const result = { succeeded: 0, failed: 0, dead: [], errors: new Map() };
    for (let start = 0; start < tokens.length; start += batchSize) {
        const batch = tokens.slice(start, start + batchSize);
        let response;
        try {
            response = await subscribe(batch);
        } catch (error) {
            result.failed += batch.length;
            const code = error.code ?? error.message ?? 'unknown';
            result.errors.set(code, (result.errors.get(code) ?? 0) + batch.length);
            continue;
        }
        result.succeeded += response.successCount;
        result.failed += response.failureCount;
        for (const { index, error } of response.errors ?? []) {
            const code = error?.code ?? 'unknown';
            if (DEAD_TOKEN_CODES.has(code)) result.dead.push(batch[index]);
            else result.errors.set(code, (result.errors.get(code) ?? 0) + 1);
        }
    }
    return result;
}

/**
 * Plans, then (unless `dryRun`) subscribes every device to its topics.
 *
 * @param {Firestore} firestore
 * @param {Messaging|null} messaging  required unless `dryRun`
 * @param {{ dryRun?: boolean, log?: (line: string) => void, topics?: string[] }} [options]
 *   `topics`: only these topics (default: all)
 * @returns {Promise<{ plan: Awaited<ReturnType<typeof planTopicSubscriptions>>,
 *   results: Map<string, Awaited<ReturnType<typeof subscribeTokens>>>, deadTokens: number }>}
 */
export async function resubscribeAllTopics(firestore, messaging, { dryRun = false, log = () => {}, topics = null } = {}) {
    const plan = await planTopicSubscriptions(firestore);
    log(`${plan.users} users; ${plan.usersWithDevices} with devices (${plan.devices} devices), ${plan.admins} of them admins; `
        + `${plan.usersWithoutSettings} with devices but no notification settings (admin topics only, if admin).`);
    const chosen = [...plan.byTopic].filter(([topic]) => !topics || topics.includes(topic));
    const results = new Map();
    if (dryRun) {
        for (const [topic, tokens] of chosen) log(`  ${topic}: would subscribe ${tokens.length} devices`);
        return { plan, results, deadTokens: 0 };
    }
    if (!messaging) throw new Error('No messaging client: Firebase Cloud Messaging isn\'t available');
    const dead = new Set();
    for (const [topic, tokens] of chosen) {
        const r = await subscribeTokens(messaging, tokens, topic);
        results.set(topic, r);
        r.dead.forEach((t) => dead.add(t));
        const other = [...r.errors].map(([code, n]) => `${n} ${code}`).join(', ');
        log(`  ${topic}: ${r.succeeded} subscribed, ${r.failed} failed`
            + (r.dead.length ? ` (${r.dead.length} no longer registered)` : '')
            + (other ? ` (${other})` : ''));
    }
    return { plan, results, deadTokens: dead.size };
}
