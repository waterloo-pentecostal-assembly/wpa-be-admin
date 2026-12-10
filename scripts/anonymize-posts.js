#!/usr/bin/env node
// Anonymizes every anonymous prayer request and testimony already in the
// database: user_snippet (which older app versions filled with the author's
// real name and photo) becomes {first_name: 'Anonymous', last_name: '',
// thumbnail: null}. Nothing else changes; user_id is kept. Named posts are
// not read or written. Safe to run again: it only writes posts that still
// hold real details. New anonymous posts are handled by the
// anonymizePrayerRequest / anonymizeTestimony triggers in wpa-be-firebase.
//
//   npm run anonymize:posts -- --env dev --dry-run
//   npm run anonymize:posts -- --env dev
//   npm run anonymize:posts -- --env prod --collection testimonies
//
// Options:
//   --env prod|dev|local_dev  Firebase project (local_dev = Firestore emulator on localhost:8081)
//   --dry-run                 print what would change; write nothing
//   --collection <name>       only prayer_requests or only testimonies (default: both)
//   --verbose                 list every post that changes (paths only, never names)
//   --yes                     don't ask before writing to prod

import '../src/config/loadEnv.js'; // first: .env must be loaded before anything reads process.env
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { loadServiceAccount } from '../src/config/serviceAccount.js';
import { ANONYMIZABLE_COLLECTIONS, anonymizePosts } from '../src/services/anonymizePosts.js';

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
        return { firestore: getFirestore(initializeApp({ projectId: 'wpa-be-app-dev' }, 'anonymize-posts')), project: `emulator ${process.env.FIRESTORE_EMULATOR_HOST}` };
    }
    const serviceAccount = loadServiceAccount(env);
    if (!serviceAccount) throw new Error(`No Firebase credentials found for ${env} (see README: service-account${env === 'dev' ? '-dev' : ''}.json)`);
    return { firestore: getFirestore(initializeApp({ credential: cert(serviceAccount) }, 'anonymize-posts')), project: serviceAccount.project_id };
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
    if (args.collection && !ANONYMIZABLE_COLLECTIONS.includes(args.collection)) usage(`--collection must be ${ANONYMIZABLE_COLLECTIONS.join(' or ')}`);
    const collections = args.collection ? [args.collection] : ANONYMIZABLE_COLLECTIONS;
    const dryRun = args['dry-run'];

    const { firestore, project } = connect(args.env);
    if (!dryRun && args.env === 'prod' && !args.yes && !(await confirm(`Anonymize anonymous posts in ${collections.join(' and ')} in PROD (${project})?`))) {
        console.log('Cancelled; nothing written.');
        return 0;
    }
    console.log(`${dryRun ? 'Dry run: ' : ''}anonymous posts in ${collections.join(' and ')} in ${args.env} (${project})`);
    const summary = await anonymizePosts(firestore, { collections, dryRun, verbose: args.verbose, log: console.log });

    let failed = 0;
    for (const [name, r] of Object.entries(summary)) {
        failed += r.failed;
        console.log(`${name}: ${r.anonymous} anonymous, ${dryRun ? 'would anonymize' : 'anonymized'} ${r.updated}, already anonymous ${r.alreadyAnonymous}, failed ${r.failed}`
            + (r.changedSince ? `, ${r.changedSince} changed or deleted since being read (run again)` : ''));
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
