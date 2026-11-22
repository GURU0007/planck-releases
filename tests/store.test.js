const test = require('node:test');
const assert = require('node:assert/strict');
const storeModule = require('../public/store.js');
const { ReactiveStore, StorageAdapter } = storeModule;

test('Planck.ai Native Reactive Store & Resilient State Engine Tests', async (t) => {
  await t.test('StorageAdapter: transparent fallback to in-memory Map in non-browser/restricted env', () => {
    const adapter = new StorageAdapter();
    adapter.setItem('test_key', 'test_value');
    assert.equal(adapter.getItem('test_key'), 'test_value');
    adapter.removeItem('test_key');
    assert.equal(adapter.getItem('test_key'), null);
  });

  await t.test('ReactiveStore: proxy dot-notation and getter/setter reactivity', () => {
    const memoryStore = new ReactiveStore({ prefix: 'test_pk_' });
    memoryStore.state.minutesBalance = 20;
    assert.equal(memoryStore.state.minutesBalance, 20);
    assert.equal(memoryStore.get('minutesBalance'), 20);

    memoryStore.set('answerStyle', 'deep');
    assert.equal(memoryStore.state.answerStyle, 'deep');
  });

  await t.test('Resilience: Version envelope prevents stale schema bugs across app upgrades', () => {
    const adapter = new StorageAdapter();
    // Simulate legacy v1 data saved by an older app version
    adapter.setItem('test_pk_legacyKey', JSON.stringify({ v: 1, ts: Date.now(), data: { oldFormat: true } }));

    const storeV2 = new ReactiveStore({ prefix: 'test_pk_', adapter, version: 2 });
    const result = storeV2.get('legacyKey', { defaultFallback: true });

    assert.deepEqual(result, { defaultFallback: true }, 'Old v1 data must be discarded to prevent runtime crashes');
  });

  await t.test('Pub/Sub: Subscribers execute on state change and immediate attachment', () => {
    const store = new ReactiveStore({ prefix: 'test_pk_' });
    let observedValue = null;
    let callCount = 0;

    store.set('scrollSpeed', 1.2);

    const unsubscribe = store.subscribe('scrollSpeed', (val) => {
      observedValue = val;
      callCount++;
    });

    assert.equal(observedValue, 1.2, 'Subscriber must be invoked immediately with existing value');
    assert.equal(callCount, 1);

    store.state.scrollSpeed = 1.5;
    assert.equal(observedValue, 1.5, 'Subscriber must observe updated value');
    assert.equal(callCount, 2);

    unsubscribe();
    store.state.scrollSpeed = 1.8;
    assert.equal(observedValue, 1.5, 'Subscriber must not be invoked after unsubscription');
    assert.equal(callCount, 2);
  });

  await t.test('Zero Memory Leaks: Auto-garbage collection prunes disconnected DOM elements', () => {
    const store = new ReactiveStore({ prefix: 'test_pk_' });
    let callCount = 0;

    // Initialize state first
    store.set('activeMode', 'initial');

    // Mock DOM node that starts connected
    const mockElement = { isConnected: true };

    store.subscribe('activeMode', () => {
      callCount++;
    }, mockElement);

    // Initial subscribe triggers once because activeMode was already initialized
    assert.equal(callCount, 1);

    // Update state while connected
    store.set('activeMode', 'auto');
    assert.equal(callCount, 2);

    // Simulate DOM element unmounting / removal from document
    mockElement.isConnected = false;

    // Next state update must auto-prune the dead listener
    store.set('activeMode', 'manual');
    assert.equal(callCount, 2, 'Disconnected DOM element subscriber must not receive updates');

    // Verify subscriber was removed from internal Set
    const listeners = store.subscribers.get('activeMode');
    assert.equal(listeners.size, 0, 'Internal listener set must auto-prune to 0');
  });

  await t.test('FIFO Ring Buffer: History strictly capped to prevent storage overflows', () => {
    const store = new ReactiveStore({ prefix: 'test_pk_' });

    for (let i = 1; i <= 25; i++) {
      store.appendHistory({ turn: i, q: `Question ${i}` }, 20);
    }

    const history = store.get('history');
    assert.equal(history.length, 20, 'History ring buffer must never exceed 20 turns');
    assert.equal(history[0].turn, 6, 'Oldest turns 1-5 must be evicted first (FIFO)');
    assert.equal(history[19].turn, 25, 'Latest turn 25 must be at the end');
  });

  await t.test('Hydrate: Correctly populates state from defaults without overwriting stored state', () => {
    const store = new ReactiveStore({ prefix: 'test_pk_' });
    store.set('fontSizeIdx', 3);

    const hydrated = store.hydrate({
      fontSizeIdx: 1, // should keep 3
      generationMode: 'auto', // should populate default
      minutesBalance: 20
    });

    assert.equal(hydrated.fontSizeIdx, 3, 'Stored value must take precedence over default');
    assert.equal(hydrated.generationMode, 'auto', 'Missing value must take default');
    assert.equal(hydrated.minutesBalance, 20);
  });
});
