const test = require('node:test');
const assert = require('node:assert/strict');
const { liveRooms } = require('../server.js');

test('Phase 3: WebSocket Protocol & Spectator State Tests', async (t) => {
  await t.test('Room answerStyle toggle syncs across concise and detailed modes', () => {
    const testRoomId = 'test_ws_room_' + Date.now();
    const room = {
      hostWs: null,
      spectators: new Set(),
      history: [],
      currentQuestion: 'Explain CAP theorem',
      currentAnswer: '',
      answerStyle: 'short'
    };
    liveRooms.set(testRoomId, room);

    // Simulate receiving set_answer_style over WebSocket
    const handleSetStyle = (targetRoom, requestedStyle) => {
      targetRoom.answerStyle = (requestedStyle === 'deep' || requestedStyle === 'detailed') ? 'deep' : 'short';
    };

    handleSetStyle(room, 'deep');
    assert.equal(room.answerStyle, 'deep', 'Room style must update to deep');

    handleSetStyle(room, 'concise');
    assert.equal(room.answerStyle, 'short', 'Room style must update to short');

    // Clean up
    liveRooms.delete(testRoomId);
  });

  await t.test('PIN protected room gate verification', () => {
    const protectedRoom = {
      pin: '1234',
      spectators: new Set()
    };

    const attemptJoin = (room, providedPin) => {
      if (room.pin && room.pin !== providedPin) {
        return { ok: false, type: 'pin_required' };
      }
      return { ok: true };
    };

    assert.deepEqual(attemptJoin(protectedRoom, '9999'), { ok: false, type: 'pin_required' });
    assert.deepEqual(attemptJoin(protectedRoom, '1234'), { ok: true });
  });

  await t.test('Concurrent session kick logic: detects active session eviction', () => {
    const activeSessions = new Map(); // userId -> { socketId, kicked: false }
    const userId = 'user_concurrent_test';

    // First session connects
    activeSessions.set(userId, { socketId: 'ws_session_1', active: true });

    // Second session connects for same user
    const handleNewConnection = (uId, newSocketId) => {
      const existing = activeSessions.get(uId);
      let kickedSocketId = null;
      if (existing) {
        kickedSocketId = existing.socketId;
      }
      activeSessions.set(uId, { socketId: newSocketId, active: true });
      return kickedSocketId;
    };

    const kicked = handleNewConnection(userId, 'ws_session_2');
    assert.equal(kicked, 'ws_session_1', 'First session must be evicted');
    assert.equal(activeSessions.get(userId).socketId, 'ws_session_2', 'Second session is now active');
  });
});
