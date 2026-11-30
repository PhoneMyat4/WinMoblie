import type { CustomSecretItem, OwnerSecretsVault, ShopSettings } from '../types';

export const SENSITIVE_SECRET_KEYS = [
  'openAiApiKey',
  'geminiApiKey',
  'fbPageAccessToken',
  'telegramBotToken',
  'telegramChatId',
  'telegramSecretToken',
  'customWebhookUrl',
  'customWebhookSecret',
  'customSecrets',
] as const;

/**
 * Checks whether a settings object contains any sensitive credentials
 * that must never be stored in `settings/global` or browser `localStorage`.
 */
export function hasLegacySecretsInSettings(settings: any): boolean {
  if (!settings || typeof settings !== 'object') return false;
  if (settings.socialMediaConfig && typeof settings.socialMediaConfig === 'object') {
    if ('pageAccessToken' in settings.socialMediaConfig) {
      return true;
    }
  }
  if (settings.secrets && typeof settings.secrets === 'object') {
    for (const key of SENSITIVE_SECRET_KEYS) {
      if (key in settings.secrets) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts non-empty legacy secret credentials from a `settings/global` document
 * so an Owner session can migrate them safely into `/private_secrets/vault`.
 * AI API keys (`openAiApiKey`, `geminiApiKey`) are intentionally omitted (server `.env` only).
 */
export function extractLegacySecretsFromSettings(settings: any): OwnerSecretsVault {
  const vault: OwnerSecretsVault = {};
  if (!settings || typeof settings !== 'object') return vault;

  const s = settings.secrets && typeof settings.secrets === 'object' ? settings.secrets : {};
  const social = settings.socialMediaConfig && typeof settings.socialMediaConfig === 'object' ? settings.socialMediaConfig : {};

  const fbPageId = typeof s.fbPageId === 'string' && s.fbPageId.trim()
    ? s.fbPageId.trim()
    : (typeof social.pageId === 'string' && social.pageId.trim() ? social.pageId.trim() : '');
  const fbPageAccessToken = typeof s.fbPageAccessToken === 'string' && s.fbPageAccessToken.trim()
    ? s.fbPageAccessToken.trim()
    : (typeof social.pageAccessToken === 'string' && social.pageAccessToken.trim() ? social.pageAccessToken.trim() : '');

  if (fbPageId) vault.fbPageId = fbPageId;
  if (fbPageAccessToken) vault.fbPageAccessToken = fbPageAccessToken;
  if (typeof s.telegramBotToken === 'string' && s.telegramBotToken.trim()) {
    vault.telegramBotToken = s.telegramBotToken.trim();
  }
  if (typeof s.telegramChatId === 'string' && s.telegramChatId.trim()) {
    vault.telegramChatId = s.telegramChatId.trim();
  }
  if (typeof s.telegramSecretToken === 'string' && s.telegramSecretToken.trim()) {
    vault.telegramSecretToken = s.telegramSecretToken.trim();
  }
  if (typeof s.customWebhookUrl === 'string' && s.customWebhookUrl.trim()) {
    vault.customWebhookUrl = s.customWebhookUrl.trim();
  }
  if (typeof s.customWebhookSecret === 'string' && s.customWebhookSecret.trim()) {
    vault.customWebhookSecret = s.customWebhookSecret.trim();
  }
  if (Array.isArray(s.customSecrets) && s.customSecrets.length > 0) {
    vault.customSecrets = (s.customSecrets as CustomSecretItem[])
      .filter((item) => item && typeof item === 'object' && item.id && item.key)
      .slice(0, 100);
  }

  return vault;
}

/**
 * Returns a copy of `ShopSettings` with ALL sensitive credentials stripped so
 * `settings/global` and browser `localStorage` never contain tokens or API keys.
 * Preserves non-sensitive preferences (AI model selections, public FB Page ID/name/tone).
 */
export function stripSensitiveSecretsFromSettings<T extends Partial<ShopSettings>>(settings: T): T {
  if (!settings || typeof settings !== 'object') return settings;

  const clean: any = { ...settings };

  if (clean.secrets && typeof clean.secrets === 'object') {
    const safeSecrets: Record<string, any> = {};
    if (typeof clean.secrets.chatAssistantModel === 'string' && clean.secrets.chatAssistantModel.trim()) {
      safeSecrets.chatAssistantModel = clean.secrets.chatAssistantModel.trim();
    }
    if (typeof clean.secrets.telegramBotModel === 'string' && clean.secrets.telegramBotModel.trim()) {
      safeSecrets.telegramBotModel = clean.secrets.telegramBotModel.trim();
    }
    if (typeof clean.secrets.fbPageId === 'string' && clean.secrets.fbPageId.trim()) {
      safeSecrets.fbPageId = clean.secrets.fbPageId.trim();
    }
    clean.secrets = safeSecrets;
  }

  if (clean.socialMediaConfig && typeof clean.socialMediaConfig === 'object') {
    const safeSocial = { ...clean.socialMediaConfig };
    delete safeSocial.pageAccessToken;
    clean.socialMediaConfig = safeSocial;
  }

  return clean as T;
}

/**
 * Sanitizes an OwnerSecretsVault payload before writing to `/private_secrets/vault`.
 * Enforces allowed keys, trims strings, bounds customSecrets to 100 entries, and strips AI API keys.
 */
export function sanitizeOwnerSecretsVault(vault: Partial<OwnerSecretsVault>): OwnerSecretsVault {
  const clean: OwnerSecretsVault = {};

  const assignStr = (key: keyof OwnerSecretsVault, maxLen: number) => {
    const val = vault[key];
    if (typeof val === 'string') {
      (clean as any)[key] = val.trim().slice(0, maxLen);
    }
  };

  assignStr('fbPageId', 128);
  assignStr('fbPageAccessToken', 2000);
  assignStr('telegramBotToken', 512);
  assignStr('telegramChatId', 512);
  assignStr('telegramSecretToken', 512);
  assignStr('customWebhookUrl', 1000);
  assignStr('customWebhookSecret', 512);
  assignStr('updatedAt', 64);
  assignStr('updatedBy', 128);
  assignStr('migratedFromGlobalSettingsAt', 64);

  if (Array.isArray(vault.customSecrets)) {
    clean.customSecrets = vault.customSecrets
      .filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && typeof item.key === 'string')
      .slice(0, 100)
      .map((item) => ({
        id: String(item.id).slice(0, 128),
        name: String(item.name || '').slice(0, 200),
        key: String(item.key).slice(0, 128),
        value: String(item.value || '').slice(0, 2000),
        category: item.category || 'other',
        description: item.description ? String(item.description).slice(0, 500) : '',
        createdAt: String(item.createdAt || new Date().toISOString()).slice(0, 64),
        ...(item.updatedAt ? { updatedAt: String(item.updatedAt).slice(0, 64) } : {}),
      }));
  } else {
    clean.customSecrets = [];
  }

  return clean;
}
