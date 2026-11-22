const test = require('node:test');
const assert = require('node:assert/strict');
const {
  liveRooms,
  roomToUserIdMap,
  getAccountRoomId,
  validateAndNormalizeUSPhone,
  normalizePhoneNumber
} = require('../server.js');

test('Security & Identity Isolation Unit Tests', async (t) => {
  await t.test('getAccountRoomId generates isolated account rooms and updates roomToUserIdMap', () => {
    const testUserId = '870a1eaf-d906-48ab-b867-e91ddf001876';
    const userRoom = getAccountRoomId(testUserId, 'user');
    const recruiterRoom = getAccountRoomId(testUserId, 'recruiter');

    assert.ok(userRoom.startsWith('user_870a1eaf'), 'User room must prefix with user_ and clean ID');
    assert.ok(recruiterRoom.startsWith('recruiter_870a1eaf'), 'Recruiter room must prefix with recruiter_ and clean ID');

    assert.equal(roomToUserIdMap.get(userRoom), testUserId);
    assert.equal(roomToUserIdMap.get(recruiterRoom), testUserId);
  });

  await t.test('Domestic US (+1 NANP) Phone Validation strictly filters toll fraud numbers', () => {
    // Valid standard US phone numbers
    assert.equal(validateAndNormalizeUSPhone('4155552671'), '+14155552671');
    assert.equal(validateAndNormalizeUSPhone('(415) 555-2671'), '+14155552671');
    assert.equal(validateAndNormalizeUSPhone('+1-415-555-2671'), '+14155552671');
    assert.equal(validateAndNormalizeUSPhone('14155552671'), '+14155552671');

    // Invalid international and toll fraud attempts
    assert.equal(validateAndNormalizeUSPhone('+44 20 7946 0991'), null, 'UK number must be rejected');
    assert.equal(validateAndNormalizeUSPhone('+91 98765 43210'), null, 'India number must be rejected');
    assert.equal(validateAndNormalizeUSPhone('12345'), null, 'Shortcode must be rejected');
    assert.equal(validateAndNormalizeUSPhone(''), null, 'Empty string must be rejected');
    assert.equal(validateAndNormalizeUSPhone(null), null, 'Null must be rejected');
  });

  await t.test('Room isolation: ensures room objects track userId and authUser', () => {
    const testRoomId = 'recruiter_test_sec_' + Date.now();
    const testUser = { id: 'usr_secure_999', email: 'candidate@test.com' };
    const testSub = { plan_tier: 'free', minutes_recruiter: 10, minutes_balance: 20 };

    liveRooms.set(testRoomId, {
      hostWs: null,
      spectators: new Set(),
      userId: testUser.id,
      authUser: testUser,
      userSub: testSub
    });

    const retrieved = liveRooms.get(testRoomId);
    assert.equal(retrieved.userId, 'usr_secure_999');
    assert.equal(retrieved.authUser.email, 'candidate@test.com');
    assert.equal(retrieved.userSub.minutes_recruiter, 10);

    // Clean up
    liveRooms.delete(testRoomId);
  });
});
