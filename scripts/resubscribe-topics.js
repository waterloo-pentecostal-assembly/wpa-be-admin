#!/usr/bin/env node
// Subscribes every registered device to the FCM topics its user should get:
// the notification topics they turned on (daily reminder, new forum threads,
// new prayer requests, new testimonies) and, for admins, the admin topics
// (sign-ups, prayer requests and testimonies to approve, delete requests).
// See src/services/topicSubscriptionsBackfill.js.
//
// Needed because the wpa-be-firebase functions on firebase-admin 14 failed
// every topic subscription (missing IAM permission), so no device joined any
// topic and topic notifications reached no one. Safe to run again: FCM ignores
// devices that are already subscribed. Nothing is unsubscribed and Firestore
// isn't written.
//
//   npm run resubscribe:topics -- --env dev --dry-run
//   npm run resubscribe:topics -- --env dev
//   npm run resubscribe:topics -- --env prod --topic user_signup_notifications
//
// Options:
//   --env prod|dev       Firebase project
//   --dry-run            count the devices per topic; subscribe nothing
//   --topic <name>       only this topic (repeatable; default: all)
//   --yes                don't ask before subscribing in prod

import '../src/config/loadEnv.js'; // first: .env must be loaded before anything reads process.env
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { loadServiceAccount } from '../src/config/serviceAccount.js';
import { ADMIN_TOPICS } from '../src/services/userAdminService.js';
import { NOTIFICATION_TOPICS, resubscribeAllTopics } from '../src/services/topicSubscriptionsBackfill.js';

const ENVS = ['prod', 'dev'];
const TOPICS = [...NOTIFICATION_TOPICS, ...ADMIN_TOPICS];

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
                topic: { type: 'string', multiple: true },
                yes: { type: 'boolean', default: false },
                help: { type: 'boolean', short: 'h', default: false },
            },
        }).values;
    } catch (error) {
        return usage(error.message);
    }
}

function connect(env) {
    const serviceAccount = loadServiceAccount(env);
    if (!serviceAccount) throw new Error(`No Firebase credentials found for ${env} (see README: service-account${env === 'dev' ? '-dev' : ''}.json)`);
    const app = initializeApp({ credential: cert(serviceAccount) }, 'resubscribe-topics');
    return { firestore: getFirestore(app), messaging: getMessaging(app), project: serviceAccount.project_id };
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
    if (!ENVS.includes(args.env)) usage('--env must be prod or dev');
    const unknown = (args.topic ?? []).filter((t) => !TOPICS.includes(t));
    if (unknown.length) usage(`unknown topic ${unknown.join(', ')}; topics are ${TOPICS.join(', ')}`);
    const topics = args.topic?.length ? args.topic : null;
    const dryRun = args['dry-run'];

    const { firestore, messaging, project } = connect(args.env);
    if (!dryRun && args.env === 'prod' && !args.yes
        && !(await confirm(`Subscribe every device to its topics in PROD (${project})?`))) {
        console.log('Cancelled; nothing subscribed.');
        return 0;
    }
    console.log(`${dryRun ? 'Dry run: ' : ''}topic subscriptions in ${args.env} (${project})${topics ? ` for ${topics.join(', ')}` : ''}`);
    const { results, deadTokens } = await resubscribeAllTopics(firestore, messaging, { dryRun, topics, log: console.log });

    if (dryRun) {
        console.log('Run again without --dry-run to subscribe them.');
        return 0;
    }
    if (deadTokens) {
        console.log(`${deadTokens} device tokens are no longer registered (app uninstalled or reset). `
            + 'Remove them with the CLI: Users → Clean up invalid device tokens.');
    }
    const otherFailures = [...results.values()].some((r) => r.errors.size);
    return otherFailures ? 1 : 0;
}

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        console.error(`\nResubscribe failed: ${error.message}`);
        process.exit(1);
    });
