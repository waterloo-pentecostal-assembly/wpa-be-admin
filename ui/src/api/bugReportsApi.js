// Client for the bug report endpoints (src/routes/bugReportRoutes.js).
// Every request carries the signed-in admin's ID token. Writes name the
// environment the page shows (`env`); the server refuses them if it switched.
import { authed } from './usersApi';

const BASE = '/api/bug-reports';
const url = (id, action = '') => `${BASE}/${encodeURIComponent(id)}${action}`;

/** { env, statuses, categories, sections, maxNote, reports: [summary], truncated }, newest first. */
export const listBugReports = () => authed(BASE);

/** One report: its summary fields plus reporter, sections, history and admin_notes. */
export const getBugReport = (id) => authed(url(id));

export const setBugReportStatus = (id, status, env, note) => authed(url(id, '/status'), { method: 'POST', json: { status, note, env } });

export const addBugReportNote = (id, text, env) => authed(url(id, '/notes'), { method: 'POST', json: { text, env } });

export const removeBugReportNote = (id, noteId, env) => authed(url(id, `/notes/${encodeURIComponent(noteId)}`), { method: 'DELETE', json: { env } });

export const deleteBugReport = (id, env) => authed(url(id), { method: 'DELETE', json: { env } });
