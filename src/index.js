// useful link: https://firebase.google.com/docs/admin/setup/#node.js_3
import { cert, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { getMessaging } from "firebase-admin/messaging";

const env = process.env.WPA_BE_ENV || 'local_dev';

import { getConfig } from "./config/config.js";
const config = getConfig(env);

initializeApp({ credential: cert(config.serviceAccount) });

const firestore = getFirestore();
const auth = getAuth();
const messaging = getMessaging();    

export {
    firestore,
    auth,
    env,
    messaging
};
