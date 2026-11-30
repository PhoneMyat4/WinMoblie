import { describe, it, expect } from 'vitest';
import {
  hasLegacySecretsInSettings,
  extractLegacySecretsFromSettings,
  stripSensitiveSecretsFromSettings,
  sanitizeOwnerSecretsVault,
} from '../secretSanitizer';
import { DEFAULT_ROLE_PERMISSIONS } from '../permissionUtils';

describe('S1 Secrets Vault Sanitization', () => {
  const dirtySettings = {
    shopName: 'Apex Mobile',
    secrets: {
      chatAssistantModel: 'gemini-2.5-flash',
      telegramBotModel: 'gemini-2.5-flash',
      fbPageId: '123456789',
      fbPageAccessToken: 'EAAG_SECRET_TOKEN',
      telegramBotToken: '12345:BOT_SECRET',
      telegramChatId: '998877',
      customWebhookSecret: 'whsec_123',
      openAiApiKey: 'sk-should-never-persist',
      geminiApiKey: 'AIza-should-never-persist',
      customSecrets: [
        { id: 'c1', name: 'Payment API', key: 'PAY_KEY', value: 'secret-val', category: 'payment' as const, createdAt: '2026-01-01' },
      ],
    },
    socialMediaConfig: {
      pageId: '123456789',
      pageName: 'Apex Mobile Shop',
      pageAccessToken: 'EAAG_LEGACY_SOCIAL_TOKEN',
    },
  };

  it('detects legacy secrets inside settings and extracts only vault-safe integration keys', () => {
    expect(hasLegacySecretsInSettings(dirtySettings)).toBe(true);
    const extracted = extractLegacySecretsFromSettings(dirtySettings);
    expect(extracted.fbPageAccessToken).toBe('EAAG_SECRET_TOKEN');
    expect(extracted.telegramBotToken).toBe('12345:BOT_SECRET');
    expect(extracted.customSecrets).toHaveLength(1);
    // AI provider keys must stay strictly server-env only
    expect((extracted as any).openAiApiKey).toBeUndefined();
    expect((extracted as any).geminiApiKey).toBeUndefined();
  });

  it('strips all sensitive credentials from settings/global while preserving non-sensitive preferences', () => {
    const cleaned = stripSensitiveSecretsFromSettings(dirtySettings as any);
    expect(hasLegacySecretsInSettings(cleaned)).toBe(false);
    expect(cleaned.secrets?.chatAssistantModel).toBe('gemini-2.5-flash');
    expect(cleaned.secrets?.fbPageId).toBe('123456789');
    expect((cleaned.secrets as any)?.fbPageAccessToken).toBeUndefined();
    expect((cleaned.secrets as any)?.telegramBotToken).toBeUndefined();
    expect((cleaned.secrets as any)?.openAiApiKey).toBeUndefined();
    expect((cleaned.socialMediaConfig as any)?.pageAccessToken).toBeUndefined();
    expect(cleaned.socialMediaConfig?.pageName).toBe('Apex Mobile Shop');
  });

  it('sanitizes and bounds OwnerSecretsVault payloads before Firestore write', () => {
    const vault = sanitizeOwnerSecretsVault({
      fbPageAccessToken: '  tok_123  ',
      telegramBotToken: '  bot_456  ',
      customSecrets: Array.from({ length: 120 }, (_, i) => ({
        id: `id-${i}`,
        name: `Secret ${i}`,
        key: `KEY_${i}`,
        value: `VAL_${i}`,
        category: 'other' as const,
        createdAt: '2026-01-01',
      })),
    });
    expect(vault.fbPageAccessToken).toBe('tok_123');
    expect(vault.telegramBotToken).toBe('bot_456');
    expect(vault.customSecrets).toHaveLength(100);
  });
});

describe('S4 Role Permission Safeguards', () => {
  it('blocks Cashiers and Inventory Staff from refunding sales or deleting records', () => {
    expect(DEFAULT_ROLE_PERMISSIONS.Cashier.canRefundSale).toBe(false);
    expect(DEFAULT_ROLE_PERMISSIONS.Cashier.canDeleteRecords).toBe(false);
    expect(DEFAULT_ROLE_PERMISSIONS.Inventory_Staff.canRefundSale).toBe(false);
    expect(DEFAULT_ROLE_PERMISSIONS.Inventory_Staff.canDeleteRecords).toBe(false);
  });

  it('allows Managers and Owners to approve refunds', () => {
    expect(DEFAULT_ROLE_PERMISSIONS.Manager.canRefundSale).toBe(true);
    expect(DEFAULT_ROLE_PERMISSIONS.Owner.canRefundSale).toBe(true);
    expect(DEFAULT_ROLE_PERMISSIONS.Owner.canDeleteRecords).toBe(true);
  });
});
