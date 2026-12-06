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

  await t.test('Code Snapper language resolution: detects Java from profile context, starter code, or code fence', () => {
    // 1. Language resolution helper simulation
    const resolveLanguage = (requestedLang, userProfile = {}) => {
      let selected = (requestedLang || '').trim();
      if (!selected || selected === 'Auto' || selected === 'auto') {
        const uRole = (userProfile.target_role || '').toLowerCase();
        const uCtx = (userProfile.candidate_context || '').toLowerCase();
        const combined = `${uRole} ${uCtx}`;
        if (/\bjava\b/i.test(combined) && !/\bjavascript\b/i.test(combined)) return 'Java';
        if (/\b(c\+\+|cpp)\b/i.test(combined)) return 'C++';
        if (/\b(golang|go)\b/i.test(combined)) return 'Go';
        if (/\b(typescript|ts)\b/i.test(combined)) return 'TypeScript';
        if (/\b(python|django|flask)\b/i.test(combined)) return 'Python';
        return 'Auto';
      }
      return selected;
    };

    // User explicitly requests Java
    assert.equal(resolveLanguage('Java', {}), 'Java', 'Explicit Java selection must be respected');

    // User is on Auto, but profile context is Java Developer
    assert.equal(resolveLanguage('Auto', { target_role: 'Senior Java Backend Engineer' }), 'Java', 'Must resolve to Java from profile');

    // User is on Auto without Java profile
    assert.equal(resolveLanguage('Auto', {}), 'Auto', 'Must allow Auto-Detect from screen starter code');

    // 2. Parse language from generated solution code fence
    const parseLanguageFromFence = (solution, defaultLang = 'Java') => {
      const match = solution.match(/```([a-zA-Z0-9_+#]+)/);
      if (match && match[1]) {
        const fence = match[1].toLowerCase();
        if (fence === 'java') return 'Java';
        if (fence === 'python' || fence === 'py') return 'Python';
        if (fence === 'cpp' || fence === 'c++') return 'C++';
      }
      return defaultLang;
    };

    const javaSolution = '### PRODUCTION CODE\n```java\nclass Solution {\n    public int trap(int[] height) {}\n}\n```';
    assert.equal(parseLanguageFromFence(javaSolution), 'Java', 'Must parse Java from ```java code fence');

    const pythonSolution = '### PRODUCTION CODE\n```python\nclass Solution:\n    def trap(self, height: List[int]) -> int:\n```';
    assert.equal(parseLanguageFromFence(pythonSolution), 'Python', 'Must parse Python from ```python code fence');
  });

  await t.test('Spoken coding intent detection, language resolution, and live STT phonetic fixes', () => {
    const {
      isSpokenCodingRequest,
      detectSpokenCodingLanguage,
      autocorrectTechTerms,
      isIncompleteThought
    } = require('../server.js');

    // Positive spoken coding requests (including "Can you..." phrasing, plural methods, "writing", and "write a code")
    assert.equal(isSpokenCodingRequest('Write a function that takes the head of a linked list and returns true if a cycle exists.'), true);
    assert.equal(isSpokenCodingRequest('Can you write a Python program to merge two sorted intervals?'), true);
    assert.equal(isSpokenCodingRequest('Please write a SQL query to find the second highest salary.'), true);
    assert.equal(isSpokenCodingRequest('Let me know when you are ready to write out that linked list cycle function.'), true);
    assert.equal(isSpokenCodingRequest('Implement an LRU cache class with O(1) get and put.'), true);
    assert.equal(isSpokenCodingRequest('To keep the momentum going, try writing the implementation for an LRU cache. Can you implement the get and put methods with O(1) time complexity?'), true);
    assert.equal(isSpokenCodingRequest('Write a code to check if a string is a palindrome.'), true);
    assert.equal(isSpokenCodingRequest('Go ahead and sketch out the class structure for the cache.'), true);
    assert.equal(isSpokenCodingRequest('How about crafting a function to find the intersection of two arrays?'), true);
    assert.equal(isSpokenCodingRequest('To switch things up, could you design an algorithm to detect a cycle in a directed graph?'), true);
    assert.equal(isSpokenCodingRequest('Could you design an algorithm to find the shortest path in an unweighted graph using breadth first search?'), true);
    assert.equal(isSpokenCodingRequest('Write an algo to reverse a linked list.'), true);
    assert.equal(isSpokenCodingRequest('Design an algo for two sum.'), true);
    assert.equal(isSpokenCodingRequest('Can you implement an LRU cache?'), true);
    assert.equal(isSpokenCodingRequest("Since you're clearly eager to code, how about implementing Kadan's algorithm to find the maximum subarray sum?"), true);
    assert.equal(isSpokenCodingRequest("Could you implement Dijkstra's algorithm for shortest paths?"), true);
    assert.equal(isSpokenCodingRequest("Can you design Floyd's algorithm for cycle detection?"), true);

    // Conceptual & System Design questions must NOT trigger code mode
    assert.equal(isSpokenCodingRequest('How would you detect a cycle on a singly linked list using O(1) extra space?'), false);
    assert.equal(isSpokenCodingRequest('How would you design a distributed rate limiter at scale?'), false);
    assert.equal(isSpokenCodingRequest('Design a scalable URL shortener architecture.'), false);
    assert.equal(isSpokenCodingRequest('Explain how Kafka guarantees message ordering across partitions.'), false);
    assert.equal(isSpokenCodingRequest('What is the difference between a monolith and microservices?'), false);

    // Major-skill language resolution (zero Java bias: picks candidate's primary resume skill unless question specifies)
    assert.equal(detectSpokenCodingLanguage('Write a Python function to reverse a linked list', 'Senior Java Engineer'), 'Python');
    assert.equal(detectSpokenCodingLanguage('Write a SQL query to group orders by customer', 'Senior Java Engineer'), 'SQL');
    assert.equal(detectSpokenCodingLanguage('Write a function to detect a cycle in a linked list', 'Senior Java Spring Boot Engineer using Java and Hibernate', 'Senior Java Developer'), 'Java');
    assert.equal(detectSpokenCodingLanguage('Write a program to merge intervals', 'Python ML Engineer using Python, FastAPI, PyTorch, pandas. Familiar with Java from college.', 'Senior Python Engineer'), 'Python');
    assert.equal(detectSpokenCodingLanguage('Write a function to debounce clicks', 'TypeScript Angular Next.js engineer. Previously touched Java once.', 'Staff TypeScript Engineer'), 'TypeScript');
    assert.equal(detectSpokenCodingLanguage('Implement a rate limiter class', 'Golang backend engineer building Go microservices with goroutines and Gin.', 'Senior Go Backend Engineer'), 'Go');
    assert.equal(detectSpokenCodingLanguage('Write a program for Dijkstra', 'C++ low-latency trading engineer using C++ STL and CMake.', 'C++ Systems Engineer'), 'C++');

    // Live STT phonetic corrections
    assert.match(autocorrectTechTerms('detect a cycle using one extra space'), /using O\(1\) extra space/);
    assert.match(autocorrectTechTerms('implement get and put with one time complexity and ensure one lookups'), /with O\(1\) time complexity and ensure O\(1\) lookups/);
    assert.match(autocorrectTechTerms('find the exact starting note and final note of the cycle'), /starting node and final node/);
    assert.match(autocorrectTechTerms('use shared database with read replicas and idempotent rights'), /sharded database with read replicas and idempotent writes/);

    // Dangling fragment guard
    assert.equal(isIncompleteThought('To find a cycle, you can'), true);
    assert.equal(isIncompleteThought('Do you hold any certifications in platforms like AWS or'), true);
  });
});
