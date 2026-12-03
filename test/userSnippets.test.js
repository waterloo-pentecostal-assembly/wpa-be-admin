import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryFirestore } from './helpers/memoryFirestore.js';
import {
    ANONYMOUS_SNIPPET, bugReportPatch, forumPatch, groupPatch, postPatch, reporterName, sameSnippet, snippetFromName,
    snippetFullName, userSnippet,
} from '../src/services/userSnippets.js';
import { backfillUserSnippets } from '../src/services/userSnippetsBackfill.js';
import { anonymizePosts } from '../src/services/anonymizePosts.js';

const snip = (first_name, last_name, thumbnail = null) => ({ first_name, last_name, thumbnail });
const MARY = snip('Mary', 'Smith', 'gs://b/users/mary/thumb.jpg');
const DELETE = Symbol('delete');
const deleteField = () => DELETE;

describe('user snippets (same rules as the backend)', () => {
    test('normalising, comparing and naming', () => {
        assert.deepEqual(userSnippet({ first_name: ' Mary ', last_name: 'Smith', thumbnail: MARY.thumbnail, email: 'x' }), MARY);
        assert.deepEqual(userSnippet({}), snip('', ''));
        assert.equal(sameSnippet({ ...MARY }, MARY), true);
        assert.equal(sameSnippet({ first_name: 'A', last_name: 'B' }, snip('A', 'B')), true);
        assert.equal(sameSnippet({ ...MARY, extra: 1 }, MARY), false);
        assert.equal(sameSnippet(null, MARY), false);
        assert.equal(snippetFullName(MARY), 'Mary Smith');
        assert.deepEqual(snippetFromName(' Ada  King Lovelace '), snip('Ada', 'King Lovelace'));
        assert.deepEqual(snippetFromName(''), snip('', ''));
        assert.equal(reporterName({ user_snippet: MARY, user_name: 'Old' }), 'Mary Smith');
        assert.equal(reporterName({ user_name: ' Old Flat ' }), 'Old Flat');
        assert.equal(reporterName({}), '');
    });

    test('posts: the owner\'s snippet, or the placeholder on anonymous posts', () => {
        assert.deepEqual(postPatch({ user_snippet: snip('Old', 'Smith') }, MARY), { user_snippet: MARY });
        assert.equal(postPatch({ user_snippet: { ...MARY } }, MARY), null);
        // The bug in the old function put the full photo in thumbnail.
        assert.deepEqual(postPatch({ user_snippet: { ...MARY, thumbnail: 'gs://b/users/mary/photo.jpg' } }, MARY), { user_snippet: MARY });
        assert.deepEqual(postPatch({ is_anonymous: true, user_snippet: { ...MARY } }, MARY), { user_snippet: ANONYMOUS_SNIPPET });
        assert.deepEqual(postPatch({ is_anonymous: true, user_snippet: { ...MARY } }, null), { user_snippet: ANONYMOUS_SNIPPET }, 'even without a profile');
        assert.equal(postPatch({ is_anonymous: true, user_snippet: { ...ANONYMOUS_SNIPPET } }, MARY), null);
        assert.equal(postPatch({ user_snippet: snip('Old', 'X') }, null), null, 'no profile: left alone');
    });

    test('forum documents: add the snippet and keep author_name in step', () => {
        const legacy = { author_id: 'mary', author_name: 'Old Smith', author_image_url: 'https://old' };
        assert.deepEqual(forumPatch(legacy, MARY), { user_snippet: MARY, author_name: 'Mary Smith' });
        assert.equal(forumPatch({ ...legacy, author_name: 'Mary Smith', user_snippet: { ...MARY } }, MARY), null);
        assert.equal(forumPatch(legacy, null), null);
    });

    test('bug reports: user_snippet instead of user_name / user_email', () => {
        const old = { user_id: 'mary', user_name: 'Mary S', user_email: 'm@x' };
        assert.deepEqual(bugReportPatch(old, MARY, deleteField), { user_snippet: MARY, user_name: DELETE, user_email: DELETE });
        assert.deepEqual(bugReportPatch(old, null, deleteField), { user_snippet: snip('Mary', 'S'), user_name: DELETE, user_email: DELETE }, 'no profile: from the old name');
        assert.equal(bugReportPatch({ user_id: 'mary', user_snippet: { ...MARY } }, MARY, deleteField), null);
        assert.equal(bugReportPatch({ user_id: 'gone', user_snippet: snip('Gone', 'User') }, null, deleteField), null);
    });

    test('challenge groups: flat entries become user_snippet / invited_by_snippet entries', () => {
        const profiles = { mary: { first_name: 'Mary', last_name: 'Smith', thumbnail: MARY.thumbnail }, ann: { first_name: 'Ann', last_name: 'Lee' } };
        const profileOf = (uid) => profiles[uid] ?? null;
        const group = {
            member_ids: ['mary', 'gone'],
            members: {
                mary: { first_name: 'Mary', last_name: 'Old', thumbnail: null, joined_at: 1 },
                gone: { first_name: 'Gone', last_name: 'User', thumbnail: null, joined_at: 2 },
            },
            invited_ids: ['ann'],
            invites: { ann: { first_name: 'Ann', last_name: 'Lee', thumbnail: null, invited_by: 'mary', invited_by_name: 'Mary Old', invited_at: 3 } },
        };
        assert.deepEqual(groupPatch(group, profileOf), {
            members: {
                mary: { joined_at: 1, user_snippet: MARY },
                gone: { joined_at: 2, user_snippet: snip('Gone', 'User') },
            },
            invites: { ann: { invited_by: 'mary', invited_at: 3, user_snippet: snip('Ann', 'Lee'), invited_by_snippet: MARY } },
        });
        const converted = { ...group, ...groupPatch(group, profileOf) };
        assert.equal(groupPatch(converted, profileOf), null, 'already converted');
        // An inviter who is gone keeps the stored name.
        const orphan = { invites: { ann: { user_snippet: snip('Ann', 'Lee'), invited_by: 'nobody', invited_by_name: 'Old Inviter', invited_at: 3 } } };
        assert.deepEqual(groupPatch(orphan, profileOf).invites.ann.invited_by_snippet, snip('Old', 'Inviter'));
    });
});

describe('backfillUserSnippets', () => {
    function seeded() {
        const firestore = memoryFirestore();
        const set = (path, data) => firestore.store.set(path, data);
        set('users/mary', { first_name: 'Mary', last_name: 'Smith', thumbnail: MARY.thumbnail, email: 'm@x' });
        set('users/ann', { first_name: 'Ann', last_name: 'Lee', thumbnail: null });
        set('prayer_requests/stale', { user_id: 'mary', is_anonymous: false, user_snippet: snip('Mary', 'Old') });
        set('prayer_requests/anon', { user_id: 'mary', is_anonymous: true, user_snippet: { ...MARY } });
        set('prayer_requests/ok', { user_id: 'ann', is_anonymous: false, user_snippet: snip('Ann', 'Lee') });
        set('prayer_requests/orphan', { user_id: 'deleted', is_anonymous: false, user_snippet: snip('Del', 'Eted') });
        set('testimonies/t1', { user_id: 'ann', is_anonymous: false, user_snippet: { ...snip('Ann', 'Lee'), thumbnail: 'gs://b/photo.jpg' } });
        set('forums/f1/threads/th1', { title: 'T', author_id: 'mary', author_name: 'Mary Old', author_image_url: 'https://x' });
        set('forums/f1/threads/th1/comments/c1', { body: 'c', author_id: 'ann', author_name: 'Ann Lee', author_image_url: null });
        set('bug_reports/b1', { user_id: 'mary', user_name: 'Mary Old', user_email: 'm@x', description: 'x' });
        set('challenge_groups/G1', {
            member_ids: ['mary'], members: { mary: { first_name: 'Mary', last_name: 'Old', thumbnail: null, joined_at: 1 } },
            invited_ids: ['ann'], invites: { ann: { first_name: 'Ann', last_name: 'Lee', thumbnail: null, invited_by: 'mary', invited_by_name: 'Mary Old', invited_at: 2 } },
        });
        return firestore;
    }

    test('a dry run writes nothing; a real run converts everything; a second run writes nothing', async () => {
        const firestore = seeded();
        const before = JSON.stringify([...firestore.store.entries()]);
        const lines = [];
        const dry = await backfillUserSnippets(firestore, { deleteField, dryRun: true, verbose: true, log: (l) => lines.push(l) });
        assert.equal(JSON.stringify([...firestore.store.entries()]), before, 'dry run writes nothing');
        assert.deepEqual(dry.prayer_requests, { scanned: 4, updated: 2, unchanged: 1, noProfile: 1, changedSince: 0, failed: 0, errors: [] });
        assert.deepEqual([dry.testimonies.updated, dry.forums.scanned, dry.forums.updated, dry.bug_reports.updated, dry.challenge_groups.updated], [1, 2, 2, 1, 1]);
        assert.ok(lines.some((l) => l.includes('prayer_requests/anon') && l.includes('user_snippet')));

        await backfillUserSnippets(firestore, { deleteField });
        const get = (path) => firestore.store.get(path);
        assert.deepEqual(get('prayer_requests/stale').user_snippet, MARY);
        assert.deepEqual(get('prayer_requests/anon').user_snippet, ANONYMOUS_SNIPPET);
        assert.deepEqual(get('prayer_requests/orphan').user_snippet, snip('Del', 'Eted'), 'owner gone: left alone');
        assert.deepEqual(get('testimonies/t1').user_snippet, snip('Ann', 'Lee'));
        assert.deepEqual(get('forums/f1/threads/th1'), { title: 'T', author_id: 'mary', author_name: 'Mary Smith', author_image_url: 'https://x', user_snippet: MARY });
        assert.deepEqual(get('forums/f1/threads/th1/comments/c1').user_snippet, snip('Ann', 'Lee'));
        assert.deepEqual([get('bug_reports/b1').user_snippet, get('bug_reports/b1').user_name, get('bug_reports/b1').user_email], [MARY, DELETE, DELETE]);
        assert.deepEqual(get('challenge_groups/G1').members.mary, { joined_at: 1, user_snippet: MARY });
        assert.deepEqual(get('challenge_groups/G1').invites.ann.invited_by_snippet, MARY);

        // The memory store keeps the delete marker; in Firestore the fields are gone.
        for (const path of ['bug_reports/b1']) {
            const data = { ...get(path) };
            delete data.user_name;
            delete data.user_email;
            firestore.store.set(path, data);
        }
        const again = await backfillUserSnippets(firestore, { deleteField });
        assert.equal(Object.values(again).reduce((n, r) => n + r.updated, 0), 0, 'second run writes nothing');
    });

    test('one collection at a time, and it needs deleteField', async () => {
        const firestore = seeded();
        const only = await backfillUserSnippets(firestore, { deleteField, collections: ['testimonies'] });
        assert.deepEqual(Object.keys(only), ['testimonies']);
        assert.deepEqual(firestore.store.get('prayer_requests/stale').user_snippet, snip('Mary', 'Old'));
        await assert.rejects(backfillUserSnippets(firestore, { collections: ['users'], deleteField }), /Not a collection/);
        await assert.rejects(backfillUserSnippets(firestore, {}), /deleteField/);
    });
});

describe('anonymizePosts', () => {
    function seeded() {
        const firestore = memoryFirestore();
        const set = (path, data) => firestore.store.set(path, data);
        set('prayer_requests/real', { user_id: 'mary', is_anonymous: true, request: 'x', user_snippet: { ...MARY } });
        set('prayer_requests/done', { user_id: 'mary', is_anonymous: true, request: 'x', user_snippet: { ...ANONYMOUS_SNIPPET } });
        set('prayer_requests/missing', { user_id: 'mary', is_anonymous: true, request: 'x' });
        set('prayer_requests/named', { user_id: 'mary', is_anonymous: false, request: 'x', user_snippet: snip('Mary', 'Old') });
        set('testimonies/t1', { user_id: 'ann', is_anonymous: true, request: 'y', user_snippet: snip('Ann', 'Lee', 'gs://b/a.jpg') });
        return firestore;
    }

    test('a dry run writes nothing and logs paths, never names', async () => {
        const firestore = seeded();
        const before = JSON.stringify([...firestore.store.entries()]);
        const lines = [];
        const dry = await anonymizePosts(firestore, { dryRun: true, verbose: true, log: (l) => lines.push(l) });
        assert.equal(JSON.stringify([...firestore.store.entries()]), before);
        assert.deepEqual(dry.prayer_requests, { anonymous: 3, updated: 2, alreadyAnonymous: 1, changedSince: 0, failed: 0, errors: [] });
        assert.deepEqual(lines.sort(), ['  prayer_requests/missing', '  prayer_requests/real', '  testimonies/t1']);
        assert.ok(!lines.join(' ').match(/Mary|Ann/));
    });

    test('replaces only the snippet of anonymous posts; named posts are untouched; a second run writes nothing', async () => {
        const firestore = seeded();
        const named = JSON.stringify(firestore.store.get('prayer_requests/named'));
        const run = await anonymizePosts(firestore);
        assert.deepEqual([run.prayer_requests.updated, run.testimonies.updated], [2, 1]);
        for (const path of ['prayer_requests/real', 'prayer_requests/missing', 'testimonies/t1']) {
            const data = firestore.store.get(path);
            assert.deepEqual(data.user_snippet, ANONYMOUS_SNIPPET, path);
            assert.ok(data.user_id && data.request, `${path} keeps its other fields`);
        }
        assert.equal(JSON.stringify(firestore.store.get('prayer_requests/named')), named);
        const again = await anonymizePosts(firestore);
        assert.deepEqual([again.prayer_requests.updated, again.testimonies.updated], [0, 0]);
        await assert.rejects(anonymizePosts(firestore, { collections: ['bug_reports'] }), /Not a post collection/);
    });
});
