import type { Messages } from './types.js';

export const ru: Messages = {
  appName: 'Notion Vault',
  lockedPageTitle: '[СЕКРЕТНАЯ СТРАНИЦА]',
  lockedPageNotice: (localUrl, notionUrl, syncedAt, editedAt) =>
    `[REDACTED] Эта страница помечена как секретная и доступна только человеку. ` +
    `Локально: ${localUrl} | Notion: ${notionUrl} | Обновлена: ${syncedAt || 'не синхронизировалась'} | ` +
    `Изменена в Notion: ${editedAt || 'неизвестно'}`,
  secretAssetNotice: (assetId, localUrl, notionUrl) =>
    `[REDACTED] Вложение ${assetId} защищено и недоступно агенту. Локально: ${localUrl} | Notion: ${notionUrl}`,
  redactionNotice: (count, localUrl, notionUrl) =>
    `На странице скрыто секретов: ${count}. Попросите пользователя открыть их локально (${localUrl}) ` +
    `или в Notion (${notionUrl}).`,
  notFound: (kind, id) => `Не найдено (${kind}): ${id}`,
  usageError: (detail) => `Ошибка аргументов: ${detail}`,
  configMissingFile: (file) => `Файл конфигурации не найден: ${file}`,
  configInvalidJson: (file, detail) => `Некорректный JSON в ${file}: ${detail}`,
  secretFileError: (file) => `Не удалось безопасно прочитать или проверить файл секретов: ${file}`,
  skillInitSkills: (skills) => `Скиллы к установке: ${skills}`,
  skillInitScopePrompt: 'Область (1=глобально, 2=проект, 3=свой путь, пусто=отмена): ',
  skillInitHarnessPrompt: 'Харнесы (через запятую: claude, codex, agents; пусто=отмена): ',
  skillInitProjectPrompt: 'Путь проекта (пусто=текущий каталог): ',
  skillInitCustomPrompt: 'Свой путь: ',
  skillInitConfirm: (count) => `Установить скилл в ${count} каталог(ов)? [д/Н]: `,
  skillInitCancelled: 'Установка скилла отменена.',
  skillRefreshError: (detail) => `Не удалось обновить установленные скиллы: ${detail}`,
  exportDone: (dir, pages, assets) => `Экспортировано страниц: ${pages}, вложений: ${assets} в ${dir}`,
  syncDone: (synced, skipped, diverged, errors) =>
    `Синхронизация завершена: обновлено ${synced}, без изменений ${skipped}, ` +
    `расхождений ${diverged}, ошибок ${errors}`,
  uiStarted: (url) => `Веб-интерфейс Notion Vault запущен: ${url}`,
  configHeaderProfile: 'Профиль',
  configHeaderSource: 'Источник',
  configHeaderGlobal: 'Общий конфиг',
  configHeaderProfileFile: 'Файл профиля',
  configHeaderCredentials: 'Файл секретов',
  configSet: 'задан',
  configUnset: 'не задан',
  noResults: 'Ничего не найдено.',
};
