// Picks users for a feature flag (the search part of the Notification Hub's
// UserPicker, without devices). Chosen users show as chips; IDs whose user
// no longer exists (`missing`) show as red chips that can be removed.
// With `single`, picking a user calls onPick instead of adding a chip.
import React, { useEffect, useState } from 'react';
import { Check, Loader2, Plus, Search, X } from 'lucide-react';
import * as usersApi from '../api/usersApi';
import { Avatar, Badge } from '../users/shared';

/** @typedef {{ uid: string, name?: string, email?: string|null, photoUrl?: string|null, isAdmin?: boolean, missing?: boolean }} UserRef */

export function UserChip({ user, onRemove }) {
    if (user.missing) {
        return (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-red-50 py-1 pl-3 pr-1 text-xs text-red-700 ring-1 ring-inset ring-red-200" title="This user no longer exists">
                Unknown user <code className="font-mono">{user.uid}</code>
                {onRemove && <button type="button" className="rounded-full p-0.5 hover:bg-red-100" title="Remove" onClick={onRemove}><X size={12} /></button>}
            </span>
        );
    }
    return (
        <span className="inline-flex max-w-full items-center gap-2 rounded-full bg-gray-100 py-1 pl-1 pr-1 text-xs text-gray-800">
            <Avatar user={user} size="h-6 w-6 text-[10px]" />
            <span className="min-w-0 truncate"><span className="font-semibold">{user.name || user.uid}</span>{user.email && <span className="text-gray-500"> · {user.email}</span>}</span>
            {onRemove && <button type="button" className="rounded-full p-0.5 text-gray-500 hover:bg-gray-200 hover:text-gray-900" title="Remove" onClick={onRemove}><X size={12} /></button>}
        </span>
    );
}

export default function FlagUserPicker({ chosen = [], onChange, single = false, onPick, autoFocus = false, placeholder = 'Search users by name, email or uid…' }) {
    const [query, setQuery] = useState('');
    const [results, setResults] = useState(null);
    const [searching, setSearching] = useState(false);
    const [error, setError] = useState(null);

    useEffect(() => {
        const q = query.trim();
        if (!q) return undefined;
        let ignore = false;
        const timer = setTimeout(() => {
            setSearching(true);
            usersApi.searchUsers({ q })
                .then((r) => { if (!ignore) { setResults(r.users.slice(0, 8)); setError(null); } })
                .catch((e) => { if (!ignore) setError(e.message); })
                .finally(() => { if (!ignore) setSearching(false); });
        }, 250);
        return () => { ignore = true; clearTimeout(timer); };
    }, [query]);

    // Results only show for the current search text.
    const shown = query.trim() ? results : null;

    const pick = (user) => {
        const ref = { uid: user.uid, name: user.name, email: user.email, photoUrl: user.photoUrl, isAdmin: user.isAdmin };
        if (single) {
            onPick(ref);
            setQuery('');
            return;
        }
        if (!chosen.some((c) => c.uid === user.uid)) onChange([...chosen, ref]);
    };

    return (
        <div className="space-y-2">
            {!single && chosen.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                    {chosen.map((user) => <UserChip key={user.uid} user={user} onRemove={() => onChange(chosen.filter((c) => c.uid !== user.uid))} />)}
                </div>
            )}
            <div className="relative">
                <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input
                    className="input pl-9"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={placeholder}
                    aria-label="Search users"
                    autoFocus={autoFocus}
                />
                {searching && <Loader2 size={16} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-gray-400" />}
            </div>
            {error && <p className="text-sm text-red-600">{error}</p>}
            {shown && (
                <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
                    {shown.length === 0 && <li className="px-3 py-2 text-sm text-gray-500">No users match.</li>}
                    {shown.map((user) => {
                        const added = !single && chosen.some((c) => c.uid === user.uid);
                        return (
                            <li key={user.uid} className="flex items-center gap-3 px-3 py-2">
                                <Avatar user={user} size="h-8 w-8 text-[11px]" />
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                        <span className="truncate text-sm font-semibold text-ink">{user.name || '(no name)'}</span>
                                        {user.isAdmin && <Badge tone="brand">Admin</Badge>}
                                        {user.disabled && <Badge tone="red">Deactivated</Badge>}
                                        {!user.hasProfile && <Badge tone="amber" title="No users/{uid} profile: the app can't sign them in">No profile</Badge>}
                                    </div>
                                    <p className="truncate text-xs text-gray-500">{user.email ?? user.uid}</p>
                                </div>
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    disabled={added || !user.hasProfile}
                                    onClick={() => pick(user)}
                                >
                                    {added ? <><Check size={13} /> Added</> : single ? 'Check' : <><Plus size={13} /> Add</>}
                                </button>
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
}
