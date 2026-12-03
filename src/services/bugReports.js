// Problems reported from the app (Profile → Report a Problem), in the
// `bug_reports` collection. The app creates each report with `status: 'new'`
// and never reads it again (schema: wpa-be-app docs/firestore/bug_reports.md):
//
//   user_id, user_snippet            who sent it: the standard snippet
//                                    { first_name, last_name, thumbnail },
//                                    kept current by the backend. The email is
//                                    read from users/{uid}. Older reports have
//                                    user_name / user_email instead
//   category                         not_working | looks_wrong | crash | other
//   description                      what happened, in the user's words
//   summary                          one line: app version, device and OS
//   status                           'new' when sent
//   created_at                       server time
//   app, device, display, accessibility, locale, notifications, account, session
//                                    diagnostics maps (a missing detail has a
//                                    `<name>_error` string instead; a failed
//                                    section is { error })
//
// The console adds its own fields (the app ignores them):
//
//   status                           new | in_progress | resolved | wont_fix
//   history: [{ at, by, by_email, from, to }]        status changes
//   admin_notes: [{ id, text, at, by, by_email }]    notes for other admins
//   updated_at, updated_by
//
// `at` values are Timestamps written by the server (Firestore doesn't allow
// server timestamps inside arrays). Push tokens are never sent to the browser
// in full.

import { maskToken } from './userAdminService.js';
import { reporterName } from './userSnippets.js';

export const BUG_REPORTS_COLLECTION = 'bug_reports';
/** Most recent reports the console loads. */
export const LIST_LIMIT = 500;
export const MAX_NOTE_LENGTH = 2000;

export const BUG_STATUSES = {
    new: { label: 'New', open: true },
    in_progress: { label: 'In progress', open: true },
    resolved: { label: 'Resolved', open: false },
    wont_fix: { label: 'Won’t fix', open: false },
};

/** The app's labels (wpa-be-app report_problem_page.dart). */
export const BUG_CATEGORIES = {
    not_working: 'Something isn’t working',
    looks_wrong: 'Something looks wrong',
    crash: 'The app crashed or froze',
    other: 'Something else',
};

/** Diagnostics sections in the order and with the titles the app shows them. */
export const BUG_SECTIONS = [
    ['app', 'App'],
    ['device', 'Device'],
    ['display', 'Screen'],
    ['accessibility', 'Accessibility'],
    ['locale', 'Language & time'],
    ['notifications', 'Notifications'],
    ['account', 'Account'],
    ['session', 'Recent activity'],
];
const SECTION_KEYS = new Set(BUG_SECTIONS.map(([key]) => key));
/** Top-level maps that aren't diagnostics. */
const NOT_SECTIONS = new Set(['user_snippet']);

export class BugReportError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

const millis = (value) => value?.toMillis?.() ?? null;
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && !value.toMillis;

/** A stored value as JSON: Timestamps become ISO strings, nested maps and lists are converted too. */
export function plain(value) {
    if (value?.toMillis) return new Date(value.toMillis()).toISOString();
    if (Array.isArray(value)) return value.map(plain);
    if (isMap(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
    return value;
}

/** A diagnostics section for the browser, with the push token masked. */
function section(key, value) {
    const data = plain(value);
    if (key === 'notifications' && isMap(data) && typeof data.push_token === 'string') {
        return { ...data, push_token: maskToken(data.push_token) };
    }
    return data;
}

const actorOf = (actor) => ({ by: actor?.uid ?? null, by_email: actor?.email ?? null });
const entry = (item) => ({ ...item, at: millis(item.at) });

/** The list view of a report. */
export function summarize(id, data) {
    const app = isMap(data.app) ? data.app : {};
    const device = isMap(data.device) ? data.device : {};
    const errors = isMap(data.session) && Array.isArray(data.session.recent_errors) ? data.session.recent_errors.length : 0;
    return {
        id,
        user_id: data.user_id ?? null,
        user_name: reporterName(data),
        // Only older reports carry it; the detail view adds it from users/{uid}.
        user_email: typeof data.user_email === 'string' ? data.user_email : '',
        category: data.category ?? 'other',
        description: typeof data.description === 'string' ? data.description : '',
        summary: typeof data.summary === 'string' ? data.summary : '',
        status: data.status ?? 'new',
        created_at: millis(data.created_at),
        updated_at: millis(data.updated_at),
        platform: typeof device.platform === 'string' ? device.platform : null,
        app_version: typeof app.version === 'string' ? app.version : null,
        environment: typeof app.environment === 'string' ? app.environment : null,
        note_count: Array.isArray(data.admin_notes) ? data.admin_notes.length : 0,
        error_count: errors,
    };
}

export class BugReportService {
    /**
     * @param {import('firebase-admin').firestore.Firestore} firestore
     * @param {{ serverTimestamp: () => unknown, timestamp: (millis: number) => unknown, now?: () => number, newId?: () => string }} options
     */
    constructor(firestore, { serverTimestamp, timestamp, now = () => Date.now(), newId = () => firestore.collection(BUG_REPORTS_COLLECTION).doc().id }) {
        this.firestore = firestore;
        this.serverTimestamp = serverTimestamp;
        this.timestamp = timestamp;
        this.now = now;
        this.newId = newId;
    }

    #ref(id) {
        if (typeof id !== 'string' || !id || id.includes('/')) throw new BugReportError('Unknown report', 404);
        return this.firestore.collection(BUG_REPORTS_COLLECTION).doc(id);
    }

    /** The most recent reports (newest first): { reports, truncated }. */
    async list() {
        const snapshot = await this.firestore.collection(BUG_REPORTS_COLLECTION)
            .orderBy('created_at', 'desc')
            .limit(LIST_LIMIT)
            .get();
        return {
            reports: snapshot.docs.map((doc) => summarize(doc.id, doc.data())),
            truncated: snapshot.docs.length >= LIST_LIMIT,
        };
    }

    /** One report with everything in it, plus whether the reporter still has a profile. */
    async get(id) {
        const doc = await this.#ref(id).get();
        if (!doc.exists) throw new BugReportError('This report no longer exists', 404);
        return this.#detail(doc.id, doc.data());
    }

    async #detail(id, data) {
        let reporter = null;
        if (typeof data.user_id === 'string' && data.user_id && !data.user_id.includes('/')) {
            const profile = await this.firestore.collection('users').doc(data.user_id).get();
            const p = profile.exists ? profile.data() : null;
            reporter = p
                ? { exists: true, name: `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim(), email: p.email ?? null }
                : { exists: false };
        }
        const known = BUG_SECTIONS.filter(([key]) => data[key] !== undefined);
        const others = Object.keys(data)
            .filter((key) => !SECTION_KEYS.has(key) && !NOT_SECTIONS.has(key) && isMap(data[key]))
            .map((key) => [key, key]);
        const summary = summarize(id, data);
        return {
            ...summary,
            user_email: summary.user_email || reporter?.email || '',
            reporter,
            sections: [...known, ...others].map(([key, title]) => ({ key, title, data: section(key, data[key]) })),
            history: (Array.isArray(data.history) ? data.history : []).map(entry),
            admin_notes: (Array.isArray(data.admin_notes) ? data.admin_notes : []).map(entry),
        };
    }

    /** Runs `change(data)` on the report in a transaction and writes what it returns. */
    async #change(id, change) {
        const ref = this.#ref(id);
        return this.firestore.runTransaction(async (tx) => {
            const doc = await tx.get(ref);
            if (!doc.exists) throw new BugReportError('This report no longer exists', 404);
            const data = doc.data();
            const patch = change(data);
            if (patch) tx.update(ref, patch);
            return { ...data, ...patch };
        }).then((data) => this.#detail(id, data));
    }

    #note(text, actor) {
        if (typeof text !== 'string') throw new BugReportError('The note must be text');
        const trimmed = text.trim();
        if (!trimmed) throw new BugReportError('The note is empty');
        if (trimmed.length > MAX_NOTE_LENGTH) throw new BugReportError(`A note can be at most ${MAX_NOTE_LENGTH} characters`);
        return { id: this.newId(), text: trimmed, at: this.timestamp(this.now()), ...actorOf(actor) };
    }

    /**
     * Moves a report to `status`, recording who did it. `note` (optional) is
     * added to its notes in the same write. Setting the status it already has
     * changes nothing (apart from adding the note).
     */
    async setStatus(id, { status, note } = {}, actor = null) {
        if (!BUG_STATUSES[status]) throw new BugReportError(`status must be one of ${Object.keys(BUG_STATUSES).join(', ')}`);
        const withNote = note !== undefined && note !== null && note !== '' ? this.#note(note, actor) : null;
        return this.#change(id, (data) => {
            const from = data.status ?? 'new';
            if (from === status && !withNote) return null;
            const patch = { updated_at: this.serverTimestamp(), updated_by: actor?.uid ?? null };
            if (from !== status) {
                patch.status = status;
                patch.history = [...(Array.isArray(data.history) ? data.history : []), { at: this.timestamp(this.now()), ...actorOf(actor), from, to: status }];
            }
            if (withNote) patch.admin_notes = [...(Array.isArray(data.admin_notes) ? data.admin_notes : []), withNote];
            return patch;
        });
    }

    /** Adds a note for other admins (never shown in the app). */
    async addNote(id, text, actor = null) {
        const note = this.#note(text, actor);
        return this.#change(id, (data) => ({
            admin_notes: [...(Array.isArray(data.admin_notes) ? data.admin_notes : []), note],
            updated_at: this.serverTimestamp(),
            updated_by: actor?.uid ?? null,
        }));
    }

    /** Removes a note. Admins can remove any note (e.g. one with a typo or personal details). */
    async removeNote(id, noteId, actor = null) {
        return this.#change(id, (data) => {
            const notes = Array.isArray(data.admin_notes) ? data.admin_notes : [];
            if (!notes.some((n) => n.id === noteId)) throw new BugReportError('This note no longer exists', 404);
            return { admin_notes: notes.filter((n) => n.id !== noteId), updated_at: this.serverTimestamp(), updated_by: actor?.uid ?? null };
        });
    }

    /** Deletes a report for good (e.g. spam, or one sent by mistake). */
    async remove(id) {
        const ref = this.#ref(id);
        const doc = await ref.get();
        if (!doc.exists) throw new BugReportError('This report no longer exists', 404);
        await ref.delete();
    }
}
