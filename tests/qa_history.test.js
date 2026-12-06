const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const QAHistory = require('../public/qa_history.js');

function createMockStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

test('PlanckQAHistory Persistent Past Questions & Export Suite', async (t) => {
  await t.test('Records interview and recruiter turns separately per user account and merges amendments', () => {
    const storage = createMockStorage({
      planck_user: JSON.stringify({ id: 'user_abc_123' })
    });

    const t0 = Date.now();
    QAHistory.recordTurn({
      mode: 'interview',
      question: 'Explain how Kafka guarantees ordering',
      answer: 'Kafka guarantees FIFO ordering within a single partition.',
      style: 'short',
      timestamp: t0
    }, storage);

    // Amendment within 2m updates in place instead of creating a duplicate
    QAHistory.recordTurn({
      mode: 'interview',
      question: 'Explain how Kafka guarantees ordering across partitions',
      answer: 'Kafka guarantees FIFO ordering per partition via message key hashing.',
      style: 'deep',
      timestamp: t0 + 5000
    }, storage);

    QAHistory.recordTurn({
      mode: 'recruiter',
      question: 'What are your salary expectations?',
      answer: 'Targeting $180k-$210k total comp based on scope.',
      style: 'short',
      timestamp: t0 + 10000
    }, storage);

    const all = QAHistory.loadArchive(storage);
    assert.equal(all.length, 2, 'Amendment should merge in place leaving 2 distinct turns');
    assert.equal(all[0].mode, 'recruiter');
    assert.equal(all[1].mode, 'interview');
    assert.match(all[1].answer, /message key hashing/);
  });

  await t.test('Filters by mode and search query, and deletes/clears cleanly', () => {
    const storage = createMockStorage();
    QAHistory.recordTurn({ mode: 'interview', question: 'Design an LRU Cache', answer: 'HashMap + Doubly Linked List', timestamp: 1000 }, storage);
    QAHistory.recordTurn({ mode: 'recruiter', question: 'Notice period?', answer: '2 weeks standard notice', timestamp: 2000 }, storage);

    const all = QAHistory.loadArchive(storage);
    assert.equal(QAHistory.filterItems(all, { mode: 'interview' }).length, 1);
    assert.equal(QAHistory.filterItems(all, { mode: 'recruiter' }).length, 1);
    assert.equal(QAHistory.filterItems(all, { query: 'Doubly Linked' }).length, 1);
    assert.equal(QAHistory.filterItems(all, { query: 'nonexistent' }).length, 0);

    // Clear only recruiter turns
    QAHistory.clearTurns('recruiter', storage);
    const remaining = QAHistory.loadArchive(storage);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].mode, 'interview');

    // Delete single item
    QAHistory.deleteTurn(remaining[0].id, storage);
    assert.equal(QAHistory.loadArchive(storage).length, 0);
  });

  await t.test('Formats clean chronological Markdown (.md) and Plain Text (.txt) exports', () => {
    const items = [
      { mode: 'recruiter', question: 'Second Q', answer: '<p>Second answer &amp; details</p>', date: '2026-12-05', time: '02:05 PM', style: 'short' },
      { mode: 'interview', question: 'First Q', answer: 'First answer', date: '2026-12-05', time: '02:00 PM', style: 'deep' }
    ];

    const md = QAHistory.formatMarkdown(items);
    assert.match(md, /## Q1\. First Q/);
    assert.match(md, /## Q2\. Second Q/);
    assert.match(md, /Second answer & details/);
    assert.ok(md.indexOf('First Q') < md.indexOf('Second Q'), 'Markdown export must be chronological');

    const txt = QAHistory.formatPlainText(items);
    assert.match(txt, /\[Q#1\] Interview Copilot/);
    assert.match(txt, /\[Q#2\] Recruiter Phone Copilot/);
    assert.ok(!txt.includes('<p>'), 'Plain text export must strip HTML tags');
  });

  await t.test('Caps persisted archive strictly at 50 most recent questions (FIFO)', () => {
    const storage = createMockStorage();
    assert.equal(QAHistory.MAX_ITEMS, 50);
    for (let i = 1; i <= 65; i++) {
      QAHistory.recordTurn({
        mode: 'interview',
        question: `Question number ${i} about distributed systems`,
        answer: `Answer ${i}`,
        timestamp: 100000 + i * 200000
      }, storage);
    }
    const saved = QAHistory.loadArchive(storage);
    assert.equal(saved.length, 50, 'Archive must cap at 50 questions');
    assert.match(saved[0].question, /Question number 65/);
    assert.match(saved[49].question, /Question number 16/);
  });

  await t.test('stripHtml preserves Java/C++/TS generics and < comparisons inside fenced code blocks', () => {
    const javaAnswer = [
      '### BRUTE FORCE CODE',
      '```java',
      'List<TreeNode> pathP = new ArrayList<>();',
      'while (i < pathP.size() && i < pathQ.size()) {',
      '  if (pathP.get(i) == pathQ.get(i)) last = i;',
      '}',
      'private boolean findPath(TreeNode n, List<TreeNode> path) { return true; }',
      '```'
    ].join('\n');
    const cleaned = QAHistory.stripHtml(javaAnswer);
    assert.ok(cleaned.includes('List<TreeNode> pathP = new ArrayList<>();'), 'Must preserve Java generics');
    assert.ok(cleaned.includes('while (i < pathP.size() && i < pathQ.size())'), 'Must preserve < loop condition');
    assert.ok(cleaned.includes('private boolean findPath(TreeNode n, List<TreeNode> path)'), 'Must not eat code between < and >');
  });

  await t.test('Zero native browser dialogs (alert/confirm/prompt) in qa_history.js', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'qa_history.js'), 'utf8');
    assert.ok(!/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(src), 'qa_history.js must never call native browser dialogs');
  });
});
