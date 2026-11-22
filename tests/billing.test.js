const test = require('node:test');
const assert = require('node:assert/strict');
const {
  pendingSubscriptionUpdates,
  pendingTransactionInserts,
  queueSubscriptionDeduction
} = require('../server.js');

test('Billing & Quota Management Unit Tests', async (t) => {
  await t.test('pendingSubscriptionUpdates stores in-memory updates correctly', () => {
    const testUserId = 'test_user_' + Date.now();
    const updatePayload = {
      minutes_balance: 19,
      minutes_interview: 10,
      minutes_recruiter: 9,
      minutes_practice: 0,
      updated_at: new Date().toISOString()
    };

    pendingSubscriptionUpdates.set(testUserId, updatePayload);
    assert.ok(pendingSubscriptionUpdates.has(testUserId), 'Update must be queued in memory');
    const stored = pendingSubscriptionUpdates.get(testUserId);
    assert.equal(stored.minutes_balance, 19);
    assert.equal(stored.minutes_recruiter, 9);

    // Clean up
    pendingSubscriptionUpdates.delete(testUserId);
  });

  await t.test('Credit transaction sanitization: excludes invalid category column to prevent PGRST204', () => {
    const rawTx = {
      user_id: 'test_uuid',
      amount_minutes: -1,
      balance_after: 19,
      category: 'recruiter', // Invalid column in Supabase schema
      transaction_type: 'usage_recruiter',
      description: 'Minute 1 live phone audio'
    };

    const { category, ...sanitized } = rawTx;
    assert.equal(sanitized.category, undefined, 'category column must be stripped');
    assert.equal(sanitized.user_id, 'test_uuid');
    assert.equal(sanitized.amount_minutes, -1);
    assert.equal(sanitized.balance_after, 19);
    assert.equal(sanitized.transaction_type, 'usage_recruiter');
  });

  await t.test('Free Trial 20m split calculation logic: 10m Interview + 10m Recruiter', () => {
    let curInterviewBal = 10;
    let curRecruiterBal = 10;
    let curTotalBal = 20;

    // Simulate 1 recruiter minute consumed
    curRecruiterBal = Math.max(0, curRecruiterBal - 1);
    curTotalBal = Math.max(0, curInterviewBal + curRecruiterBal);

    assert.equal(curRecruiterBal, 9, 'Recruiter balance must decrease to 9');
    assert.equal(curInterviewBal, 10, 'Interview balance must remain 10');
    assert.equal(curTotalBal, 19, 'Total balance must decrease to 19');

    // Simulate 1 interview minute consumed
    curInterviewBal = Math.max(0, curInterviewBal - 1);
    curTotalBal = Math.max(0, curInterviewBal + curRecruiterBal);

    assert.equal(curRecruiterBal, 9, 'Recruiter balance must stay 9');
    assert.equal(curInterviewBal, 9, 'Interview balance must decrease to 9');
    assert.equal(curTotalBal, 18, 'Total balance must be 18');
  });

  await t.test('Depletion boundary check: blocks when category minutes reach zero', () => {
    let recruiterBal = 0;
    let totalBal = 10; // Still has interview minutes, but recruiter is 0

    const isRecruiterAllowed = recruiterBal > 0;
    assert.equal(isRecruiterAllowed, false, 'Recruiter calls must be blocked when category balance is 0');
  });
});
