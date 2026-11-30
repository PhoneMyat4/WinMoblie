import type { Request, Response } from 'express';
import { randomUUID, timingSafeEqual } from 'crypto';
import OpenAI, { toFile } from 'openai';
import {
  openAiAssistantTools,
  AI_SYSTEM_INSTRUCTION,
  executeQueryPosReports,
  executeAddInventoryItem,
  executeUpdateProductPrice,
  executeQueryInventoryProducts,
  executeGeneratePdfReport,
  executeCheckMarketPriceGoogleSearch,
  executeOpenAiChatCompletionWithTools,
} from './aiAssistant';
import {
  fetchPosDataContext,
  fetchGlobalSettings,
  fetchOwnerSecretsVault,
  persistProductToFirestore,
  persistProductPriceUpdateToFirestore,
  updateSettingSecretInFirestore,
  claimTelegramMessageLock,
  acquireTelegramPollingLease,
  getTelegramPollingOffset,
  saveTelegramPollingOffset,
  type FetchPosDataOptions,
} from './posFirestoreService';
import { executePostProductAdToFacebook } from './facebookPostService';
import { generateServerReportPdf } from './reportPdfGenerator';
import type { ShopSettings, OwnerSecretsVault } from '../src/types';
import {
  TELEGRAM_AI_MODELS,
  DEFAULT_TELEGRAM_MODEL,
  OPENAI_CHAT_DEFAULT,
  OPENAI_AUDIO_MODEL,
  GEMINI_TEXT_DEFAULT,
  GEMINI_AUDIO_TRANSCRIBE,
  normalizeAiChatModel,
  isGeminiModel,
  type AiModelOption,
} from '../src/config/aiModels';

export const SERVER_INSTANCE_ID = `inst_${randomUUID().slice(0, 8)}`;

export type TelegramAiModelOption = AiModelOption;

export const SUPPORTED_TELEGRAM_MODELS: TelegramAiModelOption[] = TELEGRAM_AI_MODELS;

/**
 * Interactive Telegram Inline Keyboard for Quick Report Access
 */
export const REPORT_INLINE_KEYBOARD = {
  inline_keyboard: [
    [
      { text: '📊 Daily Sale Report', callback_data: 'cmd_daily_sale' },
      { text: '📅 Monthly Sale Report', callback_data: 'cmd_monthly_sale' },
    ],
    [
      { text: '💰 Gross Profits', callback_data: 'cmd_gross_profit' },
      { text: '🏷️ Price List', callback_data: 'cmd_price_list' },
    ],
  ],
};

/**
 * Returns the reusable reply_markup JSON structure for Telegram inline report buttons.
 */
export function getReportInlineKeyboard() {
  return REPORT_INLINE_KEYBOARD;
}

/**
 * Mapping table from Telegram callback_data to natural language Burmese prompts.
 * These prompts are fed directly into OpenAI/GenAI tools (e.g. query_pos_reports, query_inventory_products).
 */
export const CALLBACK_PROMPT_MAP: Record<string, string> = {
  cmd_daily_sale: 'ဒီနေ့ အရောင်းစာရင်း (Daily Sale Report) ပြပေးပါ',
  cmd_monthly_sale: 'ဒီလ အရောင်းစာရင်း (Monthly Sale Report) ပြပေးပါ',
  cmd_gross_profit: 'အမြတ်အစွန်းစာရင်း (Gross Profit) ဆွဲထုတ်ပေးပါ',
  cmd_price_list: 'ပစ္စည်းစျေးနှုန်းစာရင်း (Price List) ပြပေးပါ',
};

/**
 * Retrieves the configured Telegram Bot Token from environment, Owner-only vault, or legacy settings fallback.
 */
export function getTelegramBotToken(settings?: ShopSettings, vault?: OwnerSecretsVault): string | null {
  const envToken = process.env.TELEGRAM_BOT_TOKEN;
  if (envToken && envToken.trim()) {
    return envToken.trim();
  }

  const vaultToken = vault?.telegramBotToken;
  if (vaultToken && typeof vaultToken === 'string' && vaultToken.trim()) {
    return vaultToken.trim();
  }

  const settingsToken = (settings as any)?.secrets?.telegramBotToken;
  if (settingsToken && typeof settingsToken === 'string' && settingsToken.trim()) {
    return settingsToken.trim();
  }

  return null;
}

/**
 * Retrieves the set of authorized Telegram Chat IDs and User IDs.
 */
export function getAuthorizedTelegramIds(settings?: ShopSettings, vault?: OwnerSecretsVault): Set<string> {
  const idSet = new Set<string>();

  const envChatIds = process.env.TELEGRAM_ALLOWED_CHAT_IDS;
  if (envChatIds) {
    envChatIds
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .forEach((id) => idSet.add(id));
  }

  const envUserIds = process.env.TELEGRAM_ALLOWED_USER_IDS;
  if (envUserIds) {
    envUserIds
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .forEach((id) => idSet.add(id));
  }

  const vaultChatId = vault?.telegramChatId;
  if (vaultChatId && typeof vaultChatId === 'string') {
    vaultChatId
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .forEach((id) => idSet.add(id));
  }

  const settingsChatId =
    (settings as any)?.secrets?.telegramChatId ||
    (settings as any)?.telegramChatId;
  if (settingsChatId && typeof settingsChatId === 'string') {
    settingsChatId
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .forEach((id) => idSet.add(id));
  }

  return idSet;
}

/**
 * Verifies if an incoming Telegram chat/user is authorized.
 * SECURITY FAIL-CLOSED: If no allowed list is configured, all requests are REJECTED by default.
 */
export function isTelegramAuthorized(
  chatId: number | string,
  userId?: number | string,
  settings?: ShopSettings,
  vault?: OwnerSecretsVault
): boolean {
  const authorizedIds = getAuthorizedTelegramIds(settings, vault);

  // Security Fail-Closed: If no authorized IDs are configured, deny by default.
  // This prevents unauthenticated users from executing POS queries, altering stock, or changing prices.
  if (authorizedIds.size === 0) {
    console.warn(
      `[TelegramBot Security] Blocked incoming message from Chat ${chatId}: No authorized Chat IDs are configured in TELEGRAM_ALLOWED_CHAT_IDS or Secrets Vault.`
    );
    return false;
  }

  const sChatId = String(chatId).trim();
  const sUserId = userId ? String(userId).trim() : '';

  return authorizedIds.has(sChatId) || (sUserId ? authorizedIds.has(sUserId) : false);
}

/**
 * Sends a typing chat action indicator to Telegram to provide instant feedback.
 */
export async function sendTelegramChatAction(
  token: string,
  chatId: number | string,
  action: 'typing' | 'upload_document' = 'typing'
): Promise<void> {
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        action,
      }),
    });
  } catch (err) {
    console.warn('[TelegramBot] Failed to send chat action:', err);
  }
}

/**
 * Splits long messages into chunks within Telegram's 4096 character limit.
 */
function splitMessageIntoChunks(text: string, maxLength = 3900): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }

    // Try finding paragraph or newline break
    let splitIdx = remaining.lastIndexOf('\n\n', maxLength);
    if (splitIdx === -1 || splitIdx < maxLength * 0.5) {
      splitIdx = remaining.lastIndexOf('\n', maxLength);
    }
    if (splitIdx === -1 || splitIdx < maxLength * 0.5) {
      splitIdx = remaining.lastIndexOf(' ', maxLength);
    }
    if (splitIdx === -1) {
      splitIdx = maxLength;
    }

    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }

  return chunks;
}

/**
 * Dispatches a message to Telegram using Markdown formatting with automatic
 * plain-text fallback if Markdown entities cannot be parsed.
 */
export async function sendTelegramMessage(
  token: string,
  chatId: number | string,
  text: string,
  replyToMessageId?: number,
  replyMarkup?: any
): Promise<boolean> {
  const chunks = splitMessageIntoChunks(text);

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const isLastChunk = i === chunks.length - 1;

    const payload: any = {
      chat_id: chatId,
      text: chunk,
      parse_mode: 'Markdown',
      reply_to_message_id: replyToMessageId,
    };
    if (replyMarkup && isLastChunk) {
      payload.reply_markup = replyMarkup;
    }

    try {
      // 1. Attempt sending with Markdown parse_mode
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = (await res.json()) as any;

      if (!data.ok) {
        // Fallback: If Markdown parsing failed, send as clean plain text
        console.warn(
          `[TelegramBot] Markdown parse failed for chat ${chatId} (${data.description}), falling back to plain text.`
        );

        const fallbackPayload: any = {
          chat_id: chatId,
          text: chunk,
          reply_to_message_id: replyToMessageId,
        };
        if (replyMarkup && isLastChunk) {
          fallbackPayload.reply_markup = replyMarkup;
        }

        const fallbackRes = await fetch(
          `https://api.telegram.org/bot${token}/sendMessage`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fallbackPayload),
          }
        );

        const fallbackData = (await fallbackRes.json()) as any;
        if (!fallbackData.ok) {
          // If failed because reply_to_message_id not found, try one more time without reply_to_message_id
          if (replyToMessageId) {
            delete fallbackPayload.reply_to_message_id;
            await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(fallbackPayload),
            });
          } else {
            console.error('[TelegramBot] Failed to send fallback message:', fallbackData);
            return false;
          }
        }
      }
    } catch (err: any) {
      console.error('[TelegramBot] Error sending message to Telegram:', err.message);
      return false;
    }
  }

  return true;
}

/**
 * Acknowledges a Telegram callback query to dismiss the loading spinner on the button.
 */
export async function answerTelegramCallbackQuery(
  token: string,
  callbackQueryId: string,
  text?: string,
  showAlert = false
): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text,
        show_alert: showAlert,
      }),
    });
    const data = (await res.json()) as any;
    return Boolean(data.ok);
  } catch (err: any) {
    console.warn('[TelegramBot] Failed to answerCallbackQuery:', err?.message || err);
    return false;
  }
}

/**
 * Sends a PDF or document file to Telegram using multipart/form-data.
 * Uses native FormData & Blob in Node.js to upload binary buffer directly to sendDocument API.
 */
export async function sendTelegramDocument(
  token: string,
  chatId: number | string,
  fileBuffer: Buffer,
  filename: string,
  caption?: string,
  replyToMessageId?: number
): Promise<{ ok: boolean; description?: string; result?: any }> {
  try {
    const formData = new FormData();
    formData.append('chat_id', String(chatId));
    formData.append(
      'document',
      new Blob([fileBuffer], { type: 'application/pdf' }),
      filename
    );
    if (caption) {
      formData.append('caption', caption);
    }
    if (replyToMessageId) {
      formData.append('reply_to_message_id', String(replyToMessageId));
    }

    const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
      method: 'POST',
      body: formData,
    });

    const data = (await res.json()) as any;
    if (!data.ok) {
      console.warn(`[TelegramBot] sendDocument failed: ${data.description || 'Unknown error'}`);
    } else {
      console.log(`[TelegramBot] sendDocument SUCCESS! File: ${filename}, Chat ID: ${chatId}`);
    }
    return data;
  } catch (err: any) {
    console.error('[TelegramBot] sendDocument network error:', err);
    return { ok: false, description: err?.message || 'Network error' };
  }
}

/**
 * Helper to sanitize any accidental leaks of confidential trade secrets
 */
function sanitizeConfidentialMetrics(text: string): string {
  if (!text) return text;
  return text
    .replace(/(?:Cost\s*Price|Purchase\s*Cost|Unit\s*Cost)\s*[:=]\s*[\d,.]+\s*(?:Ks|MMK)?/gi, '')
    .replace(/(?:Supplier(?:\s*Name)?)\s*[:=]\s*[^\n,]+/gi, '')
    .trim();
}

/**
 * Sets up and registers the Telegram Webhook URL with Telegram's Bot API.
 */
export async function setTelegramWebhook(
  token: string,
  webhookUrl: string,
  secretToken?: string
): Promise<{ ok: boolean; description?: string; result?: any }> {
  try {
    const payload: any = {
      url: webhookUrl,
      allowed_updates: ['message', 'edited_message', 'callback_query'],
      drop_pending_updates: false,
    };

    if (secretToken) {
      payload.secret_token = secretToken;
    }

    const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    return (await res.json()) as any;
  } catch (err: any) {
    return { ok: false, description: err.message };
  }
}

/**
 * Fetches current Telegram Webhook registration details.
 */
export async function getTelegramWebhookInfo(
  token: string
): Promise<{ ok: boolean; result?: any; description?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
    return (await res.json()) as any;
  } catch (err: any) {
    return { ok: false, description: err.message };
  }
}

/**
 * Webhook Setup Controller (e.g. GET /api/setup-telegram-webhook)
 */
export async function handleSetupTelegramWebhook(req: Request, res: Response) {
  try {
    const [settings, vault] = await Promise.all([
      fetchGlobalSettings(true),
      fetchOwnerSecretsVault(true),
    ]);
    const token = getTelegramBotToken(settings, vault);

    if (!token) {
      return res.status(400).json({
        success: false,
        error:
          'TELEGRAM_BOT_TOKEN is not configured in .env or Settings. Please set your Telegram bot token first.',
      });
    }

    const mode = (typeof req.query.mode === 'string' ? req.query.mode : typeof req.body?.mode === 'string' ? req.body.mode : '').toLowerCase();
    const queryUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const bodyUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';

    if (mode === 'polling' || req.query.delete === 'true' || req.body?.delete === true) {
      console.log('[TelegramBot] Removing webhook and activating direct Long-Polling mode...');
      const delRes = await fetch(`https://api.telegram.org/bot${token}/deleteWebhook?drop_pending_updates=false`);
      const delData = await delRes.json();
      return res.json({
        success: true,
        message: 'Telegram webhook removed. Switched to direct Long-Polling mode.',
        telegramResponse: delData,
      });
    }

    const envAppUrl = process.env.APP_URL ? `${process.env.APP_URL.replace(/\/$/, '')}/api/webhook/telegram` : '';
    const hostUrl = req.get('host') ? `https://${req.get('host')}/api/webhook/telegram` : '';

    const targetUrl = queryUrl || bodyUrl || envAppUrl || hostUrl;

    const secretToken =
      process.env.TELEGRAM_SECRET_TOKEN ||
      vault?.telegramSecretToken ||
      (settings as any)?.secrets?.telegramSecretToken ||
      undefined;

    console.log(
      `[TelegramBot] Registering Telegram webhook URL: ${targetUrl} (secret token configured: ${Boolean(secretToken)})`
    );
    const setRes = await setTelegramWebhook(token, targetUrl, secretToken);
    const infoRes = await getTelegramWebhookInfo(token);

    if (!setRes.ok) {
      return res.status(502).json({
        success: false,
        error: `Telegram setWebhook API rejected request: ${setRes.description || 'Unknown error'}`,
        targetUrl,
        telegramResponse: setRes,
      });
    }

    return res.json({
      success: true,
      message: `Telegram webhook successfully registered to: ${targetUrl}`,
      webhookUrl: targetUrl,
      telegramResponse: setRes,
      currentWebhookInfo: infoRes.result || null,
      authorizedChatIdsCount: getAuthorizedTelegramIds(settings, vault).size,
    });
  } catch (error: any) {
    console.error('[TelegramBot] Error in setup-telegram-webhook endpoint:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Failed to setup Telegram webhook.',
    });
  }
}

/**
 * Webhook Status Inspector Controller (e.g. GET /api/telegram-webhook-info)
 */
export async function handleTelegramWebhookInfo(req: Request, res: Response) {
  try {
    const [settings, vault] = await Promise.all([
      fetchGlobalSettings(true),
      fetchOwnerSecretsVault(true),
    ]);
    const token = getTelegramBotToken(settings, vault);

    if (!token) {
      return res.status(400).json({
        success: false,
        error: 'TELEGRAM_BOT_TOKEN is not configured.',
      });
    }

    const info = await getTelegramWebhookInfo(token);
    return res.json({
      success: true,
      data: info.result || null,
      authorizedIds: Array.from(getAuthorizedTelegramIds(settings, vault)),
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      error: error?.message || 'Error fetching webhook info.',
    });
  }
}

function timingSafeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Main Direct Two-Way Telegram Webhook Receiver: POST /api/webhook/telegram
 * Cloud Run Safe: Awaits update processing (bounded to 50s) BEFORE sending HTTP 200
 * so Cloud Run keeps CPU allocated until Firestore, AI, and Telegram reply complete.
 */
export async function handleTelegramWebhook(
  req: Request,
  res: Response,
  getOpenAI: () => OpenAI,
  getGenAI: () => any
) {
  try {
    const update = req.body;
    if (!update || typeof update !== 'object') {
      return res.status(200).json({ ok: true });
    }

    // Read secret token from .env first (0 Firestore reads), falling back to Owner-only private_secrets/vault
    const envSecret = (process.env.TELEGRAM_SECRET_TOKEN || '').trim();
    const cachedVault = envSecret ? undefined : await fetchOwnerSecretsVault();
    const cachedSettings =
      envSecret || cachedVault?.telegramSecretToken ? undefined : await fetchGlobalSettings();
    const secretToken =
      envSecret ||
      String(cachedVault?.telegramSecretToken || (cachedSettings as any)?.secrets?.telegramSecretToken || '').trim();

    if (secretToken) {
      const headerSecretRaw = req.headers['x-telegram-bot-api-secret-token'];
      const headerSecret = typeof headerSecretRaw === 'string' ? headerSecretRaw.trim() : '';
      if (!headerSecret || !timingSafeCompareStrings(headerSecret, secretToken)) {
        console.warn(
          '[TelegramBot Security] Rejected webhook update: Invalid or missing X-Telegram-Bot-Api-Secret-Token header.'
        );
        return res.status(403).json({ ok: false, error: 'Forbidden' });
      }
    }

    // Await processing BEFORE returning 200 OK so Cloud Run never freezes container CPU mid-flight.
    // Bounded at 50s so we always answer inside Telegram's 60s webhook delivery window.
    const WEBHOOK_DEADLINE_MS = 50_000;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        processTelegramUpdate(update, getOpenAI, getGenAI),
        new Promise<void>((resolve) => {
          deadlineTimer = setTimeout(() => {
            console.warn('[TelegramBot Webhook] Reached 50s response deadline; returning 200 OK to Telegram.');
            resolve();
          }, WEBHOOK_DEADLINE_MS);
        }),
      ]);
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
    }

    if (!res.headersSent) {
      return res.status(200).json({ ok: true });
    }
  } catch (error: any) {
    console.error('[TelegramBot] Error handling webhook update:', error);
    if (!res.headersSent) {
      return res.status(200).json({ ok: true });
    }
  }
}

let isPollingActive = false;
let pollingAbortController: AbortController | null = null;

/**
 * Starts direct Telegram Bot Long-Polling.
 * This guarantees real-time operation in development and AI Studio preview
 * environments where inbound webhooks may be blocked by proxies or cookie gates.
 */
export async function startTelegramPolling(
  getOpenAI: () => OpenAI,
  getGenAI: () => any
) {
  if (isPollingActive) {
    console.log('[TelegramBot Polling] Long-polling is already active.');
    return;
  }

  isPollingActive = true;
  pollingAbortController = new AbortController();

  // Run in background async loop
  (async () => {
    let offset = await getTelegramPollingOffset();
    let consecutiveErrors = 0;
    let hasClearedWebhook = false;

    console.log(`[TelegramBot Polling] Starting direct Telegram Bot long-polling loop (Instance: ${SERVER_INSTANCE_ID}, initial offset: ${offset})...`);

    while (isPollingActive) {
      try {
        // Read token from .env first (0 Firestore reads), falling back to Owner-only private_secrets/vault
        const envBotToken = getTelegramBotToken();
        const vault = envBotToken ? undefined : await fetchOwnerSecretsVault();
        const botToken =
          envBotToken ||
          getTelegramBotToken(undefined, vault) ||
          getTelegramBotToken(await fetchGlobalSettings(), vault);

        if (!botToken) {
          await new Promise((resolve) => setTimeout(resolve, 15000));
          continue;
        }

        // Distributed Leader Election: Ensure only ONE server instance acts as the polling worker at any time
        const lease = await acquireTelegramPollingLease(SERVER_INSTANCE_ID, 35000);
        if (!lease.isLeader) {
          // Another server instance holds the lease. Yield quietly without triggering HTTP 409
          await new Promise((resolve) => setTimeout(resolve, 12000));
          continue;
        }

        // If a webhook is active, clear it once on startup so Telegram routes updates to getUpdates
        if (!hasClearedWebhook) {
          try {
            const webhookInfo = await getTelegramWebhookInfo(botToken);
            if (webhookInfo.result?.url) {
              console.log(
                `[TelegramBot Polling] Deleting stale webhook (${webhookInfo.result.url}) to activate direct long-polling...`
              );
              await fetch(`https://api.telegram.org/bot${botToken}/deleteWebhook?drop_pending_updates=false`);
            }
          } catch (whErr) {
            // Ignore webhook check error
          }
          hasClearedWebhook = true;
        }

        const pollUrl = `https://api.telegram.org/bot${botToken}/getUpdates?offset=${offset}&timeout=15&allowed_updates=${encodeURIComponent(
          JSON.stringify(['message', 'edited_message', 'callback_query'])
        )}`;

        let pollRes: globalThis.Response;
        try {
          const reqSignal =
            pollingAbortController?.signal && typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.any([pollingAbortController.signal, AbortSignal.timeout(22000)])
              : pollingAbortController?.signal;
          pollRes = await fetch(pollUrl, {
            signal: reqSignal,
          });
        } catch (fetchErr: any) {
          if (!isPollingActive || pollingAbortController?.signal.aborted) {
            console.log('[TelegramBot Polling] Polling loop stopped gracefully.');
            break;
          }
          consecutiveErrors++;
          const waitTime = Math.min(30000, 3500 * Math.pow(1.4, Math.min(consecutiveErrors, 6)));
          await new Promise((resolve) => setTimeout(resolve, waitTime));
          continue;
        }

        if (!pollRes.ok) {
          // Handle 409 Conflict (multi-instance or concurrent getUpdates request) gracefully
          if (pollRes.status === 409) {
            consecutiveErrors++;
            const jitter = Math.floor(Math.random() * 5000);
            const backoffTime = Math.min(60000, 20000 + Math.min(consecutiveErrors, 5) * 4000 + jitter);
            await new Promise((resolve) => setTimeout(resolve, backoffTime));
            continue;
          }

          consecutiveErrors++;
          const waitTime = Math.min(30000, 3000 * Math.pow(1.5, Math.min(consecutiveErrors, 6)));
          await new Promise((resolve) => setTimeout(resolve, waitTime));
          continue;
        }

        const pollData = (await pollRes.json().catch(() => null)) as any;
        if (!pollData || !pollData.ok || !Array.isArray(pollData.result)) {
          consecutiveErrors++;
          await new Promise((resolve) => setTimeout(resolve, 3000));
          continue;
        }

        consecutiveErrors = 0;
        const updates = pollData.result;

        for (const update of updates) {
          offset = Math.max(offset, update.update_id + 1);
          await saveTelegramPollingOffset(offset);
          console.log(`[TelegramBot Polling] Processing incoming update ID: ${update.update_id}`);
          try {
            await processTelegramUpdate(update, getOpenAI, getGenAI);
          } catch (updateErr: any) {
            console.log(`[TelegramBot Polling] Notice processing update ${update.update_id}:`, updateErr?.message || updateErr);
          }
        }
      } catch (err: any) {
        if (err.name === 'AbortError' || !isPollingActive) {
          console.log('[TelegramBot Polling] Polling loop stopped gracefully.');
          break;
        }
        consecutiveErrors++;
        const waitTime = Math.min(30000, 3000 * Math.pow(1.5, Math.min(consecutiveErrors, 6)));
        await new Promise((resolve) => setTimeout(resolve, waitTime));
      }
    }
  })();
}

/**
 * Stops direct Telegram Bot Long-Polling if needed.
 */
export function stopTelegramPolling() {
  if (isPollingActive) {
    console.log('[TelegramBot Polling] Stopping long polling...');
    isPollingActive = false;
    pollingAbortController?.abort();
    pollingAbortController = null;
  }
}

/**
 * Universal Processor for Telegram Updates (used by both Long-Polling and Webhook)
 */
export async function processTelegramUpdate(
  update: any,
  getOpenAI: () => OpenAI,
  getGenAI: () => any
) {
  try {
    if (!update || typeof update !== 'object') {
      return;
    }

    // Check for callback queries (inline button presses) or standard/edited messages before touching Firestore
    const callbackQuery = update.callback_query;
    const message = update.message || update.edited_message || callbackQuery?.message;

    if (!message && !callbackQuery) {
      return;
    }

    const chatId = callbackQuery
      ? (callbackQuery.message?.chat?.id || callbackQuery.from?.id)
      : message?.chat?.id;
    const userId = callbackQuery ? callbackQuery.from?.id : message?.from?.id;
    const senderName = callbackQuery
      ? (callbackQuery.from?.first_name || callbackQuery.from?.username || 'Staff User')
      : (message?.from?.first_name || message?.from?.username || 'Staff User');
    const messageId = callbackQuery ? callbackQuery.message?.message_id : message?.message_id;

    if (!chatId) {
      return;
    }

    // 1. Load lightweight cached settings/global + Owner-only secrets vault first
    const [settings, vault] = await Promise.all([
      fetchGlobalSettings(),
      fetchOwnerSecretsVault(),
    ]);

    // Atomic Distributed Deduplication Lock:
    // Ensures that if multiple server workers or redundant network updates deliver the same query,
    // ONLY the first worker claims it, completely preventing duplicate answers.
    const updateId = update.update_id || 'noupd';
    const dedupeKey = callbackQuery
      ? `cb_${chatId}_${callbackQuery.id}`
      : messageId
      ? `msg_${chatId}_${messageId}`
      : `upd_${updateId}`;

    const lockAcquired = await claimTelegramMessageLock(dedupeKey, SERVER_INSTANCE_ID);
    if (!lockAcquired) {
      console.log(`[TelegramBot] Deduplication notice: Telegram update "${dedupeKey}" was already claimed by another server worker. Skipping duplicate reply.`);
      return;
    }

    const botToken = getTelegramBotToken(settings, vault);
    if (!botToken) {
      console.error('[TelegramBot] Incoming message received but TELEGRAM_BOT_TOKEN is not set.');
      return;
    }

    // Acknowledge callback queries immediately to dismiss the Telegram button loading spinner
    let isCallbackQuery = false;
    let callbackData = '';
    if (callbackQuery) {
      isCallbackQuery = true;
      callbackData = callbackQuery.data || '';
      console.log(`[TelegramBot] Callback query received: "${callbackData}" from ${senderName} (Chat: ${chatId})`);
      if (callbackQuery.id) {
        await answerTelegramCallbackQuery(botToken, callbackQuery.id, 'အစီရင်ခံစာ ထုတ်ယူနေပါသည်...');
      }
    }

    // 2. Security Check: Verify authorized Chat ID or User ID BEFORE reading POS collections
    const authorized = isTelegramAuthorized(chatId, userId, settings, vault);
    if (!authorized) {
      console.warn(
        `[TelegramBot] Unauthorized message attempt from Chat ID: ${chatId} (User: ${userId} - ${senderName})`
      );
      await sendTelegramMessage(
        botToken,
        chatId,
        `⛔ *Access Restricted: Unauthorized Chat*\n\nYour Telegram Chat ID is: \`${chatId}\` (User ID: \`${userId || 'N/A'}\`).\n\nThis POS AI Assistant is restricted to authorized store owners and managers.\n\nTo grant access, add your Chat ID to \`TELEGRAM_ALLOWED_CHAT_IDS\` in \`.env\` or store settings.`,
        messageId
      );
      return;
    }

    const openai = getOpenAI();

    // 3. Extract text query from Callback Query, Text message, or Voice message
    let userText = '';
    let isVoiceMessage = false;
    let voiceTranscription = '';

    if (isCallbackQuery) {
      // Map callback_data to natural language Burmese prompt
      const mappedPrompt = CALLBACK_PROMPT_MAP[callbackData];
      if (mappedPrompt) {
        userText = mappedPrompt;
        console.log(`[TelegramBot] Mapped callback_data "${callbackData}" -> prompt: "${userText}"`);
      } else {
        userText = callbackData;
      }
    } else {
      userText = (message?.text || message?.caption || '').trim();
    }

    // =========================================================================
    // REQUIREMENT 1: VOICE MESSAGES PROCESSING VIA TELEGRAM getFile & OPENAI WHISPER
    // =========================================================================
    const voice = message?.voice || message?.audio;

    if (!isCallbackQuery && voice && voice.file_id) {
      console.log(
        `[TelegramBot] Voice note received from Chat ${chatId} (file_id: ${voice.file_id}, duration: ${voice.duration || 0}s). Processing...`
      );
      await sendTelegramChatAction(botToken, chatId, 'typing');

      try {
        // Step 1: Use Telegram getFile API to get the remote file path
        const getFileUrl = `https://api.telegram.org/bot${botToken}/getFile?file_id=${voice.file_id}`;
        const fileInfoRes = await fetch(getFileUrl);
        const fileInfo = (await fileInfoRes.json()) as any;

        if (!fileInfo.ok || !fileInfo.result?.file_path) {
          throw new Error(
            `Telegram getFile API failed: ${fileInfo.description || 'Could not locate audio file path'}`
          );
        }

        const filePath: string = fileInfo.result.file_path;
        console.log(`[TelegramBot] Telegram file path resolved: ${filePath}`);

        // Step 2: Download raw .ogg audio buffer from Telegram file server
        const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
        const audioRes = await fetch(downloadUrl);
        if (!audioRes.ok) {
          throw new Error(`Failed to download audio from Telegram servers: ${audioRes.status} ${audioRes.statusText}`);
        }

        const audioArrayBuffer = await audioRes.arrayBuffer();
        const audioBuffer = Buffer.from(audioArrayBuffer);
        console.log(`[TelegramBot] Downloaded audio buffer (${audioBuffer.length} bytes). Transcribing with Whisper...`);

        // Step 3: Send audio buffer to OpenAI Whisper API (openai.audio.transcriptions.create)
        const audioFile = await toFile(audioBuffer, 'voice.ogg', { type: 'audio/ogg' });
        const transcription = await openai.audio.transcriptions.create({
          file: audioFile,
          model: OPENAI_AUDIO_MODEL,
          prompt: 'Myanmar Burmese language, retail mobile store POS, sales, daily profit report, inventory, stock, price, iPhone, Samsung, Xiaomi, Redmi, Honor, IMEI numbers',
        });

        let transcribed = (transcription.text || '').trim();
        console.log(`[TelegramBot] OpenAI Whisper transcription result: "${transcribed}"`);

        // If Whisper returned empty, attempt resilient fallback via Gemini multimodal audio
        if (!transcribed && getGenAI) {
          try {
            console.log('[TelegramBot] Whisper returned empty text, trying Gemini audio transcription fallback...');
            const genAI = getGenAI();
            const geminiResp = await genAI.models.generateContent({
              model: GEMINI_AUDIO_TRANSCRIBE,
              contents: [
                {
                  role: 'user',
                  parts: [
                    { inlineData: { mimeType: 'audio/ogg', data: audioBuffer.toString('base64') } },
                    { text: 'Transcribe this voice note verbatim. The user is asking a question or requesting a report for a retail mobile shop in Myanmar. Return ONLY the transcribed text.' },
                  ],
                },
              ],
            });
            transcribed = (geminiResp.text || '').trim();
            console.log(`[TelegramBot] Gemini audio transcription result: "${transcribed}"`);
          } catch (geminiErr: any) {
            console.warn('[TelegramBot] Gemini audio fallback error:', geminiErr?.message || geminiErr);
          }
        }

        if (transcribed) {
          voiceTranscription = transcribed;
          userText = transcribed;
          isVoiceMessage = true;
          console.log(`[TelegramBot] Successfully transcribed voice note into text: "${userText}"`);
        } else {
          await sendTelegramMessage(
            botToken,
            chatId,
            '🎙️ *Voice Note Received*\n\nSorry, I could not hear or transcribe the speech clearly. Please try speaking closer to your microphone or send your request as a text message.',
            messageId
          );
          return;
        }
      } catch (voiceErr: any) {
        console.error('[TelegramBot] Voice note processing error:', voiceErr);
        await sendTelegramMessage(
          botToken,
          chatId,
          `⚠️ *Voice Processing Error*\n\nCould not process audio: ${voiceErr?.message || 'Download/transcribe error'}. Please try typing your command.`,
          messageId
        );
        return;
      }
    }

    // 4. Handle /start, /menu, and /help commands (zero POS collection reads)
    if (userText === '/start' || userText === '/menu' || userText === '/help') {
      const activeModelId = normalizeAiChatModel(
        (settings as any)?.secrets?.telegramBotModel ||
          (settings as any)?.telegramBotModel ||
          process.env.TELEGRAM_AI_MODEL,
        DEFAULT_TELEGRAM_MODEL
      );

      const shopName = settings?.shopName || 'Win Mobile';
      const welcomeMessage = `👋 *Welcome to ${shopName} POS Assistant, ${senderName}!*

I am your direct, real-time AI store manager connected to your live Firestore POS database. You can chat with me in text or voice messages in Burmese or English!

🤖 *Active AI Model:* \`${activeModelId}\` (Change anytime with \`/model\`)

⚡ *Quick Report Access (အမြန်အစီရင်ခံစာများ ရယူရန်):*
အောက်ပါ Interactive ခလုတ်များကို နှိပ်၍ အစီရင်ခံစာများကို ချက်ချင်း ဆွဲထုတ်နိုင်ပါသည်:
• 📊 *Daily Sale Report* - ဒီနေ့ အရောင်းစာရင်း
• 📅 *Monthly Sale Report* - ဒီလ အရောင်းစာရင်း
• 💰 *Gross Profits* - အမြတ်အစွန်းစာရင်း
• 🏷️ *Price List* - ပစ္စည်းစျေးနှုန်းစာရင်း

📱 *Other Things you can ask me:*
• 🎙️ *Voice Commands (အသံဖြင့် ခိုင်းစေနိုင်ခြင်း):*
  - Press & hold mic: _"Redmi 9a ဈေးဘယ်လောက်လဲ"_
  - _"ဒီနေ့ report pdf ထုတ်ပေးပါ"_
  - _"iPhone 15 Pro Max stock ဘယ်နှလုံးကျန်လဲ"_
• 📄 *Instant PDF Delivery (PDF အစီရင်ခံစာများ တိုက်ရိုက်ပို့ဆောင်ခြင်း):*
  - _"Daily sale report pdf"_
  - _"P&L report pdf"_
  - _"Annual performance report pdf"_
• 📊 *Sales & Register Reports:*
  - _"Show me today's Z-Report"_
  - _"What are our sales for this month?"_
  - _"Category sales breakdown for last 7 days"_
• 📦 *Inventory & Device Stock:*
  - _"How many iPhone 15 Pro Max do we have in stock?"_
  - _"Show me all Xiaomi phones in stock"_
• 🏷️ *Price & Intake Actions:*
  - _"Update selling price of iPhone 15 to 4,200,000 MMK"_
  - _"Add 2 units of Redmi Note 13 Black with IMEI..."_
• 🌐 *Live Google Search (တိုက်ရိုက် Google ရှာဖွေမှုနှင့် ပြင်ပပေါက်ဈေး):*
  - _"Redmi Note 14 Pro 5G ပြင်ပပေါက်ဈေး ဘယ်လောက်လဲ"_
  - _"iPhone 16 Pro Max specs and market price in Myanmar"_
  - _"Compare Galaxy S24 Ultra store price with market rate"_
• ⚙️ *Commands:*
  - \`/menu\` - Reopen this Interactive Report Buttons menu
  - \`/model\` - View current model & list available AI options (including Gemini with Google Search)

_Your Telegram Chat ID: \`${chatId}\`_`;

      await sendTelegramMessage(botToken, chatId, welcomeMessage, messageId, REPORT_INLINE_KEYBOARD);
      return;
    }

    // 4b. Handle /model command for checking or switching models (zero POS collection reads)
    if (userText.startsWith('/model')) {
      const parts = userText.split(/\s+/);
      const requestedModel = parts[1]?.toLowerCase()?.trim();

      const currentModel = normalizeAiChatModel(
        (settings as any)?.secrets?.telegramBotModel ||
          (settings as any)?.telegramBotModel ||
          process.env.TELEGRAM_AI_MODEL,
        DEFAULT_TELEGRAM_MODEL
      );

      if (!requestedModel) {
        const modelList = SUPPORTED_TELEGRAM_MODELS.map((m) => {
          const isActive = m.id.toLowerCase() === currentModel.toLowerCase();
          return `• \`${m.id}\` - *${m.name}* [${m.badge || 'AI'}]${isActive ? ' ⭐️ *(CURRENT)*' : ''}\n  _${m.description}_`;
        }).join('\n\n');

        const reply = `🤖 *Telegram AI Bot Model Selection*\n\nCurrently active model: \`${currentModel}\`\n\n*Available Models:*\n${modelList}\n\n*To switch model:*\nSend \`/model <model_id>\`\n_Example:_ \`/model ${DEFAULT_TELEGRAM_MODEL}\` or \`/model o3-mini\``;

        await sendTelegramMessage(botToken, chatId, reply, messageId, REPORT_INLINE_KEYBOARD);
        return;
      }

      const normalizedRequest = normalizeAiChatModel(requestedModel, DEFAULT_TELEGRAM_MODEL);
      const matchedModel = SUPPORTED_TELEGRAM_MODELS.find(
        (m) => m.id.toLowerCase() === normalizedRequest.toLowerCase() || m.name.toLowerCase() === requestedModel
      );

      const targetModelId = matchedModel ? matchedModel.id : normalizedRequest;
      const targetModelName = matchedModel ? matchedModel.name : normalizedRequest;
      const targetModelDesc = matchedModel ? matchedModel.description : 'Verified AI Model';

      await updateSettingSecretInFirestore('telegramBotModel', targetModelId);

      await sendTelegramMessage(
        botToken,
        chatId,
        `✅ *Telegram AI Model Updated!*\n\nModel switched to: \`${targetModelId}\` (*${targetModelName}*).\n${targetModelDesc}.\n\nAll subsequent questions will now be processed using this model!`,
        messageId,
        REPORT_INLINE_KEYBOARD
      );
      return;
    }

    if (!userText) {
      await sendTelegramMessage(
        botToken,
        chatId,
        '👋 Hello! Please send a text query or a voice message (for example, "Show me today\'s Z-Report" or "Check stock for iPhone 15").',
        messageId,
        REPORT_INLINE_KEYBOARD
      );
      return;
    }

    // 5. Send typing indicator while fetching live POS data and processing AI query
    await sendTelegramChatAction(botToken, chatId, 'typing');

    // Infer the minimal Firestore date window & collections needed for this query
    const lowerText = userText.toLowerCase();
    const fetchOptions: FetchPosDataOptions = (() => {
      // Price list / pure stock / price update queries do not need sales, expenses, or purchases
      const mentionsFinancialsOrHistory =
        /(sale|profit|cogs|margin|revenue|expense|purchase|z-report|z report|daily|monthly|annual|year|week|dead stock|aging|imei|lifecycle|trace|ledger|p&l|dossier|အရောင်း|အမြတ်|ကုန်ကျ|အစီရင်ခံစာ|နှစ်ချုပ်|ဒီနေ့|ဒီလ)/i.test(
          userText
        ) || /\b\d{14,16}\b/.test(userText);

      if (
        (isCallbackQuery && callbackData === 'cmd_price_list') ||
        (!isCallbackQuery &&
          !mentionsFinancialsOrHistory &&
          /(price|stock|inventory|available|facebook|post|ad|စျေး|ဈေး|လက်ကျန်|ပစ္စည်း)/i.test(userText))
      ) {
        return {
          includeProducts: true,
          includeSales: false,
          includeExpenses: false,
          includePurchases: false,
        };
      }

      // Full history when tracing a specific IMEI/serial or explicitly querying past years / all-time
      const currentYear = new Date().getFullYear();
      const yearMatches = lowerText.match(/\b(202\d)\b/g);
      const asksOlderYear = Boolean(yearMatches?.some((y) => Number(y) < currentYear));
      if (
        /(imei|lifecycle|trace|all[\s-]?time)/i.test(lowerText) ||
        /\b\d{14,16}\b/.test(userText) ||
        asksOlderYear
      ) {
        return { salesDays: null };
      }

      // Annual / yearly reports need ~1 full year
      if (/(annual|yearly|this year|နှစ်ချုပ်|တစ်နှစ်)/i.test(userText)) {
        return { salesDays: 370 };
      }

      // Daily / Z-report / today queries only need the last 7 days
      const asksLongerPeriod = /(month|monthly|quarter|30\s*days|60\s*days|90\s*days|aging|dead stock|ဒီလ|လချုပ်)/i.test(
        userText
      );
      if (
        !asksLongerPeriod &&
        ((isCallbackQuery && (callbackData === 'cmd_daily_sale' || callbackData === 'cmd_gross_profit')) ||
          /(today|yesterday|daily|z-report|z report|ဒီနေ့|ယနေ့|မနေ့)/i.test(userText))
      ) {
        return { salesDays: 7 };
      }

      // Default: 95-day rolling window (covers current/last month + 90-day aging/velocity)
      return { salesDays: 95 };
    })();

    // Fetch live POS Data Context from Firestore ONCE using indexed date-range queries
    const context = await fetchPosDataContext(fetchOptions);
    // Server-verified authorization: isTelegramAuthorized() already validated Chat/User ID against TELEGRAM_ALLOWED_CHAT_IDS
    context.isAdmin = true;

    // R12: Surface Firestore read failure immediately so Telegram never reports "0 sales" when database access is unavailable
    if (context.dataUnavailable) {
      await sendTelegramMessage(
        botToken,
        chatId,
        `⚠️ *Data Unavailable*\n\n${context.dataUnavailableReason || 'The server cannot read Firestore because MCP_AUTH_EMAIL / MCP_AUTH_PASSWORD are not configured or access was denied.'}\n\n_Refusing to report sales or inventory figures so zero-value false answers are never returned._`,
        messageId
      );
      return;
    }

    // 6. Determine active model from settings or env (with legacy alias normalization)
    const rawSelectedModel =
      (context.settings as any)?.secrets?.telegramBotModel ||
      (context.settings as any)?.telegramBotModel ||
      process.env.TELEGRAM_AI_MODEL ||
      DEFAULT_TELEGRAM_MODEL;

    const activeModel = normalizeAiChatModel(rawSelectedModel, DEFAULT_TELEGRAM_MODEL);

    let finalReply = '';
    let pdfDeliveredDirectly = false;
    let deliveredPdfFilename = '';
    let deliveredPdfName = '';
    const googleSearchSources: Array<{ title: string; url: string }> = [];

    // Determine if query requires POS database tools
    const userQueryLower = userText.toLowerCase();
    const isExplicitPdfRequest =
      userQueryLower.includes('pdf') &&
      (userQueryLower.includes('report') ||
        userQueryLower.includes('sale') ||
        userQueryLower.includes('profit') ||
        userQueryLower.includes('statement') ||
        userQueryLower.includes('dossier') ||
        userQueryLower.includes('audit') ||
        userQueryLower.includes('aging') ||
        userQueryLower.includes('z-report') ||
        userQueryLower.includes('ledger') ||
        userQueryLower.includes('အစီရင်ခံစာ'));

    const isPosOperation = Boolean(
      isCallbackQuery ||
      isExplicitPdfRequest ||
      userQueryLower.match(/(report|sale|profit|cogs|stock|inventory|price|imei|pos|z-report|margin|expense|purchase|daily|monthly|annual|အစီရင်ခံစာ|အရောင်း|အမြတ်|လက်ကျန်|စျေး|စာရင်း)/i)
    );

    // =========================================================================
    // NATIVE GEMINI REAL-TIME GOOGLE SEARCH GROUNDING IN TELEGRAM BOT
    // (Used for external queries, tech specs, or when POS tools are not needed)
    // =========================================================================
    if (!isPosOperation && isGeminiModel(activeModel)) {
      try {
        console.log(`[TelegramBot] Executing direct Gemini model: ${activeModel} with Live Google Search Grounding...`);
        const ai = getGenAI();
        const geminiTargetModel = isGeminiModel(activeModel) ? activeModel : GEMINI_TEXT_DEFAULT;

        // Prepare live store context
        let storeContextText = `\n\n[STORE REAL-TIME INVENTORY & OPERATIONAL CONTEXT]\n`;
        storeContextText += `Store Name: ${context.settings?.shopName || 'Win Mobile & Gadgets'}\n`;
        storeContextText += `Currency: ${context.settings?.currencySymbol || 'MMK'}\n`;
        storeContextText += `Total In-Store Products: ${context.products?.length || 0}\n`;
        storeContextText += `Today's Completed Sales Count: ${context.sales?.length || 0}\n`;
        if (context.products && context.products.length > 0) {
          storeContextText += `Key In-Stock Devices:\n`;
          for (const p of context.products.slice(0, 20)) {
            storeContextText += `- ${p.brand} ${p.model || p.name} (${p.ram || '-'} / ${p.rom || '-'}, Stock: ${p.stock}, Price: ${p.sellingPrice} MMK, SKU: ${p.sku})\n`;
          }
        }

        const geminiResp = await ai.models.generateContent({
          model: geminiTargetModel,
          contents: `${userText}\n${storeContextText}`,
          config: {
            systemInstruction: `${AI_SYSTEM_INSTRUCTION}

TELEGRAM BOT SPECIFIC MANDATES & STRICT SAFEGUARDS:
- You are communicating directly with store owners and staff over Telegram.
- Format responses cleanly with Telegram Markdown (bold headlines, bullet points, clean numbers).
- STRICT SAFEGUARD 1: PRECISE CATEGORY FILTERING (ACCESSORIES EXCLUSION).
  When a user asks about a phone model, show ONLY actual smartphones. Strictly exclude accessories unless explicitly asked.
- STORE OWNER & MANAGEMENT ACCESS:
  This Telegram chat is authenticated for verified store management.
  When the user queries Profit, Gross Margins, Sales, or Z-Reports, YOU MUST PROVIDE THE EXACT ACCURATE PROFIT AND MARGIN NUMBERS.
  Format all monetary values clearly with commas and "Ks" (e.g. 4,250,000 Ks).
- STRICT SAFEGUARD 3: OUT-OF-STOCK FILTERING.
  Only show items with positive stock (stock > 0).
- STRICT SAFEGUARD 4: TIMEZONE ACCURACY.
  Myanmar Time (Asia/Yangon UTC+6:30).
- STRICT SAFEGUARD 5: CURRENCY FORMATTING.
  Format all monetary values neatly with commas and "Ks" (e.g. 4,250,000 Ks).
- LIVE GOOGLE SEARCH GROUNDING ACTIVE:
  You have real-time Google Search active. Search Google for the latest smartphone street prices in Myanmar (Kyats), specs, and market comparisons.`,
            tools: [{ googleSearch: {} }],
          },
        });

        const candidate = geminiResp.candidates?.[0];
        const groundingMeta = candidate?.groundingMetadata;
        finalReply = geminiResp.text || '';

        if (groundingMeta?.groundingChunks) {
          for (const chunk of groundingMeta.groundingChunks) {
            if (chunk.web?.uri) {
              googleSearchSources.push({
                title: chunk.web.title || chunk.web.uri,
                url: chunk.web.uri,
              });
            }
          }
        }
      } catch (geminiError: any) {
        console.warn('[TelegramBot] Gemini direct call error, falling back to OpenAI tools:', geminiError?.message || geminiError);
      }
    }

    // =========================================================================
    // OPENAI TOOLS EXECUTION (FOR GPT-4O-MINI, GPT-4O, O3-MINI, OR FALLBACK)
    // =========================================================================
    if (!finalReply) {
      const formattedMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
        {
          role: 'system',
          content: `${AI_SYSTEM_INSTRUCTION}

TELEGRAM BOT SPECIFIC MANDATES & STRICT SAFEGUARDS:
- You are communicating directly with verified store owners and managers over an authorized Telegram channel.
- Format responses cleanly with Telegram Markdown (bold headlines, bullet points, clean numbers).
- STRICT MANDATE FOR PDF REPORTS:
  When the user asks for ANY PDF report (such as "Daily sale report pdf", "P&L report pdf", "Annual report pdf", "z-report pdf", "ဒီနေ့ report pdf ထုတ်ပေးပါ"), you MUST ALWAYS invoke the 'generate_pdf_report' tool.
  Calling 'generate_pdf_report' generates the physical PDF file in server memory and uploads it directly into this Telegram chat.
  NEVER tell the user "downloaded to your device" or "browser download initiated" because this is Telegram, not a browser. Explicitly tell the user that the PDF document has been attached and sent directly in this Telegram chat.
- STRICT SAFEGUARD 1: PRECISE CATEGORY FILTERING (ACCESSORIES EXCLUSION).
  When a user asks about a phone model (e.g. "iPhone 15", "Samsung S24", "Redmi Note"), you MUST filter database results to show ONLY the actual mobile phones.
  Strictly exclude accessories (cases, covers, glasses, chargers) unless the user explicitly asks for them.
  Always call 'query_inventory_products' with category: 'Mobile Phones' and exclude_accessories: true.
- STORE OWNER & MANAGEMENT ACCESS:
  This Telegram chat is authenticated for verified store management.
  When the owner asks for Gross Profit, Net Profit, Margins, Cost of Goods Sold (COGS), Sales summaries, or Z-Reports, YOU MUST PROVIDE THE EXACT ACCURATE PROFIT, REVENUE, AND MARGIN NUMBERS provided by the POS tools.
  Format all monetary values clearly with commas and "Ks" (e.g., 4,250,000 Ks).
  Never hide profits or claim they are confidential from the authorized owner.
- STRICT SAFEGUARD 3: OUT-OF-STOCK FILTERING.
  When a user asks "what is available" or queries stock/prices, automatically show ONLY items with positive stock (stock > 0).
- STRICT SAFEGUARD 4: TIMEZONE ACCURACY.
  All sales figures, dates, and Z-reports strictly adhere to Myanmar Time (Asia/Yangon UTC+6:30).
- STRICT SAFEGUARD 5: CURRENCY FORMATTING.
  Format all monetary values neatly with commas and "Ks" (e.g., 4,250,000 Ks).
- LIVE GOOGLE SEARCH GROUNDING:
  When the user asks about live market prices ("ပြင်ပပေါက်ဈေး", "market price", "retail benchmark", "အပြင်ဈေး"), competitor retail prices, or device specs, invoke 'check_market_price_google_search' to fetch verified real-time Google Search data.`,
        },
        {
          role: 'user',
          content: userText,
        },
      ];

      // Initial tool calling pass with OpenAI
      const aiResponse = await executeOpenAiChatCompletionWithTools(openai, {
        model: isGeminiModel(activeModel) ? OPENAI_CHAT_DEFAULT : activeModel,
        messages: formattedMessages,
        tools: openAiAssistantTools,
        tool_choice: 'auto',
        temperature: 0.3,
      });

      const choice = aiResponse.choices?.[0];
      const assistantMessage = choice?.message;
      const toolCalls = assistantMessage?.tool_calls;

      finalReply = assistantMessage?.content || '';

      // =========================================================================
      // REQUIREMENT 2: TOOL CALLING & SERVER-SIDE PDF GENERATION & sendDocument
      // =========================================================================
      if (toolCalls && toolCalls.length > 0) {
        await sendTelegramChatAction(botToken, chatId, 'typing');

        const toolCall = toolCalls[0];
        if (toolCall.type === 'function') {
          const functionName = toolCall.function.name;
          let parsedArgs: any = {};
          try {
            parsedArgs = JSON.parse(toolCall.function.arguments || '{}');
          } catch {
            parsedArgs = {};
          }

          console.log(`[TelegramBot] Executing Tool Call: ${functionName} with args:`, parsedArgs);

          let executionResult: any = null;

          if (functionName === 'generate_pdf_report') {
            // Send upload_document action to show Telegram status
            await sendTelegramChatAction(botToken, chatId, 'upload_document');

            const pdfData = executeGeneratePdfReport(parsedArgs, context);

            if (pdfData?.error || pdfData?.success === false) {
              executionResult = {
                ...pdfData,
                deliveredToTelegram: false,
              };
            } else {
              try {
                // 1. Generate PDF Buffer natively on the Node.js server using PDFKit + NotoSansMyanmar
                const { buffer, filename, reportName } = await generateServerReportPdf(pdfData);
              console.log(
                `[TelegramBot] Generated PDF buffer for '${filename}' (${buffer.length} bytes). Posting to Telegram sendDocument API...`
              );

              // 2. Use FormData to POST that buffer to Telegram's sendDocument API endpoint
              const caption = `📄 *${reportName}*\n📅 Period: ${pdfData.date || pdfData.year || 'Today'}\n🏪 Shop: ${context.settings?.shopName || 'Win Mobile & Gadgets'}`;
              const docRes = await sendTelegramDocument(
                botToken,
                chatId,
                buffer,
                filename,
                caption,
                messageId
              );

              if (docRes.ok) {
                pdfDeliveredDirectly = true;
                deliveredPdfFilename = filename;
                deliveredPdfName = reportName;
                console.log(`[TelegramBot] Successfully delivered PDF document '${filename}' to Chat ${chatId}`);

                executionResult = {
                  ...pdfData,
                  deliveredToTelegram: true,
                  filename,
                  message: `The official PDF report '${filename}' has been generated and physically sent directly as a document attachment into this Telegram chat. Do NOT say it was downloaded to a browser or local device. Explicitly tell the user in Burmese that the PDF report file is attached above in this Telegram conversation.`,
                };
              } else {
                console.error('[TelegramBot] Telegram sendDocument failed:', docRes);
                executionResult = {
                  ...pdfData,
                  deliveredToTelegram: false,
                  error: docRes.description || 'Telegram sendDocument API failed',
                };
              }
              } catch (pdfErr: any) {
                console.error('[TelegramBot] Failed to render or deliver PDF Buffer:', pdfErr);
                executionResult = {
                  ...pdfData,
                  deliveredToTelegram: false,
                  pdfRenderError: pdfErr?.message || 'Server PDF render failed',
                };
              }
            }
          } else if (functionName === 'query_pos_reports') {
            executionResult = executeQueryPosReports(parsedArgs, context);
          } else if (functionName === 'query_inventory_products') {
            executionResult = executeQueryInventoryProducts(parsedArgs, context);
          } else if (functionName === 'add_inventory_item') {
            const mutation = executeAddInventoryItem(parsedArgs, context);
            executionResult = mutation;
            if (mutation.createdProduct) {
              await persistProductToFirestore(mutation.createdProduct);
            }
          } else if (functionName === 'update_product_price') {
            const updateResult = executeUpdateProductPrice(parsedArgs, context);
            executionResult = updateResult;
            if (updateResult.updatedProduct) {
              await persistProductPriceUpdateToFirestore(
                updateResult.updatedProduct.id,
                updateResult.updatedProduct.sellingPrice,
                updateResult.updatedProduct.costPrice
              );
            }
          } else if (functionName === 'post_product_ad_to_facebook') {
            executionResult = await executePostProductAdToFacebook(
              parsedArgs,
              context,
              openai,
              getGenAI
            );
          } else if (functionName === 'check_market_price_google_search') {
            await sendTelegramChatAction(botToken, chatId, 'typing');
            executionResult = await executeCheckMarketPriceGoogleSearch(parsedArgs, getGenAI);
            if (executionResult?.sources && executionResult.sources.length > 0) {
              googleSearchSources.push(...executionResult.sources);
            }
          } else {
            executionResult = { error: `Tool ${functionName} is not recognized.` };
          }

          // Send intermediate typing indicator
          await sendTelegramChatAction(botToken, chatId, 'typing');

          // Feed tool results back to OpenAI for final synthesis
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
            model: isGeminiModel(activeModel) ? OPENAI_CHAT_DEFAULT : activeModel,
            messages: followUpMessages,
            tools: openAiAssistantTools,
            temperature: 0.3,
          });

          finalReply =
            secondResponse.choices?.[0]?.message?.content ||
            'Action executed successfully on store POS database.';
        }
      }
    }

    // =========================================================================
    // PROACTIVE PDF SAFEGUARD: IF USER ASKED FOR PDF REPORT BUT TOOL WAS SKIPPED
    // =========================================================================
    const proactivePdfWanted =
      isExplicitPdfRequest ||
      (userQueryLower.includes('pdf') &&
        (userText.includes('အစီရင်ခံစာ') || userText.includes('ထုတ်ပေးပါ')));

    if (proactivePdfWanted && !pdfDeliveredDirectly) {
      console.log(
        '[TelegramBot] Detected user asked for PDF report but tool was not triggered. Triggering proactive server-side PDF generation...'
      );
      await sendTelegramChatAction(botToken, chatId, 'upload_document');

      let targetReportType = 'daily_profit_statement';
      if (userQueryLower.includes('annual') || userQueryLower.includes('year') || userText.includes('နှစ်ချုပ်')) {
        targetReportType = 'annual_profit_statement';
      } else if (userQueryLower.includes('z-report') || userQueryLower.includes('z report')) {
        targetReportType = 'z_report';
      } else if (userQueryLower.includes('dossier') || userQueryLower.includes('p&l') || userQueryLower.includes('p and l')) {
        targetReportType = 'daily_profit_dossier';
      }

      try {
        const proactivePdfData = executeGeneratePdfReport({ report_type: targetReportType }, context);
        if (proactivePdfData?.error || proactivePdfData?.success === false) {
          console.warn('[TelegramBot] Proactive PDF generation declined:', proactivePdfData?.error);
        } else {
          const { buffer, filename, reportName } = await generateServerReportPdf(proactivePdfData);

          const docRes = await sendTelegramDocument(
            botToken,
            chatId,
            buffer,
            filename,
            `📄 *${reportName}*\n📅 Period: ${proactivePdfData.date || 'Today'}\n🏪 Shop: ${context.settings?.shopName || 'Win Mobile & Gadgets'}`,
            messageId
          );

          if (docRes.ok) {
            pdfDeliveredDirectly = true;
            deliveredPdfFilename = filename;
            deliveredPdfName = reportName;
            console.log(`[TelegramBot] Proactive PDF '${filename}' successfully delivered to Chat ${chatId}`);
          }
        }
      } catch (proactiveErr) {
        console.error('[TelegramBot] Proactive PDF delivery failed:', proactiveErr);
      }
    }

    if (!finalReply) {
      finalReply = 'I have processed your request on the POS database.';
    }

    // Clean up any residual hallucinated browser/device download phrases
    finalReply = finalReply
      .replace(/downloaded to your (?:device|computer|phone|browser)/gi, 'sent as a PDF document directly in this Telegram chat')
      .replace(/browser download initiated/gi, 'PDF document delivered to this Telegram chat')
      .replace(/download ပြုလုပ်ပေးထားပါပြီ/g, 'Telegram တွင် PDF ဖိုင် ပေးပို့ပေးထားပါပြီ')
      .replace(/download ဆွဲပေး/g, 'Telegram ထဲသို့ ပေးပို့ပေး');

    // If PDF was delivered, confirm the attachment in Burmese
    if (pdfDeliveredDirectly && deliveredPdfFilename) {
      if (!finalReply.includes(deliveredPdfFilename)) {
        finalReply += `\n\n📄 *PDF ဖိုင် ပေးပို့မှု အောင်မြင်ပါသည်:*\n\`${deliveredPdfFilename}\` အစီရင်ခံစာ PDF ဖိုင်ကို အထက်ပါအတိုင်း Telegram တွင် တိုက်ရိုက် ပူးတွဲ ပေးပို့ပေးထားပါပြီခင်ဗျာ။`;
      }
    }

    // If Google Search sources were retrieved and not yet mentioned, attach verified web sources
    if (googleSearchSources.length > 0) {
      const uniqueSources: Array<{ title: string; url: string }> = [];
      const seenUrls = new Set<string>();
      for (const s of googleSearchSources) {
        if (s.url && !seenUrls.has(s.url)) {
          seenUrls.add(s.url);
          uniqueSources.push(s);
        }
      }
      if (uniqueSources.length > 0 && !finalReply.includes('Google Search Sources') && !finalReply.includes('သတင်းရင်းမြစ်')) {
        const sourcesText = uniqueSources.slice(0, 4).map((s) => `• [${s.title}](${s.url})`).join('\n');
        finalReply += `\n\n🌐 *Google Search Sources (သတင်းရင်းမြစ်များ):*\n${sourcesText}`;
      }
    }

    // If user sent a voice message, show transcription header so they know what was heard
    if (isVoiceMessage && voiceTranscription) {
      finalReply = `🎙️ *Heard (အသံမှတ်တမ်း):* _"${voiceTranscription}"_\n\n${finalReply}`;
    }

    // 7. Dispatch answer back to Telegram chat with confidentiality sanitization
    // Reusable inline report buttons are attached to EVERY standard response so they are always accessible
    await sendTelegramMessage(
      botToken,
      chatId,
      sanitizeConfidentialMetrics(finalReply),
      messageId,
      REPORT_INLINE_KEYBOARD
    );
  } catch (error: any) {
    console.error('[TelegramBot] Error handling Telegram update:', error);
  }
}
