import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
    AlertCircle, AlertTriangle, Bug, Check, ChevronDown, Copy, Eye, Loader2, Mail, MessageSquare, Monitor, RefreshCw,
    Search, Smartphone, Trash2, User, X, Zap,
} from 'lucide-react';
import Header from '../components/Header';
import ConfirmModal from '../components/ConfirmModal';
import { useEnv } from '../contexts/EnvContext';
import {
    addBugReportNote, deleteBugReport, getBugReport, listBugReports, removeBugReportNote, setBugReportStatus,
} from '../api/bugReportsApi';
import { STATUS_FILTERS, filterReports, issueMarkdown, mailtoFor, statusCounts } from './reports';

// Problems reported from the app (Profile → Report a Problem) in the selected
// environment. Admins triage them (status), leave notes for each other, reply
// to the reporter by email, copy a GitHub issue, or delete spam. Labels come
// from the server (src/services/bugReports.js). The list, tab, category,
// search and open report are in the URL.

const FILTER_LABELS = { open: 'Open', all: 'All' };

const STATUS_TONE = {
    new: 'bg-amber-50 text-amber-700',
    in_progress: 'bg-brand-50 text-brand',
    resolved: 'bg-emerald-50 text-emerald-700',
    wont_fix: 'bg-gray-100 text-gray-500',
};

const CATEGORY_ICON = { not_working: AlertCircle, looks_wrong: Eye, crash: Zap, other: MessageSquare };
function CategoryIcon({ category, ...props }) {
    const Icon = CATEGORY_ICON[category] ?? Bug;
    return <Icon {...props} />;
}

const formatTime = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'unknown time');

function timeAgo(ms) {
    if (!ms) return '';
    const minutes = Math.round((Date.now() - ms) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.round(hours / 24);
    if (days < 30) return `${days} d ago`;
    return new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

function StatusChip({ status, statuses }) {
    return (
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase whitespace-nowrap ${STATUS_TONE[status] ?? 'bg-gray-100 text-gray-600'}`}>
            {statuses?.[status]?.label ?? status}
        </span>
    );
}

function PlatformIcon({ platform, ...props }) {
    return platform === 'ios' || platform === 'android' ? <Smartphone {...props} /> : <Monitor {...props} />;
}

function ReportRow({ report, statuses, categories, selected, onSelect }) {
    return (
        <li>
            <button
                onClick={onSelect}
                className={`flex w-full items-start gap-3 px-4 py-3 text-left transition-colors ${selected ? 'bg-brand-50' : 'hover:bg-gray-50'}`}
            >
                <CategoryIcon category={report.category} size={18} className={`mt-0.5 shrink-0 ${report.category === 'crash' ? 'text-red-500' : 'text-gray-400'}`} />
                <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-ink">{report.user_name || report.user_email || 'Unknown user'}</span>
                        <span className="shrink-0 text-xs text-gray-400" title={formatTime(report.created_at)}>{timeAgo(report.created_at)}</span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-sm text-gray-600">{report.description || '(no description)'}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
                        <StatusChip status={report.status} statuses={statuses} />
                        <span>{categories[report.category] ?? report.category}</span>
                        {report.app_version && <span>v{report.app_version}</span>}
                        {report.platform && <span className="flex items-center gap-0.5"><PlatformIcon platform={report.platform} size={11} />{report.platform}</span>}
                        {report.error_count > 0 && <span className="text-red-600">{report.error_count} error{report.error_count === 1 ? '' : 's'}</span>}
                        {report.note_count > 0 && <span className="flex items-center gap-0.5"><MessageSquare size={11} />{report.note_count}</span>}
                    </div>
                </div>
            </button>
        </li>
    );
}

/** A diagnostics value: text, a nested map, or a list. */
function Value({ value }) {
    if (value === null || value === undefined) return <span className="text-gray-400">—</span>;
    if (typeof value === 'boolean') return <span>{value ? 'yes' : 'no'}</span>;
    if (Array.isArray(value)) {
        if (!value.length) return <span className="text-gray-400">none</span>;
        if (value.every((v) => typeof v !== 'object' || v === null)) return <span>{value.join(', ')}</span>;
        return <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(value, null, 2)}</pre>;
    }
    if (typeof value === 'object') return <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(value, null, 2)}</pre>;
    return <span className="break-all">{String(value)}</span>;
}

function KeyValues({ data }) {
    if (!data || typeof data !== 'object') return <p className="text-sm"><Value value={data} /></p>;
    const entries = Object.entries(data);
    if (!entries.length) return <p className="text-sm text-gray-400">Nothing recorded.</p>;
    return (
        <dl className="grid grid-cols-[minmax(0,11rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            {entries.map(([key, value]) => (
                <React.Fragment key={key}>
                    <dt className={`truncate font-mono text-xs leading-5 ${key.endsWith('error') ? 'text-red-600' : 'text-gray-500'}`} title={key}>{key}</dt>
                    <dd className="min-w-0 text-gray-800"><Value value={value} /></dd>
                </React.Fragment>
            ))}
        </dl>
    );
}

/** The session section: recent screens and errors are shown as lists, the rest as key/values. */
function SessionSection({ data }) {
    if (!data || typeof data !== 'object') return <KeyValues data={data} />;
    const { recent_screens: screens, recent_errors: errors, ...rest } = data;
    return (
        <div className="space-y-4">
            <KeyValues data={rest} />
            {Array.isArray(errors) && (
                <div>
                    <p className="section-label mb-1.5">Recent errors ({errors.length})</p>
                    {errors.length ? (
                        <ul className="space-y-2">
                            {errors.map((e, i) => (
                                <li key={i} className="rounded-lg border border-red-100 bg-red-50/50 p-2.5 text-sm">
                                    <div className="flex flex-wrap items-baseline gap-x-2">
                                        <span className="font-semibold text-red-700">{e.type ?? 'Error'}</span>
                                        <span className="text-xs text-gray-500">{e.at ? formatTime(Date.parse(e.at)) : ''}</span>
                                    </div>
                                    <p className="mt-0.5 break-words text-gray-800">{e.message}</p>
                                    {e.stack && (
                                        <details className="mt-1">
                                            <summary className="cursor-pointer text-xs font-semibold text-gray-500">Stack</summary>
                                            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre text-[11px] leading-4 text-gray-700">{e.stack}</pre>
                                        </details>
                                    )}
                                </li>
                            ))}
                        </ul>
                    ) : <p className="text-sm text-gray-400">None.</p>}
                </div>
            )}
            {Array.isArray(screens) && (
                <div>
                    <p className="section-label mb-1.5">Recent screens, newest first ({screens.length})</p>
                    <ol className="space-y-0.5 text-sm">
                        {screens.map((s, i) => (
                            <li key={i} className="flex gap-3">
                                <span className="w-16 shrink-0 text-xs leading-5 text-gray-400">{s.at ? new Date(s.at).toLocaleTimeString(undefined, { timeStyle: 'short' }) : ''}</span>
                                <span className="break-all font-mono text-xs leading-5 text-gray-700">{s.location}</span>
                            </li>
                        ))}
                    </ol>
                </div>
            )}
        </div>
    );
}

function DiagnosticsSection({ section, defaultOpen }) {
    const [open, setOpen] = useState(defaultOpen);
    const failed = section.data && typeof section.data === 'object' && Object.keys(section.data).length === 1 && 'error' in section.data;
    return (
        <div className="border-t border-gray-100">
            <button className="flex w-full items-center justify-between px-5 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50" onClick={() => setOpen((o) => !o)}>
                <span className="flex items-center gap-2">{section.title}{failed && <span className="text-xs font-normal text-red-600">couldn’t be collected</span>}</span>
                <ChevronDown size={15} className={`text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
            </button>
            {open && (
                <div className="px-5 pb-4">
                    {section.key === 'session' ? <SessionSection data={section.data} /> : <KeyValues data={section.data} />}
                </div>
            )}
        </div>
    );
}

/** Status changes and notes, oldest first. */
function Activity({ report, statuses, onRemoveNote, busy }) {
    const items = [
        ...report.history.map((h) => ({ kind: 'status', key: `s-${h.at}-${h.to}`, ...h })),
        ...report.admin_notes.map((n) => ({ kind: 'note', key: `n-${n.id}`, ...n })),
    ].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    if (!items.length) return <p className="text-sm text-gray-400">No activity yet.</p>;
    return (
        <ul className="space-y-2.5">
            {items.map((item) => (
                <li key={item.key} className="text-sm">
                    <div className="flex items-baseline justify-between gap-2 text-xs text-gray-500">
                        <span><span className="font-semibold text-gray-700">{item.by_email ?? 'An admin'}</span>{item.kind === 'status' ? ' changed the status' : ' added a note'}</span>
                        <span className="flex shrink-0 items-center gap-1" title={formatTime(item.at)}>
                            {timeAgo(item.at)}
                            {item.kind === 'note' && (
                                <button className="icon-btn p-1 hover:bg-red-50 hover:text-red-600" title="Remove note" disabled={busy} onClick={() => onRemoveNote(item)}><X size={12} /></button>
                            )}
                        </span>
                    </div>
                    {item.kind === 'status' ? (
                        <div className="mt-0.5 flex items-center gap-1.5">
                            <StatusChip status={item.from} statuses={statuses} /><span className="text-gray-400">→</span><StatusChip status={item.to} statuses={statuses} />
                        </div>
                    ) : (
                        <p className="mt-0.5 whitespace-pre-wrap rounded-lg bg-gray-50 px-3 py-2 text-gray-800">{item.text}</p>
                    )}
                </li>
            ))}
        </ul>
    );
}

function ReportDetail({ id, meta, env, onChanged, onDeleted, onClose }) {
    const [report, setReport] = useState(null);
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState('');
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [copied, setCopied] = useState(false);
    const { statuses, categories, maxNote } = meta;

    useEffect(() => {
        let live = true;
        setReport(null);
        setError(null);
        setNote('');
        getBugReport(id).then((r) => live && setReport(r)).catch((e) => live && setError(e.message));
        return () => { live = false; };
    }, [id]);

    const run = async (action) => {
        setBusy(true);
        setError(null);
        try {
            const updated = await action();
            if (updated) { setReport(updated); onChanged(updated); }
            return true;
        } catch (e) {
            setError(e.message);
            return false;
        } finally {
            setBusy(false);
        }
    };

    const changeStatus = (status) => run(async () => {
        const updated = await setBugReportStatus(id, status, env, note.trim() || undefined);
        setNote('');
        return updated;
    });
    const saveNote = () => run(async () => {
        const updated = await addBugReportNote(id, note, env);
        setNote('');
        return updated;
    });
    const removeNote = (n) => run(() => removeBugReportNote(id, n.id, env));
    const remove = async () => {
        setConfirmDelete(false);
        if (await run(async () => { await deleteBugReport(id, env); return null; })) onDeleted(id);
    };
    const copyIssue = async () => {
        try {
            await navigator.clipboard.writeText(issueMarkdown(report, { categories, env }));
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        } catch (e) {
            setError(`Couldn’t copy: ${e.message}`);
        }
    };

    if (error && !report) {
        return (
            <section className="card card-body">
                <p className="alert alert-error"><AlertCircle size={16} className="shrink-0" /> {error}</p>
            </section>
        );
    }
    if (!report) {
        return <section className="card card-body flex items-center gap-2 text-sm text-gray-500"><Loader2 size={16} className="animate-spin" /> Loading report…</section>;
    }

    const mailto = mailtoFor(report, { categories });
    const reporterGone = report.reporter && !report.reporter.exists;
    const nameChanged = report.reporter?.exists && report.reporter.name && report.reporter.name !== report.user_name;

    return (
        <section className="card overflow-hidden">
            <div className="border-b border-gray-100 px-5 py-4">
                <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                            <CategoryIcon category={report.category} size={18} className={report.category === 'crash' ? 'text-red-500' : 'text-brand'} />
                            <h2 className="text-lg font-bold text-ink">{categories[report.category] ?? report.category}</h2>
                            <StatusChip status={report.status} statuses={statuses} />
                        </div>
                        <p className="mt-1 text-xs text-gray-500">
                            Reported {formatTime(report.created_at)}
                            {report.environment && report.environment !== 'prod' && <> · from a <span className="font-semibold">{report.environment}</span> build</>}
                            {' · '}<span className="font-mono">{report.id}</span>
                        </p>
                    </div>
                    <button className="icon-btn lg:hidden" title="Close" onClick={onClose}><X size={16} /></button>
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                    <span className="flex items-center gap-1.5 text-gray-700">
                        <User size={14} className="text-gray-400" />
                        <span className="font-semibold">{report.user_name || 'Unknown user'}</span>
                        {report.user_email && <span className="text-gray-500">{report.user_email}</span>}
                    </span>
                    {nameChanged && <span className="text-xs text-gray-500">now {report.reporter.name}</span>}
                    {reporterGone && <span className="text-xs text-amber-700">no longer has a profile</span>}
                    {report.user_id && !reporterGone && (
                        <Link className="btn btn-ghost-brand btn-sm" to={`/users?env=${env}&user=${encodeURIComponent(report.user_id)}`}>Open in User Manager</Link>
                    )}
                    {mailto && <a className="btn btn-ghost-brand btn-sm" href={mailto}><Mail size={13} /> Email</a>}
                </div>
            </div>

            <div className="space-y-4 px-5 py-4">
                <p className="whitespace-pre-wrap rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm leading-relaxed text-gray-900">{report.description}</p>
                {report.summary && <p className="text-xs text-gray-500">{report.summary}</p>}

                {error && <p className="alert alert-error"><AlertCircle size={16} className="shrink-0" /> {error}</p>}

                <div>
                    <p className="section-label mb-2">Status</p>
                    <div className="flex flex-wrap gap-2">
                        {Object.entries(statuses).map(([key, { label }]) => (
                            <button
                                key={key}
                                className={`btn btn-sm ${report.status === key ? 'btn-dark' : 'btn-secondary'}`}
                                disabled={busy || report.status === key}
                                onClick={() => changeStatus(key)}
                            >
                                {report.status === key && <Check size={13} />} {label}
                            </button>
                        ))}
                    </div>
                </div>

                <div>
                    <label className="section-label mb-2 block" htmlFor="bug-note">Note for other admins</label>
                    <textarea
                        id="bug-note"
                        className="input"
                        rows={2}
                        maxLength={maxNote}
                        value={note}
                        placeholder="e.g. Reproduced on iOS 18; fixed in 3.0.2. A note typed here is also saved when you change the status."
                        onChange={(e) => setNote(e.target.value)}
                    />
                    <div className="mt-2 flex justify-end">
                        <button className="btn btn-secondary btn-sm" disabled={busy || !note.trim()} onClick={saveNote}>
                            {busy ? <Loader2 size={13} className="animate-spin" /> : <MessageSquare size={13} />} Add note
                        </button>
                    </div>
                </div>

                <div>
                    <p className="section-label mb-2">Activity</p>
                    <Activity report={report} statuses={statuses} onRemoveNote={removeNote} busy={busy} />
                </div>

                <div className="flex flex-wrap justify-between gap-2 border-t border-gray-100 pt-4">
                    <button className="btn btn-secondary btn-sm" onClick={copyIssue}>
                        {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy as GitHub issue'}
                    </button>
                    <button className="btn btn-ghost btn-sm text-red-600 hover:bg-red-50 hover:text-red-700" disabled={busy} onClick={() => setConfirmDelete(true)}>
                        <Trash2 size={13} /> Delete
                    </button>
                </div>
            </div>

            {report.sections.length > 0 ? (
                <div>
                    <p className="section-label px-5 pb-2">Diagnostics</p>
                    {report.sections.map((s) => <DiagnosticsSection key={s.key} section={s} defaultOpen={s.key === 'session' || s.key === 'app'} />)}
                </div>
            ) : (
                <p className="border-t border-gray-100 px-5 py-4 text-sm text-gray-500">The app couldn’t collect any diagnostics for this report.</p>
            )}

            {confirmDelete && (
                <ConfirmModal
                    title="Delete this report?"
                    message={`The report from ${report.user_name || 'this user'} (${formatTime(report.created_at)}) and its notes will be deleted from ${env} for good. To keep a record, mark it Won’t fix instead.`}
                    confirmText="Delete"
                    isDangerous
                    onCancel={() => setConfirmDelete(false)}
                    onConfirm={remove}
                />
            )}
        </section>
    );
}

export default function BugReportsPage() {
    const { env } = useEnv();
    const [params, setParams] = useSearchParams();
    const status = STATUS_FILTERS.includes(params.get('status')) ? params.get('status') : 'open';
    const category = params.get('category') ?? '';
    const q = params.get('q') ?? '';
    const selected = params.get('report');

    const [search, setSearch] = useState(q);
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const [note, setNote] = useState(null);

    const update = useCallback((changes) => {
        setParams((current) => {
            const next = new URLSearchParams(current);
            for (const [key, value] of Object.entries(changes)) {
                if (value === null || value === '' || value === undefined) next.delete(key);
                else next.set(key, String(value));
            }
            return next;
        }, { replace: !('report' in changes) });
    }, [setParams]);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            setData(await listBugReports());
        } catch (e) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    }, []);
    useEffect(() => { load(); }, [load, env]);

    useEffect(() => {
        if (search.trim() === q) return undefined;
        const timer = setTimeout(() => update({ q: search.trim() }), 200);
        return () => clearTimeout(timer);
    }, [search, q, update]);

    const reports = useMemo(() => data?.reports ?? [], [data]);
    const counts = useMemo(() => statusCounts(reports), [reports]);
    const shown = useMemo(() => filterReports(reports, { status, category, q }), [reports, status, category, q]);
    const meta = { statuses: data?.statuses ?? {}, categories: data?.categories ?? {}, maxNote: data?.maxNote ?? 2000 };
    const shownEnv = data?.env ?? env;
    const tabLabel = (f) => FILTER_LABELS[f] ?? meta.statuses[f]?.label ?? f;

    // Keep the list in step with changes made in the detail panel.
    const onChanged = useCallback((updated) => {
        setNote(null);
        setData((d) => d && { ...d, reports: d.reports.map((r) => (r.id === updated.id ? { ...r, ...updated, sections: undefined } : r)) });
    }, []);
    const onDeleted = useCallback((id) => {
        setData((d) => d && { ...d, reports: d.reports.filter((r) => r.id !== id) });
        update({ report: null });
        setNote('Report deleted.');
    }, [update]);

    return (
        <div className="min-h-screen bg-canvas flex flex-col">
            <Header
                title="Bug Reports"
                subtitle={`Problems reported from the app${shownEnv ? ` in ${shownEnv}` : ''}`}
                icon={Bug}
                actions={(
                    <button onClick={load} className="btn btn-secondary" title="Reload">
                        <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                        <span>Refresh</span>
                    </button>
                )}
            />

            <main className="flex-1 w-full max-w-6xl mx-auto px-6 py-8 space-y-4">
                {error && <p className="alert alert-error"><AlertCircle size={16} className="shrink-0" /> {error}</p>}
                {note && <p className="alert alert-success">{note}</p>}
                {data?.truncated && (
                    <p className="alert border-amber-200 bg-amber-50 text-amber-800">
                        <AlertTriangle size={16} className="shrink-0" /> Only the {reports.length} most recent reports are loaded. Older ones aren’t counted or searched.
                    </p>
                )}

                <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-start">
                    <section className={`card overflow-hidden ${selected ? 'hidden lg:block' : ''}`}>
                        <div className="space-y-3 border-b border-gray-100 p-4">
                            <div className="flex flex-wrap gap-1.5">
                                {STATUS_FILTERS.map((f) => (
                                    <button
                                        key={f}
                                        className={`btn btn-sm ${status === f ? 'btn-dark' : 'btn-ghost'}`}
                                        onClick={() => update({ status: f === 'open' ? null : f })}
                                    >
                                        {tabLabel(f)} <span className={status === f ? 'text-white/70' : 'text-gray-400'}>{data ? counts[f] : ''}</span>
                                    </button>
                                ))}
                            </div>
                            <div className="flex gap-2">
                                <div className="relative flex-1">
                                    <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                                    <input
                                        className="input pl-9"
                                        value={search}
                                        placeholder="Search text, reporter, version…"
                                        onChange={(e) => setSearch(e.target.value)}
                                    />
                                </div>
                                <select className="input w-auto" value={category} onChange={(e) => update({ category: e.target.value })}>
                                    <option value="">All categories</option>
                                    {Object.entries(meta.categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                                </select>
                            </div>
                        </div>
                        {!data ? (
                            <p className="flex items-center gap-2 p-4 text-sm text-gray-500">{loading && <Loader2 size={16} className="animate-spin" />} {loading ? 'Loading…' : 'Couldn’t load reports.'}</p>
                        ) : shown.length ? (
                            <ul className="max-h-[calc(100vh-18rem)] divide-y divide-gray-100 overflow-y-auto">
                                {shown.map((r) => (
                                    <ReportRow
                                        key={r.id}
                                        report={r}
                                        statuses={meta.statuses}
                                        categories={meta.categories}
                                        selected={r.id === selected}
                                        onSelect={() => { setNote(null); update({ report: r.id }); }}
                                    />
                                ))}
                            </ul>
                        ) : (
                            <p className="p-6 text-center text-sm text-gray-500">
                                {reports.length ? 'No reports match.' : `No problems have been reported in ${shownEnv}.`}
                            </p>
                        )}
                    </section>

                    <div className={selected ? '' : 'hidden lg:block'}>
                        {selected && data ? (
                            <ReportDetail
                                key={selected}
                                id={selected}
                                meta={meta}
                                env={shownEnv}
                                onChanged={onChanged}
                                onDeleted={onDeleted}
                                onClose={() => update({ report: null })}
                            />
                        ) : (
                            <section className="card card-body text-center text-sm text-gray-500">
                                <Bug size={28} className="mx-auto mb-2 text-gray-300" />
                                Select a report to see what happened, the device it came from and the app’s recent errors.
                            </section>
                        )}
                    </div>
                </div>
            </main>
        </div>
    );
}
