import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  initializeFirestore,
  getFirestore,
  Firestore,
  setLogLevel,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';

// Suppress internal Firestore SDK verbose warnings (like BloomFilter optimization fallback)
try {
  setLogLevel('error');
} catch {
  // ignore
}

// Silence benign internal @firebase/firestore SDK noise (e.g. BloomFilter fallback
// and 1ms cross-tab IndexedDB lease clock skew in persistentMultipleTabManager).
// Note: @firebase/logger passes the timestamp/tag in args[0] and the message in args[1].
if (typeof console !== 'undefined' && !(console as any).__winmobileFirestoreFilterApplied) {
  (console as any).__winmobileFirestoreFilterApplied = true;
  const isBenignFirestoreSdkNoise = (args: any[]): boolean =>
    args.some((arg) => {
      const text =
        typeof arg === 'string'
          ? arg
          : arg && typeof arg === 'object' && typeof arg.message === 'string'
            ? arg.message
            : '';
      if (!text) return false;
      return (
        text.includes('BloomFilter') ||
        text.includes('BloomFilterError') ||
        text.includes('Detected an update time that is in the future')
      );
    });

  const origError = console.error;
  console.error = (...args: any[]) => {
    if (isBenignFirestoreSdkNoise(args)) return;
    origError.apply(console, args);
  };
  const origWarn = console.warn;
  console.warn = (...args: any[]) => {
    if (isBenignFirestoreSdkNoise(args)) return;
    origWarn.apply(console, args);
  };
}

const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();

export const auth = getAuth(app);

const databaseId = firebaseConfig.firestoreDatabaseId || undefined;

let firestoreInstance: Firestore;
try {
  firestoreInstance = initializeFirestore(app, {
    experimentalForceLongPolling: true,
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager(),
    }),
  }, databaseId);
} catch {
  firestoreInstance = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
}

export const db = firestoreInstance;

export const storage = getStorage(app);

export { firebaseConfig };
export default app;
