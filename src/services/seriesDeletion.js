/** @typedef {import("@google-cloud/firestore").Firestore} Firestore */
import { isRunning } from './publishService.js';

/**
 * Deleting a series: to admins a series is one thing, even though it's stored
 * as a builder draft (admin_series_drafts) and, once published, as the app's
 * series. Deleting it removes both, and everything users made in it:
 *
 * - `bible_series/{id}` with its `series_content` days
 * - the series discussion: `forums/{id}` with its threads and their comments
 * - everyone's `completions` of it (`series_id`), with their `responses`
 * - saved verses and notes made in it (`saved_verses` with its `series_id`)
 * - every draft linked to it
 *
 * The active series can't be deleted (make it inactive first), and neither can
 * a series whose draft is still publishing or updating. Files in Storage
 * (cover image, audio, image answers) are left alone: they may be shared with
 * other series.
 *
 * Deleting is safe to repeat: if it stops part way, running it again removes
 * what's left, even once the series document itself is gone.
 */

export class SeriesDeletionError extends Error {
    constructor(message, status = 400, details = null) {
        super(message);
        this.status = status;
        this.details = details;
    }
}

/** Collections of user data tied to a series by a `series_id` field. */
const USER_DATA = ['completions', 'saved_verses'];

export class SeriesDeletionService {
    /**
     * @param {Firestore} firestore  the environment's database
     * @param {{ drafts?: import('./draftService.js').DraftService|null, concurrency?: number }} [options]
     *   `drafts`: the same environment's drafts (without it, linked drafts aren't found or deleted)
     */
    constructor(firestore, { drafts = null, concurrency = 20 } = {}) {
        this.firestore = firestore;
        this.drafts = drafts;
        this.concurrency = concurrency;
    }

    #series(id) {
        return this.firestore.collection('bible_series').doc(id);
    }

    #forum(id) {
        return this.firestore.collection('forums').doc(id);
    }

    #userData(collection, seriesId) {
        return this.firestore.collection(collection).where('series_id', '==', seriesId);
    }

    async #count(query) {
        return (await query.count().get()).data().count;
    }

    static #id(seriesId) {
        const id = typeof seriesId === 'string' ? seriesId.trim() : '';
        if (!id || id.includes('/')) throw new SeriesDeletionError('A series ID is required');
        return id;
    }

    /**
     * What deleting the series would remove, and whether it's allowed.
     * @returns {Promise<{
     *   seriesId: string, exists: boolean, title: string, isActive: boolean, publishing: boolean,
     *   blocked: string|null, draftIds: string[],
     *   counts: { days: number, threads: number, comments: number, completions: number, savedVerses: number },
     * }>}
     */
    async preview(seriesId) {
        const id = SeriesDeletionService.#id(seriesId);
        const [snapshot, draftIds, days, threadDocs, completions, savedVerses] = await Promise.all([
            this.#series(id).get(),
            this.drafts ? this.drafts.listLinked(id) : [],
            this.#count(this.#series(id).collection('series_content')),
            this.#forum(id).collection('threads').select().get(),
            this.#count(this.#userData('completions', id)),
            this.#count(this.#userData('saved_verses', id)),
        ]);
        const comments = (await Promise.all(threadDocs.docs.map((thread) => this.#count(
            this.#forum(id).collection('threads').doc(thread.id).collection('comments'),
        )))).reduce((sum, n) => sum + n, 0);
        const data = snapshot.exists ? snapshot.data() : {};
        const isActive = data.is_active === true;
        const publishing = await this.#publishing(draftIds);
        if (!snapshot.exists && !draftIds.length && !days && !threadDocs.docs.length && !completions && !savedVerses) {
            throw new SeriesDeletionError('Series not found', 404);
        }
        return {
            seriesId: id,
            exists: snapshot.exists,
            title: typeof data.title === 'string' ? data.title : '',
            isActive,
            publishing,
            blocked: isActive
                ? 'This is the active series in the app. Make it inactive before deleting it.'
                : publishing
                    ? 'This series is still being published or updated. Try again when it finishes.'
                    : null,
            draftIds,
            counts: { days, threads: threadDocs.docs.length, comments, completions, savedVerses },
        };
    }

    /** Whether any of the drafts has a publish or update in progress. */
    async #publishing(draftIds) {
        if (!this.drafts) return false;
        const records = await Promise.all(draftIds.map((id) => this.drafts.getPublishes(id).catch(() => ({ publishes: [] }))));
        return records.some(({ publishes }) => publishes.some((p) => isRunning(p)));
    }

    /**
     * Deletes the series, its discussion, its users' completions and saved
     * verses, and its drafts. `confirmTitle` must match the series' title (or
     * its ID once the series document is gone), so a stray request can't
     * delete the wrong series.
     *
     * @returns {Promise<{ seriesId: string, title: string, deleted: { series: boolean, days: number, threads: number, comments: number, completions: number, savedVerses: number, drafts: number } }>}
     */
    async delete(seriesId, { confirmTitle } = {}) {
        const plan = await this.preview(seriesId);
        const expected = plan.exists ? plan.title.trim() : plan.seriesId;
        if (typeof confirmTitle !== 'string' || confirmTitle.trim() !== expected) {
            throw new SeriesDeletionError(plan.exists ? 'Type the series title exactly to confirm' : 'Type the series ID to confirm', 400);
        }
        if (plan.blocked) throw new SeriesDeletionError(plan.blocked, 409);

        const id = plan.seriesId;
        // The series first, so it leaves the app straight away.
        await this.firestore.recursiveDelete(this.#series(id));
        await this.firestore.recursiveDelete(this.#forum(id));
        const removed = {};
        for (const collection of USER_DATA) removed[collection] = await this.#deleteWhere(collection, id);
        let drafts = 0;
        for (const draftId of plan.draftIds) {
            try {
                await this.drafts.remove(draftId);
                drafts++;
            } catch (error) {
                if (error.status !== 404) throw error;
            }
        }
        return {
            seriesId: id,
            title: plan.title,
            deleted: {
                series: plan.exists,
                days: plan.counts.days,
                threads: plan.counts.threads,
                comments: plan.counts.comments,
                completions: removed.completions,
                savedVerses: removed.saved_verses,
                drafts,
            },
        };
    }

    /** Deletes (with subcollections) every document in `collection` with this `series_id`. */
    async #deleteWhere(collection, seriesId) {
        const snapshot = await this.#userData(collection, seriesId).select().get();
        const refs = snapshot.docs.map((doc) => this.firestore.collection(collection).doc(doc.id));
        let next = 0;
        const worker = async () => {
            while (next < refs.length) await this.firestore.recursiveDelete(refs[next++]);
        };
        await Promise.all(Array.from({ length: Math.min(this.concurrency, refs.length) }, worker));
        return refs.length;
    }
}
