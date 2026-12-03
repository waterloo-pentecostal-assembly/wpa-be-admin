// Create or edit a feature flag: the key (create only), description, master
// switch, audiences and restrictions (blocked users, minimum app version). The "Who gets it" line uses the same rules as the
// server (flagRules.js). A save that takes the feature away from anyone asks
// first.
import React, { useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import ConfirmModal from '../components/ConfirmModal';
import { createFlag, updateFlag } from '../api/featureFlagsApi';
import FlagUserPicker from './FlagUserPicker';
import {
    KEY_PATTERN, MAX_DESCRIPTION, MAX_VERSION_LENGTH, PRESETS, audienceReductions, audienceSummary, minVersionError,
} from './flagRules';

const OTHER = '__other__';

/** The form's starting values for `flag` (null = a new flag). */
function initialValues(flag, knownFlags, freeKeys, usersByUid) {
    if (flag?.configured) {
        return {
            choice: flag.key,
            otherKey: '',
            description: flag.description,
            enabled: flag.enabled,
            admins: flag.admins,
            rolloutPercentage: flag.rolloutPercentage,
            users: flag.userIds.map((uid) => usersByUid.get(uid) ?? { uid, missing: true }),
            blocked: (flag.blockedUserIds ?? []).map((uid) => usersByUid.get(uid) ?? { uid, missing: true }),
            minAppVersion: flag.minAppVersion ?? '',
        };
    }
    // New: a known key without a document (Configure), or the first free one. Starts as "Admins only".
    const choice = flag?.key ?? freeKeys[0] ?? OTHER;
    return {
        choice,
        otherKey: '',
        description: knownFlags.find((f) => f.key === choice)?.description ?? '',
        enabled: true,
        admins: true,
        rolloutPercentage: 0,
        users: [],
        blocked: [],
        minAppVersion: '',
    };
}

export default function FlagEditor({ flag, flags, knownFlags, users, env, onCancel, onSaved, onReload }) {
    const creating = !flag?.configured;
    const usersByUid = useMemo(() => new Map(users.map((u) => [u.uid, u])), [users]);
    const configuredKeys = new Set(flags.filter((f) => f.configured).map((f) => f.key));
    const freeKeys = knownFlags.map((f) => f.key).filter((key) => !configuredKeys.has(key));
    const [values, setValues] = useState(() => initialValues(flag, knownFlags, freeKeys, usersByUid));
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null); // { message, status }
    const [confirming, setConfirming] = useState(null); // reductions to confirm

    const set = (changes) => setValues((v) => ({ ...v, ...changes }));
    const key = values.choice === OTHER ? values.otherKey.trim() : values.choice;
    const keyOk = KEY_PATTERN.test(key);
    const keyTaken = creating && configuredKeys.has(key);
    const spec = knownFlags.find((f) => f.key === key);
    const percentageOk = Number.isInteger(values.rolloutPercentage) && values.rolloutPercentage >= 0 && values.rolloutPercentage <= 100;
    const userIds = values.users.map((u) => u.uid);
    const blockedUserIds = values.blocked.map((u) => u.uid);
    const conflicting = values.users.filter((u) => blockedUserIds.includes(u.uid));
    const versionError = minVersionError(values.minAppVersion);
    const minAppVersion = values.minAppVersion.trim() || null;
    const preview = {
        configured: true, invalid: null, enabled: values.enabled, admins: values.admins, rolloutPercentage: values.rolloutPercentage,
        userIds, blockedUserIds, minAppVersion,
    };
    const nameOf = (uid) => usersByUid.get(uid)?.name || [...values.users, ...values.blocked].find((u) => u.uid === uid)?.name || uid;
    const ready = keyOk && !keyTaken && percentageOk && !versionError && !conflicting.length && values.description.length <= MAX_DESCRIPTION && !saving;

    const chooseKey = (choice) => {
        const known = knownFlags.find((f) => f.key === choice);
        // Swap in the known flag's description unless the admin typed their own.
        const typedOwn = values.description && !knownFlags.some((f) => f.description === values.description);
        set({ choice, ...(typedOwn ? {} : { description: known?.description ?? '' }) });
    };

    const applyPreset = (name) => set(PRESETS[name].values.userIds ? { ...PRESETS[name].values, users: [] } : PRESETS[name].values);

    const payload = () => ({
        enabled: values.enabled,
        rollout_percentage: values.rolloutPercentage,
        user_ids: userIds,
        admins: values.admins,
        blocked_user_ids: blockedUserIds,
        min_app_version: minAppVersion ?? '',
        description: values.description,
    });

    const save = async () => {
        setConfirming(null);
        setSaving(true);
        setError(null);
        try {
            const saved = creating ? await createFlag({ key, ...payload() }, env) : await updateFlag(key, payload(), env);
            onSaved(saved);
        } catch (e) {
            const missing = e.body?.missing ?? [];
            const mark = (list) => list.map((u) => (missing.includes(u.uid) ? { uid: u.uid, missing: true } : u));
            if (missing.length) set({ users: mark(values.users), blocked: mark(values.blocked) });
            setError({ message: e.message, status: e.status });
            setSaving(false);
        }
    };

    const requestSave = () => {
        // What the app does now: a configured flag as listed, or the feature's default.
        const before = flag ?? { configured: false, defaultEnabled: spec?.defaultEnabled ?? false };
        const lost = audienceReductions(before, preview, nameOf);
        if (lost.length) setConfirming(lost);
        else save();
    };

    const presetActive = (name) => Object.entries(PRESETS[name].values).every(([k, v]) => (k === 'userIds' ? userIds.length === 0 : values[k] === v));

    return (
        <section className="card card-body space-y-5">
            <div>
                <p className="eyebrow">{creating ? 'New flag' : 'Edit flag'}</p>
                <h3 className="card-title">{creating ? (flag ? `Configure ${flag.label}` : 'Create a feature flag') : flag.label}</h3>
                {!creating && <p className="font-mono text-xs text-gray-500">{flag.key}</p>}
            </div>

            {creating && !flag && (
                <div className="space-y-2">
                    <label className="label" htmlFor="flag-key">Feature</label>
                    <select id="flag-key" className="input" value={values.choice} onChange={(e) => chooseKey(e.target.value)}>
                        {knownFlags.filter((f) => freeKeys.includes(f.key)).map((f) => <option key={f.key} value={f.key}>{f.label} ({f.key})</option>)}
                        <option value={OTHER}>Other key…</option>
                    </select>
                    {values.choice === OTHER && (
                        <>
                            <input
                                className="input font-mono"
                                value={values.otherKey}
                                placeholder="e.g. prayer_wall"
                                onChange={(e) => set({ otherKey: e.target.value })}
                            />
                            {values.otherKey && !keyOk && <p className="text-xs text-red-600">Use snake_case: 2 to 50 lowercase letters, digits or underscores, starting with a letter.</p>}
                            {keyTaken && <p className="text-xs text-red-600">This flag already exists; edit it instead.</p>}
                            {keyOk && !keyTaken && !spec && (
                                <p className="flex items-start gap-1.5 text-xs text-amber-700"><AlertTriangle size={13} className="mt-px shrink-0" /> The app ignores keys it doesn’t know. Make sure an app version that reads this key is released.</p>
                            )}
                        </>
                    )}
                </div>
            )}

            <div>
                <label className="label" htmlFor="flag-description">Description</label>
                <textarea
                    id="flag-description"
                    className="input"
                    rows={2}
                    maxLength={MAX_DESCRIPTION}
                    value={values.description}
                    onChange={(e) => set({ description: e.target.value })}
                />
                <p className="mt-1 text-right text-xs text-gray-400">{values.description.length}/{MAX_DESCRIPTION} · for admins only</p>
            </div>

            <label className="flex items-start gap-3">
                <input type="checkbox" className="checkbox mt-0.5" checked={values.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
                <span>
                    <span className="text-sm font-semibold text-gray-800">On</span>
                    <span className="block text-xs text-gray-500">When off, nobody gets the feature, whatever the audience below.</span>
                </span>
            </label>

            <fieldset className={`space-y-4 rounded-xl border border-gray-200 p-4 ${values.enabled ? '' : 'opacity-60'}`}>
                <legend className="px-1 text-sm font-semibold text-gray-700">Audience</legend>
                <p className="-mt-2 text-xs text-gray-500">A user who matches any of these gets the feature.</p>
                <div className="flex flex-wrap gap-2">
                    {Object.entries(PRESETS).map(([name, { label }]) => (
                        <button key={name} type="button" className={`btn btn-sm ${presetActive(name) ? 'btn-dark' : 'btn-secondary'}`} onClick={() => applyPreset(name)}>{label}</button>
                    ))}
                </div>

                <label className="flex items-center gap-3">
                    <input type="checkbox" className="checkbox" checked={values.admins} onChange={(e) => set({ admins: e.target.checked })} />
                    <span className="text-sm text-gray-800">All admins</span>
                </label>

                <div>
                    <span className="label">Specific users</span>
                    <FlagUserPicker chosen={values.users} onChange={(next) => set({ users: typeof next === 'function' ? next(values.users) : next })} />
                </div>

                <div>
                    <label className="label" htmlFor="flag-percentage">Percentage of users</label>
                    <div className="flex items-center gap-3">
                        <input
                            type="range"
                            min={0}
                            max={100}
                            step={1}
                            className="flex-1 accent-brand"
                            value={percentageOk ? values.rolloutPercentage : 0}
                            onChange={(e) => set({ rolloutPercentage: Number(e.target.value) })}
                            aria-label="Percentage of users (slider)"
                        />
                        <div className="flex items-center gap-1">
                            <input
                                id="flag-percentage"
                                type="number"
                                min={0}
                                max={100}
                                step={1}
                                className="input w-20 text-right"
                                value={Number.isNaN(values.rolloutPercentage) ? '' : values.rolloutPercentage}
                                onChange={(e) => set({ rolloutPercentage: e.target.value === '' ? NaN : Number(e.target.value) })}
                            />
                            <span className="text-sm text-gray-500">%</span>
                        </div>
                    </div>
                    {!percentageOk && <p className="mt-1 text-xs text-red-600">Enter a whole number from 0 to 100.</p>}
                    <p className="mt-1 text-xs text-gray-500">Each user always lands in the same place for this flag, so raising the percentage only adds users. 100% is everyone.</p>
                </div>
            </fieldset>

            <fieldset className={`space-y-4 rounded-xl border border-gray-200 p-4 ${values.enabled ? '' : 'opacity-60'}`}>
                <legend className="px-1 text-sm font-semibold text-gray-700">Restrictions</legend>
                <p className="-mt-2 text-xs text-gray-500">These win over the audience: they apply to listed users and admins too.</p>

                <div>
                    <span className="label">Blocked users</span>
                    <FlagUserPicker
                        chosen={values.blocked}
                        onChange={(next) => set({ blocked: typeof next === 'function' ? next(values.blocked) : next })}
                        placeholder="Search for a user to block…"
                    />
                    <p className="mt-1 text-xs text-gray-500">These users never get the feature, even at 100% or if they’re admins.</p>
                    {conflicting.length > 0 && (
                        <p className="mt-1 text-xs text-red-600">
                            {conflicting.map((u) => u.name || u.uid).join(', ')} {conflicting.length === 1 ? 'is' : 'are'} both listed and blocked. Remove them from one of the lists.
                        </p>
                    )}
                </div>

                <div>
                    <label className="label" htmlFor="flag-min-version">Minimum app version</label>
                    <input
                        id="flag-min-version"
                        className={`input w-40 font-mono ${versionError ? 'border-red-400' : ''}`}
                        value={values.minAppVersion}
                        maxLength={MAX_VERSION_LENGTH}
                        placeholder="Any version"
                        onChange={(e) => set({ minAppVersion: e.target.value })}
                        aria-invalid={!!versionError}
                    />
                    {versionError && <p className="mt-1 text-xs text-red-600">{versionError}.</p>}
                    <p className="mt-1 text-xs text-gray-500">
                        App builds older than this never get the feature (e.g. <span className="font-mono">3.2.0</span>; <span className="font-mono">3.2</span> is the same as <span className="font-mono">3.2.0</span>). Leave blank for every version.
                    </p>
                </div>
            </fieldset>

            <p className="rounded-lg bg-brand-50 px-4 py-2.5 text-sm text-ink">
                <span className="font-semibold">Who gets it:</span> {audienceSummary(preview)}.
            </p>

            {error && (
                <div className="alert alert-error">
                    <AlertCircle size={16} className="mt-0.5 shrink-0" />
                    <div className="flex-1">{error.message}</div>
                    {error.status === 409 && <button className="btn btn-secondary btn-sm" onClick={onReload}><RefreshCw size={13} /> Reload</button>}
                </div>
            )}

            <div className="flex justify-end gap-2">
                <button className="btn btn-ghost" onClick={onCancel} disabled={saving}>Cancel</button>
                <button className="btn btn-primary" onClick={requestSave} disabled={!ready}>
                    {saving && <Loader2 size={16} className="animate-spin" />} {creating ? 'Create' : 'Save'}{env === 'prod' ? ' in prod' : ''}
                </button>
            </div>

            {confirming && (
                <ConfirmModal
                    title="Save and remove the feature from some users?"
                    message={`This removes the feature from: ${confirming.join('; ')}. Open apps update within seconds.`}
                    confirmText="Save"
                    onCancel={() => setConfirming(null)}
                    onConfirm={save}
                />
            )}
        </section>
    );
}
