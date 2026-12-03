// The standard copy of a user's name and photo on documents they own
// (wpa-be-app docs/firestore/user_snippets.md):
//
//   user_snippet: { first_name, last_name, thumbnail }   thumbnail: gs:// location or null
//
// Mirrors wpa-be-firebase functions-v2 src/userSnippets/snippet.js (which
// keeps the copies current); keep the two in step. Pure: no Firebase imports.

export const USER_SNIPPET_FIELDS = ['first_name', 'last_name', 'thumbnail'];

/** Stored on anonymous prayer requests / testimonies instead of the author (the released 3.0.1 app needs the field). */
export const ANONYMOUS_SNIPPET = Object.freeze({ first_name: 'Anonymous', last_name: '', thumbnail: null });

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The snippet for a users/{uid} document (or a stored snippet): trimmed names, a non-empty thumbnail or null. */
export const userSnippet = (user) => ({
    first_name: text(user?.first_name),
    last_name: text(user?.last_name),
    thumbnail: typeof user?.thumbnail === 'string' && user.thumbnail ? user.thumbnail : null,
});

export const snippetFullName = (snippet) => `${text(snippet?.first_name)} ${text(snippet?.last_name)}`.trim();

/** Whether a stored value is exactly `snippet` (missing or malformed never is). */
export const sameSnippet = (stored, snippet) => isMap(stored)
    && USER_SNIPPET_FIELDS.every((field) => (stored[field] ?? null) === snippet[field])
    && Object.keys(stored).every((key) => USER_SNIPPET_FIELDS.includes(key));

/** A snippet from a full name alone ("Ada Lovelace" -> Ada / Lovelace), for old copies whose user is gone. */
export const snippetFromName = (name) => {
    const [first = '', ...rest] = text(name).split(/\s+/);
    return { first_name: first, last_name: rest.join(' '), thumbnail: null };
};

/** The reporter's name on a bug report: the snippet, or the old flat user_name. */
export const reporterName = (data) => (isMap(data?.user_snippet) ? snippetFullName(data.user_snippet) : '') || text(data?.user_name);

// ---------------------------------------------------------------------------
// Backfill plans: the fields to write on one document, or null when it is up
// to date. `snippet` is the owner's current snippet (null: no profile).
// ---------------------------------------------------------------------------

/** Prayer requests and testimonies: the owner's snippet, or the placeholder on anonymous posts. */
export function postPatch(data, snippet) {
    const wanted = data?.is_anonymous === true ? ANONYMOUS_SNIPPET : snippet;
    if (!wanted || sameSnippet(data?.user_snippet, wanted)) return null;
    return { user_snippet: { ...wanted } };
}

/**
 * Forum threads and comments: add or refresh user_snippet and keep the legacy
 * author_name (read by the 3.0.1 app) in step. author_image_url is left to
 * the backend trigger, which can build download URLs.
 */
export function forumPatch(data, snippet) {
    if (!snippet) return null;
    const patch = {};
    if (!sameSnippet(data?.user_snippet, snippet)) patch.user_snippet = { ...snippet };
    const name = snippetFullName(snippet);
    if (data?.author_name !== name) patch.author_name = name;
    return Object.keys(patch).length ? patch : null;
}

/**
 * Bug reports: user_snippet instead of the old user_name / user_email (the
 * email is read from users/{uid}). Without a profile, the snippet comes from
 * the old user_name. `deleteField()` is Firestore's FieldValue.delete().
 */
export function bugReportPatch(data, snippet, deleteField) {
    const wanted = snippet
        ?? (isMap(data?.user_snippet) ? userSnippet(data.user_snippet) : (text(data?.user_name) ? snippetFromName(data.user_name) : null));
    const patch = {};
    if (wanted && !sameSnippet(data?.user_snippet, wanted)) patch.user_snippet = { ...wanted };
    for (const old of ['user_name', 'user_email']) if (data && old in data) patch[old] = deleteField();
    return Object.keys(patch).length ? patch : null;
}

const FLAT_FIELDS = [...USER_SNIPPET_FIELDS, 'invited_by_name'];
const stable = (value) => JSON.stringify(value, (key, v) => (isMap(v) && !v.toMillis ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/**
 * Challenge groups: every member and invite entry as { ...rest, user_snippet },
 * and invites with invited_by_snippet instead of invited_by_name. Snippets
 * come from the users' profiles (`profileOf(uid)`: data or null), or from the
 * entry itself for users who are gone. Returns whole replacement maps
 * ({ members?, invites? }) or null.
 */
export function groupPatch(group, profileOf) {
    const snippetFor = (uid, stored, fallbackName) => {
        const profile = profileOf(uid);
        if (profile) return userSnippet(profile);
        if (isMap(stored)) return userSnippet(stored);
        return fallbackName !== undefined ? snippetFromName(fallbackName) : null;
    };
    const convert = (entries, isInvite) => {
        if (!isMap(entries)) return null;
        const out = {};
        for (const [uid, entry] of Object.entries(entries)) {
            if (!isMap(entry)) {
                out[uid] = entry;
                continue;
            }
            const rest = Object.fromEntries(Object.entries(entry).filter(([key]) => !FLAT_FIELDS.includes(key)));
            const next = { ...rest, user_snippet: snippetFor(uid, isMap(entry.user_snippet) ? entry.user_snippet : entry) };
            if (isInvite) {
                const inviter = snippetFor(entry.invited_by, entry.invited_by_snippet, entry.invited_by_name ?? '');
                next.invited_by_snippet = inviter;
            }
            out[uid] = next;
        }
        return stable(out) === stable(entries) ? null : out;
    };
    const patch = {};
    const members = convert(group?.members, false);
    const invites = convert(group?.invites, true);
    if (members) patch.members = members;
    if (invites) patch.invites = invites;
    return Object.keys(patch).length ? patch : null;
}

/** Every uid a group's entries refer to (members, invitees, inviters). */
export function groupUserIds(group) {
    const ids = new Set();
    for (const field of ['members', 'invites']) {
        if (!isMap(group?.[field])) continue;
        for (const [uid, entry] of Object.entries(group[field])) {
            ids.add(uid);
            if (typeof entry?.invited_by === 'string') ids.add(entry.invited_by);
        }
    }
    return [...ids];
}
