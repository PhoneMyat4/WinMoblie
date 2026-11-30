export interface AiModelOption {
  id: string;
  name: string;
  badge: string;
  description: string;
}

// Verified OpenAI Production Model IDs
export const OPENAI_CHAT_DEFAULT = 'gpt-4o-mini';
export const OPENAI_CHAT_FLAGSHIP = 'gpt-4o';
export const OPENAI_REASONING_MODEL = 'o3-mini';
export const OPENAI_IMAGE_DEFAULT = 'dall-e-3';
export const OPENAI_IMAGE_FAST = 'dall-e-2';
export const OPENAI_AUDIO_MODEL = 'whisper-1';

// Verified Google Gemini Production Model IDs
export const GEMINI_TEXT_DEFAULT = 'gemini-4-hydrogen';
export const GEMINI_TEXT_LITE = 'gemini-3.1-flash-lite';
export const GEMINI_REASONING_MODEL = 'gemini-4-neon';
export const GEMINI_AUDIO_TRANSCRIBE = 'gemini-3.5-transcribe';
export const GEMINI_IMAGE_DEFAULT = 'gemini-3.1-flash-lite-image';
export const GEMINI_IMAGE_PRO = 'gemini-nano-banana-2.1';

// Role Defaults
export const DEFAULT_COPILOT_MODEL = OPENAI_CHAT_DEFAULT;
export const DEFAULT_TELEGRAM_MODEL = OPENAI_CHAT_DEFAULT;
export const DEFAULT_MARKETING_TEXT_MODEL = OPENAI_CHAT_DEFAULT;
export const DEFAULT_MARKETING_IMAGE_MODEL = GEMINI_IMAGE_DEFAULT;

export const COPILOT_AI_MODELS: AiModelOption[] = [
  {
    id: OPENAI_CHAT_DEFAULT,
    name: 'GPT-4o mini',
    badge: 'Recommended',
    description: 'Fast, economical & reliable POS tool execution for daily operations',
  },
  {
    id: GEMINI_TEXT_DEFAULT,
    name: 'Gemini 4 Hydrogen (Google Search)',
    badge: 'Live Google Search',
    description: 'Real-time Google Search grounding for specs, Myanmar market prices & mobile trends',
  },
  {
    id: OPENAI_CHAT_FLAGSHIP,
    name: 'GPT-4o',
    badge: 'Omni Flagship',
    description: 'High-accuracy multimodal vision, complex inventory analysis & reasoning',
  },
  {
    id: OPENAI_REASONING_MODEL,
    name: 'o3-mini',
    badge: 'Deep Reasoning',
    description: 'Specialized multi-step financial auditing & complex POS calculations',
  },
  {
    id: GEMINI_TEXT_LITE,
    name: 'Gemini 3.1 Flash Lite',
    badge: 'Fast Gemini',
    description: 'Ultra-low-latency Gemini text model with Google Search grounding support',
  },
];

export const SECRET_VAULT_AI_MODELS: AiModelOption[] = [
  {
    id: OPENAI_CHAT_DEFAULT,
    name: 'GPT-4o mini',
    badge: 'Recommended',
    description: 'Fastest & Most Cost-Efficient for Daily Store Operations & POS Tools',
  },
  {
    id: OPENAI_CHAT_FLAGSHIP,
    name: 'GPT-4o',
    badge: 'Omni Flagship',
    description: 'Balanced Speed & High-Accuracy Multimodal Vision for POS Inventory & Sales',
  },
  {
    id: OPENAI_REASONING_MODEL,
    name: 'o3-mini',
    badge: 'Deep Reasoning',
    description: 'Deep reasoning for intricate POS audits & financial analysis',
  },
  {
    id: GEMINI_TEXT_DEFAULT,
    name: 'Gemini 4 Hydrogen',
    badge: 'Live Google Search',
    description: 'Real-time Google Search grounding & multimodal mobile box OCR',
  },
  {
    id: GEMINI_TEXT_LITE,
    name: 'Gemini 3.1 Flash Lite',
    badge: 'Fast Gemini',
    description: 'Lightweight Gemini model for rapid market lookups & summaries',
  },
];

export const TELEGRAM_AI_MODELS: AiModelOption[] = [
  {
    id: OPENAI_CHAT_DEFAULT,
    name: 'GPT-4o mini',
    badge: 'Recommended',
    description: 'Fastest & most cost-efficient OpenAI model with POS function calling & web lookup',
  },
  {
    id: GEMINI_TEXT_DEFAULT,
    name: 'Gemini 4 Hydrogen',
    badge: 'Live Search 🌐',
    description: 'Real-time Google Search grounding for Myanmar street prices & phone specs',
  },
  {
    id: OPENAI_CHAT_FLAGSHIP,
    name: 'GPT-4o',
    badge: 'Omni',
    description: 'Omni flagship with high accuracy for complex inventory & sales analysis',
  },
  {
    id: OPENAI_REASONING_MODEL,
    name: 'o3-mini',
    badge: 'Reasoning',
    description: 'Specialized deep reasoning model for complex financial & profit audits',
  },
  {
    id: GEMINI_TEXT_LITE,
    name: 'Gemini 3.1 Flash Lite',
    badge: 'Fast Gemini',
    description: 'Low-latency Gemini model with Google Search grounding',
  },
];

export const MARKETING_TEXT_MODELS: AiModelOption[] = [
  {
    id: OPENAI_CHAT_DEFAULT,
    name: 'gpt-4o-mini',
    badge: 'Fast / Budget',
    description: 'Instant response, budget-friendly, built-in live web search.',
  },
  {
    id: OPENAI_CHAT_FLAGSHIP,
    name: 'gpt-4o',
    badge: 'Pro / High-Quality',
    description: 'Flagship creativity, persuasive hooks & bilingual copywriting.',
  },
  {
    id: OPENAI_REASONING_MODEL,
    name: 'o3-mini',
    badge: 'Deep Reasoning',
    description: 'Structured specification comparison & technical campaign copy.',
  },
];

export const MARKETING_IMAGE_MODELS: AiModelOption[] = [
  {
    id: GEMINI_IMAGE_DEFAULT,
    name: GEMINI_IMAGE_DEFAULT,
    badge: 'Google Gemini • Create & Edit',
    description: 'Next-gen image synthesis & multimodal text-prompted editing.',
  },
  {
    id: OPENAI_IMAGE_DEFAULT,
    name: OPENAI_IMAGE_DEFAULT,
    badge: 'Pro / High-Quality',
    description: 'Ultra-detailed 1024x1024 studio rendering & photorealistic lighting.',
  },
  {
    id: OPENAI_IMAGE_FAST,
    name: OPENAI_IMAGE_FAST,
    badge: 'Fast / Budget',
    description: 'Standard 1024x1024 commercial studio visual generation.',
  },
  {
    id: 'flux-turbo',
    name: 'flux-turbo',
    badge: 'Real-Time / Instant',
    description: 'Ultra-fast instant studio photography fallback.',
  },
];

const LEGACY_TEXT_MODEL_ALIASES: Record<string, string> = {
  'gpt-5.6-luna': OPENAI_CHAT_DEFAULT,
  'gpt-5.6-terra': OPENAI_CHAT_FLAGSHIP,
  'gpt-5.6-sol': OPENAI_CHAT_FLAGSHIP,
  'gpt-5.6': OPENAI_CHAT_FLAGSHIP,
  'gpt-5': OPENAI_CHAT_FLAGSHIP,
  'gemini-3.8-flash': GEMINI_TEXT_DEFAULT,
  'gemini-3.7-flash': GEMINI_TEXT_DEFAULT,
  'gemini-3.5-flash': GEMINI_TEXT_DEFAULT,
  'gemini-flash-latest': GEMINI_TEXT_DEFAULT,
  'gemini-2.5-flash': GEMINI_TEXT_DEFAULT,
  'gemini-2.0-flash': GEMINI_TEXT_DEFAULT,
  'gemini-2.0-pro': GEMINI_TEXT_DEFAULT,
  'gemini-2.0-flash-thinking': GEMINI_TEXT_DEFAULT,
  'gemini-1.5-flash': GEMINI_TEXT_DEFAULT,
  'gemini-1.5-pro': GEMINI_TEXT_DEFAULT,
  'gemini-pro': GEMINI_TEXT_DEFAULT,
};

const LEGACY_IMAGE_MODEL_ALIASES: Record<string, string> = {
  'gemini-3.1-flash-image-preview': GEMINI_IMAGE_DEFAULT,
  'gemini-3.1-flash-image': GEMINI_IMAGE_DEFAULT,
};

export function normalizeAiChatModel(
  model?: string | null,
  fallback: string = DEFAULT_COPILOT_MODEL
): string {
  const trimmed = typeof model === 'string' ? model.trim() : '';
  if (!trimmed || !/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    return fallback;
  }

  const lower = trimmed.toLowerCase();
  if (LEGACY_TEXT_MODEL_ALIASES[lower]) {
    return LEGACY_TEXT_MODEL_ALIASES[lower];
  }

  // Catch any other fictitious gpt-5* custom variants persisted from older versions
  if (/^gpt-5([.-]|$)/i.test(lower)) {
    return lower.includes('luna') ? OPENAI_CHAT_DEFAULT : OPENAI_CHAT_FLAGSHIP;
  }

  // Catch legacy/unverified Gemini flash variants (preserving valid gemini-3.5-transcribe)
  if (/^gemini-(1\.5|2\.0|2\.5|3\.5|3\.7|3\.8)-flash/i.test(lower)) {
    return GEMINI_TEXT_DEFAULT;
  }

  return trimmed;
}

export function normalizeMarketingTextModel(
  model?: string | null,
  fallback: string = DEFAULT_MARKETING_TEXT_MODEL
): string {
  return normalizeAiChatModel(model, fallback);
}

export function normalizeGeminiImageModel(
  model?: string | null,
  fallback: string = DEFAULT_MARKETING_IMAGE_MODEL
): string {
  const trimmed = typeof model === 'string' ? model.trim() : '';
  if (!trimmed || !/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    return fallback;
  }

  const lower = trimmed.toLowerCase();
  if (LEGACY_IMAGE_MODEL_ALIASES[lower]) {
    return LEGACY_IMAGE_MODEL_ALIASES[lower];
  }

  return trimmed;
}

export function isGeminiModel(model?: string | null): boolean {
  return (model || '').toLowerCase().includes('gemini');
}
