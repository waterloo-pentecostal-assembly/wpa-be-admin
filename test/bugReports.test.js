import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import admin from 'firebase-admin';
import { memoryFirestore } from './helpers/memoryFirestore.js';
import { BugReportService, MAX_NOTE_LENGTH, summarize } from '../src/services/bugReports.js';
import { createBugReportRouter } from '../src/routes/bugReportRoutes.js';
import { filterReports, issueMarkdown, mailtoFor, statusCounts } from '../ui/src/bugReports/reports.js';

const ts = (iso) => admin.firestore.Timestamp.fromDate(new Date(iso));
const NOW = Date.parse('2026-11-30T15:00:00Z');
const TOKEN = 'fK3x9wAPA91bHHHHHHHHHHHHHHHHHHHHzz99';

/** A report as BugReportRepository.bugReportDocument writes it (wpa-be-app): user_id and the standard user_snippet. */
function appReport(extra = {}) {
    return {
        user_id: 'ada', user_snippet: { first_name: 'Ada', last_name: 'Lovelace', thumbnail: null },
        category: 'not_working', description: 'The audio stops when I lock my phone.\nEvery time.',
        summary: 'Version 3.0.1 (12) · Google Pixel 8 · Android 15', status: 'new',
        created_at: ts('2026-11-30T14:15:02Z'),
        app: { version: '3.0.1', build_number: '12', environment: 'prod', installed_at: ts('2026-10-01T00:00:00Z') },
        device: { platform: 'android', model: 'Pixel 8', device_info_error: 'boom' },
        display: { width: 412, height: 915 },
        notifications: { permission: 'authorized', push_token: TOKEN },
        account: { user_id: 'ada', is_admin: false },
        session: {
            app_started_at: ts('2026-11-30T14:00:12Z'),
            minutes_since_start: 14,
            recent_screens: [{ location: '/profile/report-problem', at: ts('2026-11-30T14:15:00Z') }],
            recent_errors: [{ type: 'FirebaseException', message: '[cloud_firestore/unavailable]', stack: '#0 main', at: ts('2026-11-30T14:10:00Z') }],
        },
        ...extra,
    };
}

function setup() {
    const firestore = memoryFirestore();
    firestore.store.set('users/ada', { first_name: 'Ada', last_name: 'King', email: 'ada@example.com' });
    firestore.store.set('bug_reports/r1', appReport());
    firestore.store.set('bug_reports/r2', appReport({ user_id: 'gone', user_name: 'Old User', category: 'crash', created_at: ts('2026-11-29T10:00:00Z'), status: 'resolved' }));
    firestore.store.set('bug_reports/r3', { user_id: 'ada', category: 'other', description: 'Bare', status: 'new', created_at: ts('2026-11-28T10:00:00Z') });
    let n = 0;
    const service = new BugReportService(firestore, {
        serverTimestamp: () => 'SERVER_TIME',
        timestamp: (millis) => admin.firestore.Timestamp.fromMillis(millis),
        now: () => NOW,
        newId: () => `note${++n}`,
    });
    return { firestore, service };
}

const ADMIN = { uid: 'admin1', email: 'admin@wpa.org' };

describe('bug reports service', () => {
    test('lists newest first with what the list needs', async () => {
        const { service } = setup();
        const { reports, truncated } = await service.list();
        assert.equal(truncated, false);
        assert.deepEqual(reports.map((r) => r.id), ['r1', 'r2', 'r3']);
        const [r1] = reports;
        assert.deepEqual(
            [r1.user_name, r1.category, r1.status, r1.platform, r1.app_version, r1.environment, r1.error_count, r1.note_count, r1.created_at],
            ['Ada Lovelace', 'not_working', 'new', 'android', '3.0.1', 'prod', 1, 0, Date.parse('2026-11-30T14:15:02Z')],
        );
        assert.equal('device' in r1, false, 'the list leaves out diagnostics');
        assert.deepEqual([reports[2].platform, reports[2].app_version, reports[2].error_count], [null, null, 0]);
    });

    test('a report has its sections in the app\'s order, timestamps as ISO strings and the push token masked', async () => {
        const { service } = setup();
        const r = await service.get('r1');
        assert.deepEqual(r.sections.map((s) => s.title), ['App', 'Device', 'Screen', 'Notifications', 'Account', 'Recent activity']);
        const section = (key) => r.sections.find((s) => s.key === key).data;
        assert.equal(section('app').installed_at, '2026-10-01T00:00:00.000Z');
        assert.equal(section('session').recent_screens[0].at, '2026-11-30T14:15:00.000Z');
        assert.equal(section('session').recent_errors[0].stack, '#0 main');
        assert.equal(section('device').device_info_error, 'boom');
        assert.equal(section('notifications').push_token, 'fK3x9w…zz99');
        assert.equal(JSON.stringify(r).includes(TOKEN), false);
        assert.deepEqual(r.reporter, { exists: true, name: 'Ada King', email: 'ada@example.com' });
        assert.deepEqual([r.history, r.admin_notes], [[], []]);
    });

    test('the reporter comes from user_snippet; the email from their profile; older reports keep their flat fields', async () => {
        const { firestore, service } = setup();
        const { reports } = await service.list();
        const r1 = reports.find((r) => r.id === 'r1');
        assert.deepEqual([r1.user_name, r1.user_email], ['Ada Lovelace', ''], 'the list reads no profiles');
        const detail = await service.get('r1');
        assert.deepEqual([detail.user_name, detail.user_email], ['Ada Lovelace', 'ada@example.com']);

        firestore.store.set('bug_reports/old', { user_id: 'gone', user_name: 'Old Flat', user_email: 'old@example.com', status: 'new', created_at: ts('2026-11-01T10:00:00Z') });
        const old = await service.get('old');
        assert.deepEqual([old.user_name, old.user_email, old.reporter], ['Old Flat', 'old@example.com', { exists: false }]);
    });

    test('a reporter without a profile, and a report without diagnostics', async () => {
        const { service } = setup();
        assert.deepEqual((await service.get('r2')).reporter, { exists: false });
        const bare = await service.get('r3');
        assert.deepEqual(bare.sections, []);
        assert.equal(bare.summary, '');
        await assert.rejects(service.get('nope'), (e) => e.status === 404);
        await assert.rejects(service.get('a/b'), (e) => e.status === 404);
    });

    test('changing the status records who did it, with an optional note in the same write', async () => {
        const { firestore, service } = setup();
        const r = await service.setStatus('r1', { status: 'in_progress', note: '  Reproduced on a Pixel. ' }, ADMIN);
        assert.equal(r.status, 'in_progress');
        assert.deepEqual(r.history, [{ at: NOW, by: 'admin1', by_email: 'admin@wpa.org', from: 'new', to: 'in_progress' }]);
        assert.deepEqual(r.admin_notes, [{ id: 'note1', text: 'Reproduced on a Pixel.', at: NOW, by: 'admin1', by_email: 'admin@wpa.org' }]);
        const doc = firestore.store.get('bug_reports/r1');
        assert.deepEqual([doc.status, doc.updated_at, doc.updated_by], ['in_progress', 'SERVER_TIME', 'admin1']);
        assert.equal(doc.description, appReport().description, 'what the user sent is untouched');
        assert.equal(doc.notifications.push_token, TOKEN, 'the stored token is untouched');

        await service.setStatus('r1', { status: 'resolved' }, ADMIN);
        assert.deepEqual(firestore.store.get('bug_reports/r1').history.map((h) => `${h.from}>${h.to}`), ['new>in_progress', 'in_progress>resolved']);
    });

    test('setting the same status changes nothing', async () => {
        const { firestore, service } = setup();
        const before = firestore.store.get('bug_reports/r1');
        await service.setStatus('r1', { status: 'new' }, ADMIN);
        assert.deepEqual(firestore.store.get('bug_reports/r1'), before);
        const withNote = await service.setStatus('r1', { status: 'new', note: 'Still new' }, ADMIN);
        assert.deepEqual([withNote.history.length, withNote.admin_notes.length], [0, 1]);
    });

    test('checks statuses and notes', async () => {
        const { service } = setup();
        await assert.rejects(service.setStatus('r1', { status: 'closed' }, ADMIN), (e) => e.status === 400);
        await assert.rejects(service.setStatus('nope', { status: 'resolved' }, ADMIN), (e) => e.status === 404);
        await assert.rejects(service.addNote('r1', '   ', ADMIN), (e) => e.status === 400);
        await assert.rejects(service.addNote('r1', 5, ADMIN), (e) => e.status === 400);
        await assert.rejects(service.addNote('r1', 'x'.repeat(MAX_NOTE_LENGTH + 1), ADMIN), (e) => e.status === 400);
        await assert.rejects(service.addNote('nope', 'hi', ADMIN), (e) => e.status === 404);
        await assert.rejects(service.setStatus('r1', { status: 'resolved', note: 'x'.repeat(MAX_NOTE_LENGTH + 1) }, ADMIN), (e) => e.status === 400);
    });

    test('notes can be added and removed', async () => {
        const { firestore, service } = setup();
        await service.addNote('r1', 'First', ADMIN);
        const r = await service.addNote('r1', 'Second', { uid: 'admin2', email: 'b@wpa.org' });
        assert.deepEqual(r.admin_notes.map((n) => [n.id, n.text, n.by_email]), [['note1', 'First', 'admin@wpa.org'], ['note2', 'Second', 'b@wpa.org']]);
        assert.equal(summarize('r1', firestore.store.get('bug_reports/r1')).note_count, 2);
        const after = await service.removeNote('r1', 'note1', ADMIN);
        assert.deepEqual(after.admin_notes.map((n) => n.id), ['note2']);
        await assert.rejects(service.removeNote('r1', 'note1', ADMIN), (e) => e.status === 404);
    });

    test('deleting removes the report', async () => {
        const { firestore, service } = setup();
        await service.remove('r2');
        assert.equal(firestore.store.has('bug_reports/r2'), false);
        await assert.rejects(service.remove('r2'), (e) => e.status === 404);
    });
});

describe('bug report routes', () => {
    async function serve(getReports) {
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.admin = ADMIN; next(); });
        app.use('/api/bug-reports', createBugReportRouter(getReports));
        const server = await new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
        const base = `http://127.0.0.1:${server.address().port}/api/bug-reports`;
        const call = async (method, url, json) => {
            const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: json ? JSON.stringify(json) : undefined });
            return { status: res.status, body: await res.json() };
        };
        return { server, base, call };
    }

    test('list, open, triage, note and delete, only in the environment the page shows', async () => {
        const { firestore, service } = setup();
        const { server, base, call } = await serve(() => ({ service, env: 'dev' }));
        try {
            const list = await call('GET', base);
            assert.equal(list.status, 200);
            assert.deepEqual([list.body.env, list.body.reports.length, list.body.truncated], ['dev', 3, false]);
            assert.deepEqual(Object.keys(list.body.statuses), ['new', 'in_progress', 'resolved', 'wont_fix']);
            assert.deepEqual(Object.keys(list.body.categories), ['not_working', 'looks_wrong', 'crash', 'other']);

            const one = await call('GET', `${base}/r1`);
            assert.equal(one.body.sections.length, 6);
            assert.equal((await call('GET', `${base}/nope`)).status, 404);

            assert.equal((await call('POST', `${base}/r1/status`, { status: 'resolved', env: 'prod' })).status, 409, 'wrong env');
            assert.equal((await call('POST', `${base}/r1/status`, { status: 'resolved' })).status, 409, 'no env');
            assert.equal(firestore.store.get('bug_reports/r1').status, 'new');
            const resolved = await call('POST', `${base}/r1/status`, { status: 'resolved', note: 'Fixed in 3.0.2', env: 'dev' });
            assert.equal(resolved.status, 200);
            assert.deepEqual([resolved.body.status, resolved.body.history[0].by, resolved.body.admin_notes[0].text], ['resolved', 'admin1', 'Fixed in 3.0.2']);
            assert.equal((await call('POST', `${base}/r1/status`, { status: 'bogus', env: 'dev' })).status, 400);

            const noted = await call('POST', `${base}/r1/notes`, { text: 'Told the user', env: 'dev' });
            assert.equal(noted.body.admin_notes.length, 2);
            const noteId = noted.body.admin_notes[1].id;
            assert.equal((await call('DELETE', `${base}/r1/notes/${noteId}`, { env: 'prod' })).status, 409);
            assert.equal((await call('DELETE', `${base}/r1/notes/${noteId}`, { env: 'dev' })).body.admin_notes.length, 1);

            assert.equal((await call('DELETE', `${base}/r3`, { env: 'prod' })).status, 409);
            assert.equal(firestore.store.has('bug_reports/r3'), true);
            assert.equal((await call('DELETE', `${base}/r3`, { env: 'dev' })).status, 200);
            assert.equal(firestore.store.has('bug_reports/r3'), false);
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

describe('bug reports page helpers', () => {
    const reports = [
        { id: 'a', status: 'new', category: 'crash', description: 'Crashes on launch', user_name: 'Ada Lovelace', app_version: '3.0.1', platform: 'ios' },
        { id: 'b', status: 'in_progress', category: 'not_working', description: 'Audio stops', user_name: 'Bob Stone', app_version: '3.0.0', platform: 'android' },
        { id: 'c', status: 'resolved', category: 'crash', description: 'Crash in reader', user_name: 'Ada Lovelace', app_version: '3.0.0', platform: 'android' },
        { id: 'd', status: 'wont_fix', category: 'other', description: 'Make it purple', user_name: 'Cy', app_version: null, platform: null },
        { id: 'e', status: 'triaged', category: 'other', description: 'Set by hand', user_name: 'Dee' },
    ];
    const ids = (list) => list.map((r) => r.id);

    test('status tabs and counts', () => {
        assert.deepEqual(statusCounts(reports), { open: 2, new: 1, in_progress: 1, resolved: 1, wont_fix: 1, all: 5 });
        assert.deepEqual(ids(filterReports(reports)), ['a', 'b'], 'open by default');
        assert.deepEqual(ids(filterReports(reports, { status: 'all' })), ['a', 'b', 'c', 'd', 'e']);
        assert.deepEqual(ids(filterReports(reports, { status: 'resolved' })), ['c']);
    });

    test('category and search (every word must match)', () => {
        assert.deepEqual(ids(filterReports(reports, { status: 'all', category: 'crash' })), ['a', 'c']);
        assert.deepEqual(ids(filterReports(reports, { status: 'all', q: 'ada crash' })), ['a', 'c']);
        assert.deepEqual(ids(filterReports(reports, { status: 'all', q: 'ADA android' })), ['c']);
        assert.deepEqual(ids(filterReports(reports, { status: 'all', q: '3.0.0' })), ['b', 'c']);
        assert.deepEqual(ids(filterReports(reports, { status: 'open', q: 'reader' })), []);
    });

    test('the GitHub issue leaves out the email and push token', async () => {
        const { service } = setup();
        const report = await service.get('r1');
        const md = issueMarkdown(report, { categories: { not_working: 'Something isn’t working' }, env: 'prod' });
        assert.match(md, /^# The audio stops when I lock my phone\.\n/);
        assert.match(md, /\*\*Category:\*\* Something isn’t working/);
        assert.match(md, /\*\*Reported:\*\* 2026-11-30T14:15:02\.000Z \(prod\)/);
        assert.match(md, /`\/profile\/report-problem`/);
        assert.match(md, /\*\*FirebaseException\*\*/);
        assert.match(md, /<summary>Device<\/summary>/);
        assert.equal(md.includes('ada@example.com'), false);
        assert.equal(md.includes('push_token'), false);
        assert.equal(md.includes('fK3x9w'), false);
    });

    test('the reply email quotes the report', () => {
        const link = mailtoFor({ user_email: 'ada@example.com', user_name: 'Ada Lovelace', category: 'crash', description: 'Line 1\nLine 2', created_at: NOW }, { categories: { crash: 'The app crashed or froze' } });
        const url = new URL(link);
        assert.equal(decodeURIComponent(url.pathname), 'ada@example.com');
        const body = url.searchParams.get('body');
        assert.match(body, /^Hi Ada,/);
        assert.match(body, /\(the app crashed or froze\)/);
        assert.match(body, /> Line 1\n> Line 2/);
        assert.equal(mailtoFor({ user_email: '', description: 'x' }), null);
    });
});
