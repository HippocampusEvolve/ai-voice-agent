/*
 * Bilingual matrix-text morph engine for antonov-ai.ru.
 *
 * Convention — apply ONLY to main / functional elements:
 *   - page H1 / hero title
 *   - top-level action buttons (primary navigation labels)
 *   - agent / section names in catalogs
 *   - primary section role labels
 * Do NOT apply to body text, descriptions, metadata, form values, tooltips
 * or anything that is not a primary navigation or identity element.
 *
 * Markup:
 *   <h1 aria-label="EN text">
 *     <span class="matrix-text" data-matrix-variants="EN text|RU text">EN text</span>
 *   </h1>
 *
 * Usage:
 *   <script src="/assets/matrix-text.js" defer></script>
 *
 * The engine auto-initializes on DOMContentLoaded. `window.initMatrixText()`
 * is also exposed for manual re-init (idempotent — already-managed elements
 * are skipped).
 */
(function () {
  'use strict';

  var INTERVAL_MS = 4000;
  var STEP_MS = 50;
  var WINDOW_MS = 180;
  var MIN_TOTAL_MS = 540;
  var FALLBACK_GLYPHS = 'OPENROUTERCHATPOOLAIАИСИСТЕМЫПУТА01<>+';

  function parseVariants(element) {
    return String(element.dataset.matrixVariants || '')
      .split('|')
      .map(function (s) { return s.trim(); })
      .filter(Boolean);
  }

  function buildAlphabet(variants) {
    var set = new Set();
    for (var i = 0; i < variants.length; i += 1) {
      var text = variants[i];
      for (var j = 0; j < text.length; j += 1) {
        var ch = text[j];
        if (ch !== ' ') set.add(ch);
      }
    }
    if (set.size < 4) {
      for (var k = 0; k < FALLBACK_GLYPHS.length; k += 1) set.add(FALLBACK_GLYPHS[k]);
    }
    return Array.from(set);
  }

  function getHost(element) {
    return element.closest('h1, h2, h3, [aria-label]') || element;
  }

  function morph(item, nextText) {
    var element = item.element;
    var fromText = element.textContent || '';
    var maxLength = Math.max(fromText.length, nextText.length);
    if (!maxLength) return;
    var totalMs = Math.max(MIN_TOTAL_MS, (maxLength - 1) * STEP_MS + WINDOW_MS);
    var startedAt = performance.now();

    // One stable bridge glyph per letter. Computed once so the in-between
    // state does not flicker at frame rate.
    var bridge = [];
    for (var b = 0; b < maxLength; b += 1) {
      var pick = item.alphabet[Math.floor(Math.random() * item.alphabet.length)];
      // Avoid picking the source or target letter at the same position so
      // the swap is visible. If alphabet is too small, fall back to pick.
      var attempts = 0;
      while ((pick === fromText[b] || pick === nextText[b]) && attempts < 6) {
        pick = item.alphabet[Math.floor(Math.random() * item.alphabet.length)];
        attempts += 1;
      }
      bridge.push(pick);
    }

    element.classList.add('is-morphing');

    function render(now) {
      var elapsed = now - startedAt;
      var value = '';
      for (var i = 0; i < maxLength; i += 1) {
        var source = fromText[i] || '';
        var target = nextText[i] || '';
        var localStart = i * STEP_MS;
        var localEnd = localStart + WINDOW_MS;

        if (elapsed < localStart) {
          value += source || ' ';
        } else if (elapsed < localEnd) {
          if (target === ' ') {
            value += ' ';
          } else if (!target && source) {
            value += (elapsed - localStart) < (WINDOW_MS / 2) ? source : '';
          } else if (!target && !source) {
            value += '';
          } else {
            value += bridge[i] || target;
          }
        } else {
          value += target;
        }
      }
      element.textContent = value;

      if (elapsed < totalMs) {
        window.requestAnimationFrame(render);
        return;
      }

      element.textContent = nextText;
      element.classList.remove('is-morphing');
      if (item.host && item.host !== element) {
        item.host.setAttribute('aria-label', nextText);
      }
    }

    window.requestAnimationFrame(render);
  }

  function setup(element) {
    var variants = parseVariants(element);
    if (variants.length < 2) return null;
    var maxLength = variants.reduce(function (m, t) { return Math.max(m, t.length); }, 0);
    element.style.minWidth = maxLength + 'ch';
    if (!element.textContent.trim()) {
      element.textContent = variants[0];
    }
    return {
      element: element,
      host: getHost(element),
      index: 0,
      alphabet: buildAlphabet(variants)
    };
  }

  function start(items) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    window.setInterval(function () {
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        var variants = parseVariants(item.element);
        if (variants.length < 2) continue;
        item.alphabet = buildAlphabet(variants);
        item.index = (item.index + 1) % variants.length;
        morph(item, variants[item.index]);
      }
    }, INTERVAL_MS);
  }

  var managed = new WeakSet();

  function init(root) {
    var scope = root || document;
    var elements = scope.querySelectorAll('.matrix-text[data-matrix-variants]');
    var items = [];
    for (var i = 0; i < elements.length; i += 1) {
      var element = elements[i];
      if (managed.has(element)) continue;
      var item = setup(element);
      if (item) {
        managed.add(element);
        items.push(item);
      }
    }
    if (!items.length) return [];
    start(items);
    return items;
  }

  window.initMatrixText = init;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { init(); });
  } else {
    init();
  }
})();
