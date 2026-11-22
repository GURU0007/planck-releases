const test = require('node:test');
const assert = require('node:assert/strict');

test('Phase 2: LLM Multi-Tier Failover & Context Unit Tests', async (t) => {
  await t.test('Multi-tier model fallback hierarchy: Tier 1 (70B) fails over to Tier 2 (8B)', () => {
    const groqModelTiers = [
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'mixtral-8x7b-32768',
      'gemma2-9b-it'
    ];

    let currentTierIdx = 0;
    const simulateModelCall = (tierIdx) => {
      if (tierIdx === 0) {
        throw new Error('Rate limit exceeded: 429 Too Many Requests');
      }
      return { success: true, model: groqModelTiers[tierIdx], tokens: 50 };
    };

    let result = null;
    let fallbackModelUsed = null;

    for (let i = 0; i < groqModelTiers.length; i++) {
      try {
        result = simulateModelCall(i);
        fallbackModelUsed = groqModelTiers[i];
        break;
      } catch (err) {
        assert.ok(err.message.includes('429'), 'Tier 1 hit 429 rate limit');
      }
    }

    assert.ok(result && result.success, 'Failover must succeed on backup tier');
    assert.equal(fallbackModelUsed, 'llama-3.1-8b-instant', 'Must fallback to Tier 2 8B model');
  });

  await t.test('Prompt Candidate Context & Resume Injection formatting', () => {
    const candidateProfile = {
      targetRole: 'Senior Distributed Systems Engineer',
      compressedProfile: 'Expert in Go, Kafka, Cassandra, Kubernetes, microservices architecture.'
    };

    const buildSystemPrompt = (role, profile, isConcise) => {
      let prompt = `Role: ${role}. Experience: ${profile}.`;
      if (isConcise) {
        prompt += ' STRICT CONCISE MODE: 50-70 words max.';
      } else {
        prompt += ' STRICT DETAILED MODE: Max 200 words across 2-3 paragraphs.';
      }
      return prompt;
    };

    const concisePrompt = buildSystemPrompt(candidateProfile.targetRole, candidateProfile.compressedProfile, true);
    assert.ok(concisePrompt.includes('Senior Distributed Systems Engineer'));
    assert.ok(concisePrompt.includes('Kafka'));
    assert.ok(concisePrompt.includes('50-70 words max'));

    const detailedPrompt = buildSystemPrompt(candidateProfile.targetRole, candidateProfile.compressedProfile, false);
    assert.ok(detailedPrompt.includes('Max 200 words'));
  });

  await t.test('In-flight generation deduplication key avoids duplicate parallel LLM calls', () => {
    const inFlightMap = new Map();
    const buildDedupeKey = (roomId, question, style) => `${roomId}::${question.toLowerCase()}::${style}`;

    const key1 = buildDedupeKey('room_123', 'Explain Event Sourcing', 'short');
    inFlightMap.set(key1, { time: Date.now(), promise: Promise.resolve('Cached Answer') });

    const key2 = buildDedupeKey('room_123', 'Explain Event Sourcing', 'short');
    assert.ok(inFlightMap.has(key2), 'Duplicate call within threshold must reuse in-flight promise');

    const key3 = buildDedupeKey('room_123', 'Explain Event Sourcing', 'deep');
    assert.equal(inFlightMap.has(key3), false, 'Different brevity style must have independent generation slot');
  });
});
