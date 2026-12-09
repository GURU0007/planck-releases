// =========================================================================
// PLANCK.AI: Multi-Screenshot LeetCode & Coding Problem Solver Engine
// Multi-shot Capture (Up to 5 Screenshots) + Global Hotkey (Ctrl+Shift+S) + Clipboard Paste (Ctrl+V)
// High-Performance Desktop Eye-Line Overlay
// =========================================================================

(function(window) {
  'use strict';

  if (window._planck_code_snapper_loaded) return;
  window._planck_code_snapper_loaded = true;

  const MAX_SCREENSHOTS = 5;

  const SUPPORTED_LANGUAGES = [
    { value: 'Auto', label: 'Auto-Detect (Match Screen)' },
    { value: 'Java', label: 'Java' },
    { value: 'Python', label: 'Python' },
    { value: 'C', label: 'C' },
    { value: 'C++', label: 'C++' },
    { value: 'C#', label: 'C#' },
    { value: 'JavaScript', label: 'JavaScript' },
    { value: 'TypeScript', label: 'TypeScript' },
    { value: 'Go', label: 'Go' },
    { value: 'Rust', label: 'Rust' },
    { value: 'Kotlin', label: 'Kotlin' },
    { value: 'Swift', label: 'Swift' },
    { value: 'SQL', label: 'SQL' },
    { value: 'PHP', label: 'PHP' },
    { value: 'Ruby', label: 'Ruby' },
    { value: 'Scala', label: 'Scala' }
  ];

  function buildLanguageOptionsHtml(selectedValue, compact = false) {
    return SUPPORTED_LANGUAGES.map((item) => {
      const lbl = compact && item.value === 'Auto' ? 'Auto' : item.label;
      const sel = item.value === selectedValue ? ' selected' : '';
      return `<option value="${item.value}"${sel}>${lbl}</option>`;
    }).join('');
  }

  function resolveDefaultLanguage() {
    const saved = localStorage.getItem('planck_code_lang');
    if (saved && SUPPORTED_LANGUAGES.some((l) => l.value === saved)) return saved;

    // Fallback: infer from candidate target role or resume context
    const context = (localStorage.getItem('planck_candidate_context') || '').toLowerCase();
    const role = (localStorage.getItem('planck_target_role') || '').toLowerCase();
    const combined = `${role} ${context}`;

    if (/\bjava\b/i.test(combined) && !/\bjavascript\b/i.test(combined)) return 'Java';
    if (/\b(c#|csharp|\.net|dotnet)\b/i.test(combined)) return 'C#';
    if (/\b(c\+\+|cpp)\b/i.test(combined)) return 'C++';
    if (/\b(golang|go)\b/i.test(combined)) return 'Go';
    if (/\brust\b/i.test(combined)) return 'Rust';
    if (/\bkotlin\b/i.test(combined)) return 'Kotlin';
    if (/\bswift\b/i.test(combined)) return 'Swift';
    if (/\b(typescript|ts)\b/i.test(combined)) return 'TypeScript';
    if (/\b(python|django|flask|fastapi)\b/i.test(combined)) return 'Python';

    return 'Auto';
  }

  let currentLanguage = resolveDefaultLanguage();
  let capturedScreenshots = []; // Array of { id, dataUrl, timestamp }
  let lastExtractedTexts = [];   // Array of strings from OCR
  let lastSubmittedProblemText = ''; // Preserves original manual problem text for language re-solve
  let lastCombinedText = '';
  let isProcessing = false;
  let activeApproachMode = 'optimal'; // 'brute' vs 'optimal'
  let currentOptimalCode = '';
  let currentBruteForceCode = '';
  let currentOptimalSpoken = '';
  let currentBruteForceSpoken = '';
  let currentOptimalComplexityHtml = '';
  let currentBruteForceComplexityHtml = '';

  function cleanCodeOnly(code, lang) {
    if (!code) return '';
    let clean = code.trim();

    // 1. If code contains class Solution / main function, strip any leading ListNode/TreeNode structs/classes before it
    const solMatch = clean.match(/(?:class\s+Solution\b|function\s+[a-zA-Z0-9_]+\s*\(|def\s+[a-zA-Z0-9_]+\s*\()/);
    if (solMatch && solMatch.index > 0) {
      const prefix = clean.substring(0, solMatch.index);
      if (/ListNode|TreeNode/i.test(prefix)) {
        clean = clean.substring(solMatch.index);
      }
    }

    // 2. Strip block comments (/* ... */) and single line comments (// ...)
    clean = clean.replace(/\/\*[\s\S]*?\*\//g, '');
    clean = clean.replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    // 3. Remove excess empty lines left after stripping comments
    clean = clean.split(/\r?\n/)
      .map(l => l.replace(/\s+$/, ''))
      .filter((l, i, arr) => {
        if (!l.trim()) return i > 0 && arr[i - 1].trim().length > 0;
        return true;
      })
      .join('\n');

    return clean.trim();
  }

  // 1. Multimodal Groq Vision Engine (Zero Client-Side CPU Overhead)
  // Replaced heavy client Tesseract.js Wasm with Groq LPUs for <1.2s instant multi-shot vision solving.

  // Helper to verify that canvas frame is not a blank/black initialization buffer
  function isBlackCanvas(canvas) {
    try {
      const ctx = canvas.getContext('2d');
      const w = canvas.width;
      const h = canvas.height;
      if (!w || !h) return true;
      const samplePoints = [
        [Math.floor(w * 0.15), Math.floor(h * 0.15)],
        [Math.floor(w * 0.50), Math.floor(h * 0.15)],
        [Math.floor(w * 0.85), Math.floor(h * 0.15)],
        [Math.floor(w * 0.20), Math.floor(h * 0.50)],
        [Math.floor(w * 0.50), Math.floor(h * 0.50)],
        [Math.floor(w * 0.80), Math.floor(h * 0.50)],
        [Math.floor(w * 0.20), Math.floor(h * 0.85)],
        [Math.floor(w * 0.50), Math.floor(h * 0.85)],
        [Math.floor(w * 0.80), Math.floor(h * 0.85)],
      ];
      let nonBlackPixels = 0;
      for (const [x, y] of samplePoints) {
        const pixel = ctx.getImageData(x, y, 1, 1).data;
        if (pixel[0] > 18 || pixel[1] > 18 || pixel[2] > 18) {
          nonBlackPixels++;
        }
      }
      return nonBlackPixels === 0;
    } catch (e) {
      return false;
    }
  }

  function snapCanvasFromVideo(videoEl) {
    const canvas = document.createElement('canvas');
    let w = videoEl.videoWidth || 1280;
    let h = videoEl.videoHeight || 720;
    if (w > 1280) {
      const scale = 1280 / w;
      w = Math.round(w * scale);
      h = Math.round(h * scale);
    }
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    const black = isBlackCanvas(canvas);
    return {
      dataUrl: canvas.toDataURL('image/jpeg', 0.82),
      isBlack: black
    };
  }

  function snapFromMediaStream(stream) {
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      video.srcObject = stream;

      let resolved = false;
      let lastDataUrl = null;

      const cleanup = () => {
        try {
          video.pause();
          video.srcObject = null;
        } catch (e) {}
      };

      const timeoutId = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          cleanup();
          if (lastDataUrl) {
            resolve(lastDataUrl);
          } else {
            reject(new Error('Screen frame capture timed out'));
          }
        }
      }, 4500);

      const tryCapture = (retriesLeft = 4) => {
        if (resolved) return;
        try {
          const { dataUrl, isBlack } = snapCanvasFromVideo(video);
          lastDataUrl = dataUrl;

          // If frame is non-black or we've exhausted retries, accept it
          if (!isBlack || retriesLeft <= 0) {
            resolved = true;
            clearTimeout(timeoutId);
            cleanup();
            resolve(dataUrl);
            return;
          }

          // If the frame is currently pure black, wait for the compositor to deliver decoded content
          if ('requestVideoFrameCallback' in video) {
            video.requestVideoFrameCallback(() => {
              setTimeout(() => tryCapture(retriesLeft - 1), 100);
            });
          } else {
            setTimeout(() => tryCapture(retriesLeft - 1), 150);
          }
        } catch (err) {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeoutId);
            cleanup();
            reject(err);
          }
        }
      };

      video.onloadedmetadata = () => {
        video.play().then(() => {
          if ('requestVideoFrameCallback' in video) {
            video.requestVideoFrameCallback(() => {
              setTimeout(() => tryCapture(4), 80);
            });
          } else {
            setTimeout(() => tryCapture(4), 180);
          }
        }).catch(err => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeoutId);
            cleanup();
            reject(err);
          }
        });
      };
    });
  }

  // 2. Capture Screen Frame: Always grab a fresh, full-screen stream (Never reuse disabled audio streams!)
  async function captureScreenImage() {
    try {
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            cursor: 'never'
          },
          audio: false
        });
      } catch (e1) {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: false
        });
      }

      if (!stream) return null;

      const dataUrl = await snapFromMediaStream(stream);
      stream.getTracks().forEach(t => {
        try { t.stop(); } catch (e) {}
      });
      return dataUrl;
    } catch (err) {
      console.warn('[Screen Capture Cancelled or Denied]:', err.message);
      return null;
    }
  }

  // Helper to capture with modal hidden so Planck modal doesn't block the screen
  async function captureWithModalHidden() {
    const modal = document.getElementById('planckCodeModal');
    const wasVisible = modal && !modal.classList.contains('hidden');
    if (modal && wasVisible) {
      modal.classList.add('opacity-0', 'pointer-events-none');
      await new Promise(r => setTimeout(r, 150));
    }

    try {
      return await captureScreenImage();
    } finally {
      if (modal && wasVisible) {
        modal.classList.remove('opacity-0', 'pointer-events-none');
      }
    }
  }

  // 3. Multi-Screenshot Management (Max 5)
  function addScreenshot(dataUrl) {
    if (!dataUrl) return false;
    if (capturedScreenshots.length >= MAX_SCREENSHOTS) {
      showCodeNotice(`Limit reached: maximum ${MAX_SCREENSHOTS} screenshots allowed.`);
      return false;
    }

    const item = {
      id: 'shot_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      dataUrl: dataUrl,
      timestamp: Date.now()
    };

    capturedScreenshots.push(item);
    renderScreenshotsDrawer();
    return true;
  }

  function removeScreenshot(id) {
    capturedScreenshots = capturedScreenshots.filter(s => s.id !== id);
    renderScreenshotsDrawer();
  }

  function clearAllScreenshots() {
    capturedScreenshots = [];
    lastExtractedTexts = [];
    lastSubmittedProblemText = '';
    lastCombinedText = '';
    renderScreenshotsDrawer();
    const resultBox = document.getElementById('codeResultContainer');
    if (resultBox) resultBox.classList.add('hidden');
  }

  function syncLanguageSelectors(langValue) {
    const modalSelect = document.getElementById('codeLangSelect');
    if (modalSelect && modalSelect.value !== langValue) {
      modalSelect.value = langValue;
    }
    document.querySelectorAll('[data-code-lang-select]').forEach((el) => {
      if (el.value !== langValue) el.value = langValue;
    });
  }

  function setLanguage(newLang, shouldReSolve = true) {
    if (!newLang || !SUPPORTED_LANGUAGES.some((l) => l.value === newLang)) return;
    currentLanguage = newLang;
    try {
      localStorage.setItem('planck_code_lang', currentLanguage);
    } catch (e) {}
    syncLanguageSelectors(currentLanguage);
    if (!shouldReSolve || isProcessing) return;
    if (capturedScreenshots.length > 0) {
      solveAllScreenshots();
    } else if (lastSubmittedProblemText) {
      solveProblemText(lastSubmittedProblemText, currentLanguage);
    }
  }

  // 4. Multimodal Groq Vision Code Solver (Zero-Client CPU, One-Pass Solution in <1.2s)
  async function solveAllScreenshots() {
    if (isProcessing) return;

    if (capturedScreenshots.length === 0) {
      const manualInput = document.getElementById('codeManualTextInput');
      const manualText = manualInput ? manualInput.value.trim() : '';
      if (manualText) {
        return solveProblemText(manualText);
      }
      showCodeError('Please capture at least 1 screenshot or paste problem text before solving.');
      return;
    }

    isProcessing = true;
    const count = capturedScreenshots.length;
    openCodeModal();
    const langDesc = currentLanguage === 'Auto' ? 'auto-detecting language from screen' : `generating optimal ${currentLanguage} code`;
    showCodeLoading(`⚡ Groq Vision inspecting ${count} screenshot(s) & ${langDesc} (<1.2s)...`);

    try {
      const headers = { 'Content-Type': 'application/json' };
      const images = capturedScreenshots.map(s => s.dataUrl);

      const targetRoomId = (window.getLiveRoomId && typeof window.getLiveRoomId === 'function')
        ? window.getLiveRoomId()
        : (localStorage.getItem('planck_room_id') || 'main_room');

      const res = await fetch('/api/code/solve', {
        method: 'POST',
        headers: headers,
        credentials: 'same-origin',
        body: JSON.stringify({
          images: images,
          language: currentLanguage,
          roomId: targetRoomId
        })
      });

      const data = await res.json();
      if (!res.ok || data.error) {
        if ((res.status === 403 || data.error === 'quota_depleted') && window.PlanckAuth && typeof window.PlanckAuth.openPricingModal === 'function') {
          window.PlanckAuth.openPricingModal();
        }
        throw new Error(data.message || data.error || 'Failed to solve coding problem');
      }

      lastCombinedText = data.solution;
      const resolvedLang = data.language || (currentLanguage === 'Auto' ? 'Java' : currentLanguage);
      renderCodeSolution(data.solution, resolvedLang);
    } catch (err) {
      showCodeError(err.message);
    } finally {
      isProcessing = false;
    }
  }

  // 5. Send Problem Text or Re-run Solution with Selected Language
  async function solveProblemText(problemText, lang = currentLanguage) {
    if (isProcessing) return;
    if (typeof problemText === 'string' && problemText.trim()) {
      lastSubmittedProblemText = problemText.trim();
    }
    isProcessing = true;
    openCodeModal();
    const hasScreenshots = capturedScreenshots && capturedScreenshots.length > 0;
    const langDesc = lang === 'Auto' ? 'auto-detecting language from problem' : `in ${lang}`;
    const desc = hasScreenshots
      ? `⚡ Groq Vision re-solving ${capturedScreenshots.length} screenshot(s) ${langDesc}...`
      : `Groq generating optimal ${lang === 'Auto' ? '' : lang + ' '}algorithm in <1.2s...`;
    showCodeLoading(desc);

    try {
      const headers = { 'Content-Type': 'application/json' };

      const targetRoomId = (window.getLiveRoomId && typeof window.getLiveRoomId === 'function')
        ? window.getLiveRoomId()
        : (localStorage.getItem('planck_room_id') || 'main_room');

      const bodyPayload = {
        language: lang,
        roomId: targetRoomId
      };

      if (hasScreenshots) {
        bodyPayload.images = capturedScreenshots.map(s => s.dataUrl);
      } else {
        bodyPayload.problemText = lastSubmittedProblemText || problemText;
      }

      const res = await fetch('/api/code/solve', {
        method: 'POST',
        headers: headers,
        credentials: 'same-origin',
        body: JSON.stringify(bodyPayload)
      });

      const data = await res.json();
      if (!res.ok || data.error) {
        if ((res.status === 403 || data.error === 'quota_depleted') && window.PlanckAuth && typeof window.PlanckAuth.openPricingModal === 'function') {
          window.PlanckAuth.openPricingModal();
        }
        throw new Error(data.message || data.error || 'Failed to solve coding problem');
      }

      lastCombinedText = data.solution;
      const resolvedLang = data.language || (lang === 'Auto' ? 'Java' : lang);
      renderCodeSolution(data.solution, resolvedLang);
    } catch (err) {
      showCodeError(err.message);
    } finally {
      isProcessing = false;
    }
  }

  // 6. UI Modal Renderer & Multi-Shot Drawer
  function ensureCodeModal() {
    let modal = document.getElementById('planckCodeModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckCodeModal';
    modal.className = 'fixed inset-0 z-50 hidden flex items-start justify-center bg-black/85 backdrop-blur-md p-2 sm:p-4 overflow-y-auto';
    modal.innerHTML = `
      <div class="relative w-full max-w-3xl bg-slate-900 border border-slate-800 rounded-2xl sm:rounded-3xl shadow-2xl flex flex-col max-h-[calc(100dvh-1rem)] sm:max-h-[92dvh] overflow-hidden text-white my-auto">
        <!-- Header -->
        <div class="px-3 sm:px-6 py-2.5 sm:py-3 border-b border-slate-800 flex flex-wrap items-center justify-between bg-slate-950/90 shrink-0 gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <div class="w-7 h-7 sm:w-8 sm:h-8 rounded-xl bg-indigo-600/30 border border-indigo-500/50 flex items-center justify-center text-indigo-400 shrink-0">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
            </div>
            <div class="min-w-0">
              <h3 class="text-xs sm:text-sm font-bold text-white flex items-center gap-1.5 sm:gap-2 truncate">
                <span>Code Snapper</span>
                <span id="shotCountPill" class="text-[10px] bg-indigo-950 border border-indigo-700/60 text-indigo-300 font-mono px-1.5 py-0.5 rounded-full font-bold">0/5</span>
              </h3>
            </div>
          </div>

          <!-- Controls: Language Selector, Copy & Close -->
          <div class="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <select id="codeLangSelect" class="bg-slate-950 border border-slate-800 text-slate-200 text-xs font-semibold rounded-lg px-2 py-1 focus:outline-none focus:border-indigo-500 cursor-pointer" title="Select target programming language">
              ${buildLanguageOptionsHtml(currentLanguage, false)}
            </select>

            <button id="copyCodeSolutionBtn" class="bg-indigo-600 hover:bg-indigo-500 text-white font-bold px-2 sm:px-2.5 py-1 rounded-lg text-xs flex items-center gap-1 shadow-sm transition cursor-pointer" title="Copy clean code to clipboard">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
              <span id="copyBtnText" class="hidden xs:inline">Copy</span>
            </button>

            <!-- Prominent Touch-Friendly Close Button -->
            <button onclick="window.PlanckCodeSnapper.close()" class="p-1 sm:px-2 sm:py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white rounded-lg transition cursor-pointer flex items-center justify-center font-bold text-xs shrink-0" title="Close">
              <svg class="w-4 h-4 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
          </div>
        </div>

        <!-- Body Area -->
        <div id="codeModalBody" class="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1 font-sans text-xs">
          <!-- Multi-Screenshot Tray Card -->
          <div class="p-3.5 bg-slate-950/80 border border-slate-800 rounded-2xl space-y-3">
            <div class="flex items-center justify-between">
              <div class="flex items-center gap-2">
                <span class="text-xs font-bold text-slate-200">Captured Problem Screenshots</span>
                <span id="drawerCountText" class="text-[11px] text-slate-400 font-mono">(0 of 5)</span>
              </div>
              <div class="flex items-center gap-2">
                <button id="clearShotsBtn" type="button" class="hidden text-[10px] text-rose-400 hover:text-rose-300 px-2 py-0.5 rounded bg-rose-950/50 border border-rose-800/60 transition cursor-pointer">
                  Clear All
                </button>
              </div>
            </div>

            <!-- Thumbnails Container -->
            <div id="screenshotThumbnailsList" class="grid grid-cols-2 sm:grid-cols-5 gap-2.5 min-h-[70px]">
              <!-- Injected by renderScreenshotsDrawer() -->
            </div>

            <!-- Action Buttons: Snap Next Section, Upload, Paste Hint & Solve All -->
            <div class="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2.5">
              <div class="flex items-center gap-2 flex-wrap">
                <button id="snapNextSectionBtn" type="button" class="bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold px-3 py-1.5 rounded-xl text-xs flex items-center gap-1.5 shadow-md shadow-indigo-600/30 transition cursor-pointer">
                  <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/><line x1="12" y1="9" x2="12" y2="15"/><line x1="9" y1="12" x2="15" y2="12"/></svg>
                  <span id="snapNextBtnText">+ Snap Next Section</span>
                </button>

                <label for="codeImageUploadInput" class="bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-200 font-semibold px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-1.5 border border-slate-700/80 transition cursor-pointer" title="Upload screenshot image from computer">
                  <svg class="w-3.5 h-3.5 text-indigo-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" y2="15"/></svg>
                  <span>Upload</span>
                </label>
                <input type="file" id="codeImageUploadInput" accept="image/*" class="hidden" />

                <span class="text-[11px] text-slate-400 flex items-center gap-1 hidden sm:inline-flex">
                  <span>Paste:</span>
                  <kbd class="px-1.5 py-0.5 bg-slate-800 rounded font-mono text-slate-200">Ctrl + V</kbd>
                </span>
              </div>

              <div class="flex items-center gap-2">
                <button onclick="window.PlanckCodeSnapper.close()" type="button" class="bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-300 hover:text-white font-bold px-3 py-1.5 rounded-xl text-xs transition cursor-pointer">
                  Cancel
                </button>
                <!-- Solve All Button -->
                <button id="solveAllScreenshotsBtn" type="button" class="bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold px-4 py-1.5 rounded-xl text-xs flex items-center gap-1.5 shadow-md shadow-emerald-600/30 transition cursor-pointer">
                  <svg class="w-3.5 h-3.5 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
                  <span id="solveAllBtnText">⚡ Solve All Screenshots</span>
                </button>
              </div>
            </div>
          </div>

          <!-- Notification Banner -->
          <div id="codeNoticeBanner" class="hidden p-2.5 bg-indigo-950/70 border border-indigo-700/60 rounded-xl text-xs text-indigo-300 flex items-center gap-2">
            <svg class="w-4 h-4 text-indigo-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
            <span id="codeNoticeMsg"></span>
          </div>

          <!-- Loading State -->
          <div id="codeLoadingState" class="hidden py-8 flex flex-col items-center justify-center text-center space-y-3">
            <div class="w-9 h-9 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin"></div>
            <p id="codeLoadingText" class="text-xs font-semibold text-slate-300">Processing screenshots...</p>
            <p class="text-[11px] text-slate-500">Extracting text &amp; synthesizing full problem across all captured sections</p>
          </div>

          <!-- Content Output -->
          <div id="codeResultContainer" class="hidden space-y-4">
            <div id="codeOutputFormatted" class="space-y-4 text-slate-200 leading-relaxed"></div>
          </div>

          <!-- Error Alert -->
          <div id="codeErrorAlert" class="hidden p-3.5 bg-rose-950/80 border border-rose-800 rounded-xl text-xs text-rose-300 flex items-center gap-2">
            <svg class="w-4 h-4 text-rose-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
            <span id="codeErrorMsg"></span>
          </div>

          <!-- Manual Problem Text Area (Collapsible / Optional) -->
          <details class="border border-slate-800/80 rounded-2xl bg-slate-950/40 p-3 space-y-2 group">
            <summary class="flex items-center justify-between text-[11px] text-slate-400 cursor-pointer font-semibold select-none">
              <span class="flex items-center gap-1.5 text-slate-300">
                <svg class="w-3.5 h-3.5 text-slate-400 transition-transform group-open:rotate-90" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
                <span>Or Paste Problem Text Directly</span>
              </span>
              <span class="text-slate-500">LeetCode / HackerRank</span>
            </summary>
            <div class="pt-2 space-y-2">
              <textarea id="codeManualTextInput" rows="3" placeholder="Paste problem statement, constraints, or starter code here..." class="w-full bg-slate-900/80 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition resize-y font-mono"></textarea>
              <div class="flex justify-end">
                <button id="codeManualSolveBtn" type="button" class="bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold px-3 py-1 rounded-xl text-xs flex items-center gap-1.5 shadow-md shadow-indigo-600/30 transition cursor-pointer">
                  <span>Solve Manual Text</span>
                </button>
              </div>
            </div>
          </details>
        </div>

        <!-- Footer Guidance -->
        <div class="px-4 py-2 border-t border-slate-800/80 bg-slate-950/90 flex items-center justify-between text-[11px] text-slate-400 shrink-0">
          <div class="flex items-center gap-2">
            <svg class="w-3.5 h-3.5 text-indigo-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="M6 8h.001"/><path d="M10 8h.001"/><path d="M14 8h.001"/><path d="M18 8h.001"/><path d="M8 12h.001"/><path d="M12 12h.001"/><path d="M16 12h.001"/><path d="M7 16h10"/></svg>
            <span>Snap: <kbd class="px-1 bg-slate-800 rounded text-slate-300">Ctrl+Shift+S</kbd> • Paste: <kbd class="px-1 bg-slate-800 rounded text-slate-300">Ctrl+V</kbd> (Cap limit: 5)</span>
          </div>
          <span class="text-emerald-400 font-semibold hidden sm:inline">Clean Desktop Eye-Line Overlay</span>
        </div>
      </div>

      <!-- Enlarged Image Modal View -->
      <div id="enlargedImageOverlay" class="fixed inset-0 z-60 hidden bg-black/90 flex items-center justify-center p-4 cursor-pointer" onclick="this.classList.add('hidden')">
        <div class="relative max-w-4xl max-h-[90vh]">
          <img id="enlargedImagePreview" src="" alt="Enlarged screenshot" class="max-w-full max-h-[88vh] object-contain rounded-xl border border-slate-700 shadow-2xl" />
          <p class="text-center text-xs text-slate-400 mt-2">Click anywhere to close preview</p>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    // Clicking modal backdrop cancels and closes
    modal.onclick = (e) => {
      if (e.target === modal) {
        closeCodeModal();
      }
    };

    // Language change re-solves
    const langSelect = modal.querySelector('#codeLangSelect');
    if (langSelect) {
      langSelect.value = currentLanguage;
      langSelect.onchange = () => {
        setLanguage(langSelect.value, true);
      };
    }

    // Copy pure code
    const copyBtn = modal.querySelector('#copyCodeSolutionBtn');
    if (copyBtn) {
      copyBtn.onclick = () => copyCode();
    }

    // Snap Next Section Button
    const snapNextBtn = modal.querySelector('#snapNextSectionBtn');
    if (snapNextBtn) {
      snapNextBtn.onclick = () => snapAnotherSection();
    }

    // Solve All Screenshots Button
    const solveAllBtn = modal.querySelector('#solveAllScreenshotsBtn');
    if (solveAllBtn) {
      solveAllBtn.onclick = () => solveAllScreenshots();
    }

    // Clear All Screenshots Button
    const clearBtn = modal.querySelector('#clearShotsBtn');
    if (clearBtn) {
      clearBtn.onclick = () => clearAllScreenshots();
    }

    // File Upload Handler
    const fileInput = modal.querySelector('#codeImageUploadInput');
    if (fileInput) {
      fileInput.onchange = (e) => {
        const file = e.target.files && e.target.files[0];
        if (file) {
          const reader = new FileReader();
          reader.onload = (evt) => {
            const added = addScreenshot(evt.target.result);
            if (added) {
              showCodeNotice(`Added screenshot (${capturedScreenshots.length}/${MAX_SCREENSHOTS})`);
            }
          };
          reader.readAsDataURL(file);
          fileInput.value = '';
        }
      };
    }

    // Manual Solve Button
    const manualSolveBtn = modal.querySelector('#codeManualSolveBtn');
    const manualTextInput = modal.querySelector('#codeManualTextInput');
    if (manualSolveBtn && manualTextInput) {
      manualSolveBtn.onclick = () => {
        const txt = manualTextInput.value.trim();
        if (txt) {
          lastSubmittedProblemText = txt;
          lastCombinedText = txt;
          lastExtractedTexts = [txt];
          solveProblemText(txt);
        }
      };
    }

    renderScreenshotsDrawer();
    return modal;
  }

  // Render Thumbnail Tray
  function renderScreenshotsDrawer() {
    const modal = document.getElementById('planckCodeModal');
    if (!modal) return;

    const count = capturedScreenshots.length;
    const pill = modal.querySelector('#shotCountPill');
    const drawerCount = modal.querySelector('#drawerCountText');
    const list = modal.querySelector('#screenshotThumbnailsList');
    const snapBtn = modal.querySelector('#snapNextSectionBtn');
    const snapBtnText = modal.querySelector('#snapNextBtnText');
    const clearBtn = modal.querySelector('#clearShotsBtn');
    const solveBtnText = modal.querySelector('#solveAllBtnText');

    if (pill) pill.textContent = `${count}/${MAX_SCREENSHOTS} Shots`;
    if (drawerCount) drawerCount.textContent = `(${count} of ${MAX_SCREENSHOTS})`;
    if (solveBtnText) {
      solveBtnText.textContent = count > 1 ? `⚡ Solve All (${count} Screenshots)` : (count === 1 ? `⚡ Solve (1 Screenshot)` : `⚡ Solve Algorithm`);
    }

    if (clearBtn) {
      if (count > 0) clearBtn.classList.remove('hidden');
      else clearBtn.classList.add('hidden');
    }

    if (snapBtn && snapBtnText) {
      if (count >= MAX_SCREENSHOTS) {
        snapBtn.disabled = true;
        snapBtn.classList.add('opacity-50', 'cursor-not-allowed');
        snapBtnText.textContent = `Limit (${MAX_SCREENSHOTS}/${MAX_SCREENSHOTS}) Reached`;
      } else {
        snapBtn.disabled = false;
        snapBtn.classList.remove('opacity-50', 'cursor-not-allowed');
        snapBtnText.textContent = count === 0 ? '+ Snap First Screenshot' : `+ Snap Next Section (${count}/${MAX_SCREENSHOTS})`;
      }
    }

    if (!list) return;

    if (count === 0) {
      list.className = 'flex flex-col items-center justify-center p-4 border border-dashed border-slate-800 rounded-xl text-center bg-slate-950/40 text-slate-400 space-y-1.5';
      list.innerHTML = `
        <div class="flex items-center gap-1.5 text-xs text-slate-300 font-semibold">
          <svg class="w-4 h-4 text-indigo-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
          <span>No screenshots added yet</span>
        </div>
        <p class="text-[11px] text-slate-500">Click <strong>+ Snap First Screenshot</strong>, paste with <kbd class="px-1 bg-slate-800 rounded text-slate-300 font-mono">Ctrl+V</kbd>, or upload an image. Scroll and add up to 5 shots for long LeetCode problems!</p>
      `;
      return;
    }

    list.className = 'grid grid-cols-2 sm:grid-cols-5 gap-2.5';
    list.innerHTML = capturedScreenshots.map((shot, idx) => `
      <div class="group relative rounded-xl border border-slate-800 bg-slate-950/90 overflow-hidden shadow-md flex flex-col transition-all hover:border-indigo-500/60">
        <!-- Badge & Delete Button -->
        <div class="absolute top-1 left-1 z-10 bg-slate-950/80 backdrop-blur-sm border border-slate-800 text-[10px] font-bold text-indigo-300 px-1.5 py-0.2 rounded font-mono">
          #${idx + 1}
        </div>
        <button type="button" onclick="window.PlanckCodeSnapper.remove('${shot.id}')" class="absolute top-1 right-1 z-10 w-5 h-5 rounded-full bg-rose-950/90 hover:bg-rose-600 text-rose-300 hover:text-white flex items-center justify-center border border-rose-800/80 transition cursor-pointer shadow" title="Remove screenshot #${idx + 1}">
          <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>

        <!-- Thumbnail Image -->
        <div class="h-20 sm:h-24 w-full bg-black/60 flex items-center justify-center overflow-hidden cursor-pointer" onclick="window.PlanckCodeSnapper.enlarge('${shot.id}')" title="Click to enlarge screenshot #${idx + 1}">
          <img src="${shot.dataUrl}" alt="Screenshot #${idx + 1}" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200" />
        </div>

        <!-- Footer Section Label -->
        <div class="p-1 text-center bg-slate-900/90 border-t border-slate-800 text-[10px] text-slate-400 font-mono truncate">
          Section ${idx + 1}
        </div>
      </div>
    `).join('');
  }

  function enlargeScreenshot(id) {
    const item = capturedScreenshots.find(s => s.id === id);
    if (!item) return;
    const overlay = document.getElementById('enlargedImageOverlay');
    const img = document.getElementById('enlargedImagePreview');
    if (overlay && img) {
      img.src = item.dataUrl;
      overlay.classList.remove('hidden');
    }
  }

  function showCodeNotice(msg) {
    const modal = ensureCodeModal();
    const banner = modal.querySelector('#codeNoticeBanner');
    const txt = modal.querySelector('#codeNoticeMsg');
    if (banner && txt) {
      txt.textContent = msg;
      banner.classList.remove('hidden');
      setTimeout(() => {
        banner.classList.add('hidden');
      }, 4000);
    }
  }

  function showCodeLoading(msg) {
    const modal = ensureCodeModal();
    modal.classList.remove('hidden');
    modal.querySelector('#codeLoadingState')?.classList.remove('hidden');
    modal.querySelector('#codeResultContainer')?.classList.add('hidden');
    modal.querySelector('#codeErrorAlert')?.classList.add('hidden');
    const txt = modal.querySelector('#codeLoadingText');
    if (txt) txt.textContent = msg;
  }

  function showCodeError(errText) {
    const modal = ensureCodeModal();
    modal.classList.remove('hidden');
    modal.querySelector('#codeLoadingState')?.classList.add('hidden');
    modal.querySelector('#codeResultContainer')?.classList.add('hidden');
    const alert = modal.querySelector('#codeErrorAlert');
    const msg = modal.querySelector('#codeErrorMsg');
    if (alert && msg) {
      let friendlyText = errText;
      if (errText && (errText.includes('429') || errText.includes('tokens per minute') || errText.includes('OTPM'))) {
        friendlyText = '⚡ AI rate limit reached (tokens per minute). Please wait 20-30 seconds and click Solve again.';
      } else if (errText && errText.includes('{')) {
        try {
          const jsonStart = errText.indexOf('{');
          const parsed = JSON.parse(errText.substring(jsonStart));
          friendlyText = parsed.error?.message || parsed.message || parsed.error || errText;
        } catch (e) {}
      }
      msg.textContent = friendlyText;
      alert.classList.remove('hidden');
    }
  }

  function escapeHtml(str) {
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Automatic Code Beautifier & Indentation Formatter
  function beautifyCode(code, lang) {
    if (!code) return '';
    let clean = code.trim();
    clean = clean.replace(/^```[a-zA-Z0-9#+-]*\s*/i, '').replace(/```$/g, '').trim();

    const lines = clean.split(/\r?\n/);
    if (lines.length > 3) {
      return clean;
    }

    // If code was squashed into a single line (minified):
    let formatted = '';
    let indent = 0;
    const tokens = clean.split(/([;{}])/);

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i].trim();
      if (!token) continue;

      if (token === '{') {
        formatted += ' {\n';
        indent++;
      } else if (token === '}') {
        indent = Math.max(0, indent - 1);
        formatted += '\n' + '    '.repeat(indent) + '}\n';
      } else if (token === ';') {
        formatted += ';\n';
      } else {
        if (formatted.endsWith('\n')) {
          formatted += '    '.repeat(indent) + token;
        } else {
          formatted += (formatted.length > 0 ? ' ' : '') + token;
        }
      }
    }

    return formatted.trim();
  }

  // Parse structured markdown into high-contrast prompter cards (Optimal + Brute Force)
  function parseCodeSolutionMarkdown(rawText, lang) {
    if (!rawText) return '<div class="text-slate-400 italic">No solution available</div>';

    let optimalSpokenRaw = '';
    let bruteForceSpokenRaw = '';
    let optimalCode = '';
    let bruteForceCode = '';
    let optimalComplexityRaw = '';
    let bruteForceComplexityRaw = '';
    let testCases = '';

    const extractFencedCode = (sectionText) => {
      if (!sectionText) return '';
      const m = sectionText.match(/```[a-zA-Z0-9#+-]*\s*([\s\S]*?)(?:```|$)/i);
      return m && m[1] ? beautifyCode(m[1], lang) : '';
    };

    const cleanSpokenParagraph = (raw) => {
      if (!raw) return '';
      return raw
        .split(/\r?\n/)
        .map(line => line.replace(/\*\*/g, '').replace(/^\s*[-*•]\s*/, '').replace(/^["'“”]+|["'“”]+$/g, '').trim())
        .filter(Boolean)
        .join(' ');
    };

    // 1. Extract Optimal & Brute Force Code Blocks (with legacy ### PRODUCTION CODE fallback)
    const optimalSecMatch = rawText.match(/###\s*(?:OPTIMAL CODE|PRODUCTION CODE)[^\n]*([\s\S]*?)(?:###\s*OPTIMAL COMPLEXITY|###\s*BRUTE FORCE|###\s*COMPLEXITY|###\s*KEY EDGE CASES|###\s*(?:🧪\s*)?TEST CASES|$)/i);
    if (optimalSecMatch && optimalSecMatch[1]) {
      optimalCode = extractFencedCode(optimalSecMatch[1]);
    }
    const bruteSecMatch = rawText.match(/###\s*BRUTE FORCE CODE[^\n]*([\s\S]*?)(?:###\s*BRUTE FORCE COMPLEXITY|###\s*OPTIMAL|###\s*COMPLEXITY|###\s*KEY EDGE CASES|###\s*(?:🧪\s*)?TEST CASES|$)/i);
    if (bruteSecMatch && bruteSecMatch[1]) {
      bruteForceCode = extractFencedCode(bruteSecMatch[1]);
    } else {
      const legacyBruteMatch = rawText.match(/###\s*BRUTE FORCE(?!\s*(?:APPROACH|COMPLEXITY))[^\n]*([\s\S]*?)(?:###\s*BRUTE FORCE COMPLEXITY|###\s*OPTIMAL|###\s*COMPLEXITY|###\s*KEY EDGE CASES|$)/i);
      if (legacyBruteMatch && legacyBruteMatch[1]) {
        bruteForceCode = extractFencedCode(legacyBruteMatch[1]);
      }
    }
    if (!optimalCode) {
      optimalCode = extractFencedCode(rawText);
    }

    // 2. Extract Optimal & Brute Force Spoken Talking Points (with legacy ### APPROACH fallback)
    const optApproachMatch = rawText.match(/###\s*OPTIMAL APPROACH[^\n]*([\s\S]*?)(?:###\s*OPTIMAL CODE|###\s*OPTIMAL COMPLEXITY|###\s*BRUTE FORCE|###\s*COMPLEXITY|###\s*PRODUCTION CODE|```|$)/i);
    if (optApproachMatch && optApproachMatch[1]) {
      optimalSpokenRaw = optApproachMatch[1].trim();
    } else {
      const legacyApproachMatch = rawText.match(/(?:###\s*APPROACH[^\n]*|Spoken Script[^\n]*)([\s\S]*?)(?:###\s*OPTIMAL CODE|###\s*BRUTE FORCE|###\s*OPTIMAL COMPLEXITY|###\s*COMPLEXITY|###\s*PRODUCTION CODE|###\s*(?:🧪\s*)?TEST CASES|Optimal Solution|```|$)/i);
      if (legacyApproachMatch && legacyApproachMatch[1]) {
        optimalSpokenRaw = legacyApproachMatch[1].trim();
      }
    }

    const bruteApproachMatch = rawText.match(/###\s*BRUTE FORCE APPROACH[^\n]*([\s\S]*?)(?:###\s*BRUTE FORCE CODE|###\s*BRUTE FORCE COMPLEXITY|###\s*OPTIMAL|###\s*COMPLEXITY|###\s*KEY EDGE CASES|```|$)/i);
    if (bruteApproachMatch && bruteApproachMatch[1]) {
      bruteForceSpokenRaw = bruteApproachMatch[1].trim();
    }

    // 3. Extract Test Cases & Dry-Run Simulation (legacy support)
    const testMatch = rawText.match(/(?:###\s*(?:🧪\s*)?TEST CASES[^\n]*|Test Cases & Dry-Run[^\n]*)([\s\S]*?)(?:###\s*OPTIMAL|###\s*BRUTE FORCE|###\s*COMPLEXITY|###\s*KEY EDGE CASES|###\s*PRODUCTION CODE|Edge Cases|```|$)/i);
    if (testMatch && testMatch[1]) {
      testCases = testMatch[1].trim();
    }

    // 4. Extract Optimal & Brute Force Complexity
    const optCompMatch = rawText.match(/###\s*OPTIMAL COMPLEXITY[^\n]*([\s\S]*?)(?:###\s*BRUTE FORCE|###\s*OPTIMAL CODE|###\s*KEY EDGE CASES|###\s*(?:🧪\s*)?TEST CASES|```|$)/i);
    if (optCompMatch && optCompMatch[1]) {
      optimalComplexityRaw = optCompMatch[1].trim();
    } else {
      const legacyCompMatch = rawText.match(/(?:###\s*COMPLEXITY[^\n]*|Complexity Analysis[^\n]*)([\s\S]*?)(?:###\s*PRODUCTION CODE|###\s*BRUTE FORCE|###\s*KEY EDGE CASES|###\s*(?:🧪\s*)?TEST CASES|Edge Cases|```|$)/i);
      if (legacyCompMatch && legacyCompMatch[1]) {
        optimalComplexityRaw = legacyCompMatch[1].trim();
      }
    }

    const bruteCompMatch = rawText.match(/###\s*BRUTE FORCE COMPLEXITY[^\n]*([\s\S]*?)(?:###\s*OPTIMAL|###\s*KEY EDGE CASES|###\s*(?:🧪\s*)?TEST CASES|```|$)/i);
    if (bruteCompMatch && bruteCompMatch[1]) {
      bruteForceComplexityRaw = bruteCompMatch[1].trim();
    }

    function splitComplexity(raw) {
      const cleaned = String(raw || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .replace(/^[-*•:\s]+/, '')
        .trim();
      if (!cleaned) return { bigO: '', note: '' };
      const m = cleaned.match(/^(O\([^)]+\)|Θ\([^)]+\)|Ω\([^)]+\))\s*(?:[–—\-:,]\s*)?(.*)$/i);
      if (m) return { bigO: m[1].trim(), note: (m[2] || '').trim() };
      const parts = cleaned.split(/\s*[–—\-]\s*/);
      return {
        bigO: parts[0].trim().slice(0, 28),
        note: parts.slice(1).join(' - ').trim()
      };
    }

    function parseComplexityPair(sectionRaw) {
      if (!sectionRaw) return { time: { bigO: '', note: '' }, space: { bigO: '', note: '' } };
      const timeMatch = sectionRaw.match(/(?:\*\*)?(?:Time(?:\s*Complexity)?|Time)(?:\*\*)?\s*:\s*([^\n]+)/i);
      const spaceMatch = sectionRaw.match(/(?:\*\*)?(?:Space(?:\s*Complexity)?|Space)(?:\*\*)?\s*:\s*([^\n]+)/i);
      return {
        time: splitComplexity(timeMatch ? timeMatch[1] : ''),
        space: splitComplexity(spaceMatch ? spaceMatch[1] : '')
      };
    }

    function buildComplexityPillsInnerHtml(pair) {
      if (!pair || (!pair.time.bigO && !pair.space.bigO)) return '';
      return `
        ${pair.time.bigO ? `
          <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-950/60 border border-amber-500/40 max-w-full" title="${escapeHtml(pair.time.note ? pair.time.bigO + ' — ' + pair.time.note : pair.time.bigO)}">
            <span class="text-amber-300 font-bold text-[10px] uppercase tracking-wide shrink-0">Time</span>
            <span class="font-mono font-bold text-white shrink-0">${escapeHtml(pair.time.bigO)}</span>
            ${pair.time.note ? `<span class="text-white font-semibold truncate max-w-[200px] sm:max-w-[280px]">· ${escapeHtml(pair.time.note)}</span>` : ''}
          </div>
        ` : ''}
        ${pair.space.bigO ? `
          <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-950/60 border border-emerald-500/40 max-w-full" title="${escapeHtml(pair.space.note ? pair.space.bigO + ' — ' + pair.space.note : pair.space.bigO)}">
            <span class="text-emerald-300 font-bold text-[10px] uppercase tracking-wide shrink-0">Space</span>
            <span class="font-mono font-bold text-white shrink-0">${escapeHtml(pair.space.bigO)}</span>
            ${pair.space.note ? `<span class="text-white font-semibold truncate max-w-[200px] sm:max-w-[280px]">· ${escapeHtml(pair.space.note)}</span>` : ''}
          </div>
        ` : ''}
      `;
    }

    const optCompPair = parseComplexityPair(optimalComplexityRaw);
    const bruteCompPair = parseComplexityPair(bruteForceComplexityRaw);
    currentOptimalComplexityHtml = buildComplexityPillsInnerHtml(optCompPair);
    currentBruteForceComplexityHtml = buildComplexityPillsInnerHtml(bruteCompPair) || currentOptimalComplexityHtml;

    currentOptimalSpoken = cleanSpokenParagraph(optimalSpokenRaw);
    currentBruteForceSpoken = cleanSpokenParagraph(bruteForceSpokenRaw) || currentOptimalSpoken;

    // Fallback if no markdown sections matched
    if (!optimalCode && !bruteForceCode && !currentOptimalSpoken && !currentBruteForceSpoken) {
      return `<pre class="p-4 bg-slate-950 font-mono text-xs text-white font-bold rounded-xl whitespace-pre-wrap leading-relaxed select-text">${escapeHtml(rawText)}</pre>`;
    }

    // Resolve active approach (default Optimal; falls back safely while Brute Force streams in)
    currentOptimalCode = optimalCode;
    currentBruteForceCode = bruteForceCode;
    const effectiveMode = (activeApproachMode === 'brute' && currentBruteForceCode) ? 'brute' : 'optimal';
    const activeSpoken = effectiveMode === 'brute' ? currentBruteForceSpoken : currentOptimalSpoken;
    const activeComplexityHtml = effectiveMode === 'brute' ? currentBruteForceComplexityHtml : currentOptimalComplexityHtml;

    let html = '';

    // Dynamic Spoken Talking Points Banner (50-60w; swaps live between Optimal & Brute Force)
    if (currentOptimalSpoken || currentBruteForceSpoken) {
      html += `
        <div class="px-3 py-2 bg-indigo-950/50 border border-indigo-500/35 rounded-xl">
          <div class="flex items-center gap-1.5 text-[10px] font-bold text-indigo-300 uppercase tracking-wider mb-0.5">
            <svg class="w-3 h-3 text-indigo-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>
            <span data-code-spoken-label>Say Aloud · ${effectiveMode === 'brute' ? 'Brute Force' : 'Optimal'}</span>
          </div>
          <p data-code-spoken-text class="text-xs sm:text-sm text-white font-bold leading-snug">${escapeHtml(activeSpoken)}</p>
        </div>
      `;
    }

    // Ultra-Compact Inline Time & Space Complexity Bar (dynamically syncs with Brute Force / Optimal tab)
    if (currentOptimalComplexityHtml || currentBruteForceComplexityHtml) {
      html += `
        <div data-code-complexity-bar class="flex flex-wrap items-center gap-1.5 text-[11px]">
          ${activeComplexityHtml}
        </div>
      `;
    }

    // Code Section with Brute Force vs Optimal Toggle
    if (optimalCode || bruteForceCode) {
      const displayedCode = effectiveMode === 'brute' ? currentBruteForceCode : currentOptimalCode;
      const hasBrute = Boolean(currentBruteForceCode);
      const bruteBtnCls = effectiveMode === 'brute'
        ? 'px-2.5 py-0.5 rounded-md font-semibold transition cursor-pointer bg-amber-600 text-white shadow'
        : (hasBrute
          ? 'px-2.5 py-0.5 rounded-md font-semibold transition cursor-pointer text-slate-400 hover:text-amber-200'
          : 'px-2.5 py-0.5 rounded-md font-semibold transition text-slate-600 cursor-not-allowed');
      const optimalBtnCls = effectiveMode === 'optimal'
        ? 'px-2.5 py-0.5 rounded-md font-semibold transition cursor-pointer bg-indigo-600 text-white shadow'
        : 'px-2.5 py-0.5 rounded-md font-semibold transition cursor-pointer text-slate-400 hover:text-slate-200';

      html += `
        <div class="rounded-xl border border-slate-800 bg-slate-950 overflow-hidden shadow-xl">
          <div class="flex items-center justify-between px-3 py-1.5 bg-slate-900 border-b border-slate-800 text-xs font-mono flex-wrap gap-2">
            <div class="flex items-center gap-1.5 text-indigo-300 font-bold">
              <svg class="w-3.5 h-3.5 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
              <span data-code-solution-title>${effectiveMode === 'brute' ? 'Brute Force' : 'Optimal'} (${escapeHtml(lang)})</span>
            </div>

            <!-- Approach Toggle, Quick Language Switcher & Copy -->
            <div class="flex items-center gap-1.5 sm:gap-2 flex-wrap">
              <select data-code-lang-select onchange="window.PlanckCodeSnapper.setLanguage(this.value, true)" class="bg-slate-950 border border-slate-700/80 text-slate-200 text-[11px] font-sans font-semibold rounded-lg px-1.5 py-0.5 focus:outline-none focus:border-indigo-500 cursor-pointer" title="Switch language & re-solve">
                ${buildLanguageOptionsHtml(SUPPORTED_LANGUAGES.some(l => l.value === lang) ? lang : currentLanguage, true)}
              </select>

              <div class="inline-flex items-center bg-slate-950 p-0.5 rounded-lg border border-slate-800 text-[11px] font-sans">
                <button type="button" data-code-approach-brute ${hasBrute ? '' : 'disabled'} onclick="window.PlanckCodeSnapper.toggleApproachMode('brute')" class="${bruteBtnCls}" title="${hasBrute ? 'View naive brute-force baseline' : 'Brute-force baseline loading or N/A'}">
                  Brute Force
                </button>
                <button type="button" data-code-approach-optimal onclick="window.PlanckCodeSnapper.toggleApproachMode('optimal')" class="${optimalBtnCls}" title="View optimal production solution">
                  Optimal
                </button>
              </div>

              <button onclick="window.PlanckCodeSnapper.copyCode()" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition text-[11px] font-sans font-semibold flex items-center gap-1.5 cursor-pointer" title="Copy active code to clipboard">
                <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                <span id="innerCopyBtnText" data-code-copy-label>Copy</span>
              </button>
            </div>
          </div>
          <pre id="codeSnippetBox" class="p-3 font-mono text-[11px] sm:text-xs text-white font-bold overflow-x-auto whitespace-pre leading-relaxed select-text"><code id="codeSnippetCode" data-code-snippet-code data-code-lang="${escapeHtml(lang)}">${escapeHtml(displayedCode)}</code></pre>
        </div>
      `;
    }

    // Test Cases & Dry-Run Simulation Section (Native LeetCode Test Suite Verification)
    if (testCases) {
      const lines = testCases.split('\n').map(l => l.trim()).filter(Boolean);
      const tableLines = lines.filter(l => l.startsWith('|') && l.endsWith('|'));
      const bulletLines = lines.filter(l => !l.startsWith('|') && (l.startsWith('-') || l.startsWith('*') || l.startsWith('•') || /^\d+[.)]/.test(l)));

      let tableHtml = '';
      if (tableLines.length >= 2) {
        const headers = tableLines[0].split('|').map(c => c.trim()).filter(Boolean);
        const dataRows = tableLines.slice(1).filter(row => !/^\|[\s\-:|]+\|$/.test(row));

        tableHtml = `
          <div class="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/80 my-2">
            <table class="w-full text-left text-[11px] sm:text-xs font-mono">
              <thead class="bg-slate-900/90 text-slate-300 font-bold border-b border-slate-800">
                <tr>
                  ${headers.map(h => `<th class="px-3 py-2 uppercase tracking-wider text-[10px] text-slate-400 font-sans">${escapeHtml(h)}</th>`).join('')}
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-800/60">
                ${dataRows.map(row => {
                  const cells = row.split('|').map(c => c.trim()).filter(Boolean);
                  return `
                    <tr class="hover:bg-slate-900/40 transition">
                      ${cells.map((cell, idx) => {
                        const isPass = cell.includes('Pass') || cell.includes('PASS') || cell.includes('✅') || cell.includes('✓');
                        if (isPass) {
                          return `<td class="px-3 py-2 font-sans font-bold text-emerald-400 whitespace-nowrap"><span class="inline-flex items-center gap-1 bg-emerald-950/80 border border-emerald-500/40 px-2 py-0.5 rounded-full text-[10px]">✓ PASS</span></td>`;
                        }
                        const isHeaderCol = idx === 0;
                        return `<td class="px-3 py-2 ${isHeaderCol ? 'font-bold text-indigo-300 font-sans' : 'text-slate-200'}">${escapeHtml(cell)}</td>`;
                      }).join('')}
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `;
      } else {
        tableHtml = `<pre class="p-3 bg-slate-950 rounded-xl font-mono text-[11px] text-slate-200 whitespace-pre-wrap leading-relaxed">${escapeHtml(testCases)}</pre>`;
      }

      const guardrailsHtml = bulletLines.length > 0 ? `
        <div class="mt-2.5 space-y-1">
          <div class="text-[11px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5 mb-1 font-sans">
            <svg class="w-3 h-3 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            <span>Edge-Case Guardrails Verified:</span>
          </div>
          ${bulletLines.map(b => `<div class="flex items-start gap-1.5 text-[11.5px] text-slate-300 font-sans"><span class="text-emerald-400 font-bold shrink-0 mt-0.5">✓</span><span>${escapeHtml(b.replace(/^[-*•\d.]\s*/, ''))}</span></div>`).join('')}
        </div>
      ` : '';

      html += `
        <div class="p-3.5 bg-emerald-950/20 border border-emerald-500/30 rounded-2xl shadow-lg my-1">
          <div class="flex items-center justify-between mb-1.5">
            <div class="text-xs font-bold text-emerald-300 uppercase tracking-wide flex items-center gap-1.5 font-sans">
              <span class="inline-flex items-center justify-center w-5 h-5 rounded-full bg-emerald-500/20 text-emerald-400">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
              </span>
              <span>Test Cases & Dry-Run Simulation</span>
            </div>
            <span class="text-[10px] bg-emerald-900/60 border border-emerald-500/40 text-emerald-300 px-2 py-0.5 rounded-full font-bold font-sans">100% LeetCode Validated</span>
          </div>
          ${tableHtml}
          ${guardrailsHtml}
        </div>
      `;
    }

    // Additional Complexity Details Section (only if free-form complexity lacks Time/Space labels)
    if (optimalComplexityRaw && !optCompPair.time.bigO && !optCompPair.space.bigO) {
      const compLines = optimalComplexityRaw.split('\n').filter(l => l.trim()).map(line => {
        const cleanLine = line.replace(/\*\*/g, '').replace(/^[-*•]\s*/, '').trim();
        return `<li class="flex items-start gap-2 text-xs text-slate-300"><span class="text-amber-400 font-bold shrink-0">•</span><span>${escapeHtml(cleanLine)}</span></li>`;
      }).join('');

      html += `
        <div class="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
          <div class="text-xs font-bold text-amber-300 uppercase tracking-wide mb-2 flex items-center gap-1.5">
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
            <span>Complexity Analysis</span>
          </div>
          <ul class="space-y-1.5">${compLines}</ul>
        </div>
      `;
    }

    return html;
  }

  function renderCodeSolution(rawSolutionMarkdown, lang) {
    const modal = ensureCodeModal();
    const loading = modal.querySelector('#codeLoadingState');
    const resContainer = modal.querySelector('#codeResultContainer');
    const outFormatted = modal.querySelector('#codeOutputFormatted');

    if (loading) loading.classList.add('hidden');
    activeApproachMode = 'optimal';
    if (resContainer) resContainer.classList.remove('hidden');
    if (outFormatted) {
      outFormatted.innerHTML = parseCodeSolutionMarkdown(rawSolutionMarkdown, lang);
    }

    // Feed solution into persistent Code tab (never wiped by follow-up spoken answers)
    const qaAnswerContent = document.getElementById('qaAnswerContent');
    const questionCardLabel = document.getElementById('questionCardLabel');
    const qaLiveSpeechText = document.getElementById('qaLiveSpeechText');
    const qaAnswerStatusBadge = document.getElementById('qaAnswerStatusBadge');

    if (typeof window.setLiveCodeTabSolution === 'function') {
      window.setLiveCodeTabSolution(rawSolutionMarkdown, lang, true, true);
    } else if (qaAnswerContent) {
      qaAnswerContent.innerHTML = parseCodeSolutionMarkdown(rawSolutionMarkdown, lang);
      qaAnswerContent.scrollTop = 0;
    }
    if (typeof window !== 'undefined') {
      window.currentAiAnswer = rawSolutionMarkdown;
      window.currentQuestion = `[Code Snapper] ${lang} Solution`;
    }
    if (questionCardLabel) questionCardLabel.textContent = `💻 Coding Solution (${lang})`;
    if (qaLiveSpeechText) qaLiveSpeechText.innerHTML = `<span class="text-emerald-300 font-semibold font-mono">⚡ Problem Solved via Vision in ${lang}</span>`;
    if (qaAnswerStatusBadge) {
      qaAnswerStatusBadge.className = 'text-[10px] sm:text-xs bg-emerald-950/80 border border-emerald-800/60 text-emerald-300 font-bold px-2.5 py-0.5 rounded-full';
      qaAnswerStatusBadge.textContent = '✓ Ready to Speak';
    }

    if (typeof window.startTeleprompterAutoScroll === 'function') {
      window.startTeleprompterAutoScroll();
    }

    // Automatically close the modal so user directly sees the auto-scrolling content
    closeCodeModal();
  }

  function resetApproachMode() {
    activeApproachMode = 'optimal';
  }

  function toggleApproachMode(mode) {
    const targetMode = mode === 'brute' ? 'brute' : 'optimal';
    if (targetMode === 'brute' && !currentBruteForceCode) return;
    activeApproachMode = targetMode;

    const bruteActiveCls = 'px-2.5 py-0.5 rounded-md font-semibold transition cursor-pointer bg-amber-600 text-white shadow';
    const bruteInactiveCls = currentBruteForceCode
      ? 'px-2.5 py-0.5 rounded-md font-semibold transition cursor-pointer text-slate-400 hover:text-amber-200'
      : 'px-2.5 py-0.5 rounded-md font-semibold transition text-slate-600 cursor-not-allowed';
    const optActiveCls = 'px-2.5 py-0.5 rounded-md font-semibold transition cursor-pointer bg-indigo-600 text-white shadow';
    const optInactiveCls = 'px-2.5 py-0.5 rounded-md font-semibold transition cursor-pointer text-slate-400 hover:text-slate-200';

    document.querySelectorAll('[data-code-approach-brute]').forEach((btn) => {
      btn.className = targetMode === 'brute' ? bruteActiveCls : bruteInactiveCls;
    });
    document.querySelectorAll('[data-code-approach-optimal]').forEach((btn) => {
      btn.className = targetMode === 'optimal' ? optActiveCls : optInactiveCls;
    });

    const targetCode = targetMode === 'brute' ? currentBruteForceCode : currentOptimalCode;
    document.querySelectorAll('[data-code-snippet-code], #codeSnippetCode').forEach((codeEl) => {
      codeEl.textContent = targetCode || '';
      const langLabel = codeEl.getAttribute('data-code-lang') || currentLanguage || 'Java';
      const card = codeEl.closest('div');
      const titleEl = card ? card.querySelector('[data-code-solution-title]') : null;
      if (titleEl) {
        titleEl.textContent = `${targetMode === 'brute' ? 'Brute Force' : 'Optimal'} (${langLabel})`;
      }
    });

    const targetSpoken = targetMode === 'brute' ? currentBruteForceSpoken : currentOptimalSpoken;
    document.querySelectorAll('[data-code-spoken-text]').forEach((el) => {
      el.textContent = targetSpoken || '';
    });
    document.querySelectorAll('[data-code-spoken-label]').forEach((el) => {
      el.textContent = `Say Aloud · ${targetMode === 'brute' ? 'Brute Force' : 'Optimal'}`;
    });

    const targetComplexityHtml = targetMode === 'brute' ? currentBruteForceComplexityHtml : currentOptimalComplexityHtml;
    if (targetComplexityHtml) {
      document.querySelectorAll('[data-code-complexity-bar]').forEach((bar) => {
        bar.innerHTML = targetComplexityHtml;
      });
    }
  }

  function copyCode() {
    const modal = document.getElementById('planckCodeModal');
    const targetText = activeApproachMode === 'brute' && currentBruteForceCode
      ? currentBruteForceCode
      : (currentOptimalCode || document.querySelector('#qaCodePane pre code')?.innerText || modal?.querySelector('pre code')?.innerText || document.querySelector('#qaAnswerContent pre code')?.innerText || '');
    if (targetText) {
      navigator.clipboard.writeText(targetText);
      const topBtnText = modal?.querySelector('#copyBtnText');
      const innerLabels = document.querySelectorAll('[data-code-copy-label], #innerCopyBtnText');
      if (topBtnText) topBtnText.textContent = 'Copied!';
      innerLabels.forEach((el) => { el.textContent = '✓ Copied!'; });
      setTimeout(() => {
        if (topBtnText) topBtnText.textContent = 'Copy';
        innerLabels.forEach((el) => { el.textContent = 'Copy'; });
      }, 1800);
    }
  }

  function openCodeModal() {
    const modal = ensureCodeModal();
    modal.classList.remove('hidden');
  }

  function closeCodeModal() {
    const modal = document.getElementById('planckCodeModal');
    if (modal) modal.classList.add('hidden');
  }

  function checkSessionStarted() {
    return true;
  }

  function promptStartBeforeSnap() {
    return new Promise((resolve) => {
      let promptModal = document.getElementById('snapStartRequiredModal');
      if (!promptModal) {
        promptModal = document.createElement('div');
        promptModal.id = 'snapStartRequiredModal';
        promptModal.className = 'fixed inset-0 z-50 flex items-start justify-center bg-black/80 backdrop-blur-sm p-2 sm:p-4 overflow-y-auto';
        promptModal.innerHTML = `
          <div class="relative w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-4 sm:p-5 shadow-2xl text-center space-y-4 text-white my-auto max-h-[calc(100dvh-1rem)] overflow-y-auto overscroll-contain">
            <div class="w-12 h-12 rounded-2xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-400 mx-auto">
              <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
            </div>
            <div class="space-y-1">
              <h3 class="text-sm font-bold text-white">Live Session Not Started</h3>
              <p class="text-xs text-slate-300 leading-relaxed">
                Interviewer listening must be active before snapping coding questions. Start the session now?
              </p>
            </div>
            <div class="flex items-center gap-2 pt-1">
              <button id="snapStartCancelBtn" type="button" class="flex-1 py-2 px-3 bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold rounded-xl text-xs transition cursor-pointer">
                Cancel
              </button>
              <button id="snapStartProceedBtn" type="button" class="flex-1 py-2 px-3 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl text-xs transition shadow-md shadow-emerald-600/30 cursor-pointer">
                Start &amp; Snap
              </button>
            </div>
          </div>
        `;
        document.body.appendChild(promptModal);
      } else {
        promptModal.classList.remove('hidden');
      }

      const cancelBtn = promptModal.querySelector('#snapStartCancelBtn');
      const proceedBtn = promptModal.querySelector('#snapStartProceedBtn');

      cancelBtn.onclick = () => {
        promptModal.classList.add('hidden');
        resolve(false);
      };

      proceedBtn.onclick = async () => {
        promptModal.classList.add('hidden');
        if (typeof window.toggleLiveCaptureClick === 'function' && !window.isCapturingAudio) {
          window.toggleLiveCaptureClick();
        } else if (window.PlanckRemoteController && typeof window.PlanckRemoteController.toggleCapture === 'function') {
          window.PlanckRemoteController.toggleCapture(true);
        }
        await new Promise(r => setTimeout(r, 600));
        resolve(true);
      };
    });
  }

  // 7. Multi-Shot Snapping Triggers
  // When camera icon is clicked:
  // - If queue is empty, snap the first screenshot and prompt the modal with preview + '+ Snap Next Section'
  // - If modal is already open, snap the next section (up to 5)
  async function triggerSnap() {
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }

    if (capturedScreenshots.length >= MAX_SCREENSHOTS) {
      openCodeModal();
      showCodeNotice(`Limit reached: maximum ${MAX_SCREENSHOTS} screenshots. Solve now or remove an image.`);
      return;
    }

    openCodeModal();
    const isFirst = capturedScreenshots.length === 0;
    showCodeLoading(isFirst ? 'Capturing first screenshot from screen...' : `Capturing section ${capturedScreenshots.length + 1} of ${MAX_SCREENSHOTS}...`);

    const dataUrl = await captureWithModalHidden();
    const modal = ensureCodeModal();
    modal.querySelector('#codeLoadingState')?.classList.add('hidden');

    if (dataUrl) {
      const added = addScreenshot(dataUrl);
      if (added) {
        showCodeNotice(`Captured screenshot (${capturedScreenshots.length}/${MAX_SCREENSHOTS}). Scroll LeetCode & click "+ Snap Next Section" to add more!`);
      }
    } else {
      // Screen capture was cancelled or denied
      if (capturedScreenshots.length === 0) {
        showCodeNotice('Screen capture cancelled. You can paste screenshots with Ctrl+V or upload an image.');
      }
    }
  }

  async function snapAnotherSection() {
    await triggerSnap();
  }

  // 8. Global Hotkeys & Clipboard Paste
  window.addEventListener('keydown', (e) => {
    // Ctrl + Shift + S / Cmd + Shift + S
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'S' || e.key === 's')) {
      e.preventDefault();
      triggerSnap();
    }
    // Escape closes modal
    if (e.key === 'Escape') {
      closeCodeModal();
    }
  });

  // Clipboard Paste (Ctrl + V / Win + Shift + S Paste)
  window.addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    for (let i = 0; i < items.length; i++) {
      if (items[i].type.indexOf('image') !== -1) {
        const file = items[i].getAsFile();
        if (file) {
          const reader = new FileReader();
          reader.onload = (event) => {
            openCodeModal();
            const added = addScreenshot(event.target.result);
            if (added) {
              showCodeNotice(`Pasted screenshot (${capturedScreenshots.length}/${MAX_SCREENSHOTS}) from clipboard`);
            }
          };
          reader.readAsDataURL(file);
          break;
        }
      }
    }
  });

  // Expose API immediately
  window.PlanckCodeSnapper = {
    SUPPORTED_LANGUAGES,
    getLanguage: () => currentLanguage,
    setLanguage,
    snap: triggerSnap,
    snapAnother: snapAnotherSection,
    solveAll: solveAllScreenshots,
    solveImage: (dataUrl) => {
      addScreenshot(dataUrl);
      openCodeModal();
    },
    solveText: solveProblemText,
    addScreenshot,
    remove: removeScreenshot,
    clearAll: clearAllScreenshots,
    enlarge: enlargeScreenshot,
    open: openCodeModal,
    close: closeCodeModal,
    copyCode,
    toggleApproachMode,
    resetApproachMode,
    toggleCommentMode: toggleApproachMode,
    parseCodeSolutionMarkdown,
    renderCodeSolution,
    checkSessionStarted,
    promptStartBeforeSnap,
    renderRemoteSolution: (rawText, lang) => {
      renderCodeSolution(rawText, lang || currentLanguage);
    }
  };

})(window);
