/* Planck.ai — Persistent Past Questions & Answers Archive + Downloader (Interview & Recruiter Copilot) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PlanckQAHistory = factory();
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const MAX_ITEMS = 50;
  const STORAGE_PREFIX = 'planck_qa_archive_v1_';
  const AMENDMENT_WINDOW_MS = 2 * 60 * 1000;

  let activeModeFilter = 'all'; // 'all' | 'interview' | 'recruiter'
  let activeSearchQuery = '';
  let clearConfirmArmedUntil = 0;

  function getStorage(customStorage) {
    if (customStorage) return customStorage;
    try {
      if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    } catch (e) {}
    return null;
  }

  function getAccountScope(storage) {
    try {
      if (typeof window !== 'undefined' && window.PlanckAuth && typeof window.PlanckAuth.getUser === 'function') {
        const u = window.PlanckAuth.getUser();
        if (u && u.id) return String(u.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
      }
      const st = getStorage(storage);
      if (st) {
        const raw = st.getItem('planck_user');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.id) return String(parsed.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
        }
      }
    } catch (e) {}
    return 'guest';
  }

  function getStorageKey(storage) {
    return STORAGE_PREFIX + getAccountScope(storage);
  }

  function normalizeText(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
  }

  function stripHtml(str) {
    const raw = String(str || '');
    // Preserve fenced code blocks verbatim so Java/C++/TS generics (<TreeNode>) and `<` comparisons are never stripped as HTML tags!
    const parts = raw.split(/(```[\s\S]*?```)/g);
    const cleaned = parts.map((part, idx) => {
      if (idx % 2 === 1) return part; // Inside ```...``` code block — keep intact
      return part
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<\/?(?:p|div|span|strong|em|b|i|u|ul|ol|li|pre|code|h[1-6]|hr|table|thead|tbody|tr|th|td|svg|path|a|blockquote)\b[^>]*>/gi, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
    }).join('');
    return cleaned.replace(/\n{3,}/g, '\n\n').trim();
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function loadArchive(storage) {
    const st = getStorage(storage);
    if (!st) return [];
    try {
      const raw = st.getItem(getStorageKey(st));
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveArchive(items, storage) {
    const st = getStorage(storage);
    if (!st) return false;
    try {
      const bounded = Array.isArray(items) ? items.slice(0, MAX_ITEMS) : [];
      st.setItem(getStorageKey(st), JSON.stringify(bounded));
      return true;
    } catch (e) {
      return false;
    }
  }

  function normalizeSpeedMs(value) {
    const n = Number(value);
    return (value !== null && value !== undefined && value !== '' && Number.isFinite(n) && n >= 0) ? Math.round(n) : null;
  }

  function formatSpeed(item) {
    const ms = normalizeSpeedMs(item && item.speedMs);
    return ms === null ? '' : `Speed: ~${ms}ms`;
  }

  function recordTurn(entry, storage) {
    if (!entry) return null;
    const question = normalizeText(entry.question);
    const answer = stripHtml(entry.answer);
    if (!question || !answer) return null;

    const mode = entry.mode === 'recruiter' ? 'recruiter' : 'interview';
    const style = entry.style || 'short';
    const speedMs = normalizeSpeedMs(entry.speedMs);
    const now = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now();
    const dt = new Date(now);
    const dateStr = entry.date || dt.toISOString().slice(0, 10);
    const timeStr = entry.time || dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const items = loadArchive(storage);
    const normQ = question.toLowerCase();

    // Merge amendments or style regenerations for the latest matching question within 2 minutes
    const existingIdx = items.findIndex((it) => {
      if (it.mode !== mode) return false;
      const itQ = normalizeText(it.question).toLowerCase();
      if (itQ === normQ && Math.abs(now - (it.timestamp || 0)) <= 10 * 60 * 1000) return true;
      const withinWindow = Math.abs(now - (it.timestamp || 0)) <= AMENDMENT_WINDOW_MS;
      if (withinWindow && normQ.length >= 12 && itQ.length >= 12) {
        if (normQ.startsWith(itQ) || itQ.startsWith(normQ.slice(0, 30))) return true;
      }
      return false;
    });

    const record = {
      id: existingIdx >= 0 ? items[existingIdx].id : ('qa_' + now + '_' + Math.random().toString(36).slice(2, 7)),
      mode,
      question,
      answer,
      style,
      date: dateStr,
      time: timeStr,
      timestamp: now
    };
    // Keep the measured answer speed when a later amendment/regeneration has none
    const keptSpeed = speedMs !== null ? speedMs : (existingIdx >= 0 ? normalizeSpeedMs(items[existingIdx].speedMs) : null);
    if (keptSpeed !== null) record.speedMs = keptSpeed;

    if (existingIdx >= 0) {
      items.splice(existingIdx, 1);
    }
    items.unshift(record);
    saveArchive(items.slice(0, MAX_ITEMS), storage);
    return record;
  }

  function importTurns(turns, mode, storage) {
    if (!Array.isArray(turns) || turns.length === 0) return;
    // Import oldest-first so chronological ordering stays intact
    const list = [...turns].reverse();
    for (const t of list) {
      if (t && t.question && t.answer) {
        recordTurn({
          mode: t.mode || mode || 'interview',
          question: t.question,
          answer: t.answer,
          style: t.style || 'short',
          speedMs: t.speedMs,
          time: t.time,
          date: t.date,
          timestamp: t.timestamp
        }, storage);
      }
    }
  }

  function filterItems(items, { mode = 'all', query = '' } = {}) {
    const q = normalizeText(query).toLowerCase();
    return (items || []).filter((it) => {
      if (mode && mode !== 'all' && it.mode !== mode) return false;
      if (!q) return true;
      return (
        String(it.question || '').toLowerCase().includes(q) ||
        String(it.answer || '').toLowerCase().includes(q) ||
        String(it.date || '').toLowerCase().includes(q)
      );
    });
  }

  function deleteTurn(id, storage) {
    const items = loadArchive(storage).filter((it) => it.id !== id);
    saveArchive(items, storage);
    return items;
  }

  function clearTurns(mode, storage) {
    if (!mode || mode === 'all') {
      saveArchive([], storage);
      return [];
    }
    const remaining = loadArchive(storage).filter((it) => it.mode !== mode);
    saveArchive(remaining, storage);
    return remaining;
  }

  function formatMarkdown(items, title) {
    const list = Array.isArray(items) ? [...items].reverse() : [];
    const headerTitle = title || 'Planck.ai — Saved Interview & Recruiter Q&A Playbook';
    const lines = [
      `# ${headerTitle}`,
      '',
      `- **Exported:** ${new Date().toLocaleString()}`,
      `- **Total Questions:** ${list.length}`,
      '',
      '---',
      ''
    ];
    list.forEach((item, idx) => {
      const modeLabel = item.mode === 'recruiter' ? 'Recruiter Phone Copilot' : 'Interview Copilot';
      lines.push(`## Q${idx + 1}. ${item.question}`);
      lines.push(`*${modeLabel} • ${item.date || ''} ${item.time || ''}${item.style ? ' • ' + String(item.style).toUpperCase() : ''}${formatSpeed(item) ? ' • ' + formatSpeed(item) : ''}*`);
      lines.push('');
      lines.push(stripHtml(item.answer));
      lines.push('');
      lines.push('---');
      lines.push('');
    });
    return lines.join('\n');
  }

  function formatPlainText(items, title) {
    const list = Array.isArray(items) ? [...items].reverse() : [];
    const headerTitle = title || 'PLANCK.AI — SAVED INTERVIEW & RECRUITER Q&A PLAYBOOK';
    let out = `========================================================\n`;
    out += `${headerTitle}\n`;
    out += `Exported: ${new Date().toLocaleString()} | Total Questions: ${list.length}\n`;
    out += `========================================================\n\n`;
    list.forEach((item, idx) => {
      const modeLabel = item.mode === 'recruiter' ? 'Recruiter Phone Copilot' : 'Interview Copilot';
      out += `--------------------------------------------------------\n`;
      out += `[Q#${idx + 1}] ${modeLabel} — ${item.date || ''} ${item.time || ''}${formatSpeed(item) ? ' | ' + formatSpeed(item) : ''}\n`;
      out += `QUESTION:\n"${item.question}"\n\n`;
      out += `ANSWER / TALKING POINTS:\n${stripHtml(item.answer)}\n`;
      out += `--------------------------------------------------------\n\n`;
    });
    return out;
  }

  function triggerDownload(content, filename, mimeType) {
    if (typeof document === 'undefined' || typeof Blob === 'undefined') return false;
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }

  function showStatusNotice(message) {
    const el = typeof document !== 'undefined' ? document.getElementById('planckQaArchiveToast') : null;
    if (el) {
      el.textContent = message;
      el.classList.remove('hidden');
      clearTimeout(el._timer);
      el._timer = setTimeout(() => el.classList.add('hidden'), 2600);
      return;
    }
    if (typeof window !== 'undefined' && typeof window.showStealthToast === 'function') {
      window.showStealthToast(message, 'info', 2600);
    }
  }

  function downloadMarkdown(items, prefix) {
    const list = Array.isArray(items) ? items : loadArchive();
    if (!list.length) {
      showStatusNotice('No saved questions to download yet.');
      return false;
    }
    const md = formatMarkdown(list);
    const name = `${prefix || 'Planck-QA-Playbook'}-${new Date().toISOString().slice(0, 10)}.md`;
    triggerDownload(md, name, 'text/markdown;charset=utf-8');
    showStatusNotice(`Downloaded ${list.length} Q&A as Markdown (.md)`);
    return true;
  }

  function downloadText(items, prefix) {
    const list = Array.isArray(items) ? items : loadArchive();
    if (!list.length) {
      showStatusNotice('No saved questions to download yet.');
      return false;
    }
    const txt = formatPlainText(list);
    const name = `${prefix || 'Planck-QA-Playbook'}-${new Date().toISOString().slice(0, 10)}.txt`;
    triggerDownload(txt, name, 'text/plain;charset=utf-8');
    showStatusNotice(`Downloaded ${list.length} Q&A as Plain Text (.txt)`);
    return true;
  }

  async function copyText(str, label) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(str);
        showStatusNotice(label || 'Copied to clipboard');
        return true;
      }
    } catch (e) {}
    showStatusNotice('Clipboard unavailable — use Download .md or .txt');
    return false;
  }

  function ensureModal() {
    if (typeof document === 'undefined') return null;
    let modal = document.getElementById('planckQaArchiveModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckQaArchiveModal';
    modal.className = 'fixed inset-0 bg-slate-950/85 backdrop-blur-md z-[9990] hidden flex items-start justify-center p-2 sm:p-4 overflow-y-auto font-sans';
    modal.innerHTML = `
      <div class="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-2xl max-h-[calc(100dvh-1rem)] sm:max-h-[90dvh] flex flex-col shadow-2xl overflow-hidden text-slate-100 my-auto">
        <!-- Header -->
        <div class="px-4 py-3 border-b border-slate-800 bg-slate-950/70 flex items-center justify-between gap-2 shrink-0">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-7 h-7 rounded-lg bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 flex items-center justify-center shrink-0">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>
            </span>
            <div class="min-w-0">
              <h3 class="text-sm font-bold text-white truncate">Past Questions &amp; Answers</h3>
              <p id="planckQaArchiveSub" class="text-[11px] text-slate-400 truncate">Saved automatically across sessions</p>
            </div>
          </div>
          <button type="button" id="planckQaArchiveCloseBtn" aria-label="Close past questions" class="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer shrink-0">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
          </button>
        </div>

        <!-- Toolbar: Mode Filters + Search + Export Actions -->
        <div class="px-4 py-2.5 border-b border-slate-800/80 bg-slate-900/90 space-y-2 shrink-0">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="inline-flex items-center bg-slate-950 border border-slate-800 rounded-xl p-0.5 text-[11px] font-semibold">
              <button type="button" data-qa-filter="all" class="px-2.5 py-1 rounded-lg transition cursor-pointer">All</button>
              <button type="button" data-qa-filter="interview" class="px-2.5 py-1 rounded-lg transition cursor-pointer">Interview</button>
              <button type="button" data-qa-filter="recruiter" class="px-2.5 py-1 rounded-lg transition cursor-pointer">Recruiter</button>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <button type="button" id="planckQaDownloadMdBtn" class="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-bold flex items-center gap-1 transition cursor-pointer">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                <span>Download .md</span>
              </button>
              <button type="button" id="planckQaDownloadTxtBtn" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer">
                <span>.txt</span>
              </button>
              <button type="button" id="planckQaCopyAllBtn" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-semibold transition cursor-pointer">
                Copy All
              </button>
              <button type="button" id="planckQaClearBtn" class="px-2 py-1.5 rounded-lg bg-slate-900 hover:bg-rose-950/70 border border-slate-800 hover:border-rose-700/60 text-slate-400 hover:text-rose-300 text-[11px] font-semibold transition cursor-pointer">
                Clear
              </button>
            </div>
          </div>
          <div class="relative">
            <input id="planckQaSearchInput" type="search" placeholder="Search past questions or answers (e.g. Kafka, salary, LRU)..." class="w-full bg-slate-950 border border-slate-800 focus:border-indigo-500 rounded-xl px-3 py-1.5 text-xs text-slate-100 placeholder-slate-400 outline-none" />
          </div>
          <div id="planckQaArchiveToast" class="hidden text-[11px] font-semibold text-emerald-300 bg-emerald-950/60 border border-emerald-700/50 rounded-lg px-2.5 py-1"></div>
        </div>

        <!-- Saved Q&A List -->
        <div id="planckQaArchiveList" class="flex-1 min-h-0 overflow-y-auto p-3 sm:p-4 space-y-2.5"></div>
      </div>
    `;

    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });
    modal.querySelector('#planckQaArchiveCloseBtn').addEventListener('click', closeModal);
    modal.querySelectorAll('[data-qa-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeModeFilter = btn.getAttribute('data-qa-filter') || 'all';
        clearConfirmArmedUntil = 0;
        renderModal();
      });
    });
    modal.querySelector('#planckQaSearchInput').addEventListener('input', (e) => {
      activeSearchQuery = e.target.value || '';
      renderModal();
    });
    modal.querySelector('#planckQaDownloadMdBtn').addEventListener('click', () => {
      const filtered = filterItems(loadArchive(), { mode: activeModeFilter, query: activeSearchQuery });
      const prefix = activeModeFilter === 'recruiter' ? 'Planck-Recruiter-QA' : (activeModeFilter === 'interview' ? 'Planck-Interview-QA' : 'Planck-All-QA');
      downloadMarkdown(filtered, prefix);
    });
    modal.querySelector('#planckQaDownloadTxtBtn').addEventListener('click', () => {
      const filtered = filterItems(loadArchive(), { mode: activeModeFilter, query: activeSearchQuery });
      const prefix = activeModeFilter === 'recruiter' ? 'Planck-Recruiter-QA' : (activeModeFilter === 'interview' ? 'Planck-Interview-QA' : 'Planck-All-QA');
      downloadText(filtered, prefix);
    });
    modal.querySelector('#planckQaCopyAllBtn').addEventListener('click', () => {
      const filtered = filterItems(loadArchive(), { mode: activeModeFilter, query: activeSearchQuery });
      if (!filtered.length) {
        showStatusNotice('No saved questions to copy.');
        return;
      }
      copyText(formatMarkdown(filtered), `Copied ${filtered.length} Q&A to clipboard`);
    });
    modal.querySelector('#planckQaClearBtn').addEventListener('click', (e) => {
      const now = Date.now();
      const btn = e.currentTarget;
      if (now > clearConfirmArmedUntil) {
        clearConfirmArmedUntil = now + 4000;
        btn.textContent = 'Confirm Clear?';
        btn.className = 'px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold transition cursor-pointer';
        setTimeout(() => {
          if (Date.now() >= clearConfirmArmedUntil && btn) {
            btn.textContent = 'Clear';
            btn.className = 'px-2 py-1.5 rounded-lg bg-slate-900 hover:bg-rose-950/70 border border-slate-800 hover:border-rose-700/60 text-slate-400 hover:text-rose-300 text-[11px] font-semibold transition cursor-pointer';
          }
        }, 4100);
        return;
      }
      clearConfirmArmedUntil = 0;
      clearTurns(activeModeFilter);
      btn.textContent = 'Clear';
      btn.className = 'px-2 py-1.5 rounded-lg bg-slate-900 hover:bg-rose-950/70 border border-slate-800 hover:border-rose-700/60 text-slate-400 hover:text-rose-300 text-[11px] font-semibold transition cursor-pointer';
      renderModal();
      showStatusNotice('Cleared saved questions.');
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeModal();
    });

    return modal;
  }

  function renderModal() {
    const modal = ensureModal();
    if (!modal) return;
    const allItems = loadArchive();
    const interviewCount = allItems.filter((i) => i.mode === 'interview').length;
    const recruiterCount = allItems.filter((i) => i.mode === 'recruiter').length;
    const filtered = filterItems(allItems, { mode: activeModeFilter, query: activeSearchQuery });

    modal.querySelectorAll('[data-qa-filter]').forEach((btn) => {
      const m = btn.getAttribute('data-qa-filter');
      const count = m === 'all' ? allItems.length : (m === 'interview' ? interviewCount : recruiterCount);
      const label = m === 'all' ? 'All' : (m === 'interview' ? 'Interview' : 'Recruiter');
      btn.textContent = `${label} (${count})`;
      if (m === activeModeFilter) {
        btn.className = 'px-2.5 py-1 rounded-lg bg-indigo-600 text-white transition cursor-pointer';
      } else {
        btn.className = 'px-2.5 py-1 rounded-lg text-slate-400 hover:text-white transition cursor-pointer';
      }
    });

    const sub = modal.querySelector('#planckQaArchiveSub');
    if (sub) {
      sub.textContent = `${filtered.length} shown • ${allItems.length} total saved across sessions`;
    }

    const listEl = modal.querySelector('#planckQaArchiveList');
    if (!listEl) return;

    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="py-12 text-center space-y-1.5 text-slate-400">
          <p class="text-sm font-semibold text-slate-300">No saved questions yet</p>
          <p class="text-xs text-slate-400">Every live Interview Copilot and Recruiter Phone Copilot Q&amp;A is saved here automatically so you can review or download it anytime.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map((item, idx) => {
      const isRecruiter = item.mode === 'recruiter';
      const badgeCls = isRecruiter
        ? 'bg-purple-950/80 border-purple-700/60 text-purple-300'
        : 'bg-cyan-950/80 border-cyan-700/60 text-cyan-300';
      const badgeText = isRecruiter ? 'Recruiter Call' : 'Interview';
      return `
        <div class="bg-slate-950/80 border border-slate-800 rounded-xl p-3 space-y-2">
          <div class="flex items-center justify-between gap-2 text-[10px] font-mono">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="px-1.5 py-0.5 rounded border font-bold uppercase ${badgeCls}">${badgeText}</span>
              <span class="text-slate-400">${escapeHtml(item.date || '')} ${escapeHtml(item.time || '')}</span>
              ${formatSpeed(item) ? `<span class="text-emerald-400 font-bold">${escapeHtml(formatSpeed(item))}</span>` : ''}
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" data-qa-copy-idx="${idx}" class="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-sans font-semibold transition cursor-pointer">Copy</button>
              <button type="button" data-qa-del-id="${escapeHtml(item.id)}" class="px-1.5 py-0.5 rounded bg-slate-900 hover:bg-rose-950/80 text-slate-400 hover:text-rose-300 font-sans transition cursor-pointer" title="Delete question">Delete</button>
            </div>
          </div>
          <p class="text-xs sm:text-[13px] font-bold text-white leading-snug">"${escapeHtml(item.question)}"</p>
          <div class="text-xs text-slate-300 leading-relaxed whitespace-pre-wrap border-t border-slate-800/70 pt-2">${escapeHtml(item.answer)}</div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-qa-copy-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = parseInt(btn.getAttribute('data-qa-copy-idx'), 10);
        const item = filtered[i];
        if (!item) return;
        copyText(`Question: ${item.question}\n\nAnswer:\n${item.answer}`, 'Copied Q&A to clipboard');
      });
    });

    listEl.querySelectorAll('[data-qa-del-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-qa-del-id');
        if (!id) return;
        deleteTurn(id);
        renderModal();
      });
    });
  }

  function openModal(options = {}) {
    if (Array.isArray(options.currentTurns) && options.currentTurns.length > 0) {
      importTurns(options.currentTurns, options.defaultMode || 'interview');
    }
    if (options.defaultMode === 'interview' || options.defaultMode === 'recruiter' || options.defaultMode === 'all') {
      activeModeFilter = options.defaultMode;
    }
    activeSearchQuery = '';
    clearConfirmArmedUntil = 0;
    const modal = ensureModal();
    if (!modal) return;
    const input = modal.querySelector('#planckQaSearchInput');
    if (input) input.value = '';
    renderModal();
    modal.classList.remove('hidden');
  }

  function closeModal() {
    const modal = typeof document !== 'undefined' ? document.getElementById('planckQaArchiveModal') : null;
    if (modal) modal.classList.add('hidden');
  }

  return {
    MAX_ITEMS,
    loadArchive,
    saveArchive,
    recordTurn,
    importTurns,
    filterItems,
    deleteTurn,
    clearTurns,
    formatMarkdown,
    formatPlainText,
    stripHtml,
    downloadMarkdown,
    downloadText,
    openModal,
    closeModal
  };
});
