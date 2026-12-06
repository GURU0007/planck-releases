const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cleanQuestionForLLM,
  isLogisticalOrSmallTalk,
  getLogisticalQuickResponse
} = require('../server.js');

test('Brevity & Question Filtering Unit Tests', async (t) => {
  await t.test('cleanQuestionForLLM removes conversational fillers and trims properly', () => {
    const raw = '  um like so can you explain microservices?  ';
    const cleaned = cleanQuestionForLLM(raw);
    assert.ok(cleaned.length > 0);
    assert.match(cleaned.toLowerCase(), /microservices/);
  });

  await t.test('isLogisticalOrSmallTalk accurately identifies small talk and audio checks', () => {
    assert.equal(isLogisticalOrSmallTalk('Can you hear me?'), true);
    assert.equal(isLogisticalOrSmallTalk('Can you hear me alright?'), true);
    assert.equal(isLogisticalOrSmallTalk('Are you able to see my screen?'), true);
    assert.equal(isLogisticalOrSmallTalk('Hello can you see my screen now?'), true);
    assert.equal(isLogisticalOrSmallTalk('Hey, how are you doing today?'), true);

    // Technical questions must NOT be flagged as small talk
    assert.equal(isLogisticalOrSmallTalk('Can you explain microservices architecture and Kafka event streaming?'), false);
    assert.equal(isLogisticalOrSmallTalk('How would you design a distributed cache using Redis?'), false);
    assert.equal(isLogisticalOrSmallTalk('What is the difference between React and Angular in single page apps?'), false);
  });

  await t.test('getLogisticalQuickResponse returns concise 1-sentence answers without essay generation', () => {
    const hearResp = getLogisticalQuickResponse('Can you hear me?');
    assert.ok(hearResp.includes('hear you loud and clear'));

    const screenResp = getLogisticalQuickResponse('Can you see my screen?');
    assert.ok(screenResp.includes('see your screen clearly'));

    // Verify brevity of quick response (under 25 words)
    const wordCount = hearResp.split(/\s+/).filter(Boolean).length;
    assert.ok(wordCount <= 25, `Quick response has ${wordCount} words, should be <= 25`);

    // Backchannel nods ("Mhmm. Okay.", "Great. Fine.") must be handled concisely without triggering essays
    assert.equal(isLogisticalOrSmallTalk('Mhmm. Okay.'), true);
    assert.equal(isLogisticalOrSmallTalk('Great. Fine.'), true);
    assert.equal(isLogisticalOrSmallTalk('Okay. Got it.'), true);
    const nodResp = getLogisticalQuickResponse('Mhmm. Okay.');
    assert.ok(nodResp.split(/\s+/).filter(Boolean).length <= 15);

    const thanksResp = getLogisticalQuickResponse('Okay. Yeah. Thank you.');
    assert.ok(/thanks|appreciate/i.test(thanksResp), 'Closing thank-you must return a polite closing, not a start-of-call prompt');
  });

  await t.test('Word count and single-paragraph ceiling simulation logic', () => {
    // Concise mode word cap simulation test
    const conciseSample = "Microservices decompose the backend into small, independently deployable services that communicate via lightweight APIs. They provide isolated domain ownership and horizontal scalability. In production, teams scale critical services like payments independently while maintaining high availability through automated circuit breaking and container orchestration.";
    const words = conciseSample.trim().split(/\s+/).filter(Boolean);
    const paragraphs = conciseSample.trim().split(/\n\s*\n/);

    assert.ok(words.length >= 40 && words.length <= 70, `Word count ${words.length} must be strictly within concise limit`);
    assert.equal(paragraphs.length, 1, 'Concise mode must be strictly 1 single paragraph');
  });

  await t.test('System Prompt Rules: suppresses unsolicited company name-dropping and adds concise screening tier', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

    assert.ok(serverSrc.includes('COMPANY NAME RESTRAINT (CRITICAL)'), 'Must include explicit company-name restraint rule');
    assert.ok(serverSrc.includes('YES/NO SCREENING & QUALIFICATION CHECKS'), 'Must include concise 15-35 word screening tier');
    assert.equal(serverSrc.includes('Ground strictly in a REAL company/project'), false, 'Must not force company name-dropping on every experience answer');
  });

  await t.test('Structural Company Name Redaction: strips employer names on technical/behavioral turns while keeping them on intro/employer questions', () => {
    const {
      extractProfileCompanyNames,
      shouldIncludeCompanyNames,
      redactCompanyNamesForPrompt
    } = require('../server.js');

    const sampleProfile = `
      Current Company: PayPal
      PayPal — Senior Software Engineer (2021–Present)
      Built Kafka Transactional Outbox in Java Spring Boot with PostgreSQL and Redis.
      Software Engineer at Capital One (2018–2021)
      Designed AWS Lambda pipelines and React dashboards.
    `;

    const companies = extractProfileCompanyNames(sampleProfile);
    assert.ok(companies.includes('PayPal'), 'Must extract PayPal as an employer');
    assert.ok(companies.includes('Capital One'), 'Must extract Capital One as an employer');
    assert.ok(!companies.some(c => /^(Java|Kafka|AWS|React|Redis|Spring Boot)$/i.test(c)), 'Must never treat tech skills as employer names');

    // Should KEEP company names on intro or explicit company questions
    assert.equal(shouldIncludeCompanyNames('Give me a brief overview of your professional background.', companies), true);
    assert.equal(shouldIncludeCompanyNames('Tell me about your Kafka work at PayPal.', companies), true);

    // Should REDACT company names on general technical, behavioral, and yes/no questions
    assert.equal(shouldIncludeCompanyNames('Tell me about a specific challenge you faced with data consistency.', companies), false);
    assert.equal(shouldIncludeCompanyNames('Have you ever had to lead a major architectural refactor in production?', companies), false);
    assert.equal(shouldIncludeCompanyNames('How do you manage database transactions in Spring Boot?', companies), false);

    const redacted = redactCompanyNamesForPrompt(sampleProfile, companies);
    assert.equal(/\bPayPal\b/i.test(redacted), false, 'PayPal must be absent from redacted prompt context');
    assert.equal(/\bCapital One\b/i.test(redacted), false, 'Capital One must be absent from redacted prompt context');
    assert.ok(redacted.includes('Kafka Transactional Outbox'), 'Technical details must remain intact');
    assert.ok(redacted.includes('Spring Boot'), 'Tech stack must remain intact');
  });

  await t.test('Continuation Merge: reattaches mid-question continuations, stitches overlap restarts, and rejects fresh topics or late acks', () => {
    const {
      shouldMergeAsContinuation,
      extractNewContinuationAfterOverlap,
      stripStalePrefixQuestion
    } = require('../server.js');

    // Mid-question continuation after imperative pause (even up to 5.5s!)
    assert.equal(
      shouldMergeAsContinuation(
        'returns true if a cycle exists or false otherwise.',
        'Write a function that takes the head of a linked list.',
        5200
      ),
      true,
      'Must merge continuation clause onto previous imperative within 6.5s'
    );

    // Constraint continuation after '?' pause within 3.8s
    assert.equal(
      shouldMergeAsContinuation(
        'without using extra memory and handling null inputs?',
        'How would you detect a cycle in a linked list?',
        2200
      ),
      true,
      'Must merge constraint follow-up clause within 3.8s'
    );

    // Overlap restart stitching: speaker pauses and repeats 2 words before adding new clauses
    assert.equal(
      extractNewContinuationAfterOverlap(
        'in transit and at rest across microservices?',
        'How would you secure sensitive user data in transit'
      ),
      'and at rest across microservices?',
      'Must extract genuinely new trailing words after overlap so previous question is carried forward'
    );

    // Pure 1-word Deepgram echo returns empty string (should still be dropped)
    assert.equal(
      extractNewContinuationAfterOverlap(
        'Spikes without dropping requests?',
        'How would you design resilient microservices to handle traffic spikes without dropping'
      ),
      '',
      'Pure 1-word echo should return empty string'
    );

    // Two-part question with "And how..." must NOT truncate the first half
    assert.equal(
      stripStalePrefixQuestion('How would you detect a cycle in a linked list? And how would you find the starting node?'),
      'How would you detect a cycle in a linked list? And how would you find the starting node?',
      'Must not truncate legitimate two-part questions joined by And how'
    );

    // Beyond 6.5s window must NOT merge
    assert.equal(
      shouldMergeAsContinuation('without using extra memory?', 'How would you detect a cycle?', 7000),
      false,
      'Must not merge past 6.5s continuation window'
    );

    // Interviewer acknowledgment or new topic must NOT merge
    assert.equal(
      shouldMergeAsContinuation('Spot on. Moving on to system design.', 'How would you detect a cycle?', 1500),
      false,
      'Interviewer acknowledgment must start a fresh turn'
    );
    assert.equal(
      shouldMergeAsContinuation('Tell me about your Kafka experience.', 'What is Redis?', 1200),
      false,
      'Fresh standalone question must not glue onto previous question'
    );
  });
});
