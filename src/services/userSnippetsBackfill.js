// Brings existing documents to the user_snippet standard (src/services/userSnippets.js,
// wpa-be-app docs/firestore/user_snippets.md). Writes only what differs, with
// `update` and a lastUpdateTime precondition, so running it twice writes
// nothing the second time, and a document changed since it was read is left
// to the backend triggers (syncUserSnippets, syncChallengeGroupSnippets).

import { bugReportPatch, forumPatch, groupPatch, groupUserIds, postPatch, userSnippet } from './userSnippets.js';

const NOT_FOUND = 5;
const FAILED_PRECONDITION = 9;

export const SNIPPET_COLLECTIONS = ['prayer_requests', 'testimonies', 'forums', 'bug_reports', 'challenge_groups'];

const validId = (uid) => typeof uid === 'string' && uid !== '' && !uid.includes('/');

/** Forum threads and comments, as { path, ref, doc } (threads, then their comments). */
async function forumDocuments(firestore) {
    const out = [];
    for (const forum of await firestore.collection('forums').listDocuments()) {
        const threads = await forum.collection('threads').get();
        for (const thread of threads.docs) {
            const threadRef = forum.collection('threads').doc(thread.id);
            out.push({ path: threadRef.path, ref: threadRef, doc: thread });
            const comments = await threadRef.collection('comments').get();
            for (const comment of comments.docs) {
                const ref = threadRef.collection('comments').doc(comment.id);
                out.push({ path: ref.path, ref, doc: comment });
            }
        }
    }
    return out;
}

/**
 * @param {import('firebase-admin').firestore.Firestore} firestore
 * @param {object} options
 * @param {() => unknown} options.deleteField - FieldValue.delete (removes old bug report fields)
 * @param {string[]} [options.collections] - default: all of SNIPPET_COLLECTIONS
 * @param {boolean} [options.dryRun]
 * @param {boolean} [options.verbose] - log each document that changes
 * @param {(line: string) => void} [options.log]
 * @returns {Promise<Record<string, { scanned: number, updated: number, unchanged: number, noProfile: number,
 *   changedSince: number, failed: number, errors: string[] }>>}
 *   noProfile: documents whose owner has no users/{uid} (left alone, except bug reports and group entries).
 */
export async function backfillUserSnippets(firestore, {
    deleteField, collections = SNIPPET_COLLECTIONS, dryRun = false, verbose = false, log = () => {},
} = {}) {
    if (typeof deleteField !== 'function') throw new Error('backfillUserSnippets needs deleteField (FieldValue.delete)');
    const profiles = new Map();
    const loadProfile = (uid) => {
        if (!validId(uid)) return Promise.resolve(null);
        if (!profiles.has(uid)) {
            profiles.set(uid, firestore.collection('users').doc(uid).get().then((d) => (d.exists ? d.data() : null)));
        }
        return profiles.get(uid);
    };
    const snippetOf = async (uid) => {
        const profile = await loadProfile(uid);
        return profile ? userSnippet(profile) : null;
    };

    const summary = {};
    for (const name of collections) {
        if (!SNIPPET_COLLECTIONS.includes(name)) throw new Error(`Not a collection with user snippets: ${name} (use ${SNIPPET_COLLECTIONS.join(', ')})`);
        const items = name === 'forums'
            ? await forumDocuments(firestore)
            : (await firestore.collection(name).get()).docs.map((doc) => {
                const ref = firestore.collection(name).doc(doc.id);
                return { path: ref.path, ref, doc };
            });
        const result = { scanned: items.length, updated: 0, unchanged: 0, noProfile: 0, changedSince: 0, failed: 0, errors: [] };
        const writer = dryRun ? null : firestore.bulkWriter();
        const writes = [];
        for (const { path, ref, doc } of items) {
            const data = doc.data();
            let patch;
            if (name === 'challenge_groups') {
                const ids = groupUserIds(data);
                const loaded = new Map(await Promise.all(ids.map(async (uid) => [uid, await loadProfile(uid)])));
                patch = groupPatch(data, (uid) => loaded.get(uid) ?? null);
            } else {
                const ownerId = name === 'forums' ? data.author_id : data.user_id;
                const snippet = await snippetOf(ownerId);
                const anonymousPost = data.is_anonymous === true && name !== 'forums' && name !== 'bug_reports';
                if (!snippet && !anonymousPost && name !== 'bug_reports') {
                    result.noProfile++;
                    continue;
                }
                patch = name === 'forums' ? forumPatch(data, snippet)
                    : name === 'bug_reports' ? bugReportPatch(data, snippet, deleteField)
                        : postPatch(data, snippet);
            }
            if (!patch) {
                result.unchanged++;
                continue;
            }
            if (verbose) log(`  ${path}: ${Object.keys(patch).join(', ')}`);
            if (dryRun) {
                result.updated++;
                continue;
            }
            const precondition = doc.updateTime ? [{ lastUpdateTime: doc.updateTime }] : [];
            writes.push(writer.update(ref, patch, ...precondition)
                .then(() => { result.updated++; })
                .catch((error) => {
                    if (error.code === NOT_FOUND || error.code === FAILED_PRECONDITION) {
                        result.changedSince++;
                        return;
                    }
                    result.failed++;
                    result.errors.push(`${path}: ${error.message}`);
                }));
        }
        if (writer) await writer.close();
        await Promise.all(writes);
        summary[name] = result;
    }
    return summary;
}
