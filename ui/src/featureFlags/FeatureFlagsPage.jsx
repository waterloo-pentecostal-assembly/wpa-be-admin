import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, Check, Info, Loader2, MoreHorizontal, Pencil, Plus, RefreshCw, ToggleRight, Trash2, UserSearch, X } from 'lucide-react';
import Header from '../components/Header';
import ConfirmModal from '../components/ConfirmModal';
import { Dialog, Toasts } from '../seriesBuilder/ui';
import { Avatar, Badge, RelativeTime } from '../users/shared';
import { useEnv } from '../contexts/EnvContext';
import { checkFlag, deleteFlag, listFlags, setFlagEnabled } from '../api/featureFlagsApi';
import FlagEditor from './FlagEditor';
import FlagUserPicker from './FlagUserPicker';
import { audienceSummary, minVersionError, reasonText } from './flagRules';

// Feature flags (selected environment): release app features to everyone or
// some users, and switch them off, without an app release. The app listens to
// feature_flags/{key}, so a save reaches open apps within seconds. Spec:
// wpa-be-app docs/specs/admin_feature_flags.md; contract:
// wpa-be-app docs/firestore/feature_flags.md.

function useToasts() {
    const [toasts, setToasts] = useState([]);
    const nextId = useRef(0);
    const dismiss = useCallback((id) => setToasts((list) => list.filter((t) => t.id !== id)), []);
    const toast = useCallback((message, tone = 'info') => {
        const id = ++nextId.current;
        setToasts((list) => [...list, { id, message, tone }]);
        setTimeout(() => dismiss(id), tone === 'error' ? 8000 : 5000);
    }, [dismiss]);
    return { toasts, toast, dismiss };
}

const onOff = (on) => (on ? 'on' : 'off');

function Switch({ on, onClick, disabled, label }) {
    return (
        <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={label}
            title={label}
            disabled={disabled}
            onClick={onClick}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-40 ${on ? 'bg-emerald-500' : 'bg-gray-300'}`}
        >
            <span className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-5' : 'translate-x-0.5'}`} />
        </button>
    );
}

function CheckDialog({ flag, onClose }) {
    const [user, setUser] = useState(null);
    const [appVersion, setAppVersion] = useState('');
    const [checkedVersion, setCheckedVersion] = useState(null);
    const [result, setResult] = useState(null);
    const [error, setError] = useState(null);
    const [checking, setChecking] = useState(false);
    const versionError = minVersionError(appVersion);

    const run = async (picked, version = appVersion) => {
        setUser(picked);
        setResult(null);
        setError(null);
        setChecking(true);
        setCheckedVersion(version.trim());
        try {
            setResult(await checkFlag(flag.key, picked.uid, version));
        } catch (e) {
            setError(e.message);
        } finally {
            setChecking(false);
        }
    };

    const name = result?.name || user?.name || user?.uid;
    const stale = user && !checking && checkedVersion !== appVersion.trim();
    return (
        <Dialog title={`Check a user: ${flag.label}`} eyebrow="Feature flag" onClose={onClose} width="max-w-lg">
            <div className="space-y-4">
                <p className="text-sm text-gray-600">Find out whether someone gets this feature in the app right now, and why.</p>
                <div>
                    <label className="label" htmlFor="check-app-version">Their app version{flag.minAppVersion ? '' : ' (optional)'}</label>
                    <div className="flex items-center gap-2">
                        <input
                            id="check-app-version"
                            className={`input w-40 font-mono ${versionError ? 'border-red-400' : ''}`}
                            value={appVersion}
                            placeholder="e.g. 3.2.0"
                            onChange={(e) => setAppVersion(e.target.value)}
                        />
                        {stale && <button className="btn btn-secondary btn-sm" onClick={() => run(user)}><RefreshCw size={13} /> Check again</button>}
                    </div>
                    <p className="mt-1 text-xs text-gray-500">
                        {flag.minAppVersion
                            ? <>This flag needs app <span className="font-mono">{flag.minAppVersion}</span> or later. The version is on the user’s Profile screen.</>
                            : 'Only matters when the flag has a minimum app version.'}
                        {versionError && <span className="text-amber-700"> The app can’t read this version, so it would be treated as too old.</span>}
                    </p>
                </div>
                <FlagUserPicker single onPick={(picked) => run(picked)} autoFocus placeholder="Search for the user to check…" />
                {user && (
                    <div className="rounded-lg border border-gray-200 p-3">
                        <div className="flex items-center gap-2">
                            <Avatar user={user} size="h-7 w-7 text-[10px]" />
                            <span className="text-sm font-semibold text-ink">{user.name || user.uid}</span>
                            {user.email && <span className="truncate text-xs text-gray-500">{user.email}</span>}
                        </div>
                        {checking && <p className="mt-2 flex items-center gap-2 text-sm text-gray-500"><Loader2 size={14} className="animate-spin" /> Checking…</p>}
                        {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
                        {result && (
                            <p className={`mt-2 flex items-start gap-2 text-sm ${result.enabled ? 'text-emerald-700' : 'text-gray-700'}`}>
                                {result.enabled ? <Check size={16} className="mt-0.5 shrink-0" /> : <X size={16} className="mt-0.5 shrink-0 text-red-500" />}
                                <span>
                                    <span className="font-semibold">{name}</span> {result.enabled ? 'gets' : 'doesn’t get'} {flag.label} — {reasonText(result)}
                                </span>
                            </p>
                        )}
                    </div>
                )}
            </div>
        </Dialog>
    );
}

function Overflow({ items }) {
    const [open, setOpen] = useState(false);
    const ref = useRef(null);
    useEffect(() => {
        if (!open) return undefined;
        const close = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
        document.addEventListener('mousedown', close);
        return () => document.removeEventListener('mousedown', close);
    }, [open]);
    if (!items.length) return null;
    return (
        <div className="relative" ref={ref}>
            <button className="icon-btn" title="More" onClick={() => setOpen((o) => !o)}><MoreHorizontal size={16} /></button>
            {open && (
                <div className="absolute right-0 z-20 mt-1 w-44 overflow-hidden rounded-lg border border-gray-200 bg-white py-1 shadow-lg">
                    {items.map(({ label, icon, onClick, danger }) => {
                        const Icon = icon;
                        return (
                        <button
                            key={label}
                            className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm ${danger ? 'text-red-600 hover:bg-red-50' : 'text-gray-700 hover:bg-gray-50'}`}
                            onClick={() => { setOpen(false); onClick(); }}
                        >
                            <Icon size={14} /> {label}
                        </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

/** The first five users as avatars (+N), with a count of ids that no longer exist. */
function UserStack({ users }) {
    const staleCount = users.filter((u) => u.missing).length;
    if (!users.length) return <p className="mt-0.5 text-gray-400">None</p>;
    return (
        <>
            <div className="mt-1 flex items-center">
                {users.slice(0, 5).map((u) => (
                    <span key={u.uid} className="-ml-1.5 first:ml-0 rounded-full ring-2 ring-gray-50" title={u.missing ? `Unknown user ${u.uid}` : u.name}>
                        {u.missing
                            ? <span className="flex h-7 w-7 items-center justify-center rounded-full bg-red-100 text-[10px] font-bold text-red-600">?</span>
                            : <Avatar user={u} size="h-7 w-7 text-[10px]" />}
                    </span>
                ))}
                {users.length > 5 && <span className="ml-1.5 text-xs text-gray-500">+{users.length - 5}</span>}
            </div>
            {staleCount > 0 && <p className="mt-1 text-xs text-red-600">{staleCount} no longer exist{staleCount === 1 ? 's' : ''}</p>}
        </>
    );
}

function FlagCard({ flag, usersByUid, disabled, onEdit, onToggle, onCheck, onDelete }) {
    const resolve = (uid) => usersByUid.get(uid) ?? { uid, missing: true };
    const listed = flag.userIds.map(resolve);
    const blocked = (flag.blockedUserIds ?? []).map(resolve);
    const restricted = blocked.length > 0 || !!flag.minAppVersion;
    return (
        <section className="card card-body space-y-3">
            <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-lg font-bold text-ink">{flag.label}</h2>
                        {flag.known && <code className="font-mono text-xs text-gray-500">{flag.key}</code>}
                        {!flag.configured ? <Badge tone="amber">Not configured</Badge>
                            : flag.invalid ? <Badge tone="red" title={flag.invalid}>Ignored by the app</Badge>
                                : flag.enabled ? <Badge tone="green">On</Badge> : <Badge tone="gray">Off</Badge>}
                        {!flag.known && (
                            <span className="rounded-full px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-gray-500 ring-1 ring-inset ring-gray-300" title="Not in this portal's KNOWN_FLAGS; the app may not read it">Unknown to this portal</span>
                        )}
                    </div>
                    <p className="mt-1 text-sm font-semibold text-gray-800">
                        {flag.configured ? flag.summary : `Not configured — app default: ${onOff(flag.defaultEnabled)}`}
                    </p>
                    {flag.description && <p className="mt-0.5 text-sm text-gray-500">{flag.description}</p>}
                    {flag.invalid && (
                        <p className="mt-1 flex items-start gap-1.5 text-xs text-red-700">
                            <AlertTriangle size={13} className="mt-px shrink-0" /> {flag.invalid}. The app skips this document, so the default ({onOff(flag.defaultEnabled)}) applies. Save it from the editor to fix it.
                        </p>
                    )}
                    {flag.configured && (
                        <p className="mt-1 text-xs text-gray-400">
                            Updated <RelativeTime iso={flag.updatedAt ? new Date(flag.updatedAt).toISOString() : null} empty="at an unknown time" />
                            {flag.updatedBy && <> by {flag.updatedBy.name || flag.updatedBy.uid}</>}
                        </p>
                    )}
                </div>
                {flag.configured && (
                    <Switch
                        on={flag.enabled && !flag.invalid}
                        disabled={disabled || !!flag.invalid}
                        label={flag.enabled ? `Turn ${flag.label} off for everyone` : `Turn ${flag.label} on`}
                        onClick={onToggle}
                    />
                )}
            </div>

            {flag.configured && !flag.invalid && (
                <button className="grid w-full grid-cols-1 gap-3 rounded-lg bg-gray-50 p-3 text-left text-sm hover:bg-gray-100 sm:grid-cols-3" onClick={onEdit} disabled={disabled} title="Edit the audience">
                    <div>
                        <p className="section-label">Admins</p>
                        <p className="mt-0.5 text-gray-800">{flag.admins ? 'Yes, all admins' : 'No'}</p>
                    </div>
                    <div>
                        <p className="section-label">Rollout</p>
                        <div className="mt-1.5 flex items-center gap-2">
                            <div className="h-2 flex-1 overflow-hidden rounded-full bg-gray-200">
                                <div className="h-full rounded-full bg-brand" style={{ width: `${flag.rolloutPercentage}%` }} />
                            </div>
                            <span className="w-10 text-right text-gray-800">{flag.rolloutPercentage}%</span>
                        </div>
                    </div>
                    <div>
                        <p className="section-label">Users ({listed.length})</p>
                        <UserStack users={listed} />
                    </div>
                    {restricted && (
                        <>
                            <div>
                                <p className="section-label">Minimum app version</p>
                                <p className="mt-0.5 font-mono text-gray-800">{flag.minAppVersion ?? <span className="font-sans text-gray-400">Any</span>}</p>
                            </div>
                            <div className="sm:col-span-2">
                                <p className="section-label">Blocked ({blocked.length})</p>
                                <UserStack users={blocked} />
                            </div>
                        </>
                    )}
                </button>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                    <button className={`btn btn-sm ${flag.configured ? 'btn-secondary' : 'btn-primary'}`} onClick={onEdit} disabled={disabled}>
                        {flag.configured ? <><Pencil size={13} /> Edit</> : <><Plus size={13} /> Configure</>}
                    </button>
                    <button className="btn btn-secondary btn-sm" onClick={onCheck}><UserSearch size={13} /> Check a user</button>
                </div>
                <Overflow items={flag.configured ? [{ label: 'Delete', icon: Trash2, onClick: onDelete, danger: true }] : []} />
            </div>
        </section>
    );
}

export default function FeatureFlagsPage() {
    const { env } = useEnv();
    const [data, setData] = useState(null); // { env, flags, users, knownFlags }
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const [editing, setEditing] = useState(null); // a Flag, or { new: true }
    const [toggling, setToggling] = useState(null); // a Flag to switch
    const [checking, setChecking] = useState(null);
    const [deleting, setDeleting] = useState(null);
    const [busy, setBusy] = useState(false);
    const { toasts, toast, dismiss } = useToasts();

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            setData(await listFlags());
        } catch (e) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    }, []);
    useEffect(() => { load(); }, [load, env]);

    const shownEnv = data?.env ?? env;
    const flags = data?.flags ?? [];
    const usersByUid = useMemo(() => new Map((data?.users ?? []).map((u) => [u.uid, u])), [data]);

    const act = async (action, success) => {
        setBusy(true);
        try {
            await action();
            toast(success);
        } catch (e) {
            toast(e.message, 'error');
            if (e.status === 409) setError(`${e.message} Use Refresh to reload.`);
        } finally {
            setBusy(false);
            load();
        }
    };

    const toggle = () => {
        const flag = toggling;
        setToggling(null);
        act(() => setFlagEnabled(flag.key, !flag.enabled, shownEnv), `${flag.label} is ${flag.enabled ? 'off for everyone' : 'on'}. Open apps update within seconds.`);
    };
    const remove = () => {
        const flag = deleting;
        setDeleting(null);
        act(() => deleteFlag(flag.key, shownEnv), `Deleted the ${flag.key} flag. The app default (${onOff(flag.defaultEnabled)}) applies.`);
    };

    const anyUnconfigured = flags.some((f) => !f.configured);

    return (
        <div className="min-h-screen bg-canvas flex flex-col">
            <Header
                title="Feature flags"
                subtitle="Release app features to everyone or to some users. Changes reach open apps within seconds."
                icon={ToggleRight}
                actions={(
                    <>
                        <button onClick={load} className="btn btn-secondary" title="Reload">
                            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                            <span>Refresh</span>
                        </button>
                        <button className="btn btn-primary" onClick={() => setEditing({ new: true })} disabled={!data || !!editing}>
                            <Plus size={16} /> New flag
                        </button>
                    </>
                )}
            />

            <main className="flex-1 w-full max-w-3xl mx-auto px-6 py-8 space-y-5">
                <p className={`alert ${shownEnv === 'prod' ? 'border-red-200 bg-red-50 text-red-800' : 'border-brand-200 bg-brand-50 text-ink'}`}>
                    <Info size={16} className="mt-0.5 shrink-0" />
                    <span>These flags control the <strong>{shownEnv ?? 'unknown'}</strong> app.{shownEnv === 'prod' && ' Changes reach real users within seconds.'}</span>
                </p>
                {error && <p className="alert alert-error"><AlertCircle size={16} className="shrink-0" /> {error}</p>}

                {editing && (
                    <FlagEditor
                        key={editing.key ?? 'new'}
                        flag={editing.new ? null : editing}
                        flags={flags}
                        knownFlags={data?.knownFlags ?? []}
                        users={data?.users ?? []}
                        env={shownEnv}
                        onCancel={() => setEditing(null)}
                        onReload={() => { setEditing(null); load(); }}
                        onSaved={() => {
                            setEditing(null);
                            toast('Saved. Open apps update within seconds.');
                            load();
                        }}
                    />
                )}

                {!data && loading && <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 size={16} className="animate-spin" /> Loading flags…</p>}
                {data && !flags.length && <p className="card card-body text-sm text-gray-500">No flags yet. Use <strong>New flag</strong> to create one.</p>}
                {flags.map((flag) => (
                    <FlagCard
                        key={flag.key}
                        flag={flag}
                        usersByUid={usersByUid}
                        disabled={busy || !!editing}
                        onEdit={() => setEditing(flag)}
                        onToggle={() => setToggling(flag)}
                        onCheck={() => setChecking(flag)}
                        onDelete={() => setDeleting(flag)}
                    />
                ))}
                {anyUnconfigured && (
                    <p className="text-xs text-gray-500">Flags marked <em>Not configured</em> are features the app knows but that have no document in {shownEnv}; the app uses its default for them until you configure one.</p>
                )}
            </main>

            {toggling && (toggling.enabled ? (
                <ConfirmModal
                    title={`Turn off ${toggling.label} for everyone?`}
                    message="Users lose it within seconds. The audience is kept, so turning it back on restores it."
                    confirmText="Turn off"
                    isDangerous
                    onCancel={() => setToggling(null)}
                    onConfirm={toggle}
                />
            ) : (
                <ConfirmModal
                    title={`Turn on ${toggling.label}?`}
                    message={`Turn on ${toggling.label} for: ${audienceSummary({ ...toggling, enabled: true })}? Open apps update within seconds.`}
                    confirmText="Turn on"
                    onCancel={() => setToggling(null)}
                    onConfirm={toggle}
                />
            ))}

            {deleting && (
                <ConfirmModal
                    title={`Delete the ${deleting.key} flag?`}
                    message={`The app falls back to its default for this feature: ${onOff(deleting.defaultEnabled).toUpperCase()} for everyone. To stop it for now but keep the audience, turn the switch off instead.`}
                    confirmText="Delete"
                    isDangerous
                    onCancel={() => setDeleting(null)}
                    onConfirm={remove}
                />
            )}

            {checking && <CheckDialog flag={checking} onClose={() => setChecking(null)} />}

            <Toasts toasts={toasts} onDismiss={dismiss} />
        </div>
    );
}

