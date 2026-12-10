#!/usr/bin/env node
// Brings existing documents to the user_snippet standard (wpa-be-app
// docs/firestore/user_snippets.md; src/services/userSnippets.js):
//   prayer_requests, testimonies  refresh user_snippet from users/{uid}; the
//                                 placeholder on anonymous posts (no real names)
//   forums (threads, comments)    add user_snippet, refresh author_name
//   bug_reports                   user_snippet instead of user_name / user_email
//   challenge_groups              entries as { user_snippet, ... } and
//                                 invited_by_snippet instead of invited_by_name
//
// Writes only what differs, with `update` and a lastUpdateTime precondition:
// running it twice writes nothing the second time. Run it once per
// environment after deploying the functions that keep snippets current
// (syncUserSnippets, anonymize*, syncChallengeGroupSnippets in wpa-be-firebase).
// Documents whose owner has no profile are left alone (counted as noProfile).
//
//   npm run backfill:user-snippets -- --env dev --dry-run
//   npm run backfill:user-snippets -- --env dev
//   npm run backfill:user-snippets -- --env prod --collection prayer_requests
//
// Options:
//   --env prod|dev|local_dev  Firebase project (local_dev = Firestore emulator on localhost:8081)
//   --dry-run                 print what would change; write nothing
//   --collection <name>       only one of prayer_requests, testimonies, forums, bug_reports, challenge_groups
//   --verbose                 list every document that changes
//   --yes                     don't ask before writing to prod

import '../src/config/loadEnv.js'; // first: .env must be loaded before anything reads process.env
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { cert, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { loadServiceAccount } from '../src/config/serviceAccount.js';
import { SNIPPET_COLLECTIONS, backfillUserSnippets } from '../src/services/userSnippetsBackfill.js';

const ENVS = ['prod', 'dev', 'local_dev'];

function usage(message) {
    if (message) console.error(`Error: ${message}\n`);
    const header = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')
        .slice(1).filter((l) => l.startsWith('//')).map((l) => l.replace(/^\/\/ ?/, ''));
    console.error(header.join('\n'));
    process.exit(message ? 1 : 0);
}

function parse() {
    try {
        return parseArgs({
            options: {
                env: { type: 'string' },
                'dry-run': { type: 'boolean', default: false },
                collection: { type: 'string' },
                verbose: { type: 'boolean', default: false },
                yes: { type: 'boolean', default: false },
                help: { type: 'boolean', short: 'h', default: false },
            },
        }).values;
    } catch (error) {
        return usage(error.message);
    }
}

function connect(env) {
    if (env === 'local_dev') {
        process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:8081';
        return { firestore: getFirestore(initializeApp({ projectId: 'wpa-be-app-dev' }, 'user-snippets')), project: `emulator ${process.env.FIRESTORE_EMULATOR_HOST}` };
    }
    const serviceAccount = loadServiceAccount(env);
    if (!serviceAccount) throw new Error(`No Firebase credentials found for ${env} (see README: service-account${env === 'dev' ? '-dev' : ''}.json)`);
    return { firestore: getFirestore(initializeApp({ credential: cert(serviceAccount) }, 'user-snippets')), project: serviceAccount.project_id };
}

async function confirm(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
    } finally {
        rl.close();
    }
}

async function main() {
    const args = parse();
    if (args.help) usage();
    if (!ENVS.includes(args.env)) usage('--env must be prod, dev or local_dev');
    if (args.collection && !SNIPPET_COLLECTIONS.includes(args.collection)) usage(`--collection must be one of ${SNIPPET_COLLECTIONS.join(', ')}`);
    const collections = args.collection ? [args.collection] : SNIPPET_COLLECTIONS;
    const dryRun = args['dry-run'];

    const { firestore, project } = connect(args.env);
    if (!dryRun && args.env === 'prod' && !args.yes && !(await confirm(`Update user snippets in ${collections.join(', ')} in PROD (${project})?`))) {
        console.log('Cancelled; nothing written.');
        return 0;
    }
    console.log(`${dryRun ? 'Dry run: ' : ''}user snippets for ${collections.join(', ')} in ${args.env} (${project})`);
    const summary = await backfillUserSnippets(firestore, {
        collections, dryRun, verbose: args.verbose, log: console.log, deleteField: () => FieldValue.delete(),
    });

    let failed = 0;
    for (const [name, r] of Object.entries(summary)) {
        failed += r.failed;
        console.log(`${name}: scanned ${r.scanned}, ${dryRun ? 'would update' : 'updated'} ${r.updated}, unchanged ${r.unchanged}, no profile ${r.noProfile}, failed ${r.failed}`
            + (r.changedSince ? `, ${r.changedSince} changed or deleted since being read (left to the triggers)` : ''));
        for (const e of r.errors) console.log(`  ! ${e}`);
    }
    if (dryRun && Object.values(summary).some((r) => r.updated)) console.log('Run again without --dry-run to write these changes.');
    return failed ? 1 : 0;
}

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        console.error(`\nBackfill failed: ${error.message}`);
        process.exit(1);
    });
