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
    // ── Яндекс.Диск ────────────────────────────────────────────────
    // Пример: 'c46f0c53093440c39f12eff95a9f2f93'
    yandexClientId: 'b23bbc5fd8a346de92ab16cbbfa1c23a',

    // Автоматически подтягивать базу с Диска при открытии приложения,
    // если вход уже был выполнен (токен сохранён в этом браузере).
    autoLoad: true,

    // Автоматически отправлять изменения на Диск после синхронизации
    // и периодически в фоне (чтобы другие устройства видели свежие данные).
    autoPush: true,

    // Периодическая фоновая синхронизация, минуты (0 — выключить).
    autoSyncMinutes: 5,

    // Задержка перед первым автоматическим запросом к Диску, мс.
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
