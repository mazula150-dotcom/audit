/**
 * config.js — настройки приложения.
 *
 * ЭТО ЕДИНСТВЕННЫЙ ФАЙЛ, КОТОРЫЙ НУЖНО ПРАВИТЬ ПРИ НАСТРОЙКЕ.
 *
 * yandexClientId — Client ID вашего приложения на oauth.yandex.ru.
 *   Вписав его здесь один раз, вы больше не вводите его ни на одном устройстве:
 *   открыли сайт с телефона или компьютера — приложение само предложит войти
 *   в ваш аккаунт и сразу подтянет общую базу.
 *
 *   Секретный ключ (secret) сюда НЕ вписывается и вообще не нужен:
 *   в статическом сайте его нельзя спрятать.
 */
(function (global) {
  'use strict';

  const CONFIG = {
    /**
     * Канал синхронизации:
     *   'github' — приватный Gist на GitHub. РЕКОМЕНДУЕТСЯ: работает
     *              полностью автоматически, потому что api.github.com
     *              поддерживает CORS (и чтение, и запись).
     *   'yandex' — Яндекс.Диск. Выгрузка работает, но ЗАГРУЗИТЬ данные
     *              обратно в браузер нельзя: серверы Диска не отдают
     *              CORS-заголовки, браузер блокирует чтение файла.
     */
    syncProvider: 'github',

    // ── GitHub ─────────────────────────────────────────────────────
    // Токен сюда НЕ вписывается: его создаёт пользователь на
    // https://github.com/settings/tokens (право «gist») и вводит
    // в приложении, в разделе «Синхронизация». Токен хранится
    // только в этом браузере.
    githubApi: 'https://api.github.com',

    // ── Яндекс.Диск (дополнительный канал) ─────────────────────────
    // Пример: 'c46f0c53093440c39f12eff95a9f2f93'
    yandexClientId: 'aaa692c8260f456e872eb1688e355550',

    // Автоматически подтягивать данные при открытии приложения,
    // если вход уже был выполнен (токен сохранён в этом браузере).
    autoLoad: true,

    // Автоматически отправлять изменения в облако после синхронизации
    // и периодически в фоне (чтобы другие устройства видели свежие данные).
    autoPush: true,

    // Периодическая фоновая синхронизация, минуты (0 — выключить).
    autoSyncMinutes: 5,

    // Задержка перед первым автоматическим запросом, мс.
    startDelay: 1200,
  };

  // Позволяет переопределить Client ID без правки файла:
  // .../audit-app.html?client_id=XXXX
  try {
    const q = new URLSearchParams(location.search || '');
    const fromUrl = q.get('client_id');
    if (fromUrl) {
      CONFIG.yandexClientId = String(fromUrl).trim();
      try { localStorage.setItem('aa:yandex:clientid', CONFIG.yandexClientId); } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }

  CONFIG.isConfigured = function () {
    return !!(CONFIG.yandexClientId && String(CONFIG.yandexClientId).trim());
  };

  global.APP_CONFIG = CONFIG;
})(this);
