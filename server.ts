import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';
import OpenAI from 'openai';
import { collection, getDocs, doc, getDoc, setDoc, deleteField } from 'firebase/firestore';
import { db } from './src/lib/firebase';
import { 
  openAiAssistantTools, 
  AI_SYSTEM_INSTRUCTION, 
  executeQueryPosReports, 
  executeAddInventoryItem,
  executeUpdateProductPrice,
  executeQueryInventoryProducts,
  executeGeneratePdfReport,
  executeCheckMarketPriceGoogleSearch,
  executeOpenAiChatCompletionWithTools
} from './server/aiAssistant';
import {
  executePostProductAdToFacebook,
  testFacebookConnection,
  findProductForAd,
  generateSocialAdCaption,
  generateSocialAdImage,
  publishPhotoToFacebook
} from './server/facebookPostService';
import { FacebookAdPostRecord } from './src/types';
import { detectProductKind, isPhoneProduct, buildProductVisualPrompt } from './src/data/categoryTaxonomy';
import { generateTextWithAiFallback, formatResponsesOutput, executeOpenAiResponseAgenticLoop } from './server/aiFallbackWrapper';
import {
  handleTelegramWebhook,
  handleSetupTelegramWebhook,
  handleTelegramWebhookInfo,
  startTelegramPolling,
  stopTelegramPolling,
} from './server/telegramBot';
import {
  registerServerStateSnapshotGetter,
  ensureAuth,
  getLastFirestoreAuthError,
  fetchOwnerSecretsVault,
  invalidateOwnerSecretsCache,
  invalidateGlobalSettingsCache,
} from './server/posFirestoreService';
import { archiveSalesData, listArchivedFiles } from './server/archiveService';
import {
  DEFAULT_COPILOT_MODEL,
  DEFAULT_TELEGRAM_MODEL,
  DEFAULT_MARKETING_TEXT_MODEL,
  DEFAULT_MARKETING_IMAGE_MODEL,
  OPENAI_CHAT_DEFAULT,
  OPENAI_IMAGE_DEFAULT,
  OPENAI_IMAGE_FAST,
  GEMINI_TEXT_DEFAULT,
  GEMINI_TEXT_LITE,
  GEMINI_IMAGE_DEFAULT,
  GEMINI_IMAGE_PRO,
  normalizeAiChatModel,
  normalizeMarketingTextModel,
  normalizeGeminiImageModel,
  isGeminiModel,
} from './src/config/aiModels';

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  const PORT = Number(process.env.PORT) || 3000;

  // JSON payload parser for base64 image data (hardened 5MB limit to prevent DoS attacks)
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true, limit: '5mb' }));

  // Read Firebase config for server-side ID token verification (R1 & R2)
  let firebaseWebApiKey = process.env.VITE_FIREBASE_API_KEY || '';
  try {
    const cfgPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      if (parsedCfg?.apiKey) {
        firebaseWebApiKey = String(parsedCfg.apiKey).trim();
      }
    }
  } catch {
    // Ignore read error
  }

  // Optional backend-only secret token (never exposed via VITE_*)
  const SERVER_ONLY_API_TOKEN = (process.env.API_AUTH_TOKEN || '').trim();

  interface VerifiedCaller {
    uid: string;
    email: string;
    role: string;
    expiresAt: number;
  }
  const VERIFIED_TOKEN_CACHE_TTL_MS = 60_000;
  const VERIFIED_TOKEN_CACHE_MAX_ENTRIES = 1000;
  const verifiedTokenCache = new Map<string, VerifiedCaller>();

  function getTokenCacheKey(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  function pruneVerifiedTokenCache(now = Date.now()): void {
    for (const [key, entry] of verifiedTokenCache.entries()) {
      if (entry.expiresAt <= now) {
        verifiedTokenCache.delete(key);
      }
    }
    while (verifiedTokenCache.size > VERIFIED_TOKEN_CACHE_MAX_ENTRIES) {
      const oldestKey = verifiedTokenCache.keys().next().value;
      if (oldestKey === undefined) break;
      verifiedTokenCache.delete(oldestKey);
    }
  }

  function setVerifiedTokenCache(tokenKey: string, caller: VerifiedCaller): void {
    const now = Date.now();
    if (verifiedTokenCache.has(tokenKey)) {
      verifiedTokenCache.delete(tokenKey);
    } else if (verifiedTokenCache.size >= VERIFIED_TOKEN_CACHE_MAX_ENTRIES) {
      pruneVerifiedTokenCache(now);
      if (verifiedTokenCache.size >= VERIFIED_TOKEN_CACHE_MAX_ENTRIES) {
        const oldestKey = verifiedTokenCache.keys().next().value;
        if (oldestKey !== undefined) {
          verifiedTokenCache.delete(oldestKey);
        }
      }
    }
    verifiedTokenCache.set(tokenKey, caller);
  }

  const tokenCacheSweepTimer = setInterval(() => {
    pruneVerifiedTokenCache(Date.now());
  }, 60_000);
  if (typeof (tokenCacheSweepTimer as any).unref === 'function') {
    (tokenCacheSweepTimer as any).unref();
  }

  async function verifyCallerToken(token: string): Promise<VerifiedCaller | null> {
    if (!token) return null;

    // Allow backend-only API_AUTH_TOKEN if explicitly set on server environment
    if (SERVER_ONLY_API_TOKEN && token === SERVER_ONLY_API_TOKEN) {
      return {
        uid: 'server-admin',
        email: 'owner@apexpos.internal',
        role: 'Owner',
        expiresAt: Date.now() + VERIFIED_TOKEN_CACHE_TTL_MS,
      };
    }

    const tokenKey = getTokenCacheKey(token);
    const now = Date.now();
    const cached = verifiedTokenCache.get(tokenKey);
    if (cached) {
      if (cached.expiresAt > now) {
        // Refresh LRU recency on cache hit
        verifiedTokenCache.delete(tokenKey);
        verifiedTokenCache.set(tokenKey, cached);
        return cached;
      }
      verifiedTokenCache.delete(tokenKey);
    }

    if (!firebaseWebApiKey) return null;

    try {
      const lookupRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseWebApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken: token }),
        }
      );
      if (!lookupRes.ok) return null;
      const lookupData = (await lookupRes.json()) as any;
      const userInfo = lookupData?.users?.[0];
      if (!userInfo || !userInfo.localId) return null;

      const uid = String(userInfo.localId);
      const email = String(userInfo.email || '').toLowerCase();
      let customRole = '';
      if (userInfo.customAttributes) {
        try {
          const attrs = JSON.parse(userInfo.customAttributes);
          if (attrs?.role) customRole = String(attrs.role);
        } catch {
          // Ignore malformed customAttributes
        }
      }

      let resolvedRole = customRole;
      if (!resolvedRole) {
        if (email === 'phonemyatpaing950@gmail.com' && userInfo.emailVerified === true) {
          resolvedRole = 'Owner';
        } else {
          try {
            await ensureAuth();
            const accessSnap = await getDoc(doc(db, 'staffAccess', uid));
            if (accessSnap.exists() && accessSnap.data()?.role) {
              resolvedRole = String(accessSnap.data()?.role);
            }
          } catch {
            // Firestore lookup fallback
          }
        }
      }

      const caller: VerifiedCaller = {
        uid,
        email,
        role: resolvedRole || 'none',
        expiresAt: Date.now() + VERIFIED_TOKEN_CACHE_TTL_MS,
      };
      setVerifiedTokenCache(tokenKey, caller);
      return caller;
    } catch {
      return null;
    }
  }

  const VALID_STAFF_ROLES = new Set(['Cashier', 'Inventory_Staff', 'Manager', 'Owner']);

  function requireRole(...allowedRoles: string[]) {
    return (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const callerRole = String((req as any).user?.role || 'none');
      if (!allowedRoles.includes(callerRole)) {
        return res.status(403).json({
          success: false,
          error: `Forbidden: Requires one of the following roles: ${allowedRoles.join(', ')}.`,
        });
      }
      next();
    };
  }

  app.use('/api', async (req, res, next) => {
    // Only public health check, Telegram incoming webhook, and credential-verified staff login resolution are whitelisted
    // (Telegram sends its own cryptographic secret in X-Telegram-Bot-Api-Secret-Token; /auth/resolve-staff requires a valid password match before returning any staff data)
    if (
      req.path === '/health' ||
      req.path === '/webhook/telegram' ||
      req.path === '/auth/resolve-staff'
    ) {
      return next();
    }

    const rawProvided =
      (req.headers['authorization']?.replace(/^Bearer\s+/i, '')) ||
      req.headers['x-api-key'];
    const providedToken = typeof rawProvided === 'string' ? rawProvided.trim() : '';

    const verifiedUser = await verifyCallerToken(providedToken);
    if (!verifiedUser) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Valid Firebase authentication token required.',
      });
    }

    if (!VALID_STAFF_ROLES.has(verifiedUser.role)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Account does not have an assigned staff role.',
      });
    }

    (req as any).user = verifiedUser;
    next();
  });

  // Initialize Gemini client lazily (exclusively reading from process.env)
  let aiClient: GoogleGenAI | null = null;
  function getGenAI(): GoogleGenAI {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY environment variable is not configured in .env.');
    }
    if (!aiClient) {
      aiClient = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    }
    return aiClient;
  }

  // Initialize OpenAI client lazily for AI Copilot (exclusively reading from process.env)
  let openAiClient: OpenAI | null = null;
  function getOpenAI(): OpenAI {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY environment variable is not configured in .env.');
    }
    if (!openAiClient) {
      openAiClient = new OpenAI({
        apiKey,
      });
    }
    return openAiClient;
  }

  // Health check endpoint (R12: includes firestoreAuth status; returns 503 if credentials were supplied but failed or when ?strict=1 is queried)
  app.get('/api/health', async (req, res) => {
    const user = await ensureAuth();
    const firestoreAuth = Boolean(user);
    const hasConfiguredCreds = Boolean(
      (process.env.MCP_AUTH_EMAIL || process.env.FIREBASE_AUTH_EMAIL || '').trim() &&
      (process.env.MCP_AUTH_PASSWORD || process.env.FIREBASE_AUTH_PASSWORD || '').trim()
    );
    const strictCheck = req.query.strict === '1' || req.query.strict === 'true' || hasConfiguredCreds;
    const statusCode = strictCheck && !firestoreAuth ? 503 : 200;

    res.status(statusCode).json({
      status: statusCode === 200 ? 'ok' : 'degraded',
      version: 'v2-testing-server',
      time: new Date().toISOString(),
      firestoreAuth,
      firestoreAuthError: firestoreAuth ? null : getLastFirestoreAuthError(),
      hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
      hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  // Async PBKDF2 helper (runs on libuv threadpool so 310k iterations never block Node.js event loop)
  function pbkdf2Async(
    secret: string,
    salt: Buffer,
    iterations: number,
    keylen: number,
    digest: string
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      crypto.pbkdf2(secret, salt, iterations, keylen, digest, (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      });
    });
  }

  function timingSafeCompareStrings(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  // Server-side rate limiting & brute-force lockout store for /api/auth/resolve-staff
  const AUTH_IP_WINDOW_MS = 60 * 1000; // 1 minute
  const AUTH_IP_MAX_REQUESTS = 15;
  const AUTH_LOCKOUT_MAX_ATTEMPTS = 5;
  const AUTH_LOCKOUT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
  const AUTH_LOCKOUT_DURATION_MS = 5 * 60 * 1000; // 5 minutes
  const AUTH_TRACKER_MAX_ENTRIES = 10_000;

  const authIpRequests = new Map<string, { count: number; windowStart: number }>();
  const authLockouts = new Map<string, { attempts: number; firstAttemptAt: number; lockedUntil: number }>();

  function getClientIp(req: express.Request): string {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim();
    }
    if (Array.isArray(xff) && xff.length > 0) {
      return String(xff[0]).split(',')[0].trim();
    }
    return String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
  }

  function pruneAuthTrackers(now: number) {
    if (authIpRequests.size > AUTH_TRACKER_MAX_ENTRIES) {
      for (const [k, v] of authIpRequests) {
        if (now - v.windowStart >= AUTH_IP_WINDOW_MS) authIpRequests.delete(k);
      }
      if (authIpRequests.size > AUTH_TRACKER_MAX_ENTRIES) authIpRequests.clear();
    }
    if (authLockouts.size > AUTH_TRACKER_MAX_ENTRIES) {
      for (const [k, v] of authLockouts) {
        if (v.lockedUntil <= now && now - v.firstAttemptAt >= AUTH_LOCKOUT_WINDOW_MS) {
          authLockouts.delete(k);
        }
      }
      if (authLockouts.size > AUTH_TRACKER_MAX_ENTRIES) authLockouts.clear();
    }
  }

  function checkIpRateLimit(ip: string, now: number): { allowed: boolean; retryAfterSeconds: number } {
    pruneAuthTrackers(now);
    const entry = authIpRequests.get(ip);
    if (!entry || now - entry.windowStart >= AUTH_IP_WINDOW_MS) {
      authIpRequests.set(ip, { count: 1, windowStart: now });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    entry.count += 1;
    if (entry.count > AUTH_IP_MAX_REQUESTS) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.windowStart + AUTH_IP_WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function getActiveServerLockout(keys: string[], now: number): { locked: boolean; retryAfterSeconds: number } {
    for (const key of keys) {
      const state = authLockouts.get(key);
      if (!state) continue;
      if (state.lockedUntil > now) {
        return {
          locked: true,
          retryAfterSeconds: Math.max(1, Math.ceil((state.lockedUntil - now) / 1000)),
        };
      }
      if (state.lockedUntil > 0 && state.lockedUntil <= now) {
        authLockouts.delete(key);
      }
    }
    return { locked: false, retryAfterSeconds: 0 };
  }

  function recordServerFailedLogin(keys: string[], now: number): { locked: boolean; attempts: number; retryAfterSeconds: number } {
    pruneAuthTrackers(now);
    let maxAttempts = 0;
    let locked = false;
    let retryAfterSeconds = 0;

    for (const key of keys) {
      const existing = authLockouts.get(key);
      const expired = !existing || (now - existing.firstAttemptAt >= AUTH_LOCKOUT_WINDOW_MS && existing.lockedUntil <= now);
      const nextAttempts = expired ? 1 : existing.attempts + 1;
      const firstAttemptAt = expired ? now : existing.firstAttemptAt;
      const lockedUntil = nextAttempts >= AUTH_LOCKOUT_MAX_ATTEMPTS ? now + AUTH_LOCKOUT_DURATION_MS : 0;
      authLockouts.set(key, { attempts: nextAttempts, firstAttemptAt, lockedUntil });
      if (nextAttempts > maxAttempts) maxAttempts = nextAttempts;
      if (lockedUntil > now) {
        locked = true;
        retryAfterSeconds = Math.max(retryAfterSeconds, Math.ceil((lockedUntil - now) / 1000));
      }
    }

    return { locked, attempts: maxAttempts, retryAfterSeconds };
  }

  function clearServerFailedLogin(keys: string[]) {
    for (const key of keys) {
      authLockouts.delete(key);
    }
  }

  // New-browser staff login resolution endpoint: verifies staff password server-side before returning the staff profile
  // Keeps /staffUsers protected by isStaff() in firestore.rules while allowing brand-new browsers to log in
  app.post('/api/auth/resolve-staff', async (req, res) => {
    try {
      const now = Date.now();
      const clientIp = getClientIp(req);

      // 0a. Per-IP sliding window rate limit (mitigates DoS & password spraying)
      const rateLimit = checkIpRateLimit(clientIp, now);
      if (!rateLimit.allowed) {
        res.setHeader('Retry-After', String(rateLimit.retryAfterSeconds));
        return res.status(429).json({
          success: false,
          locked: true,
          retryAfterSeconds: rateLimit.retryAfterSeconds,
          error: `Too many login requests. Please wait ${rateLimit.retryAfterSeconds} seconds before trying again.`,
        });
      }

      const cleanIdentifier = String(req.body?.identifier || '').trim().toLowerCase().slice(0, 128);
      const cleanPassword = String(req.body?.password || '').trim().slice(0, 256);
      if (!cleanIdentifier || !cleanPassword) {
        return res.status(400).json({
          success: false,
          error: 'Username and password are required.',
        });
      }

      // 0b. Server-side per-account & IP+account failed-attempt lockout
      const lockoutKeys = [`id:${cleanIdentifier}`, `ip_id:${clientIp}:${cleanIdentifier}`];
      const existingLock = getActiveServerLockout(lockoutKeys, now);
      if (existingLock.locked) {
        res.setHeader('Retry-After', String(existingLock.retryAfterSeconds));
        const mins = Math.ceil(existingLock.retryAfterSeconds / 60);
        return res.status(429).json({
          success: false,
          locked: true,
          retryAfterSeconds: existingLock.retryAfterSeconds,
          error: `Account temporarily locked due to too many failed attempts. Please wait ${mins} minute(s) (${existingLock.retryAfterSeconds}s).`,
        });
      }

      await ensureAuth();

      const snap = await getDocs(collection(db, 'staffUsers'));
      let matchedStaff: any = null;
      const inputDigits = cleanIdentifier.replace(/\D/g, '');

      snap.forEach((docSnap) => {
        if (matchedStaff) return;
        const data = docSnap.data();
        if (!data || data.active === false) return;
        const uId = String(data.id || docSnap.id || '').trim().toLowerCase();
        const uName = String(data.username || '').trim().toLowerCase();
        const fullName = String(data.name || '').trim().toLowerCase();
        const email = String(data.email || '').trim().toLowerCase();
        const phoneDigits = String(data.phone || '').replace(/\D/g, '');

        if (
          uId === cleanIdentifier ||
          uName === cleanIdentifier ||
          fullName === cleanIdentifier ||
          (cleanIdentifier.includes('@') && email === cleanIdentifier) ||
          (inputDigits.length >= 6 && phoneDigits.endsWith(inputDigits))
        ) {
          matchedStaff = { ...data, id: data.id || docSnap.id };
        }
      });

      if (!matchedStaff) {
        const failState = recordServerFailedLogin(lockoutKeys, Date.now());
        if (failState.locked) {
          res.setHeader('Retry-After', String(failState.retryAfterSeconds));
          return res.status(429).json({
            success: false,
            locked: true,
            retryAfterSeconds: failState.retryAfterSeconds,
            error: `Too many failed attempts (${AUTH_LOCKOUT_MAX_ATTEMPTS}/${AUTH_LOCKOUT_MAX_ATTEMPTS}). Account locked for 5 minutes.`,
          });
        }
        return res.status(401).json({
          success: false,
          error: 'Invalid username or password.',
        });
      }

      // 1. Verify password asynchronously using libuv threadpool + constant-time timingSafeEqual
      let isPasswordValid = false;
      let needsServerPbkdf2Upgrade = false;
      if (
        typeof matchedStaff.credentialHash === 'string' &&
        matchedStaff.credentialHash.startsWith('pbkdf2_') &&
        typeof matchedStaff.credentialSalt === 'string' &&
        matchedStaff.credentialSalt.length >= 16
      ) {
        const rawIterations = Number(matchedStaff.credentialIterations) || 310000;
        const iterations = Math.min(Math.max(Math.floor(rawIterations), 10_000), 600_000);
        const cleanSaltHex = matchedStaff.credentialSalt.replace(/[^0-9a-fA-F]/g, '');
        const saltBuffer = Buffer.from(cleanSaltHex, 'hex');
        const derivedHex = (
          await pbkdf2Async(cleanPassword, saltBuffer, iterations, 32, 'sha256')
        ).toString('hex');
        isPasswordValid = timingSafeCompareStrings(`pbkdf2_${derivedHex}`, matchedStaff.credentialHash);
        if (isPasswordValid && (matchedStaff.pin || matchedStaff.password)) {
          needsServerPbkdf2Upgrade = true;
        }
      } else if (
        typeof matchedStaff.credentialHash === 'string' &&
        matchedStaff.credentialHash.startsWith('sha_')
      ) {
        const str = `winmobile_pos_v1:${cleanPassword}`;
        let h1 = 0xdeadbeef ^ str.length;
        let h2 = 0x41c6ce57 ^ str.length;
        for (let i = 0, ch; i < str.length; i++) {
          ch = str.charCodeAt(i);
          h1 = Math.imul(h1 ^ ch, 2654435761);
          h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        const legacyHash = `sha_${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
        isPasswordValid = timingSafeCompareStrings(legacyHash, matchedStaff.credentialHash);
        if (isPasswordValid) needsServerPbkdf2Upgrade = true;
      } else if (!matchedStaff.credentialHash) {
        const matchesPassword =
          Boolean(matchedStaff.password) && timingSafeCompareStrings(String(matchedStaff.password), cleanPassword);
        const matchesPin =
          Boolean(matchedStaff.pin) && timingSafeCompareStrings(String(matchedStaff.pin), cleanPassword);
        isPasswordValid = matchesPassword || matchesPin;
        if (isPasswordValid) needsServerPbkdf2Upgrade = true;
      }

      // Compute candidate emails and Firebase Auth passwords for this staff member (async PBKDF2)
      const cleanUsernameSlug = String(matchedStaff.username || matchedStaff.id || 'staff')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '') || 'staff';
      const internalEmail = `${cleanUsernameSlug}@apexpos.internal`;
      const primaryEmail =
        matchedStaff.email && String(matchedStaff.email).includes('@')
          ? String(matchedStaff.email).trim().toLowerCase()
          : internalEmail;

      const fixedSaltBytes = Buffer.from(
        `fb_auth_v2_${matchedStaff.id || matchedStaff.username}`,
        'utf8'
      ).subarray(0, 16);
      const derivedStrongHex = (
        await pbkdf2Async(`${matchedStaff.id}:${cleanPassword}`, fixedSaltBytes, 10000, 32, 'sha256')
      ).toString('hex');
      const strongPassword = `Pos#${derivedStrongHex.slice(0, 24)}!9`;
      const legacyPassword =
        cleanPassword.length >= 6 ? cleanPassword : `${cleanPassword}123456`.slice(0, 12);

      let resolvedFirebaseUid = String(matchedStaff.firebaseUid || '');

      // 2. Also check or synchronize with Firebase Authentication via IdentityToolkit REST API
      if (firebaseWebApiKey) {
        const candidateEmails = primaryEmail !== internalEmail ? [primaryEmail, internalEmail] : [primaryEmail];
        const candidatePasswords = Array.from(new Set([strongPassword, legacyPassword, cleanPassword]));

        let fbSignInMatched = false;
        for (const candEmail of candidateEmails) {
          if (fbSignInMatched) break;
          for (const candPass of candidatePasswords) {
            try {
              const signInRes = await fetch(
                `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(firebaseWebApiKey)}`,
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    email: candEmail,
                    password: candPass,
                    returnSecureToken: true,
                  }),
                }
              );
              if (signInRes.ok) {
                const signInData = (await signInRes.json().catch(() => ({}))) as any;
                if (signInData?.localId) {
                  fbSignInMatched = true;
                  isPasswordValid = true;
                  resolvedFirebaseUid = String(signInData.localId);
                  break;
                }
              }
            } catch {
              // Ignore transient fetch failure
            }
          }
        }

        // If local PBKDF2/hash matched but the staff account was not yet provisioned in Firebase Auth, provision it now
        if (isPasswordValid && !fbSignInMatched) {
          for (const candEmail of candidateEmails) {
            try {
              const signUpRes = await fetch(
                `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(firebaseWebApiKey)}`,
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    email: candEmail,
                    password: strongPassword,
                    displayName: String(matchedStaff.name || matchedStaff.username || matchedStaff.id),
                    returnSecureToken: true,
                  }),
                }
              );
              if (signUpRes.ok) {
                const signUpData = (await signUpRes.json().catch(() => ({}))) as any;
                if (signUpData?.localId) {
                  resolvedFirebaseUid = String(signUpData.localId);
                  break;
                }
              }
            } catch {
              // Ignore sign-up error if email already exists
            }
          }
        }
      }

      if (!isPasswordValid) {
        const failState = recordServerFailedLogin(lockoutKeys, Date.now());
        if (failState.locked) {
          res.setHeader('Retry-After', String(failState.retryAfterSeconds));
          return res.status(429).json({
            success: false,
            locked: true,
            retryAfterSeconds: failState.retryAfterSeconds,
            error: `Too many failed attempts (${AUTH_LOCKOUT_MAX_ATTEMPTS}/${AUTH_LOCKOUT_MAX_ATTEMPTS}). Account locked for 5 minutes.`,
          });
        }
        return res.status(401).json({
          success: false,
          error: 'Invalid username or password.',
        });
      }

      // Clear server-side lockout counters upon successful authentication
      clearServerFailedLogin(lockoutKeys);

      // 2b. Upgrade legacy/plaintext credential to salted PBKDF2 directly on the server (never leak hashes to response)
      if (needsServerPbkdf2Upgrade) {
        try {
          const newSalt = crypto.randomBytes(16);
          const newDerivedHex = (
            await pbkdf2Async(cleanPassword, newSalt, 310000, 32, 'sha256')
          ).toString('hex');
          await setDoc(
            doc(db, 'staffUsers', String(matchedStaff.id)),
            {
              credentialHash: `pbkdf2_${newDerivedHex}`,
              credentialSalt: newSalt.toString('hex'),
              credentialIterations: 310000,
              pin: deleteField(),
              password: deleteField(),
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
        } catch {
          // Non-fatal
        }
      }

      // 3. Ensure /staffAccess/{firebaseUid} is provisioned by the Owner server session so Cashier/Manager/Inventory_Staff pass isStaff() in firestore.rules
      if (resolvedFirebaseUid && VALID_STAFF_ROLES.has(String(matchedStaff.role || ''))) {
        matchedStaff.firebaseUid = resolvedFirebaseUid;
        try {
          await setDoc(
            doc(db, 'staffAccess', resolvedFirebaseUid),
            {
              uid: resolvedFirebaseUid,
              staffId: String(matchedStaff.id),
              username: String(matchedStaff.username || matchedStaff.id),
              name: String(matchedStaff.name || ''),
              role: String(matchedStaff.role),
              email: String(matchedStaff.email || primaryEmail),
              active: matchedStaff.active !== false,
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
          await setDoc(
            doc(db, 'staffUsers', String(matchedStaff.id)),
            {
              firebaseUid: resolvedFirebaseUid,
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
        } catch {
          // Non-fatal
        }
      }

      // S2: Strictly strip all credential secrets, hashes, salts, and iteration counts from HTTP response
      const sanitizedStaff = { ...matchedStaff };
      delete sanitizedStaff.pin;
      delete sanitizedStaff.password;
      delete sanitizedStaff.credentialHash;
      delete sanitizedStaff.credentialSalt;
      delete sanitizedStaff.credentialIterations;

      return res.json({
        success: true,
        staffUser: sanitizedStaff,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to resolve staff credentials.',
      });
    }
  });

  // Owner-only staff account creation & role provisioning endpoint (Critical #1, #2, #4)
  app.post('/api/staff', requireRole('Owner'), async (req, res) => {
    const { id, email, password, name, role, staffUser, firebaseUid } = req.body || {};

    // Case A: Updating staffUsers / staffAccess documents directly when staffUser object is supplied
    if (staffUser && staffUser.id && staffUser.role && !email && !password) {
      try {
        const cleanStaffRole = String(staffUser.role).trim();
        if (!VALID_STAFF_ROLES.has(cleanStaffRole)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid staff role specified.',
          });
        }
        await ensureAuth();
        const sanitizedStaff = { ...staffUser };
        delete sanitizedStaff.pin;
        delete sanitizedStaff.password;
        await setDoc(
          doc(db, 'staffUsers', String(staffUser.id)),
          {
            ...sanitizedStaff,
            pin: deleteField(),
            password: deleteField(),
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        );
        const targetUid = firebaseUid || staffUser.firebaseUid;
        if (targetUid) {
          await setDoc(
            doc(db, 'staffAccess', String(targetUid)),
            {
              uid: String(targetUid),
              staffId: String(staffUser.id),
              role: cleanStaffRole,
              name: String(staffUser.name || ''),
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
        }
        return res.json({ success: true, uid: targetUid ? String(targetUid) : undefined });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          error: err?.message || 'Failed to provision staff role.',
        });
      }
    }

    // Case B: Creating/provisioning Firebase Auth account + binding /staffAccess/{uid} on the server
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPass = String(password || '').trim();
    const cleanRole = String(role || 'Cashier').trim();

    if (!cleanEmail || !cleanPass || cleanPass.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Valid staff email and derived password are required.',
      });
    }

    if (!VALID_STAFF_ROLES.has(cleanRole)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid staff role specified.',
      });
    }

    if (!firebaseWebApiKey) {
      return res.status(500).json({
        success: false,
        error: 'Server Firebase configuration is missing apiKey.',
      });
    }

    try {
      let provisionedUid = '';

      // 1. Create account via Identity Toolkit REST API on the server
      const signUpRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(firebaseWebApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: cleanEmail,
            password: cleanPass,
            displayName: String(name || id || cleanEmail),
            returnSecureToken: true,
          }),
        }
      );
      const signUpData = (await signUpRes.json().catch(() => ({}))) as any;

      if (signUpRes.ok && signUpData?.localId) {
        provisionedUid = String(signUpData.localId);
      } else {
        // 2. If account already exists in Firebase Auth with this password, look up its UID
        const signInRes = await fetch(
          `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(firebaseWebApiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: cleanEmail,
              password: cleanPass,
              returnSecureToken: true,
            }),
          }
        );
        const signInData = (await signInRes.json().catch(() => ({}))) as any;
        if (signInRes.ok && signInData?.localId) {
          provisionedUid = String(signInData.localId);
        }
      }

      if (!provisionedUid) {
        return res.status(400).json({
          success: false,
          error: signUpData?.error?.message || 'Could not provision staff account in Firebase Auth.',
        });
      }

      // 3. Persist /staffAccess/{uid} on the server using the Owner service account
      try {
        await ensureAuth();
        await setDoc(
          doc(db, 'staffAccess', provisionedUid),
          {
            uid: provisionedUid,
            staffId: String(id || provisionedUid),
            role: cleanRole,
            name: String(name || id || cleanEmail),
            email: cleanEmail,
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        );
      } catch (accessErr) {
        console.warn('[API /api/staff] Notice: staffAccess write deferred to client Owner session:', accessErr);
      }

      return res.json({
        success: true,
        uid: provisionedUid,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Internal error provisioning staff account.',
      });
    }
  });

  // In-memory State Store for Periodic localStorage-to-Server and Multi-Tab Synchronization
  let serverStateSnapshot: Record<string, any> | null = null;
  let lastServerStateTimestamp = 0;
  // Per-IP sliding-window rate limiter on /api/* endpoints to prevent brute-force & abuse (H13)
  const API_RATE_BUCKETS_MAX_ENTRIES = 10_000;
  const apiRateBuckets = new Map<string, { count: number; resetAt: number }>();
  const apiRateSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of apiRateBuckets.entries()) {
      if (now > bucket.resetAt) {
        apiRateBuckets.delete(key);
      }
    }
  }, 60_000);
  if (typeof (apiRateSweepTimer as any).unref === 'function') {
    (apiRateSweepTimer as any).unref();
  }

  app.use('/api', (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'local';
    const isSensitiveRoute =
      req.path.startsWith('/archive-data') ||
      req.path.startsWith('/ai-assistant') ||
      req.path.startsWith('/extract-box-specs');
    const bucketKey = `${ip}:${isSensitiveRoute ? 'sensitive' : 'general'}`;
    const limitMax = isSensitiveRoute ? 40 : 240;
    const windowMs = 60_000;
    const now = Date.now();

    const current = apiRateBuckets.get(bucketKey);
    if (!current || now > current.resetAt) {
      if (!current && apiRateBuckets.size >= API_RATE_BUCKETS_MAX_ENTRIES) {
        const oldestKey = apiRateBuckets.keys().next().value;
        if (oldestKey !== undefined) apiRateBuckets.delete(oldestKey);
      }
      apiRateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    } else {
      current.count += 1;
      if (current.count > limitMax) {
        return res.status(429).json({
          success: false,
          error: 'Too many requests. Please wait a moment before trying again.',
        });
      }
    }
    next();
  });

  // Register empty snapshot getter (Firestore is now the sole authoritative store - H8)
  registerServerStateSnapshotGetter(() => null);

  // GET /api/sync-state - Deprecated (Firestore is the sole cross-device authority)
  app.get('/api/sync-state', (_req, res) => {
    return res.json({
      success: true,
      deprecated: true,
      hasUpdates: false,
      serverTimestamp: Date.now(),
      lastUpdatingTabId: '',
      data: null,
    });
  });

  // POST /api/sync-state - Deprecated no-op (prevents stale browser tabs from resurrecting deleted records in memory)
  app.post('/api/sync-state', (_req, res) => {
    return res.json({
      success: true,
      deprecated: true,
      updated: false,
      serverTimestamp: Date.now(),
    });
  });

  // Multimodal Vision Extraction for Phone Packaging Boxes and Barcode / IMEI Stickers
  app.post('/api/extract-box-specs', async (req, res) => {
    try {
      const { imageBase64, mimeType = 'image/jpeg' } = req.body;

      if (!imageBase64) {
        return res.status(400).json({
          success: false,
          error: 'No image data provided. Please capture or upload a photo of the phone packaging box.',
        });
      }

      // Strip out any data URL prefix if present (e.g. data:image/jpeg;base64,)
      const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9+]+;base64,/, '');

      // Chinese phone color dictionary and transliteration helper
      const translateChineseColorToEnglish = (rawColor: string): string => {
        if (!rawColor) return '';
        let c = String(rawColor).trim();
        // Remove common label prefixes like 颜色: / 颜色：
        c = c.replace(/^(颜色|顏色|COLOR|Color|Col)[\s:：]*/i, '').trim();

        const colorMap: Record<string, string> = {
          // Titanium series (iPhone 15/16 Pro, Xiaomi 14/15 Ultra, Galaxy S24/S25 Ultra)
          '原色钛金属': 'Natural Titanium',
          '原色钛': 'Natural Titanium',
          '钛原色': 'Natural Titanium',
          '黑色钛金属': 'Black Titanium',
          '钛黑': 'Titanium Black',
          '白色钛金属': 'White Titanium',
          '钛白': 'Titanium White',
          '蓝色钛金属': 'Blue Titanium',
          '钛蓝': 'Titanium Blue',
          '沙漠钛金属': 'Desert Titanium',
          '沙漠金': 'Desert Sand Gold',
          '沙漠钛': 'Desert Titanium',
          '钛灰色': 'Titanium Gray',
          '钛灰': 'Titanium Gray',
          '钛空银': 'Space Silver',
          '钛银': 'Titanium Silver',

          // Black & Dark tones
          '暗夜黑': 'Midnight Black',
          '子夜黑': 'Midnight Black',
          '幻夜黑': 'Phantom Black',
          '幻影黑': 'Phantom Black',
          '曜石黑': 'Obsidian Black',
          '曜黑': 'Obsidian Black',
          '玄黑': 'Space Black',
          '碳黑': 'Carbon Black',
          '深空黑': 'Space Black',
          '深空黑色': 'Space Black',
          '亮黑': 'Jet Black',
          '墨黑': 'Ink Black',
          '石墨色': 'Graphite',
          '石墨黑': 'Graphite Black',
          '黑色': 'Black',
          '纯黑': 'Pure Black',
          '黑': 'Black',

          // White & Light tones
          '星芒白': 'Starlight White',
          '星光白': 'Starlight White',
          '星光色': 'Starlight',
          '珍珠白': 'Pearl White',
          '冰川白': 'Glacier White',
          '雪山白': 'Snow Mountain White',
          '陶瓷白': 'Ceramic White',
          '云朵白': 'Cloud White',
          '羽砂白': 'Feather Sand White',
          '白色': 'White',
          '纯白': 'Pure White',
          '白': 'White',

          // Gray & Silver tones
          '深空灰': 'Space Gray',
          '深空灰色': 'Space Gray',
          '星空灰': 'Starry Gray',
          '太空银': 'Space Silver',
          '亮银': 'Bright Silver',
          '流光银': 'Liquid Silver',
          '银色': 'Silver',
          '灰色': 'Gray',
          '银': 'Silver',
          '灰': 'Gray',

          // Blue tones
          '远峰蓝': 'Sierra Blue',
          '海湾蓝': 'Bay Blue',
          '海蓝色': 'Ocean Blue',
          '天青蓝': 'Sky Blue',
          '天空蓝': 'Sky Blue',
          '冰川蓝': 'Glacier Blue',
          '冰霜蓝': 'Frost Blue',
          '暮光蓝': 'Twilight Blue',
          '深海蓝': 'Deep Sea Blue',
          '宝石蓝': 'Sapphire Blue',
          '海洋蓝': 'Ocean Blue',
          '幻影蓝': 'Phantom Blue',
          '浅蓝': 'Light Blue',
          '蓝色': 'Blue',
          '深蓝': 'Dark Blue',
          '蓝': 'Blue',

          // Purple tones
          '极光紫': 'Aurora Purple',
          '暮光紫': 'Twilight Purple',
          '暗夜紫': 'Midnight Purple',
          '深紫色': 'Deep Purple',
          '深紫': 'Deep Purple',
          '暗紫': 'Deep Purple',
          '香芋紫': 'Taro Purple',
          '罗兰紫': 'Lavender Purple',
          '紫罗兰': 'Violet Purple',
          '幻影紫': 'Phantom Purple',
          '魅夜紫': 'Phantom Purple',
          '烟雨紫': 'Misty Purple',
          '紫色': 'Purple',
          '紫': 'Purple',

          // Green tones
          '苍岭绿': 'Alpine Green',
          '森林绿': 'Forest Green',
          '橄榄绿': 'Olive Green',
          '翡翠绿': 'Emerald Green',
          '松岭绿': 'Pine Green',
          '薄荷绿': 'Mint Green',
          '草木绿': 'Grass Green',
          '墨绿': 'Dark Green',
          '青色': 'Cyan Green',
          '青绿': 'Teal Green',
          '浅绿': 'Light Green',
          '绿色': 'Green',
          '绿': 'Green',

          // Gold & Rose tones
          '流光金': 'Champagne Gold',
          '土豪金': 'Gold',
          '香槟金': 'Champagne Gold',
          '琥珀金': 'Amber Gold',
          '金色': 'Gold',
          '金': 'Gold',
          '玫瑰金': 'Rose Gold',
          '玫瑰金色': 'Rose Gold',

          // Pink & Coral tones
          '樱花粉': 'Sakura Pink',
          '玫瑰粉': 'Rose Pink',
          '珊瑚粉': 'Coral Pink',
          '粉色': 'Pink',
          '粉': 'Pink',

          // Orange & Yellow tones
          '日落橙': 'Sunset Orange',
          '活力橙': 'Dynamic Orange',
          '珊瑚橙': 'Coral Orange',
          '橙色': 'Orange',
          '橙': 'Orange',
          '柠檬黄': 'Lemon Yellow',
          '明黄色': 'Bright Yellow',
          '黄色': 'Yellow',
          '黄': 'Yellow',

          // Red tones
          '中国红': 'Product Red',
          '烈焰红': 'Flame Red',
          '酒红': 'Burgundy Red',
          '红色': 'Red',
          '红': 'Red',
        };

        // Exact match
        if (colorMap[c]) return colorMap[c];

        // Substring matching for compound names (e.g. "极光紫色", "暗夜黑色")
        for (const [zh, en] of Object.entries(colorMap)) {
          if (c.includes(zh) && zh.length >= 2) {
            return en;
          }
        }

        // If string contains Chinese characters, attempt single character mappings
        if (/[\u4e00-\u9fff]/.test(c)) {
          for (const [zh, en] of Object.entries(colorMap)) {
            if (c.includes(zh)) {
              return en;
            }
          }
        }

        return c;
      };

      // Chinese brand normalizer
      const normalizeBrandName = (rawBrand: string): string => {
        if (!rawBrand) return '';
        const b = String(rawBrand).trim();
        const brandMap: Record<string, string> = {
          '小米': 'Xiaomi',
          '红米': 'Redmi',
          '苹果': 'Apple',
          '华为': 'Huawei',
          '荣耀': 'Honor',
          '三星': 'Samsung',
          '真我': 'Realme',
          '一加': 'OnePlus',
          '魅族': 'Meizu',
          '中兴': 'ZTE',
          '努比亚': 'Nubia',
          '黑鲨': 'Black Shark',
          '联想': 'Lenovo',
          '摩托罗拉': 'Motorola',
          '索尼': 'Sony',
          '传音': 'Tecno',
        };
        for (const [zh, en] of Object.entries(brandMap)) {
          if (b.includes(zh)) return en;
        }
        return b;
      };

      const prompt = `You are an expert mobile phone warehouse intake specialist, multilingual OCR inspector, and phone hardware cataloguer.
Examine this photo of a smartphone retail packaging box or product regulatory barcode sticker label.

Extract the following specifications in ENGLISH with extreme precision:
1. BRAND: The standard English phone manufacturer (e.g. Apple, Samsung, Xiaomi, Redmi, POCO, Google, OnePlus, OPPO, Vivo, Realme, Motorola, Sony, Tecno, Infinix, Nothing, Honor, Huawei). If brand is in Chinese (e.g. 小米, 红米, 苹果, 华为, 荣耀), translate to English ("Xiaomi", "Redmi", "Apple", "Huawei", "Honor").
2. MODEL: The full standard English model name/series (e.g. "Redmi Note 14 Pro 5G", "iPhone 15 Pro Max", "Galaxy S24 Ultra", "Pixel 9 Pro"). If Chinese model text appears (e.g. 红米 Note 14 Pro), convert to official English ("Redmi Note 14 Pro 5G").
3. COLOR: The official color name IN ENGLISH.
   CRITICAL REQUIREMENT FOR COLOR:
   - If the color on the box label is written in Chinese (e.g. 幻夜黑, 暗夜黑, 曜石黑, 子夜黑, 极光紫, 冰川蓝, 钛原色, 原色钛金属, 沙漠金, 星芒白, 翡翠绿, 银色, 深空灰, 苍岭绿, 暮光紫, 浅蓝色, 黑色, 白色, 灰色, 金色), translate or localize it into the official English marketing color moniker (e.g. "Midnight Black", "Obsidian Black", "Aurora Purple", "Glacier Blue", "Natural Titanium", "Desert Titanium", "Starlight White", "Emerald Green", "Space Silver", "Space Gray", "Alpine Green", "Twilight Purple", "Sky Blue", "Black", "White").
   - NEVER return solely Chinese characters in the color field. Output the English color name (e.g., "Midnight Black" or "Aurora Purple").
4. RAM: RAM memory capacity if specified on the box (e.g. "8GB", "12GB", "16GB"). If not indicated (like on iPhones) or absent, set to "-" or empty.
5. ROM: Storage / ROM capacity (e.g. "64GB", "128GB", "256GB", "512GB", "1TB").
6. IMEI1: The 15-digit primary International Mobile Equipment Identity number usually found next to "IMEI 1", "IMEI/MEID", or the primary barcode. Extract numbers only (15 digits). If unreadable or missing, leave empty string "".
7. IMEI2: The secondary 15-digit IMEI number (IMEI 2 or eSIM IMEI) if present on dual-SIM / eSIM boxes.
8. BARCODE: The EAN-13, UPC, or primary product barcode digits.
9. SERIAL NUMBER: The Serial Number (S/N) if printed on the label.
10. CONFIDENCE: Overall assessment of detection accuracy: "high", "medium", "low", or "unreadable".
11. DETECTION NOTES: Any helpful message regarding image clarity, glare, blurred digits, translated Chinese fields, or missing fields (e.g. "IMEI 1 extracted clearly; color translated from Chinese (极光紫) to Aurora Purple").

If the image is blurry, poorly lit, or does not show a phone box/label, set confidence to "low" or "unreadable" and explain in detectionNotes.`;

      let parsedData: any = null;
      let engineUsed = '';

      // Clean IMEI helper
      const cleanImei = (val?: any) => {
        if (!val) return '';
        const str = String(val).trim();
        const digits = str.replace(/[^0-9]/g, '');
        return digits.length >= 14 && digits.length <= 16 ? digits : str;
      };

      // Strategy 1: Try Gemini API
      const geminiKey = process.env.GEMINI_API_KEY;
      if (geminiKey) {
        try {
          const ai = getGenAI();
          const response = await ai.models.generateContent({
            model: GEMINI_TEXT_DEFAULT,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType,
                    data: cleanBase64,
                  },
                },
                {
                  text: prompt,
                },
              ],
            },
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  brand: { type: Type.STRING },
                  model: { type: Type.STRING },
                  color: { type: Type.STRING },
                  ram: { type: Type.STRING },
                  rom: { type: Type.STRING },
                  imei1: { type: Type.STRING },
                  imei2: { type: Type.STRING },
                  barcode: { type: Type.STRING },
                  serialNumber: { type: Type.STRING },
                  confidence: { type: Type.STRING },
                  detectionNotes: { type: Type.STRING },
                },
                required: ['brand', 'model', 'color', 'ram', 'rom', 'imei1', 'confidence', 'detectionNotes'],
              },
            },
          });

          if (response.text) {
            parsedData = JSON.parse(response.text.trim());
            engineUsed = 'Gemini 4 Hydrogen Vision';
          }
        } catch (geminiError: any) {
          console.warn('Gemini vision extraction failed, falling back to OpenAI Vision:', geminiError?.message || geminiError);
        }
      }

      // Strategy 2: Fallback to OpenAI Vision (GPT-4o-mini)
      if (!parsedData && process.env.OPENAI_API_KEY) {
        try {
          const openai = getOpenAI();
          const aiResponse = await openai.chat.completions.create({
            model: OPENAI_CHAT_DEFAULT,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'system',
                content: `${prompt}\nRespond strictly with a JSON object containing keys: brand, model, color, ram, rom, imei1, imei2, barcode, serialNumber, confidence, detectionNotes.`,
              },
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: 'Please examine this smartphone box/label photo and extract all hardware specifications, barcodes and IMEIs into the specified JSON format.',
                  },
                  {
                    type: 'image_url',
                    image_url: {
                      url: `data:${mimeType};base64,${cleanBase64}`,
                    },
                  },
                ],
              },
            ],
            temperature: 0.1,
          });

          const content = aiResponse.choices[0]?.message?.content;
          if (content) {
            parsedData = JSON.parse(content.trim());
            engineUsed = 'AI Vision Engine (GPT-4o-mini)';
          }
        } catch (openaiError: any) {
          console.error('OpenAI vision extraction failed:', openaiError);
          throw new Error(`AI Vision extraction error: ${openaiError?.message || 'OpenAI service unavailable'}`);
        }
      }

      if (!parsedData) {
        throw new Error('AI Vision service is currently unavailable. Please verify your API key in Settings > Secrets or take a clearer photo.');
      }

      const rawColor = (parsedData.color || '').trim();
      const translatedColor = translateChineseColorToEnglish(rawColor);
      const rawBrand = (parsedData.brand || '').trim();
      const normalizedBrand = normalizeBrandName(rawBrand);

      const result = {
        brand: normalizedBrand || rawBrand,
        model: (parsedData.model || '').trim(),
        color: translatedColor || rawColor,
        ram: (parsedData.ram || '').trim(),
        rom: (parsedData.rom || '').trim(),
        imei1: cleanImei(parsedData.imei1),
        imei2: cleanImei(parsedData.imei2),
        barcode: String(parsedData.barcode || '').replace(/[^0-9]/g, '').trim(),
        serialNumber: (parsedData.serialNumber || '').trim(),
        confidence: parsedData.confidence || 'medium',
        detectionNotes: parsedData.detectionNotes || (engineUsed ? `Analyzed with ${engineUsed}` : ''),
      };

      return res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      console.error('Error during box specs extraction:', error);
      let errorMessage = error?.message || 'Unknown server error during image analysis.';
      
      // Clean up raw JSON error messages if any crept through
      if (typeof errorMessage === 'string' && errorMessage.includes('UNAUTHENTICATED')) {
        errorMessage = 'AI Authentication notice: Request had invalid or expired credentials. Please verify your API key in Settings > Secrets.';
      }

      return res.status(500).json({
        success: false,
        error: errorMessage,
      });
    }
  });

  // Direct Two-Way Telegram Bot Webhook Integration
  app.post('/api/webhook/telegram', (req, res) =>
    handleTelegramWebhook(req, res, getOpenAI, getGenAI)
  );

  app.get('/api/webhook/telegram', (req, res) => {
    res.json({
      status: 'online',
      service: 'Direct Telegram Webhook for Golden Star Mobile POS AI Assistant',
      timestamp: new Date().toISOString(),
      usage: 'Configure your Telegram Bot Webhook to point to POST /api/webhook/telegram',
    });
  });

  app.get('/api/setup-telegram-webhook', requireRole('Owner'), handleSetupTelegramWebhook);
  app.post('/api/setup-telegram-webhook', requireRole('Owner'), handleSetupTelegramWebhook);
  app.get('/api/telegram-webhook-info', requireRole('Owner'), handleTelegramWebhookInfo);

  // Direct Telegram Bot Polling Control (Owner only)
  app.post('/api/telegram-polling/start', requireRole('Owner'), (req, res) => {
    startTelegramPolling(getOpenAI, getGenAI);
    res.json({ success: true, message: 'Telegram bot long-polling started.' });
  });

  app.post('/api/telegram-polling/stop', requireRole('Owner'), (req, res) => {
    stopTelegramPolling();
    res.json({ success: true, message: 'Telegram bot long-polling stopped.' });
  });

  // Interactive AI Chatbot Assistant with OpenAI Tool Calling (Function Calling)
  app.post('/api/chat-assistant', async (req, res) => {
    try {
      const { message, history = [], context = {}, attachments = [], model } = req.body;

      const userText = typeof message === 'string' ? message.trim() : '';
      if (!userText && (!attachments || attachments.length === 0)) {
        return res.status(400).json({
          success: false,
          error: 'Missing or invalid user message. Please provide a message or attach a file/photo.',
        });
      }

      // Determine active model from request, settings, or server environment
      const requestedModel = typeof model === 'string' ? model.trim() : '';
      const settingsModel = (context?.settings as any)?.secrets?.chatAssistantModel;
      const serverEnvModel = process.env.CHAT_ASSISTANT_MODEL;
      const candidateModel = requestedModel || settingsModel || serverEnvModel || DEFAULT_COPILOT_MODEL;

      let activeModel = normalizeAiChatModel(candidateModel, DEFAULT_COPILOT_MODEL);

      // Check admin authorization: verify exclusively against server ADMIN_AUDIT_KEY or verified Firebase ID token role (R1 & R2 — never trust req.body.userRole)
      const hasAuditKeyHeader = Boolean(
        process.env.ADMIN_AUDIT_KEY &&
        req.headers['x-admin-audit-key'] === process.env.ADMIN_AUDIT_KEY
      );
      const verifiedRole = String((req as any).user?.role || '').trim();
      const isPrivilegedStaffRole =
        verifiedRole === 'Owner' ||
        verifiedRole === 'Manager' ||
        verifiedRole === 'Admin';
      const isAdmin = Boolean(hasAuditKeyHeader || isPrivilegedStaffRole);
      (context as any).isAdmin = isAdmin;
      if (context.settings && typeof context.settings === 'object') {
        (context.settings as any).isAdmin = isAdmin;
        (context.settings as any).currentStaffRole = verifiedRole || 'Cashier';
      }

      const replyLanguage = req.body.language || 'my';
      let systemInstructionWithLang = AI_SYSTEM_INSTRUCTION;
      if (replyLanguage === 'my') {
        systemInstructionWithLang += `\n\n[MANDATORY BURMESE LANGUAGE POLICY - မြန်မာဘာသာဖြင့် အပြည့်အစုံ ဖြေကြားရန်]\nအသုံးပြုသူထံ အသံဖြင့်ဖြစ်စေ စာဖြင့်ဖြစ်စေ မြန်မာဘာသာ (Unicode) ဖြင့်သာ သဘာဝကျကျ ယဥ်ကျေးစွာ ပြန်လည်ဖြေကြားပေးပါ။ ဖုန်း Model နာမည်များနှင့် နည်းပညာအသုံးအနှုန်းများကို မူရင်းအတိုင်းထားပြီး ကျန်ရှင်းပြချက်များ၊ နှုတ်ခွန်းဆက်စကားများနှင့် စာရင်းများကို မြန်မာလို အပြည့်အစုံ ရှင်းပြပါ။`;
      }

      // Check for user attachments
      const imageAttachments = (attachments || []).filter((a: any) => 
        a.isImage || 
        (a.type && a.type.startsWith('image/')) || 
        (a.data && a.data.startsWith('data:image/'))
      );
      const fileAttachments = (attachments || []).filter((a: any) => !imageAttachments.includes(a));

      let promptWithFiles = userText;
      if (fileAttachments.length > 0) {
        const fileSections = fileAttachments.map((f: any) => {
          let content = f.textContent || '';
          if (!content && f.data && typeof f.data === 'string') {
            if (f.data.includes('base64,')) {
              try {
                const b64 = f.data.split('base64,')[1];
                content = Buffer.from(b64, 'base64').toString('utf-8');
              } catch {}
            }
          }
          const maxLen = 30000;
          const truncated = content.length > maxLen ? content.slice(0, maxLen) + '\n... [Remaining content truncated]' : content;
          return `\n\n=== ATTACHED FILE: ${f.name || 'document'} (${f.type || 'file'}, ${Math.round((f.size || 0) / 1024)} KB) ===\n${truncated || '[Document attached in non-text format]'}\n=== END ATTACHMENT ===`;
        }).join('');

        promptWithFiles = `${promptWithFiles || 'Please inspect and analyze the attached document(s).'}${fileSections}`.trim();
      }

      const targetOpenAiKey = process.env.OPENAI_API_KEY;

      // Tier 1: Gemini Direct Mode (when OpenAI key is missing or direct Gemini mode is selected without tools)
      if (!targetOpenAiKey && process.env.GEMINI_API_KEY) {
        const geminiKey = process.env.GEMINI_API_KEY;
        const ai = getGenAI();
        const geminiTargetModel = isGeminiModel(activeModel) ? activeModel : GEMINI_TEXT_DEFAULT;

        // Prepare store context for Gemini
        let storeContextText = `\n\n[STORE REAL-TIME INVENTORY & OPERATIONAL CONTEXT]\n`;
        storeContextText += `Store Name: ${context.settings?.storeName || context.settings?.shopName || 'Win Mobile & Gadgets'}\n`;
        storeContextText += `Currency: ${context.settings?.currencySymbol || 'MMK'}\n`;
        storeContextText += `Total Inventory SKU Count: ${context.products?.length || 0}\n`;
        storeContextText += `Today's Completed Sales Count: ${context.sales?.length || 0}\n`;
        if (context.products && context.products.length > 0) {
          storeContextText += `Key In-Stock Devices:\n`;
          for (const p of context.products.slice(0, 15)) {
            storeContextText += `- ${p.brand} ${p.model || p.name} (${p.ram || '-'} / ${p.rom || '-'}, Stock: ${p.stock}, Price: ${p.sellingPrice} MMK, SKU: ${p.sku})\n`;
          }
        }

        const contents: any[] = [];
        // Add conversation history
        for (const item of history.slice(-6)) {
          if (!item || !item.content) continue;
          contents.push({
            role: item.role === 'user' ? 'user' : 'model',
            parts: [{ text: item.content }],
          });
        }

        // Current turn parts with multimodal image support
        const userParts: any[] = [];
        for (const img of imageAttachments) {
          let data = img.data || '';
          let mime = img.type || 'image/jpeg';
          if (data.startsWith('data:')) {
            const parts = data.split(';base64,');
            mime = parts[0].replace('data:', '') || 'image/jpeg';
            data = parts[1] || '';
          }
          if (data) {
            userParts.push({ inlineData: { data, mimeType: mime } });
          }
        }
        userParts.push({ text: `${promptWithFiles}\n${storeContextText}` });
        contents.push({ role: 'user', parts: userParts });

        const searchResponse = await ai.models.generateContent({
          model: geminiTargetModel,
          contents,
          config: {
            systemInstruction: systemInstructionWithLang + `\n\n[LIVE GOOGLE SEARCH GROUNDING ACTIVE]\nYou are equipped with live Google Search grounding. Use Google Search to look up the latest smartphone specifications, official launch dates, current retail market prices in Myanmar (Kyats), exchange rates, tech news, and comparisons. Blend real-time Google web findings with the store's current internal inventory and sales context accurately.`,
            tools: [{ googleSearch: {} }],
          },
        });

        const candidate = searchResponse.candidates?.[0];
        const groundingMeta = candidate?.groundingMetadata;
        const sources: Array<{ title: string; url: string }> = [];
        if (groundingMeta?.groundingChunks) {
          for (const chunk of groundingMeta.groundingChunks) {
            if (chunk.web?.uri) {
              sources.push({
                title: chunk.web.title || chunk.web.uri,
                url: chunk.web.uri,
              });
            }
          }
        }

        return res.json({
          success: true,
          reply: searchResponse.text || '',
          modelUsed: geminiTargetModel,
          searchGrounding: true,
          groundingMetadata: {
            searchQueries: groundingMeta?.webSearchQueries || [],
            sources,
          },
          toolExecuted: null,
          createdProduct: null,
        });
      }

      // Tier 2: OpenAI API Key verification for legacy/OpenAI models
      if (!targetOpenAiKey) {
        return res.status(400).json({
          success: false,
          missingApiKey: true,
          error: 'OPENAI_API_KEY is not configured in the server environment (.env). Please configure your server .env to activate Aura Copilot.',
        });
      }

      const openai = getOpenAI();

      // Format conversation history for OpenAI Chat Completions API
      const formattedMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
        {
          role: 'system',
          content: systemInstructionWithLang,
        },
      ];

      // Add prior turns
      for (const item of history) {
        if (!item || !item.content) continue;
        const role: 'user' | 'assistant' = item.role === 'user' ? 'user' : 'assistant';
        formattedMessages.push({
          role,
          content: item.content,
        });
      }

      // Add current user prompt with vision support
      if (imageAttachments.length > 0) {
        const contentParts: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
          {
            type: 'text',
            text: promptWithFiles || 'Please inspect the attached photo/image and assist me with smartphone POS inventory or reporting.',
          },
        ];

        for (const img of imageAttachments) {
          const rawUrl = img.data || img.url || '';
          if (rawUrl) {
            const formattedUrl = rawUrl.startsWith('data:') 
              ? rawUrl 
              : `data:${img.type || 'image/jpeg'};base64,${rawUrl}`;
            contentParts.push({
              type: 'image_url',
              image_url: {
                url: formattedUrl,
                detail: 'high',
              },
            });
          }
        }

        formattedMessages.push({
          role: 'user',
          content: contentParts,
        });
      } else {
        formattedMessages.push({
          role: 'user',
          content: promptWithFiles || 'Hello',
        });
      }

      // Step 1: Initial call with OpenAI Tool Declarations using selected model
      const openAiExecutionModel = isGeminiModel(activeModel) ? OPENAI_CHAT_DEFAULT : activeModel;
      const response = await executeOpenAiChatCompletionWithTools(openai, {
        model: openAiExecutionModel,
        messages: formattedMessages,
        tools: openAiAssistantTools,
        tool_choice: 'auto',
        temperature: 0.3,
      });

      const choice = response.choices?.[0];
      const assistantMessage = choice?.message;
      const toolCalls = assistantMessage?.tool_calls;

      // If the model triggered one or more tool calls
      if (toolCalls && toolCalls.length > 0) {
        const toolCall = toolCalls[0];
        if (toolCall.type === 'function') {
          const functionName = toolCall.function.name;
          let parsedArgs: any = {};
          try {
            parsedArgs = JSON.parse(toolCall.function.arguments || '{}');
          } catch (e) {
            console.warn('[AI Assistant] Failed to parse tool arguments:', toolCall.function.arguments);
            parsedArgs = {};
          }

          // Strip any LLM-supplied isAdmin flag and enforce server-verified isAdmin
          delete parsedArgs.isAdmin;
          if (isAdmin) {
            parsedArgs.isAdmin = true;
          }

          console.log(`[AI Assistant] Executing OpenAI Function Call: ${functionName} with args:`, parsedArgs);

          let executionResult: any = null;
          let createdProduct: any = null;
          let updatedProduct: any = null;
          let facebookPost: any = null;
          let requiresClientPdfGeneration = false;
          let pdfReportConfig: any = null;

          if (functionName === 'query_pos_reports') {
            executionResult = executeQueryPosReports(parsedArgs, context);
          } else if (functionName === 'generate_pdf_report') {
            const pdfResult = executeGeneratePdfReport(parsedArgs, context);
            executionResult = pdfResult;
            requiresClientPdfGeneration = true;
            pdfReportConfig = {
              reportType: parsedArgs.report_type || pdfResult.reportType,
              date: parsedArgs.date || pdfResult.date,
              year: parsedArgs.year || pdfResult.year,
              dateRange: parsedArgs.date_range,
              imei: parsedArgs.imei,
              title: parsedArgs.title,
              reportName: pdfResult.reportName,
              filename: pdfResult.filename,
              data: pdfResult.data,
              exportPdfOptions: pdfResult.exportPdfOptions || null,
            };
          } else if (functionName === 'add_inventory_item') {
            const mutation = executeAddInventoryItem(parsedArgs, context);
            executionResult = mutation;
            if (mutation.createdProduct) {
              createdProduct = mutation.createdProduct;
            }
          } else if (functionName === 'update_product_price') {
            const updateResult = executeUpdateProductPrice(parsedArgs, context);
            executionResult = updateResult;
            if (updateResult.updatedProduct) {
              updatedProduct = updateResult.updatedProduct;
            }
          } else if (functionName === 'query_inventory_products') {
            executionResult = executeQueryInventoryProducts(parsedArgs, context);
          } else if (functionName === 'post_product_ad_to_facebook') {
            const fbResult = await executePostProductAdToFacebook(parsedArgs, context, openai, getGenAI);
            executionResult = fbResult;
            if (fbResult.facebookPost) {
              facebookPost = fbResult.facebookPost;
            }
          } else if (functionName === 'check_market_price_google_search') {
            const searchResult = await executeCheckMarketPriceGoogleSearch(parsedArgs, getGenAI);
            executionResult = searchResult;
          } else {
            executionResult = { error: `Tool ${functionName} is not recognized.` };
          }

          // Step 2: Feed assistant tool call and execution output back to OpenAI for final natural language synthesis
          const followUpMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
            ...formattedMessages,
            assistantMessage,
            {
              role: 'tool',
              tool_call_id: toolCall.id,
              content: JSON.stringify(executionResult),
            },
          ];

          const secondResponse = await executeOpenAiChatCompletionWithTools(openai, {
            model: openAiExecutionModel,
            messages: followUpMessages,
            tools: openAiAssistantTools,
            temperature: 0.3,
          });

          const replyText = secondResponse.choices?.[0]?.message?.content || 'Action executed successfully.';

          return res.json({
            success: true,
            reply: replyText,
            modelUsed: activeModel,
            toolExecuted: {
              name: functionName,
              args: parsedArgs,
              result: executionResult,
            },
            createdProduct: createdProduct || null,
            updatedProduct: updatedProduct || null,
            facebookPost: facebookPost || null,
            requiresClientPdfGeneration,
            pdfReportConfig: pdfReportConfig || null,
          });
        }
      }

      // No tool call, standard conversational reply (e.g. asking for missing IMEI or specifications)
      const replyText = assistantMessage?.content || "I'm here to assist with POS reports and inventory intake. How can I help you?";

      return res.json({
        success: true,
        reply: replyText,
        modelUsed: activeModel,
        toolExecuted: null,
        createdProduct: null,
      });
    } catch (error: any) {
      console.error('Error in /api/chat-assistant endpoint:', error);

      let statusCode = 500;
      let userFriendlyError = error?.message || 'Server error communicating with AI Assistant.';
      let isApiKeyMissing = false;
      let isInvalidKey = false;
      let isQuotaExceeded = false;

      if (!process.env.OPENAI_API_KEY || error?.message?.includes('OPENAI_API_KEY')) {
        statusCode = 400;
        isApiKeyMissing = true;
        userFriendlyError = 'OPENAI_API_KEY environment variable is not configured. Please set your OpenAI API key in the environment settings.';
      } else if (error?.status === 401 || error?.code === 'invalid_api_key' || error?.message?.includes('Incorrect API key') || error?.message?.includes('invalid_api_key')) {
        statusCode = 401;
        isInvalidKey = true;
        userFriendlyError = 'Invalid OpenAI API Key. Please verify that your OPENAI_API_KEY is valid in the environment settings.';
      } else if (error?.status === 429 || error?.code === 'insufficient_quota' || error?.message?.includes('quota') || error?.message?.includes('Rate limit')) {
        statusCode = 429;
        isQuotaExceeded = true;
        userFriendlyError = 'OpenAI API quota exceeded or rate limit reached. Please check your OpenAI account billing balance and usage limits.';
      }

      return res.status(statusCode).json({
        success: false,
        error: userFriendlyError,
        missingApiKey: isApiKeyMissing,
        invalidApiKey: isInvalidKey,
        quotaExceeded: isQuotaExceeded,
      });
    }
  });

  // Dedicated endpoint: Post product advertisement to Facebook (Owner/Manager only)
  app.post('/api/facebook/post-ad', requireRole('Owner', 'Manager'), async (req, res) => {
    try {
      const { productId, productQuery, customAdGoal, tone, imageMode, context } = req.body;
      let openai: OpenAI | null = null;
      try {
        openai = getOpenAI();
      } catch (err) {
        console.warn('[Facebook Direct API] OpenAI client unavailable, will use fallback.');
      }

      const result = await executePostProductAdToFacebook(
        {
          product_id: productId,
          product_query: productQuery,
          custom_ad_goal: customAdGoal,
          tone,
          image_mode: imageMode,
        },
        context || { products: [] },
        openai,
        getGenAI
      );

      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Server error publishing advertisement to Facebook.',
      });
    }
  });

  // =========================================================================
  // AUTOMATED SOCIAL MEDIA MARKETING - DEDICATED PIPELINE ENDPOINTS
  // =========================================================================

  // Step 3: AI Copywriting with Few-Shot Competitor Training & Custom Prompts
  app.post('/api/social-marketing/generate-copy', requireRole('Owner', 'Manager'), async (req, res) => {
    try {
      const { product, trainingText, promptInstruction, tone = 'exciting_retail', model, settings } = req.body;

      if (!product) {
        return res.status(400).json({ success: false, error: 'Product details are required for ad copywriting.' });
      }

      // Dynamic model selection with fallback default & legacy alias normalization
      let activeModel = normalizeMarketingTextModel(model, DEFAULT_MARKETING_TEXT_MODEL);

      const storeName = settings?.shopName || 'Golden Star Mobile';
      const currency = settings?.currencySymbol || 'MMK';
      const hotline = settings?.phone || settings?.whatsappNumber || '09-798123456';
      const address = settings?.address ? `${settings.address}, ${settings.cityCountry || ''}` : 'Yangon, Myanmar';
      const formattedPrice = `${Number(product.sellingPrice || 0).toLocaleString()} ${currency}`;
      const kind = detectProductKind(product);

      let specsLines: string[] = [];
      let persona = `You are an elite retail technology social media copywriter creating high-converting Facebook advertisements for "${storeName}".`;
      let categoryLabel = 'Consumer Electronics / Gadget';
      let featureGuidance = '';
      let negativeRule = '';
      let headlineEmojis = '🔥 📱 ✨';

      switch (kind) {
        case 'charger':
          persona = `You are an elite retail mobile accessories and power charging specialist copywriter creating high-converting Facebook advertisements for "${storeName}".`;
          categoryLabel = 'Fast Wall Charger & Power Adapter (Mobile Accessory)';
          headlineEmojis = '⚡ 🔌 🔋 🚀';
          specsLines = [
            `- Power Output / Model: ${product.model || product.name || 'High-Speed Fast Charging'}`,
            '- High-Speed Charging Protocol: Supports Fast Charging & Power Delivery',
            '- Safety Protection: Multi-circuit protection against overvoltage, overcharging, and extreme heat',
            product.color && product.color !== '-' && product.color.toLowerCase() !== 'standard' ? `- Color: ${product.color}` : null,
            `- Condition: ${(product.condition || 'brand_new').replace(/_/g, ' ')}`,
            `- Official Price: ${formattedPrice}`,
            `- Warranty: ${product.warrantyMonths ? `${product.warrantyMonths} Months Official Warranty` : 'Store Warranty Included'}`,
            `- SKU / Barcode: ${product.sku || product.barcode || '-'}`,
          ].filter(Boolean) as string[];
          featureGuidance = `
- Emphasize rapid battery charging, compact GaN/travel-friendly build, fast heat dissipation, and safety protection.
- Highlight universal compatibility across all smartphones (iPhone, Samsung Galaxy, Xiaomi, etc.) and USB-powered devices.`;
          negativeRule = `
CRITICAL CATEGORY ACCURACY RULE:
THIS PRODUCT IS A FAST CHARGER / ACCESSORY! IT IS NOT A SMARTPHONE!
You are STRICTLY FORBIDDEN from mentioning RAM, Storage/ROM, camera megapixels, zoom, selfie cameras, or smartphone screen displays!
Only write about charging wattage, speed, reliability, build quality, safety, and compatibility.`;
          break;

        case 'cable':
          persona = `You are an elite mobile accessories copywriter for "${storeName}".`;
          categoryLabel = 'High-Speed Charging & Data Cable';
          headlineEmojis = '🔌 ⚡ 🚀';
          specsLines = [
            `- Product: ${product.brand} ${product.model}`,
            '- Features: Fast power delivery, rapid data sync, reinforced braided construction, bend-tested longevity',
            product.color && product.color !== '-' ? `- Color: ${product.color}` : null,
            `- Price: ${formattedPrice}`,
            `- Warranty: ${product.warrantyMonths ? `${product.warrantyMonths} Months Warranty` : 'Store Warranty Included'}`,
          ].filter(Boolean) as string[];
          featureGuidance = '- Emphasize bend resistance, fast data sync, durable connectors, and tangle-free braided coating.';
          negativeRule = 'CRITICAL: THIS IS A CHARGING CABLE! DO NOT mention RAM, ROM, phone cameras, or screens!';
          break;

        case 'power_bank':
          persona = `You are an elite portable power & accessories copywriter for "${storeName}".`;
          categoryLabel = 'High-Capacity Portable Power Bank';
          headlineEmojis = '🔋 ⚡ ✈️';
          specsLines = [
            `- Product: ${product.brand} ${product.model}`,
            '- Features: High-density portable battery, multi-port fast charging, smart safety chip, LED power indicator',
            product.color && product.color !== '-' ? `- Color: ${product.color}` : null,
            `- Price: ${formattedPrice}`,
            `- Warranty: ${product.warrantyMonths ? `${product.warrantyMonths} Months Warranty` : 'Store Warranty Included'}`,
          ].filter(Boolean) as string[];
          featureGuidance = '- Emphasize reliable backup power on the go, multi-device charging, and safe flight travel compliance.';
          negativeRule = 'CRITICAL: THIS IS A POWER BANK! DO NOT mention RAM, ROM, phone cameras, or screens!';
          break;

        case 'audio':
          persona = `You are an elite consumer audio copywriter for "${storeName}".`;
          categoryLabel = 'Wireless Audio / Earbuds / Headphones';
          headlineEmojis = '🎵 🎧 🔊 ✨';
          specsLines = [
            `- Product: ${product.brand} ${product.model}`,
            '- Features: Crystal clear Hi-Fi sound, deep acoustic bass, long battery life with charging case, comfortable fit',
            product.color && product.color !== '-' ? `- Color: ${product.color}` : null,
            `- Price: ${formattedPrice}`,
            `- Warranty: ${product.warrantyMonths ? `${product.warrantyMonths} Months Warranty` : 'Store Warranty Included'}`,
          ].filter(Boolean) as string[];
          featureGuidance = '- Emphasize immersive sound quality, deep bass, battery endurance, and comfortable ergonomic design.';
          negativeRule = 'CRITICAL: THIS IS AN AUDIO PRODUCT! DO NOT mention phone RAM, ROM, or phone cameras!';
          break;

        case 'case_protector':
          categoryLabel = 'Protective Case / Screen Armor';
          headlineEmojis = '🛡️ ✨ 📱';
          specsLines = [
            `- Product: ${product.brand} ${product.model}`,
            '- Features: Military-grade drop protection, raised camera ring, ultra-slim ergonomic tactile grip',
            `- Price: ${formattedPrice}`,
          ];
          featureGuidance = '- Emphasize drop protection, scratch resistance, sleek profile, and lens safety.';
          negativeRule = 'CRITICAL: THIS IS A CASE / PROTECTOR! DO NOT mention internal phone electronics or RAM/ROM!';
          break;

        case 'cookware':
          categoryLabel = 'Kitchen & Home Appliance';
          headlineEmojis = '🍳 🍲 ✨';
          specsLines = [
            `- Product: ${product.brand} ${product.model}`,
            '- Features: Food-grade durable non-stick build, rapid even heating, energy efficient, easy clean',
            `- Price: ${formattedPrice}`,
          ];
          featureGuidance = '- Emphasize cooking speed, non-stick quality, durability, and healthy kitchen preparation.';
          negativeRule = 'CRITICAL: THIS IS COOKWARE! DO NOT mention phone specs!';
          break;

        case 'smartphone':
        default:
          categoryLabel = 'Flagship Smartphone / Mobile Device';
          headlineEmojis = '🔥 📱 ✨ 🚀';
          specsLines = [
            `- Brand & Model: ${product.brand} ${product.model}`,
            `- Full Name: ${product.name}`,
            product.ram && product.ram !== '-' ? `- RAM: ${product.ram}` : null,
            (product.rom || product.storage) && (product.rom !== '-' && product.storage !== '-') ? `- Storage / ROM: ${product.rom || product.storage}` : null,
            product.color && product.color !== '-' && product.color.toLowerCase() !== 'standard' ? `- Color: ${product.color}` : null,
            `- Condition: ${(product.condition || 'brand_new').replace(/_/g, ' ')}`,
            `- Official Price: ${formattedPrice}`,
            `- Warranty: ${product.warrantyMonths ? `${product.warrantyMonths} Months Official Warranty` : 'Store Warranty Included'}`,
            `- SKU / Barcode: ${product.sku || product.barcode || '-'}`,
          ].filter(Boolean) as string[];
          featureGuidance = '- Highlight processing performance, RAM/Storage, camera system, vivid display, and battery.';
          negativeRule = '';
          break;
      }

      // Adapt the professional bilingual tech marketer persona into the Responses API system instructions
      const responsesInstructions = `You are a professional bilingual (Burmese & English) retail tech marketing specialist and senior copywriter for "${storeName}".
${persona}
You specialize in viral, persuasive, high-converting social media promotional product posts for retail tech electronics stores.
You write engaging bilingual copy (Burmese and English) that resonates with shoppers on Facebook, highlighting competitive value, verified hardware specifications, official warranty, and urgent call-to-action.
${negativeRule ? `\n${negativeRule}` : ''}`;

      // User prompt requesting live competitor price/specs research with built-in web_search tool
      let promptInput = `Please search the internet using your built-in web_search tool for the latest competitor prices, current market retail pricing, and key hardware specifications for: "${product.brand} ${product.model || product.name}".

OUR STORE INVENTORY DETAILS:
- Store Name: ${storeName}
- Product Category: ${categoryLabel}
- Brand & Model: ${product.brand} ${product.model}
- Full Name: ${product.name}
${specsLines.join('\n')}
- Our Official Selling Price: ${formattedPrice}
- Condition: ${(product.condition || 'brand_new').replace(/_/g, ' ')}
- Warranty: ${product.warrantyMonths ? `${product.warrantyMonths} Months Official Store Warranty` : 'Store Warranty Included'}
- Hotline / Contact: ${hotline}
- Store Address: ${address}

KEY HIGHLIGHTS TO FOCUS ON:
${featureGuidance}
`;

      if (trainingText && trainingText.trim()) {
        promptInput += `\n\nCOMPETITOR & REFERENCE FEW-SHOT EXAMPLES (Mirror this tone, persuasive structure, and formatting rhythm closely):\n"""\n${trainingText.trim().substring(0, 4000)}\n"""\n`;
      }

      if (promptInstruction && promptInstruction.trim()) {
        promptInput += `\n\nSPECIFIC CAMPAIGN INSTRUCTIONS FROM STORE OPERATOR:\n"${promptInstruction.trim()}"\n`;
      }

      promptInput += `\nDESIRED TONE: ${tone}

AGENTIC TASK INSTRUCTIONS:
1. USE BUILT-IN WEB SEARCH: Look up current retail market pricing, competitor rates, and technical specs for "${product.brand} ${product.model || product.name}".
2. Compare competitor prices with our store's selling price (${formattedPrice}) to formulate an irresistible, high-value deal.
3. Write an engaging, high-converting Facebook promotional advertisement post.

FORMAT REQUIREMENTS:
1. Catchy headline hook with emojis relevant to this product (${headlineEmojis}).
2. Highlight 3-4 key product advantages matching the verified specs and market edge.
3. Clear price callout (${formattedPrice}) with any special offer or discount.
4. Urgency or value callout (limited stock, fast delivery, genuine warranty guarantee).
5. Clear Call to Action (Call ${hotline}, visit store at ${address}, or Send Message on Facebook).
6. 4-6 trending retail hashtags (e.g., #${product.brand.replace(/\s+/g, '')} #${(product.model || '').replace(/[^a-zA-Z0-9]/g, '')} #MyanmarShop #${storeName.replace(/\s+/g, '')}).
Write directly in engaging bilingual (Burmese & English) or fluent English suited for Facebook newsfeed engagement. Do NOT include markdown citation links like ([source](url)), citation footnotes, or conversational chatter; output only the final cleanly formatted advertisement copy.`;

      const deterministicFallback = () => {
        if (kind === 'charger') {
          return `⚡ SPECIAL FAST CHARGER PROMOTION! ⚡\n\n` +
            `🔌 ${product.name} (${product.brand} ${product.model})\n\n` +
            `⚡ Highlights:\n` +
            `• High-Speed Fast Charging Performance\n` +
            `• Multi-Device Intelligent Overvoltage & Thermal Safety\n` +
            `• Ultra-Compact & Travel-Friendly Design\n` +
            `• Universal compatibility across all smartphones & tablets\n\n` +
            `💰 Special Price: ${formattedPrice}\n` +
            (promptInstruction ? `🎁 Campaign Note: ${promptInstruction}\n\n` : '') +
            `🛡️ 100% Genuine with Warranty Guarantee\n` +
            `🚚 Fast Nationwide Delivery Available\n\n` +
            `📞 Hotline: ${hotline}\n` +
            `📍 Store: ${address}\n\n` +
            `#${product.brand} #FastCharger #${product.model} #Accessories #SpecialOffer`;
        } else {
          const phoneSpecs = [
            product.rom || product.storage ? `• Storage: ${product.rom || product.storage}` : null,
            product.ram ? `• RAM: ${product.ram}` : null,
            product.color && product.color !== '-' ? `• Color: ${product.color}` : null,
            `• Condition: ${(product.condition || 'Brand New').replace(/_/g, ' ').toUpperCase()}`,
          ].filter(Boolean).join('\n');

          return `🔥 NEW ARRIVAL SPECIAL PROMOTION! 🔥\n\n✨ ${product.name} (${product.brand} ${product.model})\n\n` +
            `📱 Specs Highlight:\n` +
            `${phoneSpecs}\n\n` +
            `💰 Special Price: ${formattedPrice}\n` +
            (promptInstruction ? `🎁 Campaign Note: ${promptInstruction}\n\n` : '') +
            `🛡️ 100% Genuine with Warranty Guarantee\n` +
            `🚚 Fast Nationwide Delivery Available\n\n` +
            `📞 Hotline: ${hotline}\n` +
            `📍 Store: ${address}\n\n` +
            `#${product.brand} #${product.model} #MobileShop #SpecialOffer`;
        }
      };

      let generatedCopy = '';

      // 1. Primary execution via new OpenAI client.responses.create() with web_search & multi-step agentic loop
      if (process.env.OPENAI_API_KEY) {
        const openai = getOpenAI();
        try {
          generatedCopy = await executeOpenAiResponseAgenticLoop({
            client: openai,
            model: activeModel,
            instructions: responsesInstructions,
            input: promptInput,
            enableWebSearch: true,
            temperature: 0.7,
            maxTokens: 1500,
          });
        } catch (openAiErr: any) {
          console.warn(`[Social Marketing] OpenAI Responses API failed with model ${activeModel} (${openAiErr?.message || openAiErr}). Attempting default fallback...`);
          // If a specific model fails or lacks access, retry with standard gpt-4o-mini
          if (activeModel !== OPENAI_CHAT_DEFAULT) {
            try {
              activeModel = OPENAI_CHAT_DEFAULT;
              generatedCopy = await executeOpenAiResponseAgenticLoop({
                client: openai,
                model: activeModel,
                instructions: responsesInstructions,
                input: promptInput,
                enableWebSearch: true,
                temperature: 0.7,
                maxTokens: 1500,
              });
            } catch (retryErr: any) {
              console.warn(`[Social Marketing] Fallback to ${OPENAI_CHAT_DEFAULT} failed:`, retryErr?.message || retryErr);
            }
          }
        }
      }

      // 2. Secondary fallback via centralized wrapper or deterministic rule engine
      if (!generatedCopy) {
        try {
          const aiResult = await generateTextWithAiFallback({
            userPrompt: promptInput,
            systemPrompt: responsesInstructions,
            preferProvider: 'openai',
            model: activeModel,
            enableWebSearch: true,
            temperature: 0.7,
            fallbackGenerator: deterministicFallback,
          });
          generatedCopy = aiResult.text;
        } catch {
          generatedCopy = deterministicFallback();
        }
      }

      return res.json({
        success: true,
        caption: generatedCopy.trim(),
        model: activeModel,
      });
    } catch (err: any) {
      console.error('Error in /api/social-marketing/generate-copy:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to generate ad copy.',
      });
    }
  });

  // Step 2: Media Management - Analyze Reference Photo for AI Prompt Optimization
  app.post('/api/social-marketing/analyze-reference-photo', requireRole('Owner', 'Manager'), async (req, res) => {
    try {
      const { image, product, settings } = req.body;
      if (!image) {
        return res.status(400).json({ success: false, error: 'Reference image is required.' });
      }

      const defaultPrompt = buildProductVisualPrompt(product || { name: 'Device' });
      const geminiKey = process.env.GEMINI_API_KEY;

      if (!geminiKey) {
        return res.json({
          success: true,
          detectedSummary: `Reference photo uploaded for ${product?.brand || ''} ${product?.model || 'Product'}.`,
          suggestedPrompt: defaultPrompt,
        });
      }

      try {
        const ai = getGenAI();
        let mimeType = 'image/jpeg';
        let cleanBase64 = '';

        if (image.startsWith('data:')) {
          const parts = image.split(';base64,');
          mimeType = parts[0].replace('data:', '') || 'image/jpeg';
          cleanBase64 = parts[1] || '';
        } else {
          const imgFetch = await fetch(image);
          const ab = await imgFetch.arrayBuffer();
          cleanBase64 = Buffer.from(ab).toString('base64');
          mimeType = imgFetch.headers.get('content-type') || 'image/jpeg';
        }

        if (!cleanBase64) {
          return res.json({ success: true, suggestedPrompt: defaultPrompt });
        }

        const prompt = `You are an elite commercial advertisement photographer. Analyze this product reference photo for "${product?.brand || ''} ${product?.model || product?.name || 'Device'}".
Extract the exact physical traits shown in this photo (colors, texture, finish, ports, logos, shape).
Output a JSON response with:
1. "productArchetype": exact category type (e.g. "Fast Charger Wall Adapter", "Smartphone", "Wireless Earbuds", "Power Bank", "Braided Cable")
2. "detectedFeatures": string summary of visual physical traits seen
3. "commercialPrompt": a single-paragraph photorealistic commercial advertisement photography prompt (max 65 words) featuring this exact product on an ultra-luxury obsidian pedestal with subtle dramatic rim lighting, soft reflections, 8k resolution.`;

        const resp = await ai.models.generateContent({
          model: GEMINI_TEXT_DEFAULT,
          contents: {
            parts: [
              { inlineData: { mimeType, data: cleanBase64 } },
              { text: prompt },
            ],
          },
          config: {
            responseMimeType: 'application/json',
          },
        });

        const parsed = JSON.parse(resp.text || '{}');
        return res.json({
          success: true,
          productArchetype: parsed.productArchetype,
          detectedFeatures: parsed.detectedFeatures,
          suggestedPrompt: parsed.commercialPrompt || defaultPrompt,
        });
      } catch (analysisErr: any) {
        console.log('[SocialMarketing] Gemini reference photo analysis notice:', analysisErr?.message);
        return res.json({
          success: true,
          suggestedPrompt: defaultPrompt,
        });
      }
    } catch (err: any) {
      console.error('Error in /api/social-marketing/analyze-reference-photo:', err);
      return res.status(500).json({ success: false, error: err?.message || 'Failed to analyze reference photo.' });
    }
  });

  // Step 2: Media Management - AI Image Generation (DALL-E / Studio Visual with Reference Support)
  app.post('/api/social-marketing/generate-image', requireRole('Owner', 'Manager'), async (req, res) => {
    try {
      const { product, prompt: customPrompt, settings, referenceImageUrl, model } = req.body;

      if (!product) {
        return res.status(400).json({ success: false, error: 'Product details required for AI image generation.' });
      }

      // Dynamic image model selection with fallback default & legacy alias normalization
      let activeImageModel = normalizeGeminiImageModel(model, DEFAULT_MARKETING_IMAGE_MODEL);

      const targetOpenAiKey = process.env.OPENAI_API_KEY;
      let openai: OpenAI | null = null;
      if (targetOpenAiKey) {
        try {
          openai = getOpenAI();
        } catch {}
      }

      // If user supplied a custom prompt or wants DALL-E
      let effectivePrompt = customPrompt?.trim() || buildProductVisualPrompt(product);

      let cleanRefBase64 = '';
      let refMimeType = 'image/jpeg';
      if (referenceImageUrl) {
        if (referenceImageUrl.startsWith('data:')) {
          const parts = referenceImageUrl.split(';base64,');
          refMimeType = parts[0].replace('data:', '') || 'image/jpeg';
          cleanRefBase64 = parts[1] || '';
        }
      }

      // If reference image was supplied and prompt was not heavily customized, try quick visual enrichment
      if (referenceImageUrl && !customPrompt && cleanRefBase64) {
        const geminiKey = process.env.GEMINI_API_KEY;
        if (geminiKey) {
          try {
            const ai = getGenAI();
            const enrichRes = await ai.models.generateContent({
              model: GEMINI_TEXT_DEFAULT,
              contents: {
                parts: [
                  { inlineData: { mimeType: refMimeType, data: cleanRefBase64 } },
                  { text: `Based on this product reference photo of ${product.brand} ${product.model}, write a 1-sentence commercial studio advertisement photography prompt (max 50 words) depicting this exact item on a sleek pedestal with studio rim lighting.` },
                ],
              },
            });
            const enriched = enrichRes.text?.trim();
            if (enriched && enriched.length > 20) {
              effectivePrompt = enriched;
            }
          } catch {}
        }
      }

      let generatedImageUrl: string | null = null;
      let source: string = 'curated_studio';
      let engine: string = 'Commercial Studio';

      // Tier 0: Google Gemini Image Generation & Editing
      if (isGeminiModel(activeImageModel)) {
        const geminiKey = process.env.GEMINI_API_KEY;
        if (geminiKey) {
          try {
            const ai = getGenAI();
            const candidateModels = [
              activeImageModel,
              GEMINI_IMAGE_DEFAULT,
              GEMINI_IMAGE_PRO,
            ];
            const uniqueModels = Array.from(new Set(candidateModels));

            for (const modelCandidate of uniqueModels) {
              try {
                let response: any;
                if (referenceImageUrl && cleanRefBase64) {
                  response = await ai.models.generateContent({
                    model: modelCandidate,
                    contents: {
                      parts: [
                        { inlineData: { mimeType: refMimeType, data: cleanRefBase64 } },
                        { text: `Create a commercial studio advertisement photography image based on this product photo. Style & lighting: ${effectivePrompt}` },
                      ],
                    },
                  });
                } else {
                  response = await ai.models.generateContent({
                    model: modelCandidate,
                    contents: {
                      parts: [
                        { text: effectivePrompt },
                      ],
                    },
                    config: {
                      imageConfig: {
                        aspectRatio: '1:1',
                        imageSize: '1K',
                      },
                    },
                  });
                }

                if (response?.candidates?.[0]?.content?.parts) {
                  for (const part of response.candidates[0].content.parts) {
                    if (part.inlineData?.data) {
                      const imgMime = part.inlineData.mimeType || 'image/png';
                      generatedImageUrl = `data:${imgMime};base64,${part.inlineData.data}`;
                      source = 'ai_generated';
                      engine = `Google Gemini (${modelCandidate})`;
                      activeImageModel = modelCandidate;
                      break;
                    }
                  }
                }
                if (generatedImageUrl) break;
              } catch (mErr: any) {
                console.warn(`[SocialMarketing] Gemini model ${modelCandidate} failed:`, mErr?.message || mErr);
              }
            }
          } catch (gErr: any) {
            console.warn('[SocialMarketing] Gemini image generation initialization failed:', gErr?.message || gErr);
          }
        }
      }

      // Tier 1 & 2: OpenAI DALL-E Generation (Honors selected model: dall-e-3 or dall-e-2)
      if (!generatedImageUrl && openai && activeImageModel !== 'flux-turbo') {
        if (activeImageModel === OPENAI_IMAGE_FAST) {
          try {
            const imgRes2 = await openai.images.generate({
              model: OPENAI_IMAGE_FAST,
              prompt: effectivePrompt.slice(0, 950),
              n: 1,
              size: '1024x1024',
            });
            if (imgRes2.data?.[0]?.url) {
              generatedImageUrl = imgRes2.data[0].url;
              source = 'ai_generated';
              engine = 'DALL-E 2';
            }
          } catch (dalle2Err: any) {
            console.log(`[SocialMarketing] DALL-E 2 error (${dalle2Err?.message || 'failed'}). Attempting fallback.`);
          }
        } else {
          // Default or explicit dall-e-3
          try {
            const imgRes = await openai.images.generate({
              model: OPENAI_IMAGE_DEFAULT,
              prompt: effectivePrompt,
              n: 1,
              size: '1024x1024',
              quality: 'standard',
            });
            if (imgRes.data?.[0]?.url) {
              generatedImageUrl = imgRes.data[0].url;
              source = 'ai_generated';
              engine = 'DALL-E 3';
            }
          } catch (dalle3Err: any) {
            const errMsg = dalle3Err?.message || '';
            console.log(`[SocialMarketing] Notice: DALL-E 3 unavailable (${errMsg}). Attempting DALL-E 2.`);

            // Fallback to DALL-E 2
            try {
              const imgRes2 = await openai.images.generate({
                model: OPENAI_IMAGE_FAST,
                prompt: effectivePrompt.slice(0, 950),
                n: 1,
                size: '1024x1024',
              });
              if (imgRes2.data?.[0]?.url) {
                generatedImageUrl = imgRes2.data[0].url;
                source = 'ai_generated';
                engine = 'DALL-E 2';
                activeImageModel = OPENAI_IMAGE_FAST;
              }
            } catch (dalle2Err: any) {
              console.log(`[SocialMarketing] DALL-E 2 fallback failed (${dalle2Err?.message || 'skipped'}).`);
            }
          }
        }
      }

      // Tier 3: AI Image Generation with Strict Byte-Level Verification & Base64 Proxying
      if (!generatedImageUrl) {
        try {
          const seed = Math.floor(Math.random() * 899999) + 100000;
          const cleanPrompt = effectivePrompt.replace(/[\r\n]+/g, ' ').trim().slice(0, 150);
          const aiUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(cleanPrompt)}?width=768&height=768&seed=${seed}&nologo=true&model=turbo`;

          // Strict timeout and GET verification to guarantee we only return real, renderable image bytes
          const imgRes = await fetch(aiUrl, { signal: AbortSignal.timeout(4000) });
          const contentType = imgRes.headers.get('content-type') || '';
          if (imgRes.ok && contentType.startsWith('image/')) {
            const arrayBuffer = await imgRes.arrayBuffer();
            if (arrayBuffer.byteLength > 1000) {
              const base64 = Buffer.from(arrayBuffer).toString('base64');
              generatedImageUrl = `data:${contentType};base64,${base64}`;
              source = 'ai_generated';
              engine = 'AI Studio Visual';
            }
          }
        } catch (aiErr: any) {
          console.log('[SocialMarketing] AI generation endpoint error/timeout, seamlessly utilizing verified commercial studio photography:', aiErr?.message);
        }
      }

      // Tier 4: Guaranteed Fallback to authentic reference photo or high resolution commercial photo
      if (!generatedImageUrl) {
        const { imageUrl, source: fallbackSource, engine: fallbackEngine } = await generateSocialAdImage({
          product,
          openai,
          imageMode: 'smart_flyer',
        });
        generatedImageUrl = imageUrl;
        source = fallbackSource === 'dalle_3' ? 'ai_generated' : fallbackSource;
        engine = fallbackEngine || 'Commercial Studio';
      }

      return res.json({
        success: true,
        imageUrl: generatedImageUrl,
        source,
        engine,
        model: activeImageModel,
        promptUsed: effectivePrompt,
        referenceUsed: !!referenceImageUrl,
      });
    } catch (err: any) {
      console.error('Error in /api/social-marketing/generate-image:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to generate AI visual.',
      });
    }
  });

  // Step 2.5: Media Management - AI Image Editing with Text Prompts (Gemini Image)
  app.post('/api/social-marketing/edit-image', requireRole('Owner', 'Manager'), async (req, res) => {
    try {
      const { image, prompt, model, product } = req.body;
      if (!image) {
        return res.status(400).json({ success: false, error: 'Base image is required to edit.' });
      }
      if (!prompt || !prompt.trim()) {
        return res.status(400).json({ success: false, error: 'Edit prompt instruction is required.' });
      }

      const geminiKey = process.env.GEMINI_API_KEY;
      if (!geminiKey) {
        return res.status(400).json({
          success: false,
          error: 'GEMINI_API_KEY is not configured in server environment (.env). Please configure your Gemini API key.',
        });
      }

      let mimeType = 'image/jpeg';
      let cleanBase64 = '';
      if (typeof image === 'string' && image.startsWith('data:')) {
        const parts = image.split(';base64,');
        mimeType = parts[0].replace('data:', '') || 'image/jpeg';
        cleanBase64 = parts[1] || '';
      } else if (typeof image === 'string') {
        const fetchRes = await fetch(image);
        const ab = await fetchRes.arrayBuffer();
        cleanBase64 = Buffer.from(ab).toString('base64');
        mimeType = fetchRes.headers.get('content-type') || 'image/jpeg';
      }

      if (!cleanBase64) {
        return res.status(400).json({ success: false, error: 'Invalid or missing image bytes to edit.' });
      }

      const ai = getGenAI();
      const normalizedImageModel = normalizeGeminiImageModel(model, GEMINI_IMAGE_DEFAULT);
      const candidateModels = [
        isGeminiModel(normalizedImageModel) ? normalizedImageModel : GEMINI_IMAGE_DEFAULT,
        GEMINI_IMAGE_DEFAULT,
        GEMINI_IMAGE_PRO,
      ];
      const uniqueModels = Array.from(new Set(candidateModels.filter(Boolean)));

      let editedImageUrl: string | null = null;
      let activeModelUsed = '';

      for (const candidate of uniqueModels) {
        try {
          const response = await ai.models.generateContent({
            model: candidate,
            contents: {
              parts: [
                {
                  inlineData: {
                    data: cleanBase64,
                    mimeType,
                  },
                },
                {
                  text: prompt.trim(),
                },
              ],
            },
          });

          if (response?.candidates?.[0]?.content?.parts) {
            for (const part of response.candidates[0].content.parts) {
              if (part.inlineData?.data) {
                const outMime = part.inlineData.mimeType || 'image/png';
                editedImageUrl = `data:${outMime};base64,${part.inlineData.data}`;
                activeModelUsed = candidate;
                break;
              }
            }
          }

          if (editedImageUrl) break;
        } catch (err: any) {
          console.warn(`[SocialMarketing] Gemini edit with ${candidate} failed:`, err?.message || err);
        }
      }

      if (!editedImageUrl) {
        return res.status(500).json({
          success: false,
          error: 'Gemini image editing did not return an edited image part. Please try refining your instruction prompt.',
        });
      }

      return res.json({
        success: true,
        imageUrl: editedImageUrl,
        engine: 'Gemini 3.1 Flash Image',
        model: activeModelUsed,
        promptUsed: prompt.trim(),
      });
    } catch (err: any) {
      console.error('Error in /api/social-marketing/edit-image:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to edit visual with AI.',
      });
    }
  });

// Verified Myanmar Retailers Facebook Official Page Directory
const VERIFIED_MYANMAR_STORE_PAGES: Record<string, string> = {
  anycall: 'https://www.facebook.com/AnycallMobileMyanmar/',
  anycallmobile: 'https://www.facebook.com/AnycallMobileMyanmar/',
  'anycall mobile': 'https://www.facebook.com/AnycallMobileMyanmar/',
  'anycall store': 'https://www.facebook.com/AnycallMobileMyanmar/',
  linnit: 'https://www.facebook.com/linnitmart',
  linnitmart: 'https://www.facebook.com/linnitmart',
  'linn it': 'https://www.facebook.com/linnitmart',
  'linn it mart': 'https://www.facebook.com/linnitmart',
  innwa: 'https://www.facebook.com/innwait',
  innwait: 'https://www.facebook.com/innwait',
  'innwa it': 'https://www.facebook.com/innwait',
  'innwa it mart': 'https://www.facebook.com/innwait',
  unique: 'https://www.facebook.com/uniquemobilemyanmar',
  uniquemobile: 'https://www.facebook.com/uniquemobilemyanmar',
  'unique mobile': 'https://www.facebook.com/uniquemobilemyanmar',
  winmobile: 'https://www.facebook.com/WinMobileWorld',
  winmobileworld: 'https://www.facebook.com/WinMobileWorld',
  'win mobile world': 'https://www.facebook.com/WinMobileWorld',
  kmd: 'https://www.facebook.com/kmdcomputershop',
  'kmd mobile': 'https://www.facebook.com/kmdcomputershop',
  'kmd computer': 'https://www.facebook.com/kmdcomputershop',
  mobileking: 'https://www.facebook.com/MobileKingMyanmar',
  'mobile king': 'https://www.facebook.com/MobileKingMyanmar',
  phyowai: 'https://www.facebook.com/PhyoWaiMobile',
  'phyo wai mobile': 'https://www.facebook.com/PhyoWaiMobile',
  starmobile: 'https://www.facebook.com/StarMobileMyanmar',
  'star mobile': 'https://www.facebook.com/StarMobileMyanmar',
};

// Google Search Grounded Specs & Live Myanmar Market Price (Gemini with googleSearch tool)
  app.post('/api/products/search-grounded-specs', async (req, res) => {
    try {
      const { query, brand, model, sourceFocus } = req.body;
      const targetQuery = (query || `${brand || ''} ${model || ''}`).trim();
      const isFacebookOnly = sourceFocus === 'facebook_only';
      if (!targetQuery) {
        return res.status(400).json({ success: false, error: 'Product name, brand, or model is required.' });
      }

      const geminiKey = process.env.GEMINI_API_KEY;
      if (!geminiKey) {
        return res.status(400).json({
          success: false,
          error: 'GEMINI_API_KEY is not configured in server environment (.env). Please configure your Gemini API key to enable Google Search Grounding.',
        });
      }

      const ai = getGenAI();
      const currentDateStr = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
      const prompt = isFacebookOnly 
        ? `You are a real-time mobile tech market analyst with live Google Search access specializing in Myanmar retail shop pricing.
Current Date: ${currentDateStr} (Year 2026).
TARGET DEVICE: "${targetQuery}"

STRICT SOURCE RESTRICTION: FACEBOOK DATA ONLY:
You must STRICTLY narrow down your Google search queries and data extraction EXCLUSIVELY to Facebook data (site:facebook.com).
In Myanmar, retail mobile shops publish their active retail street prices, promotions, and arrival announcements directly to their official Facebook pages.
Major trusted Myanmar retailers on Facebook include:
- Anycall Mobile (facebook.com/AnycallMobileMyanmar/)
- Linn IT Mart (facebook.com/linnitmart)
- INNWA IT (facebook.com/innwait)
- Unique Mobile (facebook.com/uniquemobilemyanmar)
- Win Mobile World (facebook.com/WinMobileWorld)
- Mobile King (facebook.com/MobileKingMyanmar), KMD Computer & Mobile (facebook.com/kmdcomputershop), etc.

SEARCH INSTRUCTIONS:
- You MUST formulate your Google Search queries strictly targeting Facebook posts, such as:
  • "site:facebook.com ${targetQuery} Anycall Mobile Myanmar"
  • "site:facebook.com ${targetQuery} Linn IT price MMK"
  • "site:facebook.com ${targetQuery} INNWA IT Myanmar Kyats"
  • "site:facebook.com ${targetQuery} price Myanmar"
- Extract prices, RAM/ROM configurations, factory colors, and post dates EXCLUSIVELY from verified Myanmar mobile shop Facebook posts.
- For every price sighting, provide the exact Facebook post date (e.g. "Oct 1, 2026", "Sep 28, 2026") and the shop's Facebook page name.
- NEVER invent or synthesize fake post URL slugs (such as "/posts/July16_2026_DR25"). Facebook rejects guessed post paths.
- For "url", provide the store's official verified Facebook page URL (e.g. "https://www.facebook.com/AnycallMobileMyanmar/", "https://www.facebook.com/linnitmart") or exact verified citation link from Google search.

Format your output as valid JSON within a \`\`\`json ... \`\`\` code block:
\`\`\`json
{
  "brand": "Brand Name",
  "model": "Model Name",
  "officialName": "Full Official Title",
  "releaseYear": "e.g. 2025 / 2026",
  "dataObservationDate": "e.g. Oct 1, 2026 (from Anycall Mobile Facebook page post)",
  "sourcePlatform": "Facebook Pages (Myanmar Retailers)",
  "display": "Screen size, panel type, refresh rate",
  "processor": "Chipset name",
  "ramOptions": ["4GB", "8GB"],
  "romOptions": ["64GB", "128GB"],
  "colors": ["Official Color 1", "Official Color 2"],
  "camera": "Main camera specs, front camera specs",
  "battery": "Battery capacity in mAh and charging watts",
  "recommendedSellingPriceMmk": 589900,
  "marketPriceRangeMmk": {
    "min": 559900,
    "max": 649900
  },
  "priceSightings": [
    {
      "store": "Anycall Mobile",
      "date": "Oct 1, 2026",
      "priceMmk": 589900,
      "variant": "4GB/64GB",
      "url": "https://www.facebook.com/AnycallMobileMyanmar/",
      "sourceNote": "Official Facebook Page post"
    }
  ],
  "myanmarMarketSummary": "Detailed market summary in Burmese and English describing Myanmar retail pricing as published on official mobile shop Facebook pages, with explicit Facebook post dates and shop names (e.g., 'Oct 1st post on Anycall Mobile Facebook page...')."
}
\`\`\`
Ensure all pricing values are valid numbers (MMK).`
        : `You are a real-time mobile tech market analyst with live Google Search access.
Current Date: ${currentDateStr} (Year 2026).
Research the official technical specifications and up-to-date Myanmar retail market pricing for: "${targetQuery}".

Use Google Search to find verified, accurate, current specifications, available memory configurations, official colorways, and current street prices in Myanmar Kyats (MMK).

CRITICAL REQUIREMENT FOR DATA SIGHTING DATES, STORES & DIRECT LINKS:
- You MUST identify the specific date (e.g. "Oct 1, 2026", "Sep 28, 2026") and specific mobile shop/retailer in Myanmar (e.g., Anycall Mobile, Linn IT Mart, INNWA IT, Unique, KMD) where each price was posted or sighted.
- In "priceSightings", provide the list of specific sightings with their dates, store names, and direct link URL ("url": "https://...").
- NEVER invent fake post URL slugs (such as "/posts/July16..."). Output the retailer's official website / Facebook page URL or verified search citation URL.
- In "myanmarMarketSummary", explicitly state the date and shop name for each price reference (e.g. "Sighted on Oct 1st at Anycall Mobile for 589,900 MMK...").
- In "dataObservationDate", summarize the overall date/timeframe (e.g., "Oct 1, 2026 at Anycall Mobile & Yangon Retailers").

Format your output as valid JSON within a \`\`\`json ... \`\`\` code block:
\`\`\`json
{
  "brand": "Brand Name",
  "model": "Model Name",
  "officialName": "Full Official Title",
  "releaseYear": "e.g. 2025 / 2026",
  "dataObservationDate": "e.g. Oct 1, 2026 at Anycall Mobile & Yangon Retailers",
  "sourcePlatform": "All Web Sources",
  "display": "Screen size, panel type, refresh rate (e.g. 6.8-inch Dynamic AMOLED 2X, 120Hz)",
  "processor": "Chipset name (e.g. Snapdragon 8 Elite / Apple A18 Pro / Dimensity 9400)",
  "ramOptions": ["8GB", "12GB", "16GB"],
  "romOptions": ["128GB", "256GB", "512GB", "1TB"],
  "colors": ["Official Color 1", "Official Color 2", "Official Color 3"],
  "camera": "Main camera specs, front camera specs",
  "battery": "Battery capacity in mAh and charging watts",
  "recommendedSellingPriceMmk": 1850000,
  "marketPriceRangeMmk": {
    "min": 1750000,
    "max": 1950000
  },
  "priceSightings": [
    {
      "store": "Anycall Mobile",
      "date": "Oct 1, 2026",
      "priceMmk": 1850000,
      "variant": "8GB/256GB",
      "url": "https://www.facebook.com/AnycallMobileMyanmar/",
      "sourceNote": "Official retail post"
    }
  ],
  "myanmarMarketSummary": "Detailed market summary in Burmese and English describing Myanmar market pricing, with explicit observation dates and shop names (e.g., 'Oct 1st at Anycall Mobile...')."
}
\`\`\`
Ensure all pricing values are valid numbers (MMK).`;

      const candidateModels = [GEMINI_TEXT_DEFAULT, GEMINI_TEXT_LITE];
      let lastErr: any = null;
      let finalResult: any = null;
      let groundingMeta: any = null;
      let modelUsed = '';
      let usageMetadata: any = null;

      for (const m of candidateModels) {
        try {
          const response = await ai.models.generateContent({
            model: m,
            contents: prompt,
            config: {
              tools: [{ googleSearch: {} }],
            },
          });

          const rawText = response.text || '';
          const candidate = response.candidates?.[0];
          groundingMeta = candidate?.groundingMetadata;
          usageMetadata = response.usageMetadata;

          const jsonMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)\s*```/) || [null, rawText];
          const jsonStr = (jsonMatch[1] || rawText).trim();
          finalResult = JSON.parse(jsonStr);
          modelUsed = m;
          break;
        } catch (err: any) {
          lastErr = err;
          console.warn(`[ProductSpecs] Google Search Grounding with ${m} failed:`, err?.message || err);
        }
      }

      if (!finalResult) {
        throw new Error(lastErr?.message || 'Failed to extract specifications with Google Search Grounding.');
      }

      const sources: Array<{ title: string; url: string }> = [];
      if (groundingMeta?.groundingChunks) {
        for (const chunk of groundingMeta.groundingChunks) {
          if (chunk.web?.uri) {
            sources.push({
              title: chunk.web.title || chunk.web.uri,
              url: chunk.web.uri,
            });
          }
        }
      }

      // Ensure each price sighting has real, verified, working URL links
      if (Array.isArray(finalResult.priceSightings)) {
        finalResult.priceSightings = finalResult.priceSightings.map((s: any) => {
          const storeName = s.store || '';
          const storeClean = storeName.toLowerCase().trim();
          const storeNormalized = storeClean.replace(/[^a-z0-9]/g, '');

          // Check against known verified Myanmar store Facebook pages
          let verifiedFbPage = '';
          for (const [key, val] of Object.entries(VERIFIED_MYANMAR_STORE_PAGES)) {
            const keyNorm = key.replace(/[^a-z0-9]/g, '');
            if (storeClean.includes(key) || storeNormalized.includes(keyNorm) || keyNorm.includes(storeNormalized)) {
              verifiedFbPage = val;
              break;
            }
          }

          let link = (s.url || '').trim();

          // Fix hallucinated or broken Facebook links
          if (link.includes('facebook.com')) {
            // Replace broken /anycallmobile with verified page
            if (link.toLowerCase().includes('anycallmobile') && !link.toLowerCase().includes('anycallmobilemyanmar')) {
              link = 'https://www.facebook.com/AnycallMobileMyanmar/';
            }

            // Fix hallucinated Facebook post slugs (e.g. /posts/July16_2026_DR25)
            const fakePostSlugMatch = link.match(/^https?:\/\/(?:www\.)?facebook\.com\/([^\/?#]+)\/posts\/(.*)$/i);
            if (fakePostSlugMatch) {
              const pageHandle = fakePostSlugMatch[1];
              const postSlug = fakePostSlugMatch[2];
              // Genuine Facebook post IDs are numeric (e.g. 12345678) or begin with pfbid...
              if (!/^\d+$/.test(postSlug) && !postSlug.startsWith('pfbid')) {
                link = verifiedFbPage || `https://www.facebook.com/${pageHandle}`;
              }
            }
          }

          // If link is empty or not in sources, check if any real Google citation matches this store
          const matchingSource = sources.find(src => {
            const urlLower = src.url.toLowerCase();
            const titleLower = src.title.toLowerCase();
            return storeNormalized && (urlLower.includes(storeNormalized) || titleLower.includes(storeNormalized));
          });

          if (matchingSource) {
            link = matchingSource.url;
          } else if (!link || !link.startsWith('http')) {
            if (verifiedFbPage) {
              link = verifiedFbPage;
            } else if (sources[0]?.url) {
              link = sources[0].url;
            }
          }

          // Always provide guaranteed working Facebook Search & Google Search URLs
          const fbSearchQuery = `${storeName} ${targetQuery}`.trim();
          const fbSearchUrl = `https://www.facebook.com/search/posts/?q=${encodeURIComponent(fbSearchQuery)}`;
          const googleSearchUrl = `https://www.google.com/search?q=${encodeURIComponent(`site:facebook.com "${storeName}" "${targetQuery}"`)}`;
          const webSearchUrl = `https://www.google.com/search?q=${encodeURIComponent(`"${storeName}" "${targetQuery}" price Myanmar MMK`)}`;

          return {
            ...s,
            url: link || verifiedFbPage || fbSearchUrl,
            officialPageUrl: verifiedFbPage || link || fbSearchUrl,
            facebookSearchUrl: fbSearchUrl,
            googleSearchUrl: googleSearchUrl,
            webSearchUrl: webSearchUrl,
          };
        });
      }

      // Calculate token and Google Search Grounding cost metrics
      const promptTokens = usageMetadata?.promptTokenCount || 0;
      const candidatesTokens = usageMetadata?.candidatesTokenCount || 0;
      const totalTokens = usageMetadata?.totalTokenCount || (promptTokens + candidatesTokens);

      // Gemini 4 Hydrogen pricing estimate: $0.10 / 1M input tokens, $0.40 / 1M output tokens
      const tokenCostUsd = ((promptTokens * 0.10) / 1_000_000) + ((candidatesTokens * 0.40) / 1_000_000);
      // Google Search Grounding: $35 per 1,000 queries = $0.035 per search query (on paid tier; free up to 1,500/day on AI Studio free tier)
      const searchQueriesCount = groundingMeta?.webSearchQueries?.length || 1;
      const searchGroundingCostUsd = searchQueriesCount > 0 ? 0.035 : 0;
      const estimatedTotalCostUsd = tokenCostUsd + searchGroundingCostUsd;
      const estimatedCostMmk = Math.round(estimatedTotalCostUsd * 4500); // estimated 4,500 MMK / USD

      return res.json({
        success: true,
        data: finalResult,
        modelUsed,
        groundingMetadata: {
          searchQueries: groundingMeta?.webSearchQueries || [],
          sources,
        },
        tokenUsage: {
          promptTokens,
          outputTokens: candidatesTokens,
          totalTokens,
          tokenCostUsd: Number(tokenCostUsd.toFixed(6)),
          searchGroundingCostUsd,
          estimatedTotalCostUsd: Number(estimatedTotalCostUsd.toFixed(5)),
          estimatedCostMmk,
        },
      });
    } catch (err: any) {
      console.error('Error in /api/products/search-grounded-specs:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to search grounded product specs.',
      });
    }
  });

  // Google Search Grounded Market Price Benchmark Check
  app.post('/api/products/market-price-check', async (req, res) => {
    try {
      const { brand, model, currentSellingPrice, costPrice, condition, ram, rom } = req.body;
      const targetQuery = `${brand || ''} ${model || ''} ${ram && ram !== '-' ? ram : ''} ${rom && rom !== '-' ? rom : ''}`.trim();
      if (!targetQuery) {
        return res.status(400).json({ success: false, error: 'Product brand and model are required.' });
      }

      const geminiKey = process.env.GEMINI_API_KEY;
      if (!geminiKey) {
        return res.status(400).json({
          success: false,
          error: 'GEMINI_API_KEY is not configured in server environment (.env).',
        });
      }

      const ai = getGenAI();
      const prompt = `You are a real-time mobile market analyst for Myanmar retail shops.
Check live Google Search data for the current Myanmar street price of this device:
Device: ${targetQuery}
Condition: ${condition || 'brand_new'}
Store's Current Selling Price: ${currentSellingPrice ? `${currentSellingPrice} MMK` : 'Not set'}
Store's Cost Price: ${costPrice ? `${costPrice} MMK` : 'Not set'}

Perform a Google Search to determine current market prices in Yangon/Mandalay shops.
Output your findings in JSON format inside a \`\`\`json ... \`\`\` block:
\`\`\`json
{
  "marketStatus": "competitive",
  "averageMarketPriceMmk": 1500000,
  "marketRangeMmk": { "min": 1400000, "max": 1600000 },
  "priceDifferenceMmk": 0,
  "pricingAdvice": "Advice on whether to increase, hold, or discount price",
  "summaryBurmese": "Myanmar language analysis for the store owner with advice on competitive retail pricing",
  "summaryEnglish": "English language summary with key market observations"
}
\`\`\`
Ensure all numbers are integers without commas.`;

      const candidateModels = [GEMINI_TEXT_DEFAULT, GEMINI_TEXT_LITE];
      let lastErr: any = null;
      let analysisResult: any = null;
      let groundingMeta: any = null;
      let modelUsed = '';

      for (const m of candidateModels) {
        try {
          const response = await ai.models.generateContent({
            model: m,
            contents: prompt,
            config: {
              tools: [{ googleSearch: {} }],
            },
          });

          const rawText = response.text || '';
          const candidate = response.candidates?.[0];
          groundingMeta = candidate?.groundingMetadata;

          const jsonMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)\s*```/) || [null, rawText];
          const jsonStr = (jsonMatch[1] || rawText).trim();
          analysisResult = JSON.parse(jsonStr);
          modelUsed = m;
          break;
        } catch (err: any) {
          lastErr = err;
          console.warn(`[MarketPriceCheck] Google Search Grounding with ${m} failed:`, err?.message || err);
        }
      }

      if (!analysisResult) {
        throw new Error(lastErr?.message || 'Failed to check market price with Google Search Grounding.');
      }

      const sources: Array<{ title: string; url: string }> = [];
      if (groundingMeta?.groundingChunks) {
        for (const chunk of groundingMeta.groundingChunks) {
          if (chunk.web?.uri) {
            sources.push({
              title: chunk.web.title || chunk.web.uri,
              url: chunk.web.uri,
            });
          }
        }
      }

      return res.json({
        success: true,
        analysis: analysisResult,
        modelUsed,
        groundingMetadata: {
          searchQueries: groundingMeta?.webSearchQueries || [],
          sources,
        },
      });
    } catch (err: any) {
      console.error('Error in /api/products/market-price-check:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to check market price with Google Search Grounding.',
      });
    }
  });

  // Step 5: Publishing to Facebook Graph API
  app.post('/api/social-marketing/publish', requireRole('Owner', 'Manager'), async (req, res) => {
    try {
      const { product, caption, selectedImages = [], pageId: customPageId, pageAccessToken: customToken, settings } = req.body;

      if (!caption || !caption.trim()) {
        return res.status(400).json({ success: false, error: 'Post caption/text cannot be empty.' });
      }

      const ownerVault =
        !process.env.FB_PAGE_ACCESS_TOKEN || !process.env.FB_PAGE_ID
          ? await fetchOwnerSecretsVault()
          : undefined;
      const activePageId =
        customPageId ||
        settings?.socialMediaConfig?.pageId ||
        ownerVault?.fbPageId ||
        process.env.FB_PAGE_ID;
      // Only honor explicit draft token from Owner; Managers and standard publishes use server .env or Owner Vault
      const callerRole = String((req as any).user?.role || '');
      const activeToken =
        (callerRole === 'Owner' ? customToken : undefined) ||
        process.env.FB_PAGE_ACCESS_TOKEN ||
        ownerVault?.fbPageAccessToken;
      const pageName = settings?.socialMediaConfig?.pageName || settings?.shopName || 'Facebook Business Page';

      const now = new Date();
      const timestampIso = now.toISOString();

      // Primary image to publish
      const primaryImage = selectedImages[0] || product?.imageUrl || 'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?w=1200&auto=format&fit=crop&q=80';

      // If Facebook credentials are fully configured, attempt live Meta Graph API publish
      if (activePageId && activeToken) {
        const publishResult = await publishPhotoToFacebook({
          pageId: activePageId,
          pageAccessToken: activeToken,
          imageUrl: primaryImage,
          caption: caption.trim(),
        });

        if (publishResult.success) {
          const postRecord: FacebookAdPostRecord = {
            id: `fb-${Date.now()}`,
            productId: product?.id || 'manual',
            productName: product?.name || 'Retail Product',
            brand: product?.brand || '',
            model: product?.model || '',
            postId: publishResult.postId,
            photoId: publishResult.photoId,
            postUrl: publishResult.postUrl,
            caption: caption.trim(),
            imageUrl: primaryImage,
            pageId: activePageId,
            pageName: publishResult.pageName || pageName,
            status: 'published_live',
            sellingPrice: product?.sellingPrice,
            specsSummary: `${product?.ram ? `${product.ram}/` : ''}${product?.rom || ''} ${product?.color || ''}`.trim(),
            publishedAt: timestampIso,
            isMockOrTest: false,
          };

          return res.json({
            success: true,
            post: postRecord,
            message: `Successfully published to "${postRecord.pageName}" on Facebook!`,
          });
        } else {
          // If Meta Graph API returned an error (e.g. expired page token or permissions)
          console.warn('[SocialMarketing] Live Meta publish error, saving draft record with notice:', publishResult.error);
          const postRecord: FacebookAdPostRecord = {
            id: `fb-${Date.now()}`,
            productId: product?.id || 'manual',
            productName: product?.name || 'Retail Product',
            brand: product?.brand || '',
            model: product?.model || '',
            postId: `test_${Date.now()}`,
            postUrl: `https://facebook.com/${encodeURIComponent(activePageId)}`,
            caption: caption.trim(),
            imageUrl: primaryImage,
            pageId: activePageId,
            pageName: pageName,
            status: 'failed',
            errorMessage: publishResult.error,
            sellingPrice: product?.sellingPrice,
            specsSummary: `${product?.ram ? `${product.ram}/` : ''}${product?.rom || ''} ${product?.color || ''}`.trim(),
            publishedAt: timestampIso,
            isMockOrTest: true,
          };

          return res.json({
            success: false,
            error: publishResult.error,
            post: postRecord,
          });
        }
      }

      // Simulation / Pre-configured test publish (when credentials not yet entered in Settings)
      const simulatedPostId = `sim_fb_${Date.now()}`;
      const postRecord: FacebookAdPostRecord = {
        id: `fb-${Date.now()}`,
        productId: product?.id || 'manual',
        productName: product?.name || 'Retail Product',
        brand: product?.brand || '',
        model: product?.model || '',
        postId: simulatedPostId,
        postUrl: `https://facebook.com/hashtag/${encodeURIComponent((product?.brand || 'Mobile').replace(/\s+/g, ''))}`,
        caption: caption.trim(),
        imageUrl: primaryImage,
        pageId: activePageId || 'preview_mode',
        pageName: `${pageName} (Preview Mode)`,
        status: 'preview_ready',
        sellingPrice: product?.sellingPrice,
        specsSummary: `${product?.ram ? `${product.ram}/` : ''}${product?.rom || ''} ${product?.color || ''}`.trim(),
        publishedAt: timestampIso,
        isMockOrTest: true,
      };

      return res.json({
        success: true,
        post: postRecord,
        message: 'Post ready! Configured in Instant Preview mode (Add your Facebook Page ID & Access Token in Shop Settings > Secrets to push live).',
      });
    } catch (err: any) {
      console.error('Error in /api/social-marketing/publish:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Server error publishing to Facebook.',
      });
    }
  });

  // Dedicated endpoint: Test Facebook Page credentials (Owner/Manager only; token resolved server-side from .env or Owner vault)
  app.post('/api/facebook/test-connection', requireRole('Owner', 'Manager'), async (req, res) => {
    try {
      const { pageId, pageAccessToken } = req.body;
      const callerRole = String((req as any).user?.role || '');
      const ownerVault = await fetchOwnerSecretsVault(true);
      const targetPageId = pageId || ownerVault?.fbPageId || process.env.FB_PAGE_ID;
      const targetToken =
        (callerRole === 'Owner' && typeof pageAccessToken === 'string' && pageAccessToken.trim()
          ? pageAccessToken.trim()
          : undefined) ||
        ownerVault?.fbPageAccessToken ||
        process.env.FB_PAGE_ACCESS_TOKEN;

      if (!targetPageId || !targetToken) {
        return res.status(400).json({
          success: false,
          error: 'Facebook Page ID and Page Access Token are required (configure token in Owner Secrets Vault or FB_PAGE_ACCESS_TOKEN).',
        });
      }

      const testResult = await testFacebookConnection({
        pageId: targetPageId,
        pageAccessToken: targetToken,
      });

      return res.json(testResult);
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to verify Facebook Page credentials.',
      });
    }
  });

  // Status check for server-level Facebook credentials (.env or Owner vault)
  app.get('/api/facebook/status', requireRole('Owner', 'Manager'), async (_req, res) => {
    const ownerVault = await fetchOwnerSecretsVault();
    const resolvedPageId = process.env.FB_PAGE_ID || ownerVault?.fbPageId || '';
    const hasToken = Boolean(process.env.FB_PAGE_ACCESS_TOKEN || ownerVault?.fbPageAccessToken);
    res.json({
      configuredInEnv: Boolean(process.env.FB_PAGE_ID && process.env.FB_PAGE_ACCESS_TOKEN),
      configuredInVault: Boolean(ownerVault?.fbPageAccessToken),
      configured: Boolean(resolvedPageId && hasToken),
      pageId: resolvedPageId ? `${resolvedPageId.substring(0, 4)}...` : null,
    });
  });

  // Invalidate server-side settings & Owner vault TTL caches immediately after Owner saves Secrets Vault
  app.post('/api/secrets/invalidate-cache', requireRole('Owner'), (_req, res) => {
    invalidateOwnerSecretsCache();
    invalidateGlobalSettingsCache();
    res.json({ success: true });
  });

  // Status check for server-level environment secrets & masked previews (Owner only)
  app.get('/api/secrets/status', requireRole('Owner'), (req, res) => {
    const mask = (val?: string) => {
      if (!val) return null;
      if (val.length <= 8) return '••••';
      return `${val.substring(0, 6)}...${val.substring(val.length - 4)}`;
    };

    res.json({
      success: true,
      envStatus: {
        hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
        hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
        hasFbPageId: Boolean(process.env.FB_PAGE_ID),
        hasFbPageAccessToken: Boolean(process.env.FB_PAGE_ACCESS_TOKEN),
        hasTelegramBotToken: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      },
      previews: {
        openAiKey: mask(process.env.OPENAI_API_KEY),
        geminiKey: mask(process.env.GEMINI_API_KEY),
        fbPageId: process.env.FB_PAGE_ID ? `${process.env.FB_PAGE_ID.substring(0, 4)}...` : null,
        fbPageAccessToken: mask(process.env.FB_PAGE_ACCESS_TOKEN),
      },
    });
  });

  // Test OpenAI API Key endpoint (exclusively reads from server process.env - Owner only)
  app.post('/api/secrets/test-openai', requireRole('Owner'), async (req, res) => {
    try {
      const { model } = req.body;
      const targetKey = process.env.OPENAI_API_KEY;
      if (!targetKey) {
        return res.status(400).json({ success: false, error: 'No OPENAI_API_KEY configured in server environment (.env).' });
      }
      const normalizedCandidate = normalizeAiChatModel(model, OPENAI_CHAT_DEFAULT);
      const testModel = isGeminiModel(normalizedCandidate) ? OPENAI_CHAT_DEFAULT : normalizedCandidate;
      const client = new OpenAI({ apiKey: targetKey });
      const startTime = Date.now();
      const response = await client.chat.completions.create({
        model: testModel,
        messages: [{ role: 'user', content: 'Ping' }],
        max_tokens: 10,
      });
      const latencyMs = Date.now() - startTime;
      return res.json({
        success: true,
        latencyMs,
        model: response.model || testModel,
        message: 'OpenAI API validated successfully from server environment!',
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: err?.message || 'Invalid or unauthorized OpenAI API Key in server environment.',
      });
    }
  });

  // Test Google Gemini API Key endpoint (exclusively reads from server process.env - Owner only)
  app.post('/api/secrets/test-gemini', requireRole('Owner'), async (req, res) => {
    try {
      const targetKey = process.env.GEMINI_API_KEY;
      if (!targetKey) {
        return res.status(400).json({ success: false, error: 'No GEMINI_API_KEY configured in server environment (.env).' });
      }
      const client = new GoogleGenAI({
        apiKey: targetKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      const startTime = Date.now();
      const result = await client.models.generateContent({
        model: GEMINI_TEXT_DEFAULT,
        contents: 'ping',
      });
      const latencyMs = Date.now() - startTime;
      return res.json({
        success: true,
        latencyMs,
        model: GEMINI_TEXT_DEFAULT,
        message: 'Google Gemini API key validated successfully from server environment!',
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: err?.message || 'Invalid or unauthorized Google Gemini API Key in server environment.',
      });
    }
  });

  // Test Telegram Bot integration endpoint (Owner only)
  app.post('/api/secrets/test-telegram', requireRole('Owner'), async (req, res) => {
    try {
      const { botToken, chatId, model } = req.body;
      const ownerVault = !botToken || !chatId ? await fetchOwnerSecretsVault(true) : undefined;
      const targetToken = botToken || ownerVault?.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
      const rawTargetChat = chatId || ownerVault?.telegramChatId || process.env.TELEGRAM_CHAT_ID || process.env.TELEGRAM_ALLOWED_CHAT_IDS;
      const configuredModel = normalizeAiChatModel(model || process.env.TELEGRAM_AI_MODEL, DEFAULT_TELEGRAM_MODEL);

      if (!targetToken || !rawTargetChat) {
        return res.status(400).json({
          success: false,
          error: 'Both Telegram Bot Token and at least one Chat ID are required to send a test alert.',
        });
      }

      // Support multiple comma-separated chat IDs
      const targetChats = String(rawTargetChat)
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);

      if (targetChats.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Please provide at least one valid Telegram Chat ID.',
        });
      }

      const telegramUrl = `https://api.telegram.org/bot${targetToken}/sendMessage`;
      const results: { chatId: string; ok: boolean; error?: string }[] = [];

      for (const singleChatId of targetChats) {
        try {
          const response = await fetch(telegramUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: singleChatId,
              text: `📱 *Mobile Shop POS & Inventory Management*\n\n✅ *Secrets Vault Test Alert*\nYour Telegram notification bot has been successfully configured and verified!\n🤖 *Configured AI Model:* \`${configuredModel}\`\n\n_Sent at: ${new Date().toLocaleString()}_`,
              parse_mode: 'Markdown',
            }),
          });
          const data = (await response.json()) as any;
          if (data.ok) {
            results.push({ chatId: singleChatId, ok: true });
          } else {
            results.push({ chatId: singleChatId, ok: false, error: data.description || 'API Error' });
          }
        } catch (e: any) {
          results.push({ chatId: singleChatId, ok: false, error: e?.message || 'Network error' });
        }
      }

      const successfulCount = results.filter((r) => r.ok).length;
      if (successfulCount > 0) {
        return res.json({
          success: true,
          message: `Test message dispatched successfully to ${successfulCount} of ${targetChats.length} Telegram chat(s)!`,
          results,
        });
      } else {
        return res.status(400).json({
          success: false,
          error: `Failed to deliver to any chat. Reason: ${results[0]?.error || 'Unknown error'}`,
          results,
        });
      }
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Network error communicating with Telegram.' });
    }
  });

  // Test Webhook ping endpoint (Owner only, with SSRF host/scheme validation)
  app.post('/api/secrets/test-webhook', requireRole('Owner'), async (req, res) => {
    try {
      const { url, secret } = req.body;
      if (!url || typeof url !== 'string') {
        return res.status(400).json({ success: false, error: 'Webhook URL is required.' });
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url.trim());
      } catch {
        return res.status(400).json({ success: false, error: 'Invalid webhook URL format.' });
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        return res.status(400).json({ success: false, error: 'Webhook URL must use http:// or https://.' });
      }
      const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const isPrivateOrLocalHost =
        hostname === 'localhost' ||
        hostname === '0.0.0.0' ||
        hostname === '::1' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal') ||
        /^127\./.test(hostname) ||
        /^10\./.test(hostname) ||
        /^192\.168\./.test(hostname) ||
        /^169\.254\./.test(hostname) ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname) ||
        /^f[cd][0-9a-f]{2}:/i.test(hostname) ||
        /^fe80:/i.test(hostname);
      if (isPrivateOrLocalHost) {
        return res.status(400).json({
          success: false,
          error: 'Webhook URL cannot target localhost, private network, or metadata addresses.',
        });
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'MobileShop-POS-Webhook/1.0',
      };
      if (secret) {
        headers['Authorization'] = `Bearer ${secret}`;
        headers['X-Webhook-Secret'] = secret;
      }
      const response = await fetch(parsedUrl.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          event: 'ping',
          timestamp: new Date().toISOString(),
          app: 'Mobile Shop POS & Inventory Management',
        }),
      });
      return res.json({ success: true, statusCode: response.status });
    } catch (err: any) {
      return res.status(400).json({ success: false, error: err?.message || 'Failed to ping webhook URL.' });
    }
  });

  // Data Archiving & Cleanup API Endpoints (Owner/Manager only — R1)
  app.post('/api/archive-data', async (req, res) => {
    try {
      const callerRole = String((req as any).user?.role || '');
      if (callerRole !== 'Owner' && callerRole !== 'Manager') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Owner or Manager role required to archive sales data.',
        });
      }
      const { startDate, endDate, olderThanDate, previewOnly, fileNamePrefix } = req.body || {};
      const result = await archiveSalesData({
        startDate,
        endDate,
        olderThanDate,
        previewOnly: Boolean(previewOnly),
        fileNamePrefix,
      });
      return res.json(result);
    } catch (err: any) {
      console.error('[API /api/archive-data] Error:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'An unexpected error occurred during data archiving & cleanup.',
      });
    }
  });

  app.get('/api/archive-data/list', async (req, res) => {
    try {
      const callerRole = String((req as any).user?.role || '');
      if (callerRole !== 'Owner' && callerRole !== 'Manager') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Owner or Manager role required to list archived files.',
        });
      }
      const files = await listArchivedFiles();
      return res.json({ success: true, files });
    } catch (err: any) {
      console.error('[API /api/archive-data/list] Error:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to list archives from Cloud Storage.',
      });
    }
  });

  // Defense-in-depth: never publicly serve temporary AI Studio chat attachments
  app.use('/assets/aistudio', (_req, res) => {
    return res.status(404).type('text/plain').send('Not Found');
  });

  // Vite middleware in dev or static files in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // Robust resolution of distPath whether executed from workspace root or inside dist/
    const distPath = fs.existsSync(path.join(__dirname, 'index.html'))
      ? __dirname
      : fs.existsSync(path.join(process.cwd(), 'dist', 'index.html'))
      ? path.join(process.cwd(), 'dist')
      : process.cwd();

    // Serve hashed assets under /assets with immutable caching
    // fallthrough: false ensures missing assets respond with 404 rather than falling through to index.html (which causes MIME type errors)
    const assetsPath = path.join(distPath, 'assets');
    if (fs.existsSync(assetsPath)) {
      app.use('/assets', express.static(assetsPath, {
        maxAge: '1y',
        immutable: true,
        fallthrough: false,
      }));
    }

    // Serve other root static assets (favicon, manifest, robots, etc.)
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        // Never cache index.html so users always receive references to the latest bundle hashes
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
      },
    }));

    // SPA fallback: ONLY route HTML navigation requests to index.html
    app.get('*', (req, res) => {
      // If request has a file extension (.js, .css, .json, .png, etc.), it's a missing asset, NOT an HTML page!
      if (path.extname(req.path)) {
        return res.status(404).type('text/plain').send(`Asset not found: ${req.path}`);
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = http.createServer(app);

  // R12 Startup check: verify Firestore service credentials at boot
  const bootServiceUser = await ensureAuth();
  if (!bootServiceUser) {
    console.error(
      `[R12 Startup Notice] Server Firestore service credentials (MCP_AUTH_EMAIL / MCP_AUTH_PASSWORD) are not authenticated: ${getLastFirestoreAuthError() || 'not configured'}.`
    );
    if (process.env.REQUIRE_FIRESTORE_SERVICE_AUTH === 'true') {
      console.error('FATAL: MCP_AUTH_EMAIL / MCP_AUTH_PASSWORD are not configured or invalid while REQUIRE_FIRESTORE_SERVICE_AUTH=true.');
      process.exit(1);
    }
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Mobile Shop POS server running at http://0.0.0.0:${PORT}`);

    // Cloud Run / Production defaults to Webhook mode (zero idle Firestore reads, scale-to-zero compatible).
    // Long-polling only auto-starts in local development unless explicitly opted in via TELEGRAM_ENABLE_POLLING=true.
    const isCloudRunOrProd = Boolean(process.env.K_SERVICE) || process.env.NODE_ENV === 'production';
    const shouldAutoStartPolling =
      process.env.TELEGRAM_DISABLE_POLLING !== 'true' &&
      (!isCloudRunOrProd || process.env.TELEGRAM_ENABLE_POLLING === 'true');

    if (shouldAutoStartPolling) {
      try {
        startTelegramPolling(getOpenAI, getGenAI);
      } catch (pollErr) {
        console.warn('[TelegramBot] Could not auto-start polling on boot:', pollErr);
      }
    } else {
      console.log(
        `[TelegramBot] Webhook mode active (polling disabled on ${isCloudRunOrProd ? 'Cloud Run/production' : 'config'}). Configure POST /api/webhook/telegram via /api/setup-telegram-webhook.`
      );
    }
  });

  const handleShutdown = () => {
    console.log('[Server] Shutting down gracefully...');
    try {
      stopTelegramPolling();
    } catch (e) {
      // ignore
    }
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGTERM', handleShutdown);
  process.on('SIGINT', handleShutdown);
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
