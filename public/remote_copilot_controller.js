/**
 * ============================================================================
 * Planck.ai Remote Copilot Controller (Loosely Coupled Architecture)
 * ============================================================================
 * Enables the Companion Viewer (mobile/desktop) to remotely operate all
 * candidate Stealth Overlay features in real time:
 *  - Remote Teleprompter Scrolling (Up/Down)
 *  - Remote Session Start / Stop
 *  - Remote Prompter Clear
 *  - Remote Style Switching (Short vs Deep)
 *  - Remote Stealth Opacity & Font Sizing
 *  - Remote AI Whisper / Guidance Steering
 *
 * Runs 100% inside Planck WebSocket / WebRTC protocol. Zero OS driver injection,
 * zero proctoring detection risk.
 * ============================================================================
 */
(function(window) {
  'use strict';

  class PlanckRemoteController {
    constructor() {
      this.ws = null;
      this.currentOpacity = 100;
      this.currentFontSize = 14;
      this.isCapturing = false;
      this.activeStyle = 'short';
    }

    /**
     * Attach active WebSocket instance (either spectator or host)
     * @param {WebSocket} socket 
     */
    attachWebSocket(socket) {
      if (socket) {
        this.ws = socket;
      }
    }

    /**
     * Send remote command to partner client
     * @param {string} command 
     * @param {Object} payload 
     */
    sendCommand(command, payload = {}) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        console.warn('[Remote Controller] WebSocket not connected. Cannot send command:', command);
        return false;
      }
      this.ws.send(JSON.stringify({
        type: 'copilot_remote_command',
        command,
        payload
      }));
      return true;
    }

    // =========================================================================
    // COMPANION DISPATCHERS (Triggered by Companion Viewer Buttons)
    // =========================================================================

    scrollPrompter(deltaY) {
      return this.sendCommand('scroll_prompter', { deltaY: deltaY || 120 });
    }

    toggleCapture(forceState) {
      const targetState = (typeof forceState === 'boolean') ? forceState : !this.isCapturing;
      this.setCaptureState(targetState);
      return this.sendCommand('toggle_capture', { forceState: targetState });
    }

    setCaptureState(isActive) {
      this.isCapturing = Boolean(isActive);
      const btn = document.getElementById('remoteToggleCaptureBtn');
      const text = document.getElementById('remoteToggleCaptureText');
      if (!btn) return;
      if (this.isCapturing) {
        btn.className = 'bg-rose-600 hover:bg-rose-500 active:scale-95 text-white font-bold py-1.5 px-1 rounded-lg text-xs flex flex-col items-center justify-center gap-0.5 shadow-md shadow-rose-600/25 transition cursor-pointer';
        if (text) text.textContent = 'Stop PC';
      } else {
        btn.className = 'bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold py-1.5 px-1 rounded-lg text-xs flex flex-col items-center justify-center gap-0.5 shadow-md shadow-emerald-600/25 transition cursor-pointer';
        if (text) text.textContent = 'Start PC';
      }
    }

    setStyle(style) {
      this.activeStyle = style;
      return this.sendCommand('set_style', { style });
    }

    setOpacity(opacityPercent) {
      const val = Math.max(15, Math.min(100, Number(opacityPercent) || 100));
      this.currentOpacity = val;
      return this.sendCommand('set_opacity', { opacity: val });
    }

    setFontSize(delta) {
      this.currentFontSize = Math.max(11, Math.min(24, this.currentFontSize + delta));
      return this.sendCommand('set_font_size', { fontSize: this.currentFontSize, delta });
    }

    clearPrompter() {
      return this.sendCommand('clear_prompter', {});
    }

    steerAnswer(guidanceText) {
      if (!guidanceText || !guidanceText.trim()) return false;
      return this.sendCommand('steer_answer', { guidance: guidanceText.trim() });
    }

    // =========================================================================
    // HOST EXECUTOR (Runs on Candidate Stealth PC)
    // =========================================================================

    handleIncomingCommand(msg) {
      if (!msg || msg.type !== 'copilot_remote_command') return false;
      const { command, payload } = msg;
      console.log(`[Remote Controller Host] Executing remote command: "${command}"`, payload);

      switch (command) {
        case 'scroll_prompter': {
          const delta = payload?.deltaY || 120;
          const scrollContainers = [
            document.getElementById('qaAnswerContent'),
            document.getElementById('teleprompterApp'),
            document.getElementById('qaViewContainer'),
            window
          ];
          for (const el of scrollContainers) {
            if (el && (el.scrollHeight > el.clientHeight || el === window)) {
              if (el.scrollBy) {
                el.scrollBy({ top: delta, behavior: 'smooth' });
              }
            }
          }
          break;
        }

        case 'toggle_capture': {
          const isCapturing = Boolean(window.isCapturingAudio);
          const force = payload?.forceState;
          if (force === true && !isCapturing) {
            if (typeof window.toggleLiveCaptureClick === 'function') {
              window.toggleLiveCaptureClick();
            }
          } else if (force === false && isCapturing) {
            if (typeof window.stopLiveCapture === 'function') {
              window.stopLiveCapture();
            }
          } else if (force === undefined) {
            if (typeof window.toggleLiveCaptureClick === 'function') {
              window.toggleLiveCaptureClick();
            }
          }
          break;
        }

        case 'set_style': {
          const style = payload?.style;
          if (style && typeof window.toggleBrevity === 'function') {
            window.toggleBrevity(style === 'deep' ? 'detailed' : 'concise');
          } else if (style && typeof window.setActiveBrevity === 'function') {
            window.setActiveBrevity(style === 'deep' ? 'detailed' : 'concise');
          }
          break;
        }

        case 'set_opacity': {
          const opacity = (Number(payload?.opacity) || 100) / 100;
          const targetEls = [
            document.getElementById('qaAnswerContent'),
            document.getElementById('teleprompterApp'),
            document.getElementById('qaViewContainer'),
            document.querySelector('.is-stealth-app body')
          ];
          targetEls.forEach(el => {
            if (el) el.style.opacity = String(opacity);
          });
          break;
        }

        case 'set_font_size': {
          if (payload?.delta && typeof window.changeFontSize === 'function') {
            window.changeFontSize(payload.delta);
          } else {
            const size = Number(payload?.fontSize) || 14;
            const targetEls = [
              document.getElementById('qaAnswerContent'),
              document.getElementById('qaTranscriptContent')
            ];
            targetEls.forEach(el => {
              if (el) el.style.fontSize = `${size}px`;
            });
          }
          break;
        }

        case 'clear_prompter': {
          if (typeof window.clearActiveTurn === 'function') {
            window.clearActiveTurn();
          } else {
            const qaAnswerContent = document.getElementById('qaAnswerContent');
            if (qaAnswerContent) qaAnswerContent.innerHTML = '';
          }
          break;
        }

        case 'steer_answer': {
          const guidance = payload?.guidance;
          if (guidance) {
            console.log('[Remote Controller Host] Applying steering guidance:', guidance);
            if (typeof window.applySteerGuidance === 'function') {
              window.applySteerGuidance(guidance);
            } else {
              const qaAnswerContent = document.getElementById('qaAnswerContent');
              if (qaAnswerContent) {
                const hintDiv = document.createElement('div');
                hintDiv.className = 'p-2.5 my-2 rounded-xl bg-indigo-950/80 border border-indigo-700/80 text-indigo-200 text-xs flex items-start gap-2 shadow-sm animate-pulse';
                hintDiv.innerHTML = `<span class="text-base">💡</span><div><strong class="text-indigo-300">Companion Whisper:</strong> <span>${String(guidance).replace(/</g, '&lt;')}</span></div>`;
                qaAnswerContent.prepend(hintDiv);
                qaAnswerContent.scrollTop = 0;
              }
            }
          }
          break;
        }

        default:
          console.warn('[Remote Controller Host] Unrecognized command:', command);
      }
      return true;
    }

    /**
     * Renders the interactive Remote Control Deck inside the companion view
     * @param {HTMLElement|string} container
     */
    renderCompanionDeck(container) {
      const el = typeof container === 'string' ? document.getElementById(container) : container;
      if (!el) return;

      el.innerHTML = `
        <div id="remoteControlDeck" class="bg-slate-900/95 border border-slate-800 rounded-xl p-2.5 my-2 shadow-lg backdrop-blur-md">
          <div class="flex items-center justify-between pb-1.5 mb-2 border-b border-slate-800/80">
            <span class="text-[11px] font-bold text-slate-300 flex items-center gap-1.5 uppercase tracking-wider">
              <span class="w-2 h-2 rounded-full bg-cyan-400 animate-pulse"></span>
              Remote Stealth PC Deck
            </span>
            <span class="text-[10px] text-slate-400">Silent 0-touch prompter control</span>
          </div>

          <!-- 1. Primary Action Grid: Scroll & Capture -->
          <div class="grid grid-cols-4 gap-1.5 mb-2">
            <!-- Scroll Up -->
            <button onclick="window.PlanckRemoteController.scrollPrompter(-140)" class="bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-200 hover:text-white font-bold py-1.5 px-1 rounded-lg text-xs flex flex-col items-center justify-center gap-0.5 border border-slate-700/60 shadow-xs transition cursor-pointer" title="Scroll Candidate Prompter Up">
              <svg class="w-3.5 h-3.5 text-cyan-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m18 15-6-6-6 6"/></svg>
              <span class="text-[10px]">Scroll ▲</span>
            </button>

            <!-- Scroll Down -->
            <button onclick="window.PlanckRemoteController.scrollPrompter(140)" class="bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-200 hover:text-white font-bold py-1.5 px-1 rounded-lg text-xs flex flex-col items-center justify-center gap-0.5 border border-slate-700/60 shadow-xs transition cursor-pointer" title="Scroll Candidate Prompter Down">
              <svg class="w-3.5 h-3.5 text-cyan-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m6 9 6 6 6-6"/></svg>
              <span class="text-[10px]">Scroll ▼</span>
            </button>

            <!-- Remote Start / Stop Toggle -->
            <button id="remoteToggleCaptureBtn" onclick="window.PlanckRemoteController.toggleCapture()" class="${this.isCapturing ? 'bg-rose-600 hover:bg-rose-500' : 'bg-emerald-600 hover:bg-emerald-500'} active:scale-95 text-white font-bold py-1.5 px-1 rounded-lg text-xs flex flex-col items-center justify-center gap-0.5 shadow-md transition cursor-pointer" title="Remotely Click Start/Stop on Candidate PC">
              <span class="text-xs">🎙️</span>
              <span class="text-[10px]" id="remoteToggleCaptureText">${this.isCapturing ? 'Stop PC' : 'Start PC'}</span>
            </button>

            <!-- Clear Prompter -->
            <button onclick="window.PlanckRemoteController.clearPrompter()" class="bg-slate-800 hover:bg-rose-950/60 hover:text-rose-300 active:scale-95 text-slate-300 font-bold py-1.5 px-1 rounded-lg text-xs flex flex-col items-center justify-center gap-0.5 border border-slate-700/60 transition cursor-pointer" title="Clear Candidate Prompter">
              <svg class="w-3.5 h-3.5 text-rose-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/></svg>
              <span class="text-[10px]">Clear</span>
            </button>
          </div>

          <!-- 2. Style & Stealth Tuning Row -->
          <div class="flex items-center gap-2 mb-2">
            <!-- Mode Toggle: Short vs Deep -->
            <div class="flex-1 bg-slate-950/80 p-0.5 rounded-lg flex border border-slate-800">
              <button id="remoteStyleShortBtn" onclick="window.PlanckRemoteController.setStyle('short'); this.className='flex-1 py-1 rounded text-[10px] font-bold bg-indigo-600 text-white shadow-xs'; document.getElementById('remoteStyleDeepBtn').className='flex-1 py-1 rounded text-[10px] font-semibold text-slate-400 hover:text-white';" class="flex-1 py-1 rounded text-[10px] font-bold bg-indigo-600 text-white shadow-xs cursor-pointer">
                ⚡ Short
              </button>
              <button id="remoteStyleDeepBtn" onclick="window.PlanckRemoteController.setStyle('deep'); this.className='flex-1 py-1 rounded text-[10px] font-bold bg-indigo-600 text-white shadow-xs'; document.getElementById('remoteStyleShortBtn').className='flex-1 py-1 rounded text-[10px] font-semibold text-slate-400 hover:text-white';" class="flex-1 py-1 rounded text-[10px] font-semibold text-slate-400 hover:text-white cursor-pointer">
                🧠 Deep
              </button>
            </div>

            <!-- Font Sizing: A- / A+ -->
            <div class="flex items-center gap-1 bg-slate-950/80 p-0.5 rounded-lg border border-slate-800 shrink-0">
              <button onclick="window.PlanckRemoteController.setFontSize(-1)" class="px-2 py-0.5 text-[10px] font-bold text-slate-300 hover:text-white rounded hover:bg-slate-800 cursor-pointer" title="Decrease Candidate Font Size">A-</button>
              <span class="text-[9px] text-slate-500">|</span>
              <button onclick="window.PlanckRemoteController.setFontSize(1)" class="px-2 py-0.5 text-[10px] font-bold text-slate-300 hover:text-white rounded hover:bg-slate-800 cursor-pointer" title="Increase Candidate Font Size">A+</button>
            </div>

            <!-- Opacity Slider -->
            <div class="flex items-center gap-1.5 bg-slate-950/80 px-2 py-1 rounded-lg border border-slate-800 shrink-0">
              <span class="text-[9px] text-slate-400 font-semibold">Ghost:</span>
              <input type="range" min="20" max="100" value="100" oninput="window.PlanckRemoteController.setOpacity(this.value); document.getElementById('remoteOpacityVal').textContent = this.value + '%';" class="w-14 accent-cyan-400 cursor-pointer h-1 bg-slate-700 rounded-lg">
              <span id="remoteOpacityVal" class="text-[9px] font-mono text-cyan-300 w-6 text-right">100%</span>
            </div>
          </div>

          <!-- 3. Remote Steer / Whisper Input -->
          <div class="flex items-center gap-1.5">
            <input id="remoteSteerInput" type="text" placeholder="Whisper guidance to candidate prompter..." class="flex-1 bg-slate-950 border border-slate-800 text-slate-200 text-xs px-2.5 py-1.5 rounded-lg focus:outline-none focus:border-cyan-500 placeholder-slate-500" onkeydown="if(event.key==='Enter') document.getElementById('remoteSteerSendBtn').click();">
            <button id="remoteSteerSendBtn" onclick="const input = document.getElementById('remoteSteerInput'); if(window.PlanckRemoteController.steerAnswer(input.value)) { input.value = ''; }" class="bg-cyan-600 hover:bg-cyan-500 active:scale-95 text-white font-bold px-2.5 py-1.5 rounded-lg text-xs transition cursor-pointer flex items-center gap-1 shrink-0 shadow-xs" title="Send steering guidance to candidate prompter">
              <span>Send</span>
              <svg class="w-3 h-3 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>
            </button>
          </div>
        </div>
      `;
    }
  }

  // Expose singleton instance globally
  window.PlanckRemoteController = new PlanckRemoteController();

})(window);
