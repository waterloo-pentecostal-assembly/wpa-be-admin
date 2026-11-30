import express from 'express';
import { BUG_CATEGORIES, BUG_SECTIONS, BUG_STATUSES, BugReportError, MAX_NOTE_LENGTH } from '../services/bugReports.js';

/**
 * Problems reported from the app (selected environment). Mount at
 * `/api/bug-reports` behind the admin check.
 *
 *   GET    /                    -> { env, statuses, categories, sections, maxNote, reports: [summary], truncated }
 *   GET    /:id                 -> the report with its diagnostics, history and notes
 *   POST   /:id/status          { status, note?, env } -> the report
 *   POST   /:id/notes           { text, env } -> the report
 *   DELETE /:id/notes/:noteId   { env } -> the report
 *   DELETE /:id                 { env }
 *
 * Writes must name the environment the page is showing (`env`), so a switch
 * made in another tab can't send them to the other project (409).
 *
 * @param {() => { service: import('../services/bugReports.js').BugReportService|null, env: string }} getReports
 */
export function createBugReportRouter(getReports) {
    const router = express.Router();

    const handle = (handler, { action = null } = {}) => async (req, res) => {
        const { service, env } = getReports();
        if (!service) return res.status(503).json({ error: 'Bug reports are not available for the selected environment' });
        try {
            if (action && req.body?.env !== env) {
                throw new BugReportError(`The server is now working on ${env}, not ${req.body?.env ?? 'the environment this page shows'}. Reload the page.`, 409);
            }
            const actor = req.admin ? { uid: req.admin.uid, email: req.admin.email ?? null } : null;
            const result = await handler(service, req, { env, actor });
            if (action) console.log(`[bug-reports] ${actor?.email ?? 'unknown'} ${action} ${req.params.id} (${env})`);
            return res.json(result ?? { success: true });
        } catch (error) {
            if (error instanceof BugReportError) return res.status(error.status).json({ error: error.message });
            console.error('Bug reports error:', error);
            return res.status(500).json({ error: error.message || 'Bug reports error' });
        }
    };

    router.get('/', handle(async (service, req, { env }) => ({
        env,
        statuses: BUG_STATUSES,
        categories: BUG_CATEGORIES,
        sections: BUG_SECTIONS,
        maxNote: MAX_NOTE_LENGTH,
        ...(await service.list()),
    })));
    router.get('/:id', handle((service, req) => service.get(req.params.id)));
    router.post('/:id/status', handle(
        (service, req, { actor }) => service.setStatus(req.params.id, { status: req.body?.status, note: req.body?.note }, actor),
        { action: 'set status of' },
    ));
    router.post('/:id/notes', handle((service, req, { actor }) => service.addNote(req.params.id, req.body?.text, actor), { action: 'added a note to' }));
    router.delete('/:id/notes/:noteId', handle(
        (service, req, { actor }) => service.removeNote(req.params.id, req.params.noteId, actor),
        { action: 'removed a note from' },
    ));
    router.delete('/:id', handle(async (service, req) => { await service.remove(req.params.id); }, { action: 'deleted' }));

    return router;
}
