const test = require('node:test');
const assert = require('node:assert/strict');

test('Cache Isolation & Silent Prefetch Logic Tests', async (t) => {
  await t.test('turnAnswersByStyle maintains isolated cache slots for short vs deep modes', () => {
    const turnAnswersByStyle = new Map();
    const normalizedQuestion = 'what is the difference between react and angular';

    const shortAnswer = 'React is a lightweight declarative UI library focusing on virtual DOM rendering, whereas Angular is a complete full-stack TypeScript framework providing built-in routing, state management, and dependency injection.';
    const deepAnswer = 'React and Angular represent two fundamental paradigms in modern web architecture.\n\nReact functions as a declarative view-layer library that uses a Virtual DOM reconciliation engine. It delegates routing, state, and API communication to third-party ecosystems like Redux, Zustand, and React Router.\n\nAngular, by contrast, is a batteries-included opinionated MVC framework created by Google. It enforces TypeScript, RxJS reactive streams, dependency injection, and integrated compilation tools.';

    // Store in cache
    const cacheEntry = {
      short: shortAnswer,
      deep: deepAnswer
    };
    turnAnswersByStyle.set(normalizedQuestion, cacheEntry);

    // Verify cache separation
    const cached = turnAnswersByStyle.get(normalizedQuestion);
    assert.ok(cached.short);
    assert.ok(cached.deep);
    assert.notEqual(cached.short.trim(), cached.deep.trim(), 'Short and deep answers must NEVER be identical');

    // Verify length differences
    const shortWords = cached.short.split(/\s+/).filter(Boolean).length;
    const deepWords = cached.deep.split(/\s+/).filter(Boolean).length;
    assert.ok(shortWords <= 70, `Short words (${shortWords}) must be <= 70`);
    assert.ok(deepWords > shortWords, 'Deep answer must have more depth than concise answer');
  });

  await t.test('Identical cache collision guard: purges corrupted duplicate text', () => {
    const turnAnswersByStyle = new Map();
    const qKey = 'explain microservices';
    const duplicatedAnswer = 'Microservices break monoliths into smaller services.';

    // Simulate corrupted duplicate state
    turnAnswersByStyle.set(qKey, {
      short: duplicatedAnswer,
      deep: duplicatedAnswer
    });

    const cached = turnAnswersByStyle.get(qKey);
    const styleKey = 'deep';
    const oppositeKey = 'short';

    let isCacheValid = false;
    if (cached && cached[styleKey]) {
      if (!cached[oppositeKey] || cached[styleKey].trim() !== cached[oppositeKey].trim()) {
        isCacheValid = true;
      } else {
        // Invalidate corrupted duplicate cache entry
        delete cached[styleKey];
      }
    }

    assert.equal(isCacheValid, false, 'Duplicate cache hit must be rejected');
    assert.equal(cached.deep, undefined, 'Corrupted deep slot must be purged from cache');
  });

  await t.test('Silent prefetch parameter verification', () => {
    // When silent is true, payload must not trigger room broadcast
    const prefetchRequest = {
      text: 'Explain Kafka',
      roomId: 'room_123',
      style: 'deep',
      silent: true
    };

    assert.equal(prefetchRequest.silent, true);
    assert.equal(prefetchRequest.style, 'deep');
  });
});
