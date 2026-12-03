// Removes the author's details from every anonymous prayer request and
// testimony: user_snippet becomes ANONYMOUS_SNIPPET (wpa-be-app
// docs/firestore/user_snippets.md#anonymous-posts). Only anonymous posts are
// read (is_anonymous == true) and only user_snippet is written, with `update`
// and a lastUpdateTime precondition, so running it twice writes nothing the
// second time. user_id is kept: the author's own lists and moderation need it.

import { ANONYMOUS_SNIPPET, sameSnippet } from './userSnippets.js';

const NOT_FOUND = 5;
const FAILED_PRECONDITION = 9;

export const ANONYMIZABLE_COLLECTIONS = ['prayer_requests', 'testimonies'];

/**
 * @param {import('firebase-admin').firestore.Firestore} firestore
 * @param {{ collections?: string[], dryRun?: boolean, verbose?: boolean, log?: (line: string) => void }} [options]
 * @returns {Promise<Record<string, { anonymous: number, updated: number, alreadyAnonymous: number,
 *   changedSince: number, failed: number, errors: string[] }>>}
 *   `updated`: posts that held real details (in a dry run: that would be changed).
 */
export async function anonymizePosts(firestore, {
    collections = ANONYMIZABLE_COLLECTIONS, dryRun = false, verbose = false, log = () => {},
} = {}) {
    const summary = {};
    for (const name of collections) {
        if (!ANONYMIZABLE_COLLECTIONS.includes(name)) throw new Error(`Not a post collection: ${name} (use ${ANONYMIZABLE_COLLECTIONS.join(' or ')})`);
        const collection = firestore.collection(name);
        const snapshot = await collection.where('is_anonymous', '==', true).get();
        const result = { anonymous: snapshot.docs.length, updated: 0, alreadyAnonymous: 0, changedSince: 0, failed: 0, errors: [] };
        const writer = dryRun ? null : firestore.bulkWriter();
        const writes = [];
        for (const doc of snapshot.docs) {
            if (sameSnippet(doc.data().user_snippet, ANONYMOUS_SNIPPET)) {
                result.alreadyAnonymous++;
                continue;
            }
            // Never log the stored name: that's what is being removed.
            if (verbose) log(`  ${name}/${doc.id}`);
            if (dryRun) {
                result.updated++;
                continue;
            }
            const precondition = doc.updateTime ? [{ lastUpdateTime: doc.updateTime }] : [];
            writes.push(writer.update(collection.doc(doc.id), { user_snippet: { ...ANONYMOUS_SNIPPET } }, ...precondition)
                .then(() => { result.updated++; })
                .catch((error) => {
                    if (error.code === NOT_FOUND || error.code === FAILED_PRECONDITION) {
                        result.changedSince++;
                        return;
                    }
                    result.failed++;
                    result.errors.push(`${name}/${doc.id}: ${error.message}`);
                }));
        }
        if (writer) await writer.close();
        await Promise.all(writes);
        summary[name] = result;
    }
    return summary;
}
