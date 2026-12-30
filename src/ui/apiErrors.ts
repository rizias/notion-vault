import type http from 'node:http';
import type { Language } from '../i18n/index.js';
import { type RouteContext, sendJson } from './httpUtils.js';

export type ApiErrorCode =
  | 'http_only_url'
  | 'cross_origin_rejected'
  | 'api_route_not_found'
  | 'page_id_required'
  | 'notion_not_connected'
  | 'no_scopes_added'
  | 'invalid_profile_name'
  | 'profile_mismatch'
  | 'profile_exists'
  | 'profile_not_found'
  | 'profile_sync_busy'
  | 'profile_in_use'
  | 'valid_notion_url_required'
  | 'database_not_found'
  | 'asset_not_found'
  | 'invalid_finding_action'
  | 'finding_not_found'
  | 'page_not_found'
  | 'undo_not_found'
  | 'invalid_resolve_action'
  | 'resolve_stale_conflict'
  | 'edit_stale_conflict'
  | 'corrupt_secret_metadata'
  | 'external_open_failed'
  | 'conflict_markers_unresolved'
  | 'block_id_required'
  | 'payload_too_large'
  | 'invalid_json'
  | 'json_object_required'
  | 'sync_busy'
  | 'page_sync_busy'
  | 'page_secret_locked'
  | 'invalid_export_mode'
  | 'invalid_export_outdir'
  | 'invalid_language'
  | 'not_found';

type Params = Record<string, string>;

const MESSAGES: Record<ApiErrorCode, { en: (p: Params) => string; ru: (p: Params) => string }> = {
  http_only_url: {
    en: () => 'Only http(s) URLs are allowed.',
    ru: () => 'Разрешены только ссылки http(s).',
  },
  cross_origin_rejected: {
    en: () => 'Cross-origin request rejected',
    ru: () => 'Межсайтовый запрос отклонён',
  },
  api_route_not_found: {
    en: () => 'API route not found',
    ru: () => 'Маршрут API не найден',
  },
  page_id_required: {
    en: () => 'pageId is required',
    ru: () => 'Требуется идентификатор страницы (pageId)',
  },
  notion_not_connected: {
    en: () => 'Notion is not connected yet. Sign in with Notion in Settings first.',
    ru: () => 'Notion ещё не подключён. Сначала войдите в Notion в настройках.',
  },
  no_scopes_added: {
    en: () => 'No Notion sections added yet. Open Settings to discover or add a section.',
    ru: () => 'Разделы Notion ещё не добавлены. Откройте настройки, чтобы выбрать раздел.',
  },
  invalid_profile_name: {
    en: () => 'Profile name must be 1-32 letters, digits, hyphens, or underscores.',
    ru: () => 'Имя профиля должно содержать 1–32 латинские буквы, цифры, дефисы или подчёркивания.',
  },
  profile_mismatch: {
    en: () => 'Active profile changed; reload and retry.',
    ru: () => 'Активный профиль изменился; обновите страницу и повторите попытку.',
  },
  profile_exists: {
    en: (p) => `Profile "${p.name ?? ''}" already exists.`,
    ru: (p) => `Профиль «${p.name ?? ''}» уже существует.`,
  },
  profile_not_found: {
    en: (p) => `Profile "${p.name ?? ''}" not found.`,
    ru: (p) => `Профиль «${p.name ?? ''}» не найден.`,
  },
  profile_sync_busy: {
    en: (p) => `Cannot rename profile "${p.name ?? ''}" while synchronization is running.`,
    ru: (p) => `Нельзя переименовать профиль «${p.name ?? ''}» во время синхронизации.`,
  },
  profile_in_use: {
    en: (p) => `Cannot rename profile "${p.name ?? ''}" while its database is open in another process.`,
    ru: (p) => `Нельзя переименовать профиль «${p.name ?? ''}», пока его база данных открыта в другом процессе.`,
  },
  valid_notion_url_required: {
    en: () => 'Valid Notion page URL or ID is required',
    ru: () => 'Укажите корректную ссылку или ID страницы Notion',
  },
  database_not_found: {
    en: () => 'Database not found',
    ru: () => 'База данных не найдена',
  },
  asset_not_found: {
    en: () => 'Asset not found',
    ru: () => 'Вложение не найдено',
  },
  invalid_finding_action: {
    en: () => 'Invalid finding action',
    ru: () => 'Недопустимое действие для находки секрета',
  },
  finding_not_found: {
    en: () => 'Finding not found',
    ru: () => 'Находка секрета не найдена',
  },
  page_not_found: {
    en: () => 'Page not found',
    ru: () => 'Страница не найдена',
  },
  undo_not_found: {
    en: () => 'Undo action expired or not found',
    ru: () => 'Действие для отмены устарело или не найдено',
  },
  invalid_resolve_action: {
    en: () => 'Invalid resolve action',
    ru: () => 'Недопустимое действие разрешения расхождения',
  },
  resolve_stale_conflict: {
    en: () => 'Page changed before merge resolution.',
    ru: () => 'Страница изменилась до применения слияния.',
  },
  edit_stale_conflict: {
    en: () => 'Page changed before saving.',
    ru: () => 'Страница изменилась до сохранения.',
  },
  corrupt_secret_metadata: {
    en: () => 'Database secrecy metadata is corrupt; full replacement required.',
    ru: () => 'Метаданные секретности базы данных повреждены; требуется полная замена списка.',
  },
  external_open_failed: {
    en: () => 'Failed to launch system browser.',
    ru: () => 'Не удалось открыть системный браузер.',
  },
  conflict_markers_unresolved: {
    en: () => 'Resolve conflict markers before applying the merge.',
    ru: () => 'Разрешите маркеры конфликта перед применением слияния.',
  },
  block_id_required: {
    en: () => 'blockId is required',
    ru: () => 'Требуется идентификатор блока (blockId)',
  },
  payload_too_large: {
    en: () => 'Request payload too large',
    ru: () => 'Размер запроса превышает допустимый лимит',
  },
  invalid_json: {
    en: () => 'Invalid JSON body',
    ru: () => 'Некорректный JSON в теле запроса',
  },
  json_object_required: {
    en: () => 'JSON object body required',
    ru: () => 'Ожидается JSON-объект в теле запроса',
  },
  sync_busy: {
    en: (p) => `A ${p.mode ?? 'scope'} sync is already running.`,
    ru: () => 'Синхронизация уже выполняется.',
  },
  page_sync_busy: {
    en: () => 'This page is already refreshing.',
    ru: () => 'Эта страница уже обновляется.',
  },
  page_secret_locked: {
    en: () => 'This page is secret-locked and cannot be exported in de-identified mode.',
    ru: () => 'Эта страница помечена как секретная и не может быть выгружена в обезличенном режиме.',
  },
  invalid_export_mode: {
    en: () => 'Invalid HTML export mode. Use "original" or "clean".',
    ru: () => 'Недопустимый режим выгрузки HTML. Используйте «original» или «clean».',
  },
  invalid_export_outdir: {
    en: () => 'Invalid output directory path.',
    ru: () => 'Некорректный путь к папке выгрузки.',
  },
  invalid_language: {
    en: () => 'Unsupported language. Use "en" or "ru".',
    ru: () => 'Неподдерживаемый язык. Используйте «en» или «ru».',
  },
  not_found: {
    en: () => 'Not found',
    ru: () => 'Не найдено',
  },
};

export const formatApiError = (lang: Language, code: ApiErrorCode, params: Params = {}): string =>
  MESSAGES[code][lang === 'ru' ? 'ru' : 'en'](params);

export const sendApiError = (
  ctx: Pick<RouteContext, 'getLanguage'>,
  res: http.ServerResponse,
  status: number,
  code: ApiErrorCode,
  params: Params = {},
): void => {
  sendJson(res, status, { error: formatApiError(ctx.getLanguage(), code, params), code });
};
