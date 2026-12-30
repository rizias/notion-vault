import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { en } from './en.ts';
import { ru } from './ru.ts';

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    ru: { translation: ru },
  },
  lng: document.documentElement.lang === 'ru' ? 'ru' : 'en',
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
});
