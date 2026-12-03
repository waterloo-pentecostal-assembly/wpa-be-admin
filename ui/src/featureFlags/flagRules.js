// Feature flag rules shared by the server (src/services/featureFlags.js) and
// the Feature flags page, so the summary the page previews while editing is
// the one the server sends back. Contract: wpa-be-app
// docs/firestore/feature_flags.md.

/** Flag keys: snake_case, 2 to 50 characters. The key is the document id. */
export const KEY_PATTERN = /^[a-z][a-z0-9_]{1,49}$/;
export const MAX_DESCRIPTION = 500;
export const MAX_USERS = 500;
export const MAX_VERSION_LENGTH = 50;

// The largest part the app's int.tryParse accepts (a 64-bit int); a longer
// part makes the app reject the version, so it is rejected here too.
const MAX_VERSION_PART = 9223372036854775807n;

/**
 * The numeric parts of a dotted version ("3.1.0" -> [3n, 1n, 0n]), or null.
 * Mirrors parseVersion in the app (lib/domain/feature_flags/policies.dart):
 * trimmed; anything from the first "+" (build) or "-" (pre-release) dropped;
 * every remaining part must be ASCII digits. So "3.2.0+45" and "3.2.0-beta"
 * are [3n, 2n, 0n], and "", "3.", "v3.1", "3.x" are null. BigInt, so parts
 * compare exactly however long they are.
 */
export function parseVersion(version) {
    if (typeof version !== 'string') return null;
    let core = version.trim();
    const cut = core.search(/[+-]/);
    if (cut >= 0) core = core.slice(0, cut);
    if (!core) return null;
    const parts = [];
    for (const part of core.split('.')) {
        if (!/^[0-9]+$/.test(part)) return null;
        const value = BigInt(part);
        if (value > MAX_VERSION_PART) return null;
        parts.push(value);
    }
    return parts;
}

/**
 * Whether appVersion is at least minimumVersion (null/undefined: no minimum),
 * like meetsMinimumVersion in the app: numeric parts ("3.10.0" > "3.9.9"),
 * missing parts are 0 ("3.1" == "3.1.0"), suffixes ignored, and fails closed
 * (an empty or unparseable version with a minimum set is false).
 */
export function meetsMinimumVersion(appVersion, minimumVersion) {
    if (minimumVersion == null) return true;
    const app = parseVersion(appVersion);
    const minimum = parseVersion(minimumVersion);
    if (!app || !minimum) return false;
    for (let i = 0; i < Math.max(app.length, minimum.length); i++) {
        const a = app[i] ?? 0n;
        const m = minimum[i] ?? 0n;
        if (a !== m) return a > m;
    }
    return true;
}

/** Why a minimum app version typed in the editor is unusable, or null when it is fine (blank = none). */
export function minVersionError(value) {
    const trimmed = (value ?? '').trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_VERSION_LENGTH) return `At most ${MAX_VERSION_LENGTH} characters`;
    if (!parseVersion(trimmed)) return 'Use numbers separated by dots, like 3.2.0';
    return null;
}

/** "a", "a and b", "a, b and c". */
function joinParts(parts) {
    if (parts.length <= 1) return parts.join('');
    return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

const onOff = (on) => (on ? 'on' : 'off');

/**
 * Who gets a flag, in words:
 *   not configured -> "Not configured (app default: off)"
 *   ignored by the app -> "Ignored by the app (app default: off)"
 *   off -> "Off for everyone"; 100% -> "Everyone"
 *   otherwise e.g. "Admins, 1 user and 10% of users", or "On, but nobody is targeted".
 * Blocked users and a minimum app version are added when set, e.g.
 * "Everyone except 2 blocked users, on app 3.2.0 or later".
 *
 * @param {{ configured?: boolean, invalid?: string|null, defaultEnabled?: boolean, enabled: boolean,
 *   rolloutPercentage: number, admins: boolean, userIds: string[], blockedUserIds?: string[],
 *   minAppVersion?: string|null }} flag
 */
export function audienceSummary(flag) {
    if (flag.configured === false) return `Not configured (app default: ${onOff(flag.defaultEnabled)})`;
    if (flag.invalid) return `Ignored by the app (app default: ${onOff(flag.defaultEnabled)})`;
    if (!flag.enabled) return 'Off for everyone';
    const users = flag.userIds?.length ?? 0;
    const parts = flag.rolloutPercentage >= 100 ? ['Everyone'] : [
        flag.admins && 'Admins',
        users > 0 && `${users} user${users === 1 ? '' : 's'}`,
        flag.rolloutPercentage > 0 && `${flag.rolloutPercentage}% of users`,
    ].filter(Boolean);
    if (!parts.length) return 'On, but nobody is targeted';
    const blocked = flag.blockedUserIds?.length ?? 0;
    const except = blocked > 0 ? ` except ${blocked} blocked user${blocked === 1 ? '' : 's'}` : '';
    const version = flag.minAppVersion ? `, on app ${flag.minAppVersion} or later` : '';
    return `${joinParts(parts)}${except}${version}`;
}

/** The audiences of a flag as the app applies them, or null when nobody gets it. */
function effectiveAudience(flag) {
    if (flag.configured === false || flag.invalid) {
        return flag.defaultEnabled ? { everyone: true, admins: false, userIds: [], rolloutPercentage: 100, blockedUserIds: [], minAppVersion: null } : null;
    }
    if (!flag.enabled) return null;
    return {
        everyone: flag.rolloutPercentage >= 100,
        admins: !!flag.admins,
        userIds: flag.userIds ?? [],
        rolloutPercentage: flag.rolloutPercentage,
        blockedUserIds: flag.blockedUserIds ?? [],
        minAppVersion: flag.minAppVersion || null,
    };
}

/**
 * Who a save takes the feature away from, in words ([] if nobody): turning it
 * off, lowering the percentage, unticking admins, removing users, blocking
 * users or raising the minimum app version. `before` is the flag as listed
 * (possibly not configured), `after` the form's values.
 *
 * @param {(uid: string) => string} nameOf a listed user's name, for the message
 */
export function audienceReductions(before, after, nameOf = (uid) => uid) {
    const was = effectiveAudience(before);
    if (!was) return [];
    const now = effectiveAudience({ ...after, configured: true, invalid: null });
    if (!now) return [`everyone who has it now (${was.everyone ? 'everyone' : audienceSummary({ ...before, configured: true, invalid: null, enabled: true })})`];
    const lost = [];
    if (was.everyone && !now.everyone) {
        lost.push(`everyone outside the new audience (${audienceSummary({ ...after, configured: true, invalid: null })})`);
    } else {
        if (now.rolloutPercentage < was.rolloutPercentage) {
            lost.push(`users between ${now.rolloutPercentage}% and ${was.rolloutPercentage}% of the rollout (unless they're admins or listed)`);
        }
        if (was.admins && !now.admins) lost.push('admins who aren\'t listed or in the rollout');
        const removed = was.userIds.filter((uid) => !now.userIds.includes(uid));
        if (removed.length) {
            lost.push(`${joinParts(removed.map(nameOf))} (unless they're in the rollout${now.admins ? ' or admins' : ''})`);
        }
    }
    const blocked = now.blockedUserIds.filter((uid) => !was.blockedUserIds.includes(uid));
    if (blocked.length) lost.push(`${joinParts(blocked.map(nameOf))} (blocked)`);
    if (now.minAppVersion && (!was.minAppVersion || !meetsMinimumVersion(was.minAppVersion, now.minAppVersion))) {
        lost.push(`anyone on an app version older than ${now.minAppVersion}`);
    }
    return lost;
}

/** The editor's audience presets. */
export const PRESETS = {
    nobody: { label: 'Nobody yet', values: { rolloutPercentage: 0, admins: false, userIds: [] } },
    admins: { label: 'Admins only', values: { rolloutPercentage: 0, admins: true, userIds: [] } },
    everyone: { label: 'Everyone', values: { rolloutPercentage: 100 } },
};

/** Why a user does or doesn't get a flag, in words (reasons from the server's check()). */
export function reasonText({ reason, bucket, rolloutPercentage: p, appVersion, minAppVersion }) {
    switch (reason) {
        case 'below_min_version': return `is on app ${appVersion}, older than the minimum ${minAppVersion}`;
        case 'invalid_app_version': return `“${appVersion}” isn’t a version the app understands, and the flag needs ${minAppVersion} or later`;
        case 'app_version_needed': return `the flag needs app ${minAppVersion} or later; enter the user’s app version to check`;
        case 'blocked': return 'is blocked from this flag';
        case 'admin': return 'is an admin, and admins are included';
        case 'listed': return 'is listed by name';
        case 'in_rollout': return `is in the ${p}% rollout (bucket ${bucket})`;
        case 'not_in_rollout': return `is not in the ${p}% rollout (bucket ${bucket}; needs more than ${bucket}%)`;
        case 'flag_disabled': return 'the flag is off for everyone';
        case 'not_configured_default_on':
        case 'not_configured_default_off':
            return `the flag isn’t configured, so the app default applies (${onOff(reason.endsWith('_on'))})`;
        case 'invalid_default_on':
        case 'invalid_default_off':
            return `the flag’s document is invalid, so the app ignores it and the default applies (${onOff(reason.endsWith('_on'))})`;
        default: return reason;
    }
}
