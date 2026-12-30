import { en } from './en.js';
import { ru } from './ru.js';
import type { Language, Messages } from './types.js';

export type { Language, Messages };

export function parseLanguage(value: string | undefined): Language {
  if (value === undefined) return 'en';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'ru' || normalized.startsWith('ru-')) return 'ru';
  return 'en';
}

export function getMessages(lang: Language): Messages {
  return lang === 'ru' ? ru : en;
}
