import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { memoryFirestore } from './helpers/memoryFirestore.js';
import { FeatureFlagsService, KNOWN_FLAGS, appView, rolloutBucket } from '../src/services/featureFlags.js';
import { createFeatureFlagRouter } from '../src/routes/featureFlagRoutes.js';
import { audienceReductions, audienceSummary, meetsMinimumVersion, minVersionError, parseVersion, reasonText } from '../ui/src/featureFlags/flagRules.js';

const ts = (iso) => Timestamp.fromDate(new Date(iso));

/** Users: an admin, two members, a tester. */
function withUsers(firestore = memoryFirestore()) {
    firestore.store.set('users/admin1', { first_name: 'Ada', last_name: 'Admin', email: 'ada@wpa.org', is_admin: true, thumbnail: 'https://img/ada.jpg' });
    firestore.store.set('users/user-1', { first_name: 'Una', last_name: 'One', email: 'una@example.com', is_admin: false });
    firestore.store.set('users/user-2', { first_name: 'Tom', last_name: 'Two', email: 'tom@example.com' });
    firestore.store.set('users/tester', { first_name: 'Tess', last_name: 'Tester', email: 'tess@example.com' });
    return firestore;
}

function service(firestore = withUsers()) {
    return new FeatureFlagsService(firestore, {
        serverTimestamp: () => 'SERVER_TIME',
        photoUrl: async (profile) => profile.thumbnail ?? null,
    });
}

const flag = (extra = {}) => ({ key: 'devotionals', enabled: true, rollout_percentage: 10, user_ids: ['tester'], admins: true, description: 'Devotionals', ...extra });

describe('rolloutBucket', () => {
    test('matches the app\'s test vectors', () => {
        const vectors = [
            ['devotionals', 'Yf5knOfwuUW3db4S9v2y9iG1xUj1', 41],
            ['devotionals', 'user-1', 42],
            ['devotionals', 'user-2', 23],
            ['devotionals', 'u3', 91],
            ['prayer_wall', 'user-1', 70],
            ['devotionals', '', 47],
            ['dévotionals', 'ü-1', 99],
        ];
        for (const [key, uid, bucket] of vectors) assert.equal(rolloutBucket(key, uid), bucket, `${key}:${uid}`);
    });
});

describe('feature flags service', () => {
    test('create writes exactly the contract fields', async () => {
        const firestore = withUsers();
        const created = await service(firestore).create(flag(), 'admin1');
        assert.deepEqual(firestore.store.get('feature_flags/devotionals'), {
            enabled: true, rollout_percentage: 10, user_ids: ['tester'], admins: true, blocked_user_ids: [], description: 'Devotionals',
            created_at: 'SERVER_TIME', created_by: 'admin1', updated_at: 'SERVER_TIME', updated_by: 'admin1',
        });
        assert.deepEqual(
            [created.key, created.known, created.configured, created.enabled, created.rolloutPercentage, created.userIds, created.admins, created.summary],
            ['devotionals', true, true, true, 10, ['tester'], true, 'Admins, 1 user and 10% of users'],
        );
        assert.deepEqual(created.updatedBy, { uid: 'admin1', name: 'Ada Admin' });
        assert.deepEqual(appView(firestore.store.get('feature_flags/devotionals')).flag, {
            enabled: true, rolloutPercentage: 10, userIds: ['tester'], admins: true, blockedUserIds: [], minAppVersion: null,
        }, 'the app reads what was written');
    });

    test('create checks its input', async () => {
        const s = service();
        const bad = [
            ...['Devotionals', 'a', '1abc', 'with-dash', '', `a${'b'.repeat(50)}`, undefined].map((key) => flag({ key })),
            flag({ enabled: 'true' }), flag({ enabled: undefined }), flag({ admins: 1 }),
            ...[-1, 101, 12.5, '50', NaN, null].map((p) => flag({ rollout_percentage: p })),
            flag({ user_ids: 'tester' }), flag({ user_ids: [5] }),
            flag({ description: 'x'.repeat(501) }), flag({ description: 7 }),
        ];
        for (const input of bad) await assert.rejects(s.create(input, 'admin1'), (e) => e.status === 400, JSON.stringify(input));
        await assert.rejects(s.create(flag({ user_ids: ['tester', 'ghost', 'a/b'] }), 'admin1'),
            (e) => e.status === 400 && JSON.stringify(e.details.missing) === JSON.stringify(['a/b', 'ghost']));
        await s.create(flag({ key: 'ok_flag', rollout_percentage: 0, description: 'x'.repeat(500) }), 'admin1');
        await s.create(flag(), 'admin1');
        await assert.rejects(s.create(flag(), 'admin1'), (e) => e.status === 409);
    });

    test('user IDs are trimmed and de-duplicated; the description is trimmed', async () => {
        const firestore = withUsers();
        await service(firestore).create(flag({ user_ids: [' tester ', 'tester', '', 'user-1', '  '], description: '  Hi  ' }), 'admin1');
        const doc = firestore.store.get('feature_flags/devotionals');
        assert.deepEqual(doc.user_ids, ['tester', 'user-1']);
        assert.equal(doc.description, 'Hi');
    });

    test('update keeps created_*, replaces the rest, 404 when missing', async () => {
        const firestore = withUsers();
        firestore.store.set('feature_flags/devotionals', {
            enabled: false, rollout_percentage: 5, user_ids: ['user-1'], admins: false, description: 'old', extra: 'gone',
            created_at: 'CREATED', created_by: 'someone', updated_at: 'OLD', updated_by: 'someone',
        });
        const s = service(firestore);
        const { key, ...input } = flag({ rollout_percentage: 100, user_ids: [] });
        assert.equal(key, 'devotionals');
        const updated = await s.update('devotionals', input, 'admin1');
        assert.deepEqual(firestore.store.get('feature_flags/devotionals'), {
            enabled: true, rollout_percentage: 100, user_ids: [], admins: true, blocked_user_ids: [], description: 'Devotionals',
            created_at: 'CREATED', created_by: 'someone', updated_at: 'SERVER_TIME', updated_by: 'admin1',
        });
        assert.equal(updated.summary, 'Everyone');
        await assert.rejects(s.update('prayer_wall', input, 'admin1'), (e) => e.status === 404);
        await assert.rejects(s.update('devotionals', { ...input, rollout_percentage: 200 }, 'admin1'), (e) => e.status === 400);
    });

    test('setEnabled only changes enabled and updated_*', async () => {
        const firestore = withUsers();
        const s = service(firestore);
        await s.create(flag(), 'admin1');
        const before = firestore.store.get('feature_flags/devotionals');
        const off = await s.setEnabled('devotionals', false, 'user-2');
        assert.deepEqual(firestore.store.get('feature_flags/devotionals'), { ...before, enabled: false, updated_at: 'SERVER_TIME', updated_by: 'user-2' });
        assert.equal(off.summary, 'Off for everyone');
        await assert.rejects(s.setEnabled('devotionals', 'no', 'admin1'), (e) => e.status === 400);
        await assert.rejects(s.setEnabled('nope', true, 'admin1'), (e) => e.status === 404);
    });

    test('remove deletes; 404 when missing', async () => {
        const firestore = withUsers();
        const s = service(firestore);
        await s.create(flag(), 'admin1');
        await s.remove('devotionals');
        assert.equal(firestore.store.has('feature_flags/devotionals'), false);
        await assert.rejects(s.remove('devotionals'), (e) => e.status === 404);
    });

    test('list: known flags first (configured or not), then unknown keys by name, with their users', async () => {
        const firestore = withUsers();
        firestore.store.set('feature_flags/zeta', { enabled: true, rollout_percentage: 0, user_ids: ['user-1', 'deleted-user'], admins: false, updated_by: 'admin1', updated_at: ts('2026-11-30T15:00:00Z') });
        firestore.store.set('feature_flags/alpha', { enabled: false, rollout_percentage: 50, user_ids: [], admins: true });
        const s = service(firestore);
        let { flags, users } = await s.list();
        assert.deepEqual(flags.map((f) => [f.key, f.known, f.configured]), [['devotionals', true, false], ['alpha', false, true], ['zeta', false, true]]);
        const [devotionals, alpha, zeta] = flags;
        assert.deepEqual(
            [devotionals.label, devotionals.defaultEnabled, devotionals.enabled, devotionals.userIds, devotionals.summary, devotionals.description],
            ['Community devotionals', false, false, [], 'Not configured (app default: off)', KNOWN_FLAGS[0].description],
        );
        assert.equal(alpha.label, 'alpha');
        assert.equal(alpha.summary, 'Off for everyone');
        assert.equal(zeta.summary, '2 users');
        assert.equal(zeta.updatedAt, Date.parse('2026-11-30T15:00:00Z'));
        assert.deepEqual(zeta.updatedBy, { uid: 'admin1', name: 'Ada Admin' });
        const byUid = Object.fromEntries(users.map((u) => [u.uid, u]));
        assert.deepEqual(Object.keys(byUid).sort(), ['admin1', 'deleted-user', 'user-1']);
        assert.deepEqual(byUid['user-1'], { uid: 'user-1', name: 'Una One', email: 'una@example.com', photoUrl: null, isAdmin: false });
        assert.deepEqual(byUid.admin1, { uid: 'admin1', name: 'Ada Admin', email: 'ada@wpa.org', photoUrl: 'https://img/ada.jpg', isAdmin: true });
        assert.deepEqual(byUid['deleted-user'], { uid: 'deleted-user', missing: true });

        await s.create(flag({ rollout_percentage: 0, user_ids: [], admins: false }), 'admin1');
        ({ flags } = await s.list());
        assert.equal(flags[0].summary, 'On, but nobody is targeted');
        assert.equal(flags[0].configured, true);
    });

    test('a document the app would skip is shown as ignored', async () => {
        const firestore = withUsers();
        firestore.store.set('feature_flags/devotionals', { enabled: 'yes', rollout_percentage: 10, admins: true });
        firestore.store.set('feature_flags/odd', { enabled: true, rollout_percentage: 150 });
        const { flags } = await service(firestore).list();
        assert.match(flags[0].invalid, /enabled/);
        assert.equal(flags[0].summary, 'Ignored by the app (app default: off)');
        assert.match(flags[1].invalid, /150/);
        assert.deepEqual(appView({ enabled: true, rollout_percentage: 99.9, user_ids: 'x', admins: 'y' }).flag, {
            enabled: true, rolloutPercentage: 99, userIds: [], admins: false, blockedUserIds: [], minAppVersion: null,
        });
        assert.deepEqual(appView({ enabled: true, rollout_percentage: '50' }).flag.rolloutPercentage, 0);
    });

    test('check gives the app\'s answer, in the app\'s order', async () => {
        const firestore = withUsers();
        const s = service(firestore);
        const check = async (uid) => (({ enabled, reason, bucket }) => ({ enabled, reason, bucket }))(await s.check('devotionals', uid));
        assert.deepEqual(await check('user-1'), { enabled: false, reason: 'not_configured_default_off', bucket: 42 });
        await s.create(flag({ rollout_percentage: 0, user_ids: ['admin1', 'tester'], admins: true }), 'admin1');
        assert.equal((await check('admin1')).reason, 'admin', 'an admin who is also listed is "admin"');
        assert.deepEqual((await check('tester')), { enabled: true, reason: 'listed', bucket: rolloutBucket('devotionals', 'tester') });
        assert.deepEqual(await check('user-1'), { enabled: false, reason: 'not_in_rollout', bucket: 42 });
        await s.update('devotionals', { ...flag({ rollout_percentage: 43, user_ids: [] }) }, 'admin1');
        assert.deepEqual(await check('user-1'), { enabled: true, reason: 'in_rollout', bucket: 42 });
        await s.update('devotionals', { ...flag({ rollout_percentage: 42, user_ids: [] }) }, 'admin1');
        const notIn = await s.check('devotionals', 'user-1');
        assert.deepEqual([notIn.enabled, notIn.reason, notIn.bucket, notIn.rolloutPercentage, notIn.name], [false, 'not_in_rollout', 42, 42, 'Una One']);
        await s.setEnabled('devotionals', false, 'admin1');
        assert.equal((await check('admin1')).reason, 'flag_disabled');
        firestore.store.set('feature_flags/devotionals', { enabled: 1 });
        assert.equal((await check('admin1')).reason, 'invalid_default_off');
        await assert.rejects(s.check('devotionals', 'ghost'), (e) => e.status === 404);
        await assert.rejects(s.check('devotionals', ''), (e) => e.status === 400);
    });
});

describe('feature flags: blocked users and minimum app version', () => {
    test('create and update write both fields; a blank version is not stored', async () => {
        const firestore = withUsers();
        const s = service(firestore);
        const created = await s.create(flag({ blocked_user_ids: [' user-1 ', 'user-1', ''], min_app_version: ' 3.2.0 ' }), 'admin1');
        const doc = firestore.store.get('feature_flags/devotionals');
        assert.deepEqual([doc.blocked_user_ids, doc.min_app_version], [['user-1'], '3.2.0']);
        assert.deepEqual([created.blockedUserIds, created.minAppVersion], [['user-1'], '3.2.0']);
        assert.equal(created.summary, 'Admins, 1 user and 10% of users except 1 blocked user, on app 3.2.0 or later');
        assert.deepEqual(appView(doc).flag, {
            enabled: true, rolloutPercentage: 10, userIds: ['tester'], admins: true, blockedUserIds: ['user-1'], minAppVersion: '3.2.0',
        }, 'the app reads what was written');

        const { key, ...input } = flag({ min_app_version: '   ' });
        assert.equal(key, 'devotionals');
        await s.update('devotionals', input, 'admin1');
        const updated = firestore.store.get('feature_flags/devotionals');
        assert.equal('min_app_version' in updated, false, 'clearing the version removes the field');
        assert.deepEqual(updated.blocked_user_ids, [], 'leaving blocked_user_ids out of the request clears it');
    });

    test('rejects bad blocklists and versions', async () => {
        const s = service();
        const bad = [
            flag({ blocked_user_ids: 'user-1' }), flag({ blocked_user_ids: [3] }),
            ...['latest', '3.', 'v3.2', '3.x', '-beta', '3..1', '1'.repeat(51), 3, true].map((v) => flag({ min_app_version: v })),
        ];
        for (const input of bad) await assert.rejects(s.create(input, 'admin1'), (e) => e.status === 400, JSON.stringify(input));
        await assert.rejects(s.create(flag({ blocked_user_ids: ['ghost'] }), 'admin1'),
            (e) => e.status === 400 && JSON.stringify(e.details.missing) === JSON.stringify(['ghost']));
        await assert.rejects(s.create(flag({ blocked_user_ids: ['tester'] }), 'admin1'),
            (e) => e.status === 400 && JSON.stringify(e.details.conflicting) === JSON.stringify(['tester']), 'listed and blocked');
        for (const ok of ['3', '3.2', '3.2.0+45', '3.2.0-beta', null, '']) {
            await s.create(flag({ key: 'v_ok', min_app_version: ok }), 'admin1');
            await s.remove('v_ok');
        }
    });

    test('list resolves blocked users', async () => {
        const firestore = withUsers();
        firestore.store.set('feature_flags/devotionals', { enabled: true, rollout_percentage: 100, blocked_user_ids: ['user-2', 'gone'], min_app_version: '3.1' });
        const { flags, users } = await service(firestore).list();
        assert.deepEqual([flags[0].blockedUserIds, flags[0].minAppVersion, flags[0].invalid], [['user-2', 'gone'], '3.1', null]);
        assert.equal(flags[0].summary, 'Everyone except 2 blocked users, on app 3.1 or later');
        assert.deepEqual(users.map((u) => u.uid).sort(), ['gone', 'user-2']);
        assert.equal(users.find((u) => u.uid === 'gone').missing, true);
    });

    test('documents the app would skip because of the new fields', async () => {
        const firestore = withUsers();
        firestore.store.set('feature_flags/devotionals', { enabled: true, rollout_percentage: 100, min_app_version: 'soon' });
        firestore.store.set('feature_flags/a_number', { enabled: true, min_app_version: 3 });
        firestore.store.set('feature_flags/b_blocked', { enabled: true, blocked_user_ids: 'user-1' });
        const { flags } = await service(firestore).list();
        assert.match(flags[0].invalid, /min_app_version/);
        assert.match(flags[1].invalid, /min_app_version/);
        assert.match(flags[2].invalid, /blocked_user_ids/);
        assert.equal((await service(firestore).check('devotionals', 'user-1', '9.9.9')).reason, 'invalid_default_off');
        for (const blank of [{}, { blocked_user_ids: null, min_app_version: null }, { blocked_user_ids: [], min_app_version: '  ' }]) {
            const view = appView({ enabled: true, ...blank });
            assert.deepEqual([view.invalid, view.flag.blockedUserIds, view.flag.minAppVersion], [undefined, [], null], JSON.stringify(blank));
        }
    });

    test('check follows the app\'s order: off switch, version, blocklist, admins, list, rollout', async () => {
        const firestore = withUsers();
        const s = service(firestore);
        const reason = async (uid, version) => (await s.check('devotionals', uid, version)).reason;
        // Everyone at 100%, admins and the tester listed; user-2 blocked; needs 3.2.0.
        await s.create(flag({ rollout_percentage: 100, user_ids: ['tester', 'admin1'], blocked_user_ids: ['user-2'], min_app_version: '3.2.0' }), 'admin1');
        for (const uid of ['admin1', 'tester', 'user-1', 'user-2']) {
            assert.equal(await reason(uid, '3.1.9'), 'below_min_version', `${uid} on an old build`);
        }
        assert.equal(await reason('admin1', ''), 'app_version_needed');
        assert.equal(await reason('admin1', 'dev'), 'invalid_app_version');
        assert.equal(await reason('user-2', '3.2.0'), 'blocked', 'blocked even at 100%');
        assert.equal(await reason('admin1', '3.2'), 'admin', '3.2 == 3.2.0');
        assert.equal(await reason('tester', '3.10.0'), 'listed');
        assert.equal(await reason('user-1', '3.2.0+7'), 'in_rollout');
        const full = await s.check('devotionals', 'user-1', ' 3.1.0 ');
        assert.deepEqual([full.enabled, full.appVersion, full.minAppVersion], [false, '3.1.0', '3.2.0']);

        // Blocked beats admins and the list.
        await s.update('devotionals', { ...flag({ rollout_percentage: 0, user_ids: [], blocked_user_ids: ['admin1', 'tester'] }) }, 'admin1');
        assert.equal(await reason('admin1', ''), 'blocked', 'no minimum: the version is not needed');
        assert.equal(await reason('tester', 'garbage'), 'blocked');
        // The off switch beats the version and the blocklist.
        await s.setEnabled('devotionals', false, 'admin1');
        assert.equal(await reason('admin1', ''), 'flag_disabled');
    });
});

describe('feature flag routes', () => {
    async function serve(getFlags) {
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.admin = { uid: 'uid-admin' }; next(); });
        app.use('/api/feature-flags', createFeatureFlagRouter(getFlags));
        const server = await new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
        const base = `http://127.0.0.1:${server.address().port}/api/feature-flags`;
        const call = async (method, url, json) => {
            const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: json ? JSON.stringify(json) : undefined });
            return { status: res.status, body: await res.json() };
        };
        return { server, base, call };
    }

    test('list, create, edit, switch, check and delete, only in the environment the page shows', async () => {
        const firestore = withUsers();
        firestore.store.set('users/uid-admin', { first_name: 'Root', last_name: 'Admin', is_admin: true });
        const { server, base, call } = await serve(() => ({ service: service(firestore), env: 'dev' }));
        try {
            const list = await call('GET', base);
            assert.equal(list.status, 200);
            assert.deepEqual([list.body.env, list.body.flags.length, list.body.flags[0].configured, list.body.knownFlags[0].key, list.body.users], ['dev', 1, false, 'devotionals', []]);

            assert.equal((await call('POST', base, flag())).status, 409, 'no env');
            assert.equal((await call('POST', base, { ...flag(), env: 'prod' })).status, 409, 'wrong env');
            const invalid = await call('POST', base, { ...flag({ rollout_percentage: 12.5 }), env: 'dev' });
            assert.equal(invalid.status, 400);
            assert.match(invalid.body.error, /whole number/);
            const missing = await call('POST', base, { ...flag({ user_ids: ['ghost'] }), env: 'dev' });
            assert.deepEqual([missing.status, missing.body.missing], [400, ['ghost']]);

            const created = await call('POST', base, { ...flag(), env: 'dev' });
            assert.equal(created.status, 201);
            assert.equal(created.body.summary, 'Admins, 1 user and 10% of users');
            assert.equal(firestore.store.get('feature_flags/devotionals').created_by, 'uid-admin');
            assert.equal('env' in firestore.store.get('feature_flags/devotionals'), false, 'env is not stored');

            const { key, ...edit } = flag({ rollout_percentage: 100 });
            assert.equal(key, 'devotionals');
            assert.equal((await call('PUT', `${base}/devotionals`, { ...edit, env: 'prod' })).status, 409);
            assert.equal((await call('PUT', `${base}/devotionals`, { ...edit, env: 'dev' })).body.summary, 'Everyone');

            assert.equal((await call('POST', `${base}/devotionals/enabled`, { enabled: false, env: 'dev' })).body.summary, 'Off for everyone');
            const checked = await call('GET', `${base}/devotionals/check?uid=user-1`);
            assert.deepEqual([checked.status, checked.body.reason, checked.body.bucket], [200, 'flag_disabled', 42]);
            await call('PUT', `${base}/devotionals`, { ...edit, min_app_version: '3.2.0', env: 'dev' });
            const old = await call('GET', `${base}/devotionals/check?uid=user-1&appVersion=3.1.0`);
            assert.deepEqual([old.body.reason, old.body.appVersion], ['below_min_version', '3.1.0']);
            assert.equal((await call('GET', `${base}/devotionals/check?uid=user-1&appVersion=3.2.0`)).body.reason, 'in_rollout');
            const badVersion = await call('PUT', `${base}/devotionals`, { ...edit, min_app_version: 'next', env: 'dev' });
            assert.deepEqual([badVersion.status, /version/i.test(badVersion.body.error)], [400, true]);
            assert.equal((await call('GET', `${base}/devotionals/check?uid=ghost`)).status, 404);

            assert.equal((await call('DELETE', `${base}/devotionals`, { env: 'prod' })).status, 409);
            const deleted = await call('DELETE', `${base}/devotionals`, { env: 'dev' });
            assert.deepEqual([deleted.status, deleted.body], [200, { success: true }]);
            assert.equal((await call('DELETE', `${base}/devotionals`, { env: 'dev' })).status, 404);
        } finally {
            server.close();
        }
    });

    test('503 without a database for the environment', async () => {
        const { server, base, call } = await serve(() => ({ service: null, env: 'dev' }));
        try {
            assert.equal((await call('GET', base)).status, 503);
        } finally {
            server.close();
        }
    });
});

describe('feature flag page rules', () => {
    const base = { configured: true, invalid: null, defaultEnabled: false, enabled: true, rolloutPercentage: 0, admins: false, userIds: [] };

    test('summaries', () => {
        assert.equal(audienceSummary({ ...base, configured: false }), 'Not configured (app default: off)');
        assert.equal(audienceSummary({ ...base, configured: false, defaultEnabled: true }), 'Not configured (app default: on)');
        assert.equal(audienceSummary({ ...base, enabled: false, rolloutPercentage: 100 }), 'Off for everyone');
        assert.equal(audienceSummary({ ...base, rolloutPercentage: 100, admins: true }), 'Everyone');
        assert.equal(audienceSummary({ ...base, admins: true }), 'Admins');
        assert.equal(audienceSummary({ ...base, userIds: ['a', 'b'] }), '2 users');
        assert.equal(audienceSummary({ ...base, admins: true, rolloutPercentage: 25 }), 'Admins and 25% of users');
        assert.equal(audienceSummary({ ...base, admins: true, userIds: ['a'], rolloutPercentage: 10 }), 'Admins, 1 user and 10% of users');
        assert.equal(audienceSummary(base), 'On, but nobody is targeted');
        assert.equal(audienceSummary({ ...base, rolloutPercentage: 100, blockedUserIds: ['x'] }), 'Everyone except 1 blocked user');
        assert.equal(audienceSummary({ ...base, admins: true, minAppVersion: '3.2.0' }), 'Admins, on app 3.2.0 or later');
        assert.equal(audienceSummary({ ...base, blockedUserIds: ['x'], minAppVersion: '3.2.0' }), 'On, but nobody is targeted');
        assert.equal(audienceSummary({ ...base, enabled: false, minAppVersion: '3.2.0' }), 'Off for everyone');
    });

    test('versions are read and compared like the app', () => {
        assert.deepEqual(parseVersion(' 3.10.2+45 '), [3n, 10n, 2n]);
        assert.deepEqual(parseVersion('3.2-rc+7'), [3n, 2n]);
        for (const bad of ['', '  ', '+45', '-beta', '3.', '.3', '3..1', 'v3.1', '3.x', '3.1 .0', '3,1', '99999999999999999999', null, 3]) {
            assert.equal(parseVersion(bad), null, String(bad));
        }
        assert.deepEqual(parseVersion('9223372036854775807'), [9223372036854775807n], 'the largest part the app reads');
        // The same cases as the app's test/domain/feature_flags_test.dart.
        assert.equal(meetsMinimumVersion('3.2.0', '3.2.0'), true);
        assert.equal(meetsMinimumVersion('3.1', '3.1.0'), true);
        assert.equal(meetsMinimumVersion('3.1.0', '3.1'), true);
        assert.equal(meetsMinimumVersion('3.1', '3.1.1'), false);
        assert.equal(meetsMinimumVersion('3.10.0', '3.9.9'), true);
        assert.equal(meetsMinimumVersion('3.9.9', '3.10.0'), false);
        assert.equal(meetsMinimumVersion('3.2.0+45', '3.2.0'), true);
        assert.equal(meetsMinimumVersion('3.2.0-beta', '3.2.0'), true);
        assert.equal(meetsMinimumVersion('3.1.9+999', '3.2.0'), false);
        assert.equal(meetsMinimumVersion('', '3.0.0'), false);
        assert.equal(meetsMinimumVersion('dev', '3.0.0'), false);
        assert.equal(meetsMinimumVersion('', null), true);
        assert.equal(meetsMinimumVersion('nonsense', undefined), true);
        assert.equal(minVersionError(''), null);
        assert.equal(minVersionError(' 3.2 '), null);
        assert.match(minVersionError('3.x'), /numbers separated by dots/);
    });

    test('a save that takes the feature away from people is spelled out', () => {
        const names = { u1: 'Una', u2: 'Tom' };
        const nameOf = (uid) => names[uid] ?? uid;
        const before = { ...base, admins: true, userIds: ['u1', 'u2'], rolloutPercentage: 25 };
        assert.deepEqual(audienceReductions(before, { ...before, rolloutPercentage: 50, userIds: ['u1', 'u2', 'u3'] }, nameOf), [], 'only adding');
        const lost = audienceReductions(before, { ...before, admins: false, userIds: ['u1'], rolloutPercentage: 10 }, nameOf);
        assert.equal(lost.length, 3);
        assert.match(lost[0], /between 10% and 25%/);
        assert.match(lost[1], /admins/);
        assert.match(lost[2], /^Tom /);
        assert.match(audienceReductions(before, { ...before, enabled: false }, nameOf)[0], /everyone who has it now \(Admins, 2 users and 25% of users\)/);
        assert.match(audienceReductions({ ...base, rolloutPercentage: 100 }, { ...base, rolloutPercentage: 30 })[0], /everyone outside the new audience \(30% of users\)/);
        assert.deepEqual(audienceReductions({ ...base, enabled: false }, { ...base, enabled: false, rolloutPercentage: 0 }), [], 'nobody had it');
        assert.deepEqual(audienceReductions({ ...base, configured: false }, { ...base, enabled: false }), [], 'not configured, default off');
        assert.match(audienceReductions({ ...base, configured: false, defaultEnabled: true }, { ...base, admins: true })[0], /everyone outside/);

        const everyone = { ...base, rolloutPercentage: 100 };
        assert.deepEqual(audienceReductions(everyone, { ...everyone, blockedUserIds: ['u2'] }, nameOf), ['Tom (blocked)']);
        assert.deepEqual(audienceReductions({ ...everyone, blockedUserIds: ['u2'] }, everyone, nameOf), [], 'unblocking only adds');
        assert.deepEqual(audienceReductions(everyone, { ...everyone, minAppVersion: '3.2' }), ['anyone on an app version older than 3.2']);
        assert.deepEqual(audienceReductions({ ...everyone, minAppVersion: '3.2' }, { ...everyone, minAppVersion: '3.3' }), ['anyone on an app version older than 3.3']);
        assert.deepEqual(audienceReductions({ ...everyone, minAppVersion: '3.3' }, { ...everyone, minAppVersion: '3.2.0' }), [], 'lowering only adds');
        assert.deepEqual(audienceReductions({ ...everyone, minAppVersion: '3.2' }, { ...everyone, minAppVersion: '3.2.0' }), [], 'same version');
        assert.deepEqual(audienceReductions({ ...everyone, minAppVersion: '3.2' }, everyone), [], 'removing the minimum only adds');
        assert.equal(audienceReductions(everyone, { ...base, rolloutPercentage: 30, blockedUserIds: ['u1'] }, nameOf).length, 2, 'narrowed and blocked');
    });

    test('check reasons in words', () => {
        assert.equal(reasonText({ reason: 'admin' }), 'is an admin, and admins are included');
        assert.equal(reasonText({ reason: 'listed' }), 'is listed by name');
        assert.equal(reasonText({ reason: 'in_rollout', bucket: 42, rolloutPercentage: 43 }), 'is in the 43% rollout (bucket 42)');
        assert.equal(reasonText({ reason: 'not_in_rollout', bucket: 42, rolloutPercentage: 10 }), 'is not in the 10% rollout (bucket 42; needs more than 42%)');
        assert.equal(reasonText({ reason: 'flag_disabled' }), 'the flag is off for everyone');
        assert.equal(reasonText({ reason: 'not_configured_default_off' }), 'the flag isn’t configured, so the app default applies (off)');
        assert.equal(reasonText({ reason: 'not_configured_default_on' }), 'the flag isn’t configured, so the app default applies (on)');
        assert.match(reasonText({ reason: 'invalid_default_off' }), /invalid.*\(off\)/);
        assert.equal(reasonText({ reason: 'blocked' }), 'is blocked from this flag');
        assert.equal(reasonText({ reason: 'below_min_version', appVersion: '3.1.0', minAppVersion: '3.2.0' }), 'is on app 3.1.0, older than the minimum 3.2.0');
        assert.match(reasonText({ reason: 'invalid_app_version', appVersion: 'dev', minAppVersion: '3.2.0' }), /“dev” isn’t a version.*3\.2\.0 or later/);
        assert.match(reasonText({ reason: 'app_version_needed', minAppVersion: '3.2.0' }), /needs app 3\.2\.0 or later; enter/);
    });
});
