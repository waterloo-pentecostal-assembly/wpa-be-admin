// Pure helpers for the Bug Reports page: filtering the list, counts per
// status, and the text for a GitHub issue or an email to the reporter.
// Reports are the server's summaries (src/services/bugReports.js summarize()).

/** Status filters shown as tabs: 'open' is new + in progress. */
export const STATUS_FILTERS = ['open', 'new', 'in_progress', 'resolved', 'wont_fix', 'all'];

const OPEN = new Set(['new', 'in_progress']);

/** Whether `report` is in the status filter `filter`. Unknown statuses only show under 'all'. */
export function inStatus(report, filter) {
    if (filter === 'all') return true;
    if (filter === 'open') return OPEN.has(report.status);
    return report.status === filter;
}

/** { open, new, in_progress, resolved, wont_fix, all } -> how many reports each tab has. */
export function statusCounts(reports) {
    return Object.fromEntries(STATUS_FILTERS.map((f) => [f, reports.filter((r) => inStatus(r, f)).length]));
}

/**
 * The reports matching the tab, category ('' = any) and search text, in
 * their original order. Every word of `q` must appear in the description,
 * reporter, summary, app version, platform or report ID.
 */
export function filterReports(reports, { status = 'open', category = '', q = '' } = {}) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return reports.filter((r) => {
        if (!inStatus(r, status)) return false;
        if (category && r.category !== category) return false;
        if (!words.length) return true;
        const haystack = [r.id, r.description, r.user_name, r.user_email, r.summary, r.app_version, r.platform, r.user_id]
            .filter(Boolean).join(' ').toLowerCase();
        return words.every((w) => haystack.includes(w));
    });
}

const fence = (text) => `\`\`\`\n${String(text).replace(/```/g, "'''")}\n\`\`\``;

/** One diagnostics value as text for the issue. */
function valueText(value) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
}

/**
 * Markdown for a GitHub issue about `report` (the server's detail view).
 * Leaves out the reporter's email and push token: issues may be public.
 */
export function issueMarkdown(report, { categories = {}, env = '' } = {}) {
    const firstLine = report.description.split('\n')[0].trim();
    const title = firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
    const lines = [
        `# ${title || 'Bug report'}`,
        '',
        `**Category:** ${categories[report.category] ?? report.category}`,
        `**Reported:** ${report.created_at ? new Date(report.created_at).toISOString() : 'unknown'}${env ? ` (${env})` : ''}`,
        `**Report ID:** \`${report.id}\``,
        report.summary ? `**Summary:** ${report.summary}` : null,
        '',
        '## What happened',
        '',
        fence(report.description),
    ].filter((l) => l !== null);
    const session = report.sections?.find((s) => s.key === 'session')?.data;
    if (Array.isArray(session?.recent_screens) && session.recent_screens.length) {
        lines.push('', '## Recent screens (newest first)', '');
        for (const s of session.recent_screens) lines.push(`- \`${s.location}\` at ${s.at ?? '?'}`);
    }
    if (Array.isArray(session?.recent_errors) && session.recent_errors.length) {
        lines.push('', '## Recent errors (newest first)', '');
        for (const e of session.recent_errors) {
            lines.push(`**${e.type ?? 'Error'}** at ${e.at ?? '?'}: ${e.message ?? ''}`, '', fence(e.stack ?? '(no stack)'), '');
        }
    }
    const skip = new Set(['session', 'account']);
    const diagnostics = (report.sections ?? []).filter((s) => !skip.has(s.key));
    if (diagnostics.length) {
        lines.push('', '## Diagnostics', '');
        for (const s of diagnostics) {
            lines.push('<details>', `<summary>${s.title}</summary>`, '');
            const entries = s.data && typeof s.data === 'object' ? Object.entries(s.data) : [['value', s.data]];
            for (const [k, v] of entries) {
                if (k === 'push_token') continue;
                lines.push(`- **${k}:** ${valueText(v)}`);
            }
            lines.push('', '</details>');
        }
    }
    return `${lines.join('\n').trimEnd()}\n`;
}

/** A mailto: link to reply to the reporter, quoting what they wrote. */
export function mailtoFor(report, { categories = {} } = {}) {
    const email = report.user_email || report.reporter?.email;
    if (!email) return null;
    const firstName = (report.user_name || '').split(' ')[0];
    const when = report.created_at ? new Date(report.created_at).toLocaleDateString(undefined, { dateStyle: 'long' }) : 'recently';
    const quoted = report.description.split('\n').map((l) => `> ${l}`).join('\n');
    const body = [
        `Hi${firstName ? ` ${firstName}` : ''},`,
        '',
        `Thanks for reporting a problem in the WPA app on ${when} (${(categories[report.category] ?? report.category).toLowerCase()}):`,
        '',
        quoted,
        '',
        '',
    ].join('\n');
    return `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent('Your WPA app problem report')}&body=${encodeURIComponent(body)}`;
}
