// =========================================================================
// PLANCK.AI: Live LeetCode & Coding Problem Snapper Engine
// 1-Click Camera Capture (📸) + Global Hotkey (Ctrl+Shift+S) + Clipboard Paste (Ctrl+V)
// 100% Stealth & Ghost Mouse Preservation
// =========================================================================

(function(window) {
  'use strict';

  let currentLanguage = localStorage.getItem('planck_code_lang') || 'Python';
  let isSolving = false;
  let lastCapturedText = '';

  // 1. Tesseract.js Lazy Loader (CDN)
  let tesseractLoading = null;
  function ensureTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (tesseractLoading) return tesseractLoading;

    tesseractLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      script.onload = () => {
        console.log('[Code Snapper] Tesseract.js OCR engine ready');
        resolve(window.Tesseract);
      };
      script.onerror = () => reject(new Error('Failed to load OCR engine'));
      document.head.appendChild(script);
    });

    return tesseractLoading;
  }

  // Pre-load Tesseract in background
  setTimeout(() => {
    ensureTesseract().catch(() => {});
  }, 1500);

  // 2. Capture Screen Frame from active video stream or prompt screen share
  async function captureScreenImage() {
    // A. Check window._planck_liveAudioStream (from live.html Google Meet screen capture)
    if (window._planck_liveAudioStream) {
      const vTracks = window._planck_liveAudioStream.getVideoTracks();
      if (vTracks && vTracks.length > 0 && vTracks[0].readyState === 'live') {
        try {
          return await snapFromMediaStream(window._planck_liveAudioStream);
        } catch (e) {
          console.warn('[Screen Snapper] Error snapping liveAudioStream:', e);
        }
      }
    }

    // B. Check window._planck_audio (from index.html / app.js)
    if (window._planck_audio && window._planck_audio.audioStream) {
      const videoTracks = window._planck_audio.audioStream.getVideoTracks();
      if (videoTracks && videoTracks.length > 0 && videoTracks[0].readyState === 'live') {
        try {
          return await snapFromMediaStream(window._planck_audio.audioStream);
        } catch (e) {
          console.warn('[Screen Snapper] Error snapping audioStream:', e);
        }
      }
    }

    // C. Check active <video> elements on page
    const existingVideo = document.querySelector('video');
    if (existingVideo && existingVideo.srcObject && existingVideo.videoWidth > 100) {
      return snapCanvasFromVideo(existingVideo);
    }

    // D. Prompt user for screen / window capture with safe fallbacks
    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { cursor: 'never' },
          audio: false
        });
      } catch (e1) {
        // Fallback for browsers that reject cursor constraint
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: false
        });
      }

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

  function snapCanvasFromVideo(videoEl) {
    const canvas = document.createElement('canvas');
    canvas.width = videoEl.videoWidth || 1280;
    canvas.height = videoEl.videoHeight || 720;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.85);
  }

  function snapFromMediaStream(stream) {
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      video.srcObject = stream;

      const timeoutId = setTimeout(() => {
        try { video.pause(); video.srcObject = null; } catch (e) {}
        reject(new Error('Screen frame capture timed out'));
      }, 4000);

      video.onloadedmetadata = () => {
        video.play().then(() => {
          setTimeout(() => {
            clearTimeout(timeoutId);
            try {
              const dataUrl = snapCanvasFromVideo(video);
              video.pause();
              video.srcObject = null;
              resolve(dataUrl);
            } catch (err) {
              reject(err);
            }
          }, 120);
        }).catch(reject);
      };
    });
  }

  // 3. Extract Text via OCR and Send to Groq
  async function solveImage(imageDataUrl) {
    if (!imageDataUrl) return;
    openCodeModal();

    const modal = ensureCodeModal();
    const imgCard = modal.querySelector('#capturedImageCard');
    const imgEl = modal.querySelector('#capturedImagePreview');
    if (imgCard && imgEl) {
      imgEl.src = imageDataUrl;
      imgCard.classList.remove('hidden');
    }

    showCodeLoading('Reading problem from screen image via OCR...');

    try {
      const Tesseract = await ensureTesseract();
      const ocrResult = await Tesseract.recognize(imageDataUrl, 'eng', {
        logger: m => {
          if (m.status === 'recognizing text') {
            showCodeLoading(`Extracting problem text (${Math.round((m.progress || 0) * 100)}%)...`);
          }
        }
      });

      const extractedText = ocrResult.data?.text || '';
      if (!extractedText.trim() || extractedText.trim().length < 15) {
        throw new Error('Could not clearly read text from screen. Try pasting text below or snapping again.');
      }

      lastCapturedText = extractedText;
      await solveProblemText(extractedText);
    } catch (err) {
      showCodeError(err.message);
    }
  }

  // 4. Send Problem Text to Groq Backend
  async function solveProblemText(problemText, lang = currentLanguage) {
    openCodeModal();
    showCodeLoading(`Generating optimal ${lang} algorithm in <1.2s...`);

    try {
      const res = await fetch('/api/code/solve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          problemText,
          language: lang,
          roomId: localStorage.getItem('planck_room_id') || 'main_room'
        })
      });

      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Failed to solve coding problem');
      }

      renderCodeSolution(data.solution, lang);
    } catch (err) {
      showCodeError(err.message);
    }
  }

  // 5. UI Modal Renderer
  function ensureCodeModal() {
    let modal = document.getElementById('planckCodeModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'planckCodeModal';
    modal.className = 'fixed inset-0 z-50 hidden flex items-center justify-center bg-black/85 backdrop-blur-md p-2 sm:p-4';
    modal.innerHTML = `
      <div class="relative w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl flex flex-col max-h-[92vh] overflow-hidden text-white">
        <!-- Header -->
        <div class="px-4 sm:px-6 py-3 border-b border-slate-800 flex items-center justify-between bg-slate-950/80 shrink-0">
          <div class="flex items-center gap-2">
            <div class="w-7 h-7 rounded-lg bg-indigo-600/30 border border-indigo-500/50 flex items-center justify-center text-indigo-400">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
            </div>
            <div>
              <h3 class="text-sm font-bold text-white flex items-center gap-1.5 sm:gap-2">
                <span class="hidden sm:inline">Code Snapper &amp; LeetCode Solver</span>
                <span class="sm:hidden">Code Snapper</span>
                <span class="text-[10px] bg-emerald-950 border border-emerald-700/60 text-emerald-300 font-mono px-1.5 py-0.2 rounded font-bold">1.2s Groq</span>
              </h3>
            </div>
          </div>

          <!-- Controls: Language Selector, Copy & Close -->
          <div class="flex items-center gap-2">
            <select id="codeLangSelect" class="bg-slate-950 border border-slate-800 text-slate-200 text-xs font-semibold rounded-lg px-2.5 py-1 focus:outline-none focus:border-indigo-500">
              <option value="Python">Python</option>
              <option value="Java">Java</option>
              <option value="C++">C++</option>
              <option value="TypeScript">TypeScript</option>
              <option value="Go">Go</option>
              <option value="SQL">SQL</option>
            </select>

            <button id="copyCodeSolutionBtn" class="bg-indigo-600 hover:bg-indigo-500 text-white font-bold px-2.5 py-1 rounded-lg text-xs flex items-center gap-1 shadow-sm transition cursor-pointer" title="Copy clean code to clipboard">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
              <span id="copyBtnText">Copy</span>
            </button>

            <button onclick="window.PlanckCodeSnapper.close()" class="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition cursor-pointer" title="Close Modal (Esc)">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
          </div>
        </div>

        <!-- Body Area -->
        <div id="codeModalBody" class="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1 font-sans text-xs">
          <!-- Quick Snap, Upload & Paste Actions Panel (Always Available) -->
          <div id="codeActionsPanel" class="p-3 bg-slate-950/70 border border-slate-800/80 rounded-2xl flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <button id="snapAgainBtn" type="button" class="bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold px-3 py-1.5 rounded-xl text-xs flex items-center gap-1.5 shadow-md shadow-indigo-600/25 transition cursor-pointer">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
                <span>Snap Screen</span>
              </button>
              <label for="codeImageUploadInput" class="bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-200 font-semibold px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-1.5 border border-slate-700/80 transition cursor-pointer">
                <svg class="w-3.5 h-3.5 text-indigo-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/></svg>
                <span>Upload Image</span>
              </label>
              <input type="file" id="codeImageUploadInput" accept="image/*" class="hidden" />
            </div>
            <div class="text-[11px] text-slate-400 flex items-center gap-1">
              <span>Or paste:</span>
              <kbd class="px-1.5 py-0.5 bg-slate-800 rounded font-mono text-slate-200">Ctrl + V</kbd>
            </div>
          </div>

          <!-- Captured Screen Image Preview -->
          <div id="capturedImageCard" class="hidden rounded-2xl border border-slate-800 bg-slate-950/80 p-2.5 overflow-hidden shadow-lg">
            <div class="flex items-center justify-between text-[11px] text-slate-400 font-semibold mb-1.5 px-1">
              <span class="flex items-center gap-1.5 text-indigo-400 font-bold">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>
                <span>Captured Problem Screenshot</span>
              </span>
              <button type="button" id="toggleImageSizeBtn" class="text-[10px] text-slate-400 hover:text-white px-2 py-0.5 rounded bg-slate-900 border border-slate-800 transition cursor-pointer">Toggle Size</button>
            </div>
            <img id="capturedImagePreview" src="" alt="Captured screen problem" class="w-full max-h-24 object-contain rounded-xl border border-slate-800/60 bg-black/60 transition-all cursor-pointer" title="Click to expand/collapse" />
          </div>

          <!-- Loading State -->
          <div id="codeLoadingState" class="py-8 flex flex-col items-center justify-center text-center space-y-3">
            <div class="w-9 h-9 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin"></div>
            <p id="codeLoadingText" class="text-xs font-semibold text-slate-300">Snapping problem...</p>
            <p class="text-[11px] text-slate-500">Tip: Press <kbd class="px-1.5 py-0.5 bg-slate-800 rounded font-mono text-slate-300">Ctrl + Shift + S</kbd> anytime to snap without touching mouse</p>
          </div>

          <!-- Manual Problem Text Area -->
          <div id="codeManualTextBox" class="border border-slate-800/80 rounded-2xl bg-slate-950/60 p-3 space-y-2">
            <div class="flex items-center justify-between text-[11px] text-slate-400">
              <span class="font-semibold text-slate-300">Or Paste Problem Description Text:</span>
              <span class="text-slate-500">LeetCode / HackerRank / Codeforces</span>
            </div>
            <textarea id="codeManualTextInput" rows="2" placeholder="Paste problem statement, constraints, or code snippet here..." class="w-full bg-slate-900/80 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition resize-y font-mono"></textarea>
            <div class="flex justify-end">
              <button id="codeManualSolveBtn" type="button" class="bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold px-3 py-1 rounded-xl text-xs flex items-center gap-1.5 shadow-md shadow-emerald-600/30 transition cursor-pointer">
                <svg class="w-3 h-3 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
                <span>Solve Algorithm</span>
              </button>
            </div>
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
        </div>

        <!-- Footer Guidance -->
        <div class="px-4 py-2 border-t border-slate-800/80 bg-slate-950/80 flex items-center justify-between text-[11px] text-slate-400 shrink-0">
          <div class="flex items-center gap-2">
            <svg class="w-3.5 h-3.5 text-indigo-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="M6 8h.001"/><path d="M10 8h.001"/><path d="M14 8h.001"/><path d="M18 8h.001"/><path d="M8 12h.001"/><path d="M12 12h.001"/><path d="M16 12h.001"/><path d="M7 16h10"/></svg>
            <span>Snap: <kbd class="px-1 bg-slate-800 rounded text-slate-300">Ctrl+Shift+S</kbd> • Paste Snipping Tool: <kbd class="px-1 bg-slate-800 rounded text-slate-300">Ctrl+V</kbd></span>
          </div>
          <span class="text-emerald-400 font-semibold">100% Invisible to Zoom Screen-share</span>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    // Language change re-solves
    const langSelect = modal.querySelector('#codeLangSelect');
    if (langSelect) {
      langSelect.value = currentLanguage;
      langSelect.onchange = () => {
        currentLanguage = langSelect.value;
        localStorage.setItem('planck_code_lang', currentLanguage);
        if (lastCapturedText) {
          solveProblemText(lastCapturedText, currentLanguage);
        }
      };
    }

    // Copy pure code
    const copyBtn = modal.querySelector('#copyCodeSolutionBtn');
    if (copyBtn) {
      copyBtn.onclick = () => copyCode();
    }

    // Snap Again Button
    const snapAgainBtn = modal.querySelector('#snapAgainBtn');
    if (snapAgainBtn) {
      snapAgainBtn.onclick = () => triggerSnap();
    }

    // File Upload Handler
    const fileInput = modal.querySelector('#codeImageUploadInput');
    if (fileInput) {
      fileInput.onchange = (e) => {
        const file = e.target.files && e.target.files[0];
        if (file) {
          const reader = new FileReader();
          reader.onload = (evt) => {
            solveImage(evt.target.result);
          };
          reader.readAsDataURL(file);
        }
      };
    }

    // Toggle Image Preview Size
    const toggleImgBtn = modal.querySelector('#toggleImageSizeBtn');
    const imgPreview = modal.querySelector('#capturedImagePreview');
    if (toggleImgBtn && imgPreview) {
      const toggleFn = () => {
        imgPreview.classList.toggle('max-h-24');
        imgPreview.classList.toggle('max-h-80');
      };
      toggleImgBtn.onclick = toggleFn;
      imgPreview.onclick = toggleFn;
    }

    // Manual Solve Button
    const manualSolveBtn = modal.querySelector('#codeManualSolveBtn');
    const manualTextInput = modal.querySelector('#codeManualTextInput');
    if (manualSolveBtn && manualTextInput) {
      manualSolveBtn.onclick = () => {
        const txt = manualTextInput.value.trim();
        if (txt) {
          lastCapturedText = txt;
          solveProblemText(txt);
        }
      };
    }

    return modal;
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
      msg.textContent = errText;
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

  // Parse structured markdown into high-contrast prompter cards
  function parseCodeSolutionMarkdown(rawText, lang) {
    if (!rawText) return '<div class="text-slate-400 italic">No solution available</div>';

    let spokenScript = '';
    let codeBlock = '';
    let complexity = '';
    let edgeCases = '';

    // 1. Extract Code Block
    const codeRegex = /```[a-zA-Z0-9#+-]*\s*([\s\S]*?)(?:```|$)/i;
    const codeMatch = rawText.match(codeRegex);
    if (codeMatch && codeMatch[1]) {
      codeBlock = beautifyCode(codeMatch[1], lang);
    }

    // 2. Extract Spoken Script / Approach
    const approachMatch = rawText.match(/(?:###\s*APPROACH[^\n]*|Spoken Script[^\n]*)([\s\S]*?)(?:###\s*PRODUCTION CODE|Optimal Solution|```|$)/i);
    if (approachMatch && approachMatch[1]) {
      spokenScript = approachMatch[1].trim();
    }

    // 3. Extract Complexity
    const compMatch = rawText.match(/(?:###\s*COMPLEXITY[^\n]*|Complexity Analysis[^\n]*)([\s\S]*?)(?:###\s*KEY EDGE CASES|Edge Cases|$)/i);
    if (compMatch && compMatch[1]) {
      complexity = compMatch[1].trim();
    }

    // 4. Extract Edge Cases
    const edgeMatch = rawText.match(/(?:###\s*KEY EDGE CASES[^\n]*|Edge Cases[^\n]*)([\s\S]*?)$/i);
    if (edgeMatch && edgeMatch[1]) {
      edgeCases = edgeMatch[1].trim();
    }

    // Fallback if no markdown sections matched
    if (!codeBlock && !spokenScript) {
      return `<pre class="p-4 bg-slate-950 font-mono text-xs text-emerald-300 rounded-xl whitespace-pre-wrap leading-relaxed select-text">${escapeHtml(rawText)}</pre>`;
    }

    let html = '';

    // Spoken Script Section
    if (spokenScript) {
      html += `
        <div class="p-4 bg-indigo-950/60 border border-indigo-500/40 rounded-2xl shadow-lg">
          <div class="flex items-center gap-2 text-xs font-bold text-indigo-300 uppercase tracking-wider mb-2">
            <span class="inline-flex items-center justify-center w-5 h-5 rounded-full bg-indigo-500/20 text-indigo-400">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>
            </span>
            <span>Spoken Script (Say this aloud to interviewer)</span>
          </div>
          <p class="text-xs sm:text-sm text-slate-100 font-medium leading-relaxed">${escapeHtml(spokenScript)}</p>
        </div>
      `;
    }

    // Code Section
    if (codeBlock) {
      html += `
        <div class="rounded-2xl border border-slate-800 bg-slate-950 overflow-hidden shadow-xl">
          <div class="flex items-center justify-between px-4 py-2.5 bg-slate-900 border-b border-slate-800 text-xs font-mono">
            <div class="flex items-center gap-2 text-indigo-300 font-bold">
              <svg class="w-4 h-4 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
              <span>Optimal Solution (${escapeHtml(lang)})</span>
            </div>
            <button onclick="window.PlanckCodeSnapper.copyCode()" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition text-[11px] font-sans font-semibold flex items-center gap-1.5 cursor-pointer">
              <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
              <span id="innerCopyBtnText">Copy Code</span>
            </button>
          </div>
          <pre class="p-4 font-mono text-[11px] sm:text-xs text-emerald-300 overflow-x-auto whitespace-pre leading-relaxed select-text font-normal"><code>${escapeHtml(codeBlock)}</code></pre>
        </div>
      `;
    }

    // Complexity Section
    if (complexity) {
      const compLines = complexity.split('\n').filter(l => l.trim()).map(line => {
        const cleanLine = line.replace(/^[-*•]\s*/, '').trim();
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

    // Edge Cases Section
    if (edgeCases) {
      const edgeLines = edgeCases.split('\n').filter(l => l.trim()).map(line => {
        const cleanLine = line.replace(/^[-*•]\s*/, '').trim();
        return `<li class="flex items-start gap-2 text-xs text-slate-300"><span class="text-indigo-400 font-bold shrink-0">✓</span><span>${escapeHtml(cleanLine)}</span></li>`;
      }).join('');

      html += `
        <div class="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
          <div class="text-xs font-bold text-indigo-300 uppercase tracking-wide mb-2 flex items-center gap-1.5">
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
            <span>Key Edge Cases Addressed</span>
          </div>
          <ul class="space-y-1.5">${edgeLines}</ul>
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
    if (resContainer) resContainer.classList.remove('hidden');
    if (outFormatted) {
      outFormatted.innerHTML = parseCodeSolutionMarkdown(rawSolutionMarkdown, lang);
    }
  }

  function copyCode() {
    const modal = document.getElementById('planckCodeModal');
    if (!modal) return;
    const codeBlock = modal.querySelector('pre code') || modal.querySelector('pre');
    if (codeBlock) {
      navigator.clipboard.writeText(codeBlock.innerText);
      const topBtnText = modal.querySelector('#copyBtnText');
      const innerBtnText = modal.querySelector('#innerCopyBtnText');
      if (topBtnText) topBtnText.textContent = 'Copied!';
      if (innerBtnText) innerBtnText.textContent = '✓ Copied!';
      setTimeout(() => {
        if (topBtnText) topBtnText.textContent = 'Copy';
        if (innerBtnText) innerBtnText.textContent = 'Copy Code';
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

  // 6. Ghost Mouse Snapping Trigger
  async function triggerSnap() {
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }

    // Always open modal immediately so user sees instant visual responsiveness!
    openCodeModal();
    showCodeLoading('Preparing screen frame...');

    const dataUrl = await captureScreenImage();
    if (dataUrl) {
      await solveImage(dataUrl);
    } else {
      // Screen capture was cancelled or denied by user
      const modal = ensureCodeModal();
      modal.querySelector('#codeLoadingState')?.classList.add('hidden');
      // If we don't have results yet, focus the manual text input
      const res = modal.querySelector('#codeResultContainer');
      if (res && res.classList.contains('hidden')) {
        const txt = modal.querySelector('#codeManualTextInput');
        if (txt) txt.focus();
      }
    }
  }

  // 7. Global Hotkey (Ctrl + Shift + S) & Clipboard Paste (Ctrl + V)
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
            solveImage(event.target.result);
          };
          reader.readAsDataURL(file);
          break;
        }
      }
    }
  });

  // Expose API immediately
  window.PlanckCodeSnapper = {
    snap: triggerSnap,
    solveImage,
    solveText: solveProblemText,
    open: openCodeModal,
    close: closeCodeModal,
    copyCode
  };

})(window);
