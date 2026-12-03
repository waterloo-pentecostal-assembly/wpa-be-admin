// Feature flags for the app, in the `feature_flags` collection: one document
// per gated feature, whose id is the flag key (a contract with the app's
// `Feature` enum). The app listens to the collection, so a save here reaches
// open apps within seconds. Source of truth for the fields:
// wpa-be-app docs/firestore/feature_flags.md.
//
//   enabled: bool                 master switch (the app skips a document without it)
//   rollout_percentage: 0..100    integer; 100 = everyone
//   user_ids: [uid]               users who get it whatever the percentage
//   admins: bool                  every users/{uid} with is_admin == true
//   blocked_user_ids: [uid]       users who never get it (beats admins and user_ids)
//   min_app_version: string       optional; older app builds never get it.
//                                 Written only when set
//   description: string           for admins; the app doesn't read it
//   created_at, created_by, updated_at, updated_by
//
// A user gets a feature when (app: isFeatureEnabled in
// lib/domain/feature_flags/policies.dart; first match wins):
//   1. build-time override (dev/QA builds only; invisible here)
//   2. no usable document -> the feature's default
//   3. signed out -> off            4. !enabled -> off
//   5. app version below min_app_version (or unparseable) -> off
//   6. uid in blocked_user_ids -> off
//   7. admins && is_admin -> on     8. uid in user_ids -> on
//   9. rolloutBucket(key, uid) < rollout_percentage -> on; otherwise off.

import {
    KEY_PATTERN, MAX_DESCRIPTION, MAX_USERS, audienceSummary, meetsMinimumVersion, minVersionError, parseVersion,
} from '../../ui/src/featureFlags/flagRules.js';

export const FEATURE_FLAGS_COLLECTION = 'feature_flags';
export { KEY_PATTERN, MAX_DESCRIPTION, MAX_USERS, meetsMinimumVersion, parseVersion };

/**
 * The keys the app declares (wpa-be-app lib/domain/feature_flags/features.dart).
 * Keep in step with the app: it ignores keys it doesn't know.
 */
export const KNOWN_FLAGS = [
    {
        key: 'devotionals',
        label: 'Community devotionals',
        description: 'Home "Community devotionals" carousel, the Community tab\'s Devotionals section and the devotional screen.',
        defaultEnabled: false,
    },
];

/**
 * The user's stable bucket (0 to 99) for a flag: FNV-1a (32-bit) over the
 * UTF-8 bytes of "<key>:<uid>", modulo 100. Must stay byte-for-byte identical
 * to the app's rolloutBucket (same test vectors in both repos).
 */
export function rolloutBucket(key, uid) {
    let hash = 0x811c9dc5;
    for (const byte of new TextEncoder().encode(`${key}:${uid}`)) {
        hash ^= byte;
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash % 100;
}

export class FeatureFlagError extends Error {
    constructor(message, status = 400, details = null) {
        super(message);
        this.status = status;
        this.details = details;
    }
}

const known = (key) => KNOWN_FLAGS.find((f) => f.key === key) ?? null;

const stringIds = (value) => (Array.isArray(value) ? [...new Set(value.map(String))] : []);

/**
 * How the app reads a stored document (parseFeatureFlag in the app):
 * { flag } or { invalid: reason } when the app skips it. A number percentage
 * is truncated; a non-number one counts as 0; non-list user_ids as nobody;
 * a non-boolean admins as false. Fail closed like the app: a
 * blocked_user_ids that isn't a list, or a min_app_version that isn't a
 * version, makes the app skip the document. A blank min_app_version is none.
 */
export function appView(data) {
    if (typeof data?.enabled !== 'boolean') return { invalid: '`enabled` is missing or not true/false' };
    const raw = typeof data.rollout_percentage === 'number' ? data.rollout_percentage : 0;
    if (!Number.isFinite(raw)) return { invalid: '`rollout_percentage` is not a number' };
    const percentage = Math.trunc(raw);
    if (percentage < 0 || percentage > 100) return { invalid: `\`rollout_percentage\` is ${raw}, outside 0 to 100` };
    if (data.blocked_user_ids != null && !Array.isArray(data.blocked_user_ids)) {
        return { invalid: '`blocked_user_ids` is not a list' };
    }
    let minAppVersion = null;
    if (data.min_app_version != null) {
        if (typeof data.min_app_version !== 'string') return { invalid: '`min_app_version` is not text' };
        minAppVersion = data.min_app_version.trim() || null;
        if (minAppVersion && !parseVersion(minAppVersion)) {
            return { invalid: `\`min_app_version\` "${data.min_app_version}" is not a version like 3.2.0` };
        }
    }
    return {
        flag: {
            enabled: data.enabled,
            rolloutPercentage: percentage,
            userIds: stringIds(data.user_ids),
            admins: typeof data.admins === 'boolean' ? data.admins : false,
            blockedUserIds: stringIds(data.blocked_user_ids),
            minAppVersion,
        },
    };
}

export class FeatureFlagsService {
    /**
     * @param {import('firebase-admin').firestore.Firestore} firestore
     * @param {{ serverTimestamp: () => unknown, photoUrl?: (profile: object) => Promise<string|null> }} options
     *   `photoUrl` makes a profile's photo loadable in the browser (optional).
     */
    constructor(firestore, { serverTimestamp, photoUrl = async () => null }) {
        this.firestore = firestore;
        this.serverTimestamp = serverTimestamp;
        this.photoUrl = photoUrl;
    }

    #collection() {
        return this.firestore.collection(FEATURE_FLAGS_COLLECTION);
    }

    // Any existing document id is accepted here (not only KEY_PATTERN), so a
    // document created by hand with an odd id can still be fixed or deleted.
    #ref(key) {
        if (typeof key !== 'string' || !key || key.includes('/')) throw new FeatureFlagError('Unknown flag', 404);
        return this.#collection().doc(key);
    }

    /** uid -> users/{uid} data (null if missing), read in parallel. */
    async #profiles(uids) {
        const unique = [...new Set(uids.filter((uid) => typeof uid === 'string' && uid && !uid.includes('/')))];
        const docs = await Promise.all(unique.map((uid) => this.firestore.collection('users').doc(uid).get()));
        return new Map(docs.map((doc, i) => [unique[i], doc.exists ? doc.data() : null]));
    }

    /** Checks a flag from the page and returns the audience fields to store. */
    async #fields(input) {
        const bool = (key, label) => {
            if (typeof input?.[key] !== 'boolean') throw new FeatureFlagError(`${label} must be true or false`);
            return input[key];
        };
        const enabled = bool('enabled', '"enabled"');
        const admins = bool('admins', '"admins"');
        const percentage = input?.rollout_percentage;
        if (!Number.isInteger(percentage) || percentage < 0 || percentage > 100) {
            throw new FeatureFlagError('The percentage must be a whole number from 0 to 100');
        }
        const idList = (field, label, value) => {
            if (!Array.isArray(value)) throw new FeatureFlagError(`"${field}" must be a list of user IDs`);
            if (value.some((uid) => typeof uid !== 'string')) throw new FeatureFlagError('Every user ID must be text');
            const ids = [...new Set(value.map((uid) => uid.trim()).filter(Boolean))];
            if (ids.length > MAX_USERS) throw new FeatureFlagError(`At most ${MAX_USERS} ${label} users; use a percentage for more`);
            return ids;
        };
        const userIds = idList('user_ids', 'listed', input?.user_ids);
        // Optional, so API callers written before the blocklist still work.
        const blockedUserIds = idList('blocked_user_ids', 'blocked', input?.blocked_user_ids ?? []);
        const both = userIds.filter((uid) => blockedUserIds.includes(uid));
        if (both.length) {
            throw new FeatureFlagError(`A user can't be both listed and blocked: ${both.join(', ')}`, 400, { conflicting: both });
        }
        const allIds = [...userIds, ...blockedUserIds];
        const invalidIds = allIds.filter((uid) => uid.includes('/'));
        const profiles = await this.#profiles(allIds);
        const missing = [...invalidIds, ...allIds.filter((uid) => !invalidIds.includes(uid) && !profiles.get(uid))];
        if (missing.length) {
            throw new FeatureFlagError(`${missing.length === 1 ? 'This user doesn\'t' : `${missing.length} users don't`} exist: ${missing.join(', ')}`, 400, { missing });
        }
        const rawVersion = input?.min_app_version ?? '';
        if (typeof rawVersion !== 'string') throw new FeatureFlagError('The minimum app version must be text, like 3.2.0');
        const versionError = minVersionError(rawVersion);
        if (versionError) throw new FeatureFlagError(`Minimum app version: ${versionError}`);
        const minAppVersion = rawVersion.trim();
        const description = input?.description ?? '';
        if (typeof description !== 'string') throw new FeatureFlagError('The description must be text');
        const trimmed = description.trim();
        if (trimmed.length > MAX_DESCRIPTION) throw new FeatureFlagError(`The description can be at most ${MAX_DESCRIPTION} characters`);
        return {
            enabled,
            rollout_percentage: percentage,
            user_ids: userIds,
            admins,
            blocked_user_ids: blockedUserIds,
            ...(minAppVersion ? { min_app_version: minAppVersion } : {}),
            description: trimmed,
        };
    }

    /** A flag as the page shows it. `data` is null for a known key without a document. */
    #toJson(key, data, profiles) {
        const spec = known(key);
        const base = {
            key,
            known: !!spec,
            label: spec?.label ?? key,
            defaultEnabled: spec?.defaultEnabled ?? false,
        };
        if (!data) {
            const flag = {
                ...base, configured: false, invalid: null, enabled: false, rolloutPercentage: 0, userIds: [], admins: false,
                blockedUserIds: [], minAppVersion: null, description: spec?.description ?? '', updatedAt: null, updatedBy: null,
            };
            return { ...flag, summary: audienceSummary(flag) };
        }
        const view = appView(data);
        // An ignored document still shows what's stored, so it can be fixed.
        const stored = view.flag ?? {
            enabled: data.enabled === true,
            rolloutPercentage: Number.isInteger(data.rollout_percentage) ? data.rollout_percentage : 0,
            userIds: stringIds(data.user_ids),
            admins: data.admins === true,
            blockedUserIds: stringIds(data.blocked_user_ids),
            minAppVersion: typeof data.min_app_version === 'string' ? data.min_app_version.trim() || null : null,
        };
        const updatedBy = typeof data.updated_by === 'string' && data.updated_by
            ? { uid: data.updated_by, name: profileName(profiles.get(data.updated_by)) }
            : null;
        const flag = {
            ...base,
            configured: true,
            invalid: view.invalid ?? null,
            ...stored,
            description: typeof data.description === 'string' ? data.description : '',
            updatedAt: data.updated_at?.toMillis?.() ?? null,
            updatedBy,
        };
        return { ...flag, summary: audienceSummary(flag) };
    }

    /** The users the flags mention, for chips and "updated by": { uid, name, email, photoUrl, isAdmin } or { uid, missing: true }. */
    async #userRefs(profiles) {
        return Promise.all([...profiles].map(async ([uid, profile]) => {
            if (!profile) return { uid, missing: true };
            return {
                uid,
                name: profileName(profile),
                email: profile.email ?? null,
                photoUrl: await this.photoUrl(profile).catch(() => null),
                isAdmin: profile.is_admin === true,
            };
        }));
    }

    async #flag(key, data) {
        const profiles = await this.#profiles(typeof data?.updated_by === 'string' ? [data.updated_by] : []);
        return this.#toJson(key, data, profiles);
    }

    /**
     * Every flag document plus a not-configured entry for each known key
     * without one: known flags in KNOWN_FLAGS order, then the others by key.
     */
    async list() {
        const snapshot = await this.#collection().get();
        const docs = new Map(snapshot.docs.map((doc) => [doc.id, doc.data()]));
        const keys = [
            ...KNOWN_FLAGS.map((f) => f.key),
            ...[...docs.keys()].filter((key) => !known(key)).sort(),
        ];
        const uids = [...docs.values()].flatMap((data) => [
            ...stringIds(data.user_ids),
            ...stringIds(data.blocked_user_ids),
            ...(typeof data.updated_by === 'string' ? [data.updated_by] : []),
        ]);
        const profiles = await this.#profiles(uids);
        return {
            flags: keys.map((key) => this.#toJson(key, docs.get(key) ?? null, profiles)),
            users: await this.#userRefs(profiles),
        };
    }

    /** Creates feature_flags/{key}; 409 if it exists. */
    async create(input, actor = null) {
        const key = input?.key;
        if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
            throw new FeatureFlagError('The key must be snake_case: 2 to 50 lowercase letters, digits or underscores, starting with a letter');
        }
        const fields = await this.#fields(input);
        const ref = this.#collection().doc(key);
        const stamp = this.serverTimestamp();
        const data = { ...fields, created_at: stamp, created_by: actor, updated_at: stamp, updated_by: actor };
        await this.firestore.runTransaction(async (tx) => {
            if ((await tx.get(ref)).exists) throw new FeatureFlagError(`The ${key} flag already exists; edit it instead`, 409);
            tx.set(ref, data);
        });
        return this.#flag(key, data);
    }

    /** Replaces a flag's audiences and description, keeping created_*. */
    async update(key, input, actor = null) {
        const ref = this.#ref(key);
        const fields = await this.#fields(input);
        const data = await this.firestore.runTransaction(async (tx) => {
            const doc = await tx.get(ref);
            if (!doc.exists) throw new FeatureFlagError(`The ${key} flag no longer exists`, 404);
            const { created_at = null, created_by = null } = doc.data();
            const next = { ...fields, created_at, created_by, updated_at: this.serverTimestamp(), updated_by: actor };
            tx.set(ref, next);
            return next;
        });
        return this.#flag(key, data);
    }

    /** The master switch alone (the kill switch). */
    async setEnabled(key, enabled, actor = null) {
        if (typeof enabled !== 'boolean') throw new FeatureFlagError('"enabled" must be true or false');
        const ref = this.#ref(key);
        const data = await this.firestore.runTransaction(async (tx) => {
            const doc = await tx.get(ref);
            if (!doc.exists) throw new FeatureFlagError(`The ${key} flag no longer exists`, 404);
            const patch = { enabled, updated_at: this.serverTimestamp(), updated_by: actor };
            tx.update(ref, patch);
            return { ...doc.data(), ...patch };
        });
        return this.#flag(key, data);
    }

    /** Deletes the document; the app falls back to the feature's default. */
    async remove(key) {
        const ref = this.#ref(key);
        const doc = await ref.get();
        if (!doc.exists) throw new FeatureFlagError(`The ${key} flag no longer exists`, 404);
        await ref.delete();
    }

    /**
     * Whether a user on an app version gets a flag, and why, evaluated in the
     * app's order: { uid, name, enabled, reason, bucket, rolloutPercentage,
     * appVersion, minAppVersion }. `reason` is one of
     * not_configured_default_on|off, invalid_default_on|off (a document the app
     * skips), flag_disabled, below_min_version, invalid_app_version (the app
     * fails closed), app_version_needed (a minimum is set and no version was
     * given: off, like an app that can't report one), blocked, admin, listed,
     * in_rollout, not_in_rollout. The version only matters when the flag has a
     * minimum.
     */
    async check(key, uid, appVersion = '') {
        if (typeof uid !== 'string' || !uid.trim()) throw new FeatureFlagError('Pick a user to check');
        if (appVersion != null && typeof appVersion !== 'string') throw new FeatureFlagError('The app version must be text');
        const id = uid.trim();
        const version = (appVersion ?? '').trim();
        const ref = this.#ref(key);
        const [doc, profiles] = await Promise.all([ref.get(), this.#profiles([id])]);
        const profile = profiles.get(id);
        if (!profile) throw new FeatureFlagError('This user doesn\'t exist', 404);
        const bucket = rolloutBucket(key, id);
        let flag = null;
        const result = (enabled, reason) => ({
            uid: id,
            name: profileName(profile),
            enabled,
            reason,
            bucket,
            rolloutPercentage: flag?.rolloutPercentage ?? null,
            appVersion: version || null,
            minAppVersion: flag?.minAppVersion ?? null,
        });
        const defaultOn = known(key)?.defaultEnabled ?? false;
        if (!doc.exists) return result(defaultOn, `not_configured_default_${defaultOn ? 'on' : 'off'}`);
        const view = appView(doc.data());
        if (view.invalid) return result(defaultOn, `invalid_default_${defaultOn ? 'on' : 'off'}`);
        flag = view.flag;
        if (!flag.enabled) return result(false, 'flag_disabled');
        if (flag.minAppVersion && !meetsMinimumVersion(version, flag.minAppVersion)) {
            if (!version) return result(false, 'app_version_needed');
            return result(false, parseVersion(version) ? 'below_min_version' : 'invalid_app_version');
        }
        if (flag.blockedUserIds.includes(id)) return result(false, 'blocked');
        if (flag.admins && profile.is_admin === true) return result(true, 'admin');
        if (flag.userIds.includes(id)) return result(true, 'listed');
        return bucket < flag.rolloutPercentage ? result(true, 'in_rollout') : result(false, 'not_in_rollout');
    }
}

/** "First Last" from a users/{uid} profile ('' if none). */
function profileName(profile) {
    return `${profile?.first_name ?? ''} ${profile?.last_name ?? ''}`.trim();
}
