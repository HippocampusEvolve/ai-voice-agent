// antonov-ai.ru quota banner.
//
// Подключается на каждой странице кейса. Дёргает /api/llm-pool/quota,
// и если бэкенд репортит exhausted=true — показывает узкий янтарный pill
// в .topbar справа с пояснением «свободный лимит OpenRouter исчерпан до 03:00 МСК».
// Если квота в порядке — ничего не рендерится, страница чистая.
//
// Самодостаточно: стили inline, нет зависимостей, defer-загрузка.

(function () {
  'use strict';

  const ENDPOINT = '/api/llm-pool/quota';
  const REFRESH_MS = 90 * 1000; // обновлять статус раз в 90 секунд

  if (window.__antonovAiQuotaBannerLoaded) return;
  window.__antonovAiQuotaBannerLoaded = true;

  const styleId = 'antonov-quota-banner-style';
  if (!document.getElementById(styleId)) {
    const style = document.createElement('style');
    style.id = styleId;
    style.textContent = `
      .quota-banner {
        position: relative;
        margin-left: auto;
        max-width: min(560px, 100%);
        padding: 8px 14px;
        border: 1px solid rgba(255, 255, 255, 0.45);
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.10);
        color: #ffffff;
        font-size: 0.82rem;
        line-height: 1.35;
        display: inline-flex;
        align-items: center;
        gap: 10px;
        font-weight: 500;
        box-shadow: 0 0 22px rgba(255, 255, 255, 0.10);
        backdrop-filter: blur(6px);
      }
      .quota-banner__dot {
        width: 8px; height: 8px; border-radius: 50%;
        background: #ffffff; flex-shrink: 0;
        box-shadow: 0 0 10px rgba(255, 255, 255, 0.7);
      }
      .quota-banner__text { display: inline-block; }
      .quota-banner__text strong { color: #ffffff; font-weight: 700; }
      .quota-banner__more {
        margin-left: 4px;
        opacity: 0.75;
        font-size: 0.78rem;
        white-space: nowrap;
      }
      @media (max-width: 720px) {
        .quota-banner {
          margin-left: 0;
          width: 100%;
          max-width: 100%;
          border-radius: 8px;
          font-size: 0.78rem;
          padding: 8px 12px;
        }
        .quota-banner__more { display: none; }
      }
    `;
    document.head.appendChild(style);
  }

  function findHost() {
    return document.querySelector('header.topbar') || document.querySelector('.topbar');
  }

  function ensureNode() {
    let node = document.getElementById('quotaBanner');
    if (node) return node;
    const host = findHost();
    if (!host) return null;
    node = document.createElement('div');
    node.id = 'quotaBanner';
    node.className = 'quota-banner';
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    node.style.display = 'none';
    node.innerHTML = `
      <span class="quota-banner__dot" aria-hidden="true"></span>
      <span class="quota-banner__text"><strong>Лимит OpenRouter исчерпан</strong> — LLM-ответы вернутся в <strong>03:00 МСК</strong>.</span>
      <span class="quota-banner__more">Остальные системы работают.</span>
    `;
    host.appendChild(node);
    return node;
  }

  function applyState(exhausted) {
    const node = ensureNode();
    if (!node) return;
    node.style.display = exhausted ? 'inline-flex' : 'none';
  }

  async function poll() {
    try {
      const r = await fetch(ENDPOINT, { headers: { Accept: 'application/json' } });
      if (!r.ok) return;
      const data = await r.json();
      applyState(Boolean(data && data.exhausted));
    } catch {
      // Сеть/сервис недоступны — баннер не показываем (не дублируем чужую ошибку).
    }
  }

  function start() {
    poll();
    setInterval(poll, REFRESH_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
