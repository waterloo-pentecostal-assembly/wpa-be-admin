/** @typedef {import("firebase-admin/messaging").Messaging} Messaging */

// Topic (un)subscription with a fallback to the legacy Instance ID API, the
// same as wpa-be-firebase's functions-v2/src/notifications/topicSubscriptions.js.
//
// From firebase-admin 14, subscribeToTopic / unsubscribeFromTopic use the FCM
// v1 registrations API, which needs the IAM permissions
// cloudmessaging.topicSubscriptions.create / .delete (role "Firebase Cloud
// Messaging API Admin", roles/firebasecloudmessaging.admin, on the
// firebase-adminsdk service account). Without them every token fails with
// messaging/authentication-error. Tokens refused that way are retried with the
// legacy API (subscribeToTopicLegacy / unsubscribeFromTopicLegacy), so topic
// management keeps working in a project where the role is missing.

const ACTIONS = {
    true: { v1: 'subscribeToTopic', legacy: 'subscribeToTopicLegacy' },
    false: { v1: 'unsubscribeFromTopic', legacy: 'unsubscribeFromTopicLegacy' },
};

/** Whether an FCM error means the credentials may not manage topic subscriptions. */
export const isPermissionDenied = (error) => error?.code === 'messaging/authentication-error'
    || /cloudmessaging\.topicSubscriptions/.test(error?.message ?? '');

/**
 * Subscribes (or unsubscribes) `tokens` to `topic`, retrying tokens the v1 API
 * refuses for lack of permission with the legacy API.
 *
 * @param {Messaging} messaging
 * @param {string|string[]} tokens  up to 1000
 * @param {string} topic
 * @param {boolean} subscribe
 * @returns {Promise<{ successCount: number, failureCount: number,
 *   errors: { index: number, error: object }[], legacyCount: number }>}
 *   `errors[].index` refers to `tokens`; `legacyCount`: how many succeeded through the legacy API
 */
export async function changeTopicSubscription(messaging, tokens, topic, subscribe) {
    const list = Array.isArray(tokens) ? tokens : [tokens];
    const { v1, legacy } = ACTIONS[subscribe === true];
    const first = await messaging[v1](list, topic);
    const firstErrors = first.errors ?? [];
    const denied = firstErrors.filter((e) => isPermissionDenied(e.error));
    if (!denied.length || typeof messaging[legacy] !== 'function') {
        return { successCount: first.successCount ?? list.length - (first.failureCount ?? 0), failureCount: first.failureCount ?? 0, errors: firstErrors, legacyCount: 0 };
    }

    const retry = await messaging[legacy](denied.map((e) => list[e.index]), topic);
    const retryErrors = (retry.errors ?? []).map((e) => ({ index: denied[e.index].index, error: e.error }));
    const errors = [...firstErrors.filter((e) => !isPermissionDenied(e.error)), ...retryErrors]
        .sort((a, b) => a.index - b.index);
    return {
        successCount: (first.successCount ?? 0) + (retry.successCount ?? 0),
        failureCount: errors.length,
        errors,
        legacyCount: retry.successCount ?? 0,
    };
}
