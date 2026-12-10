import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { changeTopicSubscription, isPermissionDenied } from '../src/services/fcmTopics.js';

const denied = () => ({ code: 'messaging/authentication-error', message: 'Permission \'cloudmessaging.topicSubscriptions.create\' denied' });
const invalid = () => ({ code: 'messaging/invalid-registration-token', message: 'Invalid token' });
const allOk = async (tokens) => ({ successCount: tokens.length, failureCount: 0, errors: [] });
const allDenied = async (tokens) => ({ successCount: 0, failureCount: tokens.length, errors: tokens.map((_, index) => ({ index, error: denied() })) });

function recording(methods) {
    const calls = [];
    const messaging = Object.fromEntries(Object.entries(methods).map(([name, fn]) => [name, async (tokens, topic) => {
        calls.push({ name, tokens, topic });
        return fn(tokens);
    }]));
    return { messaging, calls };
}

describe('fcmTopics', () => {
    test('recognizes permission errors', () => {
        assert.equal(isPermissionDenied(denied()), true);
        assert.equal(isPermissionDenied({ message: 'cloudmessaging.topicSubscriptions.delete denied' }), true);
        assert.equal(isPermissionDenied(invalid()), false);
        assert.equal(isPermissionDenied(undefined), false);
    });

    test('uses the v1 API when it is allowed', async () => {
        const { messaging, calls } = recording({ subscribeToTopic: allOk, subscribeToTopicLegacy: allOk });
        const r = await changeTopicSubscription(messaging, ['a', 'b'], 'new_testimony', true);
        assert.deepEqual(r, { successCount: 2, failureCount: 0, errors: [], legacyCount: 0 });
        assert.deepEqual(calls.map((c) => c.name), ['subscribeToTopic']);
    });

    test('retries denied tokens with the legacy API, for subscribe and unsubscribe', async () => {
        const sub = recording({ subscribeToTopic: allDenied, subscribeToTopicLegacy: allOk });
        assert.deepEqual(await changeTopicSubscription(sub.messaging, 'tok', 't', true), { successCount: 1, failureCount: 0, errors: [], legacyCount: 1 });
        assert.deepEqual(sub.calls.map((c) => [c.name, c.tokens]), [['subscribeToTopic', ['tok']], ['subscribeToTopicLegacy', ['tok']]]);

        const unsub = recording({ unsubscribeFromTopic: allDenied, unsubscribeFromTopicLegacy: allOk });
        assert.equal((await changeTopicSubscription(unsub.messaging, ['a'], 't', false)).successCount, 1);
        assert.deepEqual(unsub.calls.map((c) => c.name), ['unsubscribeFromTopic', 'unsubscribeFromTopicLegacy']);
    });

    test('keeps other errors and maps legacy errors back to the original tokens', async () => {
        const { messaging, calls } = recording({
            subscribeToTopic: async () => ({ successCount: 1, failureCount: 3, errors: [{ index: 1, error: denied() }, { index: 2, error: invalid() }, { index: 3, error: denied() }] }),
            subscribeToTopicLegacy: async () => ({ successCount: 1, failureCount: 1, errors: [{ index: 1, error: invalid() }] }),
        });
        const r = await changeTopicSubscription(messaging, ['a', 'b', 'c', 'd'], 't', true);
        assert.deepEqual(calls[1].tokens, ['b', 'd']);
        assert.equal(r.successCount, 2);
        assert.equal(r.legacyCount, 1);
        assert.deepEqual(r.errors.map((e) => e.index), [2, 3]);
    });

    test('tolerates responses without an errors list (older fakes and SDKs)', async () => {
        const r = await changeTopicSubscription({ subscribeToTopic: async () => ({ failureCount: 0 }) }, ['a'], 't', true);
        assert.deepEqual(r, { successCount: 1, failureCount: 0, errors: [], legacyCount: 0 });
    });

    test('the installed firebase-admin has both APIs', async () => {
        const { Messaging } = await import('firebase-admin/messaging');
        for (const name of ['subscribeToTopic', 'subscribeToTopicLegacy', 'unsubscribeFromTopic', 'unsubscribeFromTopicLegacy']) {
            assert.equal(typeof Messaging.prototype[name], 'function', name);
        }
    });
});
