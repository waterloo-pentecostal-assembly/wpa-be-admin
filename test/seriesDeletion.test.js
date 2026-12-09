import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DraftService } from '../src/services/draftService.js';
import { SeriesDeletionError, SeriesDeletionService } from '../src/services/seriesDeletion.js';
import { createPublishedRouter } from '../src/routes/seriesBuilderRoutes.js';
import { memoryFirestore } from './helpers/memoryFirestore.js';

let tick = 0;
// Real time (plus a tick so every write is distinct): publish records go stale after two minutes.
const now = () => { const t = Date.now() + ++tick; return { toMillis: () => t }; };

/** A published series S1 ("Romans") with its draft, discussion and user data, and an unrelated series S2. */
async function seed({ active = false } = {}) {
    const firestore = memoryFirestore();
    const drafts = new DraftService(firestore, { now, env: 'dev' });
    const set = (path, data) => firestore.store.set(path, data);

    set('bible_series/S1', { title: 'Romans', is_active: active, is_visible: true });
    set('bible_series/S1/series_content/c1', { content_type: 'reading' });
    set('bible_series/S1/series_content/c2', { content_type: 'question' });
    set('bible_series/S2', { title: 'Psalms', is_active: !active });
    set('bible_series/S2/series_content/c9', { content_type: 'reading' });

    set('forums/S1/threads/t1', { title: 'Day 1' });
    set('forums/S1/threads/t1/comments/m1', { body: 'Amen' });
    set('forums/S1/threads/t1/comments/m2', { body: 'Yes' });
    set('forums/S1/threads/t2', { title: 'Day 2' });
    set('forums/S1/threads/t2/comments/m3', { body: 'Good' });
    set('forums/S2/threads/t9', { title: 'Psalm 1' });

    set('completions/k1', { series_id: 'S1', user_id: 'u1', content_id: 'c1' });
    set('completions/k1/responses/r1', { user_id: 'u1', responses: {} });
    set('completions/k2', { series_id: 'S1', user_id: 'u2', content_id: 'c2' });
    set('completions/k9', { series_id: 'S2', user_id: 'u1', content_id: 'c9' });

    set('saved_verses/v1', { series_id: 'S1', user_id: 'u1', note: 'Grace' });
    set('saved_verses/v9', { series_id: 'S2', user_id: 'u1' });
    set('saved_verses/vf', { featured_content_id: 'F1', user_id: 'u1' });

    const { id: draftId } = await drafts.create({ meta: { title: 'Romans' }, days: [{ date: '2026-12-07' }] });
    await drafts.setSeriesId(draftId, 'S1');
    const { id: otherDraft } = await drafts.create({ meta: { title: 'Psalms' }, days: [{ date: '2026-11-01' }] });
    await drafts.setSeriesId(otherDraft, 'S2');
    const { id: unpublished } = await drafts.create({ meta: { title: 'Acts' }, days: [{ date: '2027-01-04' }] });

    return { firestore, drafts, draftId, otherDraft, unpublished, service: new SeriesDeletionService(firestore, { drafts, concurrency: 2 }) };
}

const paths = (firestore, prefix) => [...firestore.store.keys()].filter((k) => k === prefix || k.startsWith(`${prefix}/`));

describe('SeriesDeletionService.preview', () => {
    test('counts what deleting removes', async () => {
        const { service, draftId } = await seed();
        const plan = await service.preview('S1');
        assert.deepEqual(plan, {
            seriesId: 'S1',
            exists: true,
            title: 'Romans',
            isActive: false,
            publishing: false,
            blocked: null,
            draftIds: [draftId],
            counts: { days: 2, threads: 2, comments: 3, completions: 2, savedVerses: 1 },
        });
    });

    test('the active series is blocked', async () => {
        const { service } = await seed({ active: true });
        const plan = await service.preview('S1');
        assert.equal(plan.isActive, true);
        assert.match(plan.blocked, /active series/);
    });

    test('a draft that is still publishing blocks it', async () => {
        const { service, drafts, draftId } = await seed();
        const record = await drafts.addPublish(draftId, { status: 'publishing', title: 'Romans' });
        assert.ok(record.id);
        const plan = await service.preview('S1');
        assert.equal(plan.publishing, true);
        assert.match(plan.blocked, /still being published/);
    });

    test('an unknown series is a 404, a bad ID a 400', async () => {
        const { service } = await seed();
        await assert.rejects(service.preview('nope'), (e) => e instanceof SeriesDeletionError && e.status === 404);
        await assert.rejects(service.preview(''), (e) => e.status === 400);
        await assert.rejects(service.preview('a/b'), (e) => e.status === 400);
    });
});

describe('SeriesDeletionService.delete', () => {
    test('removes the series, its discussion, user data and drafts, and nothing else', async () => {
        const { firestore, drafts, service, draftId, otherDraft, unpublished } = await seed();
        const result = await service.delete('S1', { confirmTitle: '  Romans ' });

        assert.deepEqual(result, {
            seriesId: 'S1',
            title: 'Romans',
            deleted: { series: true, days: 2, threads: 2, comments: 3, completions: 2, savedVerses: 1, drafts: 1 },
        });
        assert.deepEqual(paths(firestore, 'bible_series/S1'), []);
        assert.deepEqual(paths(firestore, 'forums/S1'), []);
        assert.deepEqual(paths(firestore, 'completions/k1'), []);
        assert.equal(firestore.store.has('completions/k2'), false);
        assert.equal(firestore.store.has('saved_verses/v1'), false);
        await assert.rejects(drafts.get(draftId), (e) => e.status === 404);

        // Untouched: the other series and its data, featured saved verses, other drafts.
        assert.equal(paths(firestore, 'bible_series/S2').length, 2);
        assert.equal(firestore.store.has('forums/S2/threads/t9'), true);
        assert.equal(firestore.store.has('completions/k9'), true);
        assert.equal(firestore.store.has('saved_verses/v9'), true);
        assert.equal(firestore.store.has('saved_verses/vf'), true);
        assert.ok(await drafts.get(otherDraft));
        assert.ok(await drafts.get(unpublished));
    });

    test('needs the exact title', async () => {
        const { firestore, service } = await seed();
        for (const confirmTitle of [undefined, '', 'romans', 'Psalms']) {
            await assert.rejects(service.delete('S1', { confirmTitle }), (e) => e.status === 400 && /title/.test(e.message));
        }
        assert.equal(firestore.store.has('bible_series/S1'), true);
    });

    test('refuses the active series and leaves everything in place', async () => {
        const { firestore, drafts, service, draftId } = await seed({ active: true });
        await assert.rejects(service.delete('S1', { confirmTitle: 'Romans' }), (e) => e.status === 409);
        assert.equal(paths(firestore, 'bible_series/S1').length, 3);
        assert.equal(firestore.store.has('completions/k1'), true);
        assert.ok(await drafts.get(draftId));
    });

    test('finishes a deletion that stopped part way (series already gone)', async () => {
        const { firestore, drafts, service, draftId } = await seed();
        await firestore.recursiveDelete(firestore.collection('bible_series').doc('S1'));

        const plan = await service.preview('S1');
        assert.equal(plan.exists, false);
        await assert.rejects(service.delete('S1', { confirmTitle: 'Romans' }), /series ID/);

        const result = await service.delete('S1', { confirmTitle: 'S1' });
        assert.equal(result.deleted.series, false);
        assert.equal(result.deleted.completions, 2);
        assert.deepEqual(paths(firestore, 'forums/S1'), []);
        await assert.rejects(drafts.get(draftId), (e) => e.status === 404);
        await assert.rejects(service.preview('S1'), (e) => e.status === 404);
    });

    test('works without draft storage (drafts are left)', async () => {
        const { firestore, drafts, draftId } = await seed();
        const service = new SeriesDeletionService(firestore);
        const result = await service.delete('S1', { confirmTitle: 'Romans' });
        assert.equal(result.deleted.drafts, 0);
        assert.ok(await drafts.get(draftId));
    });
});

describe('published series delete routes', () => {
    function listen(app) {
        return new Promise((resolve) => {
            const server = app.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
        });
    }

    async function serve(deletion) {
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.admin = { uid: 'admin1' }; next(); });
        app.use('/api/published', createPublishedRouter(() => ({ service: {}, env: 'dev' }), null, () => deletion));
        return listen(app);
    }

    test('preview, then delete with the title', async (t) => {
        const { service, firestore } = await seed();
        const { server, base } = await serve(service);
        t.after(() => server.close());
        t.mock.method(console, 'log', () => {});

        const preview = await (await fetch(`${base}/api/published/S1/delete-preview`)).json();
        assert.equal(preview.env, 'dev');
        assert.equal(preview.counts.completions, 2);

        const wrong = await fetch(`${base}/api/published/S1`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmTitle: 'nope' }) });
        assert.equal(wrong.status, 400);

        const res = await fetch(`${base}/api/published/S1`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmTitle: 'Romans' }) });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.deleted.drafts, 1);
        assert.equal(firestore.store.has('bible_series/S1'), false);
    });

    test('the active series is a 409, an unknown one a 404', async (t) => {
        const { service } = await seed({ active: true });
        const { server, base } = await serve(service);
        t.after(() => server.close());

        const res = await fetch(`${base}/api/published/S1`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmTitle: 'Romans' }) });
        assert.equal(res.status, 409);
        assert.match((await res.json()).error, /inactive/);
        assert.equal((await fetch(`${base}/api/published/nope/delete-preview`)).status, 404);
    });

    test('503 without a database', async (t) => {
        const { server, base } = await serve(null);
        t.after(() => server.close());
        assert.equal((await fetch(`${base}/api/published/S1/delete-preview`)).status, 503);
    });
});
