import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_TOPICS } from '../src/services/userAdminService.js';
import { NOTIFICATION_TOPICS, planTopicSubscriptions, resubscribeAllTopics, subscribeTokens, topicsFor } from '../src/services/topicSubscriptionsBackfill.js';
import { memoryFirestore } from './helpers/memoryFirestore.js';

/** u1: reminder + prayer on, 2 devices. u2: admin, everything off, 1 device. u3: no settings, 1 device. u4: settings, no devices. */
function seed() {
    const firestore = memoryFirestore();
    const set = (path, data) => firestore.store.set(path, data);
    set('users/u1', { first_name: 'Ann' });
    set('users/u1/devices/tokA', { token: 'tokA', platform: 'android' });
    set('users/u1/devices/tokB', { token: 'tokB', platform: 'ios' });
    set('users/u1/notification_settings/s', { daily_engagement_reminder: true, new_prayer_request: true, new_testimony: false });
    set('users/u2', { first_name: 'Bob', is_admin: true });
    set('users/u2/devices/tokC', { platform: 'android' }); // no token field: the id is the token
    set('users/u2/notification_settings/s', { daily_engagement_reminder: false });
    set('users/u3', { first_name: 'Cy' });
    set('users/u3/devices/tokD', { token: 'tokD' });
    set('users/u4', { first_name: 'Di' });
    set('users/u4/notification_settings/s', { daily_engagement_reminder: true });
    return firestore;
}

/** Records subscribe calls; tokens in `dead` fail as no longer registered, in `broken` with another error. */
function fakeMessaging({ dead = [], broken = [] } = {}) {
    const calls = [];
    const subscribe = async (tokens, topic) => {
        calls.push({ topic, tokens: [...tokens] });
        const errors = [];
        tokens.forEach((t, index) => {
            if (dead.includes(t)) errors.push({ index, error: { code: 'messaging/registration-token-not-registered' } });
            if (broken.includes(t)) errors.push({ index, error: { code: 'messaging/internal-error' } });
        });
        return { successCount: tokens.length - errors.length, failureCount: errors.length, errors };
    };
    return { calls, messaging: { subscribeToTopic: subscribe } };
}

describe('topicsFor', () => {
    test('only settings that are true; admins get the admin topics', () => {
        assert.deepEqual(topicsFor({ settings: { daily_engagement_reminder: true, new_forum_thread: false, new_testimony: 'yes' }, isAdmin: false }), ['daily_engagement_reminder']);
        assert.deepEqual(topicsFor({ settings: null, isAdmin: false }), []);
        assert.deepEqual(topicsFor({ settings: null, isAdmin: true }), ADMIN_TOPICS);
        assert.deepEqual(topicsFor({ settings: Object.fromEntries(NOTIFICATION_TOPICS.map((t) => [t, true])), isAdmin: false }), NOTIFICATION_TOPICS);
    });
});

describe('planTopicSubscriptions', () => {
    test('maps each device to its user\'s topics', async () => {
        const plan = await planTopicSubscriptions(seed());
        assert.equal(plan.users, 4);
        assert.equal(plan.usersWithDevices, 3);
        assert.equal(plan.devices, 4);
        assert.equal(plan.admins, 1);
        assert.equal(plan.usersWithoutSettings, 1);
        assert.deepEqual(plan.byTopic.get('daily_engagement_reminder').sort(), ['tokA', 'tokB']);
        assert.deepEqual(plan.byTopic.get('new_prayer_request').sort(), ['tokA', 'tokB']);
        assert.deepEqual(plan.byTopic.get('new_testimony'), []);
        assert.deepEqual(plan.byTopic.get('new_forum_thread'), []);
        for (const topic of ADMIN_TOPICS) assert.deepEqual(plan.byTopic.get(topic), ['tokC']);
    });
});

describe('subscribeTokens', () => {
    test('batches, and sorts failures into dead tokens and other errors', async () => {
        const { messaging, calls } = fakeMessaging({ dead: ['t2'], broken: ['t4'] });
        const r = await subscribeTokens(messaging, ['t1', 't2', 't3', 't4', 't5'], 'new_testimony', { batchSize: 2 });
        assert.deepEqual(calls.map((c) => c.tokens), [['t1', 't2'], ['t3', 't4'], ['t5']]);
        assert.equal(r.succeeded, 3);
        assert.equal(r.failed, 2);
        assert.deepEqual(r.dead, ['t2']);
        assert.deepEqual([...r.errors], [['messaging/internal-error', 1]]);
    });

    test('a whole batch failing is counted, and the rest continue', async () => {
        let n = 0;
        const messaging = { subscribeToTopic: async (tokens) => { if (n++ === 0) throw Object.assign(new Error('boom'), { code: 'app/network-error' }); return { successCount: tokens.length, failureCount: 0, errors: [] }; } };
        const r = await subscribeTokens(messaging, ['a', 'b', 'c'], 't', { batchSize: 2 });
        assert.equal(r.succeeded, 1);
        assert.equal(r.failed, 2);
        assert.deepEqual([...r.errors], [['app/network-error', 2]]);
    });

    test('falls back to the legacy API when the v1 API is denied', async () => {
        const calls = [];
        const messaging = {
            subscribeToTopic: async (tokens) => ({
                successCount: 0,
                failureCount: tokens.length,
                errors: tokens.map((_, index) => ({ index, error: { code: 'messaging/authentication-error' } })),
            }),
            subscribeToTopicLegacy: async (tokens) => {
                calls.push(tokens);
                return { successCount: tokens.length, failureCount: 0, errors: [] };
            },
        };
        const r = await subscribeTokens(messaging, ['a', 'b'], 't');
        assert.equal(r.succeeded, 2);
        assert.equal(r.failed, 0);
        assert.deepEqual(calls, [['a', 'b']]);
    });
});

describe('resubscribeAllTopics', () => {
    test('a dry run counts and subscribes nothing', async () => {
        const lines = [];
        const { messaging, calls } = fakeMessaging();
        const { results } = await resubscribeAllTopics(seed(), messaging, { dryRun: true, log: (l) => lines.push(l) });
        assert.equal(calls.length, 0);
        assert.equal(results.size, 0);
        assert.ok(lines.some((l) => l.includes('daily_engagement_reminder: would subscribe 2 devices')));
        assert.ok(lines.some((l) => l.includes('user_signup_notifications: would subscribe 1 devices')));
    });

    test('subscribes every topic that has devices, and reports dead tokens once', async () => {
        const { messaging, calls } = fakeMessaging({ dead: ['tokB'] });
        const { results, deadTokens } = await resubscribeAllTopics(seed(), messaging);
        const subscribed = Object.fromEntries(calls.map((c) => [c.topic, c.tokens.sort()]));
        assert.deepEqual(subscribed, {
            daily_engagement_reminder: ['tokA', 'tokB'],
            new_prayer_request: ['tokA', 'tokB'],
            ...Object.fromEntries(ADMIN_TOPICS.map((t) => [t, ['tokC']])),
        });
        assert.equal(results.get('new_prayer_request').succeeded, 1);
        assert.equal(deadTokens, 1);
    });

    test('can be limited to some topics', async () => {
        const { messaging, calls } = fakeMessaging();
        await resubscribeAllTopics(seed(), messaging, { topics: ['user_signup_notifications'] });
        assert.deepEqual(calls, [{ topic: 'user_signup_notifications', tokens: ['tokC'] }]);
    });

    test('needs a messaging client to subscribe', async () => {
        await assert.rejects(resubscribeAllTopics(seed(), null), /messaging/);
    });
});
