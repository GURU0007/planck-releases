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
      let socket = this.ws;
      if ((!socket || socket.readyState !== WebSocket.OPEN) && typeof window.getActiveWs === 'function') {
        socket = window.getActiveWs();
      }
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        console.warn('[Remote Controller] WebSocket not connected. Cannot send command:', command);
        return false;
      }
      socket.send(JSON.stringify({
        type: 'copilot_remote_command',
        command,
        payload
      }));
      return true;
    }

    // =========================================================================
    // COMPANION DISPATCHERS (Triggered by Companion Viewer Buttons & Gestures)
    // =========================================================================

    /**
     * Continuous 1:1 Scroll Mirroring (Finger touch or mouse wheel)
     * @param {number} ratio Progress ratio (0.0 to 1.0)
     * @param {number} scrollTop Absolute pixel position fallback
     */
    mirrorScroll(ratio, scrollTop) {
      return this.sendCommand('mirror_scroll', { ratio, scrollTop });
    }

    /**
     * Real-time Speaking Pace Multiplier Sync
     * @param {number} speed e.g. 0.6 to 1.8
     */
    mirrorPace(speed) {
      return this.sendCommand('set_pace', { speed });
    }

    /**
     * Play/Pause Auto-Scroll Lockstep Sync
     * @param {boolean} isPaused
     */
    mirrorPlayPause(isPaused) {
      return this.sendCommand('toggle_scroll_pause', { isPaused });
    }

    /**
     * History Turn Navigation Sync (e.g. Turn #2, Question X)
     * @param {number} turnIndex
     */
    mirrorSelectTurn(turnIndex) {
      return this.sendCommand('select_turn', { turnIndex });
    }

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

    /**
     * Answer Generation Mode Sync (Auto vs Manual)
     * @param {'auto'|'manual'} mode
     */
    setGenerationMode(mode) {
      return this.sendCommand('set_generation_mode', { mode });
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
        case 'mirror_scroll': {
          const ratio = payload?.ratio;
          const scrollTop = payload?.scrollTop;
          const qaAnswerContent = document.getElementById('qaAnswerContent');
          if (qaAnswerContent) {
            const maxScroll = qaAnswerContent.scrollHeight - qaAnswerContent.clientHeight;
            let target = 0;
            if (typeof ratio === 'number' && maxScroll > 0) {
              target = Math.round(maxScroll * Math.max(0, Math.min(1, ratio)));
            } else if (typeof scrollTop === 'number') {
              target = Math.max(0, Math.min(maxScroll, scrollTop));
            }
            window.isRemoteApplyingScroll = true;
            qaAnswerContent.scrollTop = target;
            if (window.pipAnswerElem) {
              window.pipAnswerElem.scrollTop = target;
            }
            if (typeof window.updateScrollProgressBar === 'function') {
              const progress = maxScroll > 0 ? (target / maxScroll) : (typeof ratio === 'number' ? ratio : 0);
              window.updateScrollProgressBar(progress);
            }
            // Temporarily pause local auto-scroll so the companion's remote manual scroll takes full authority
            window.isUserPausingScroll = true;
            if (window.resumeScrollTimer) clearTimeout(window.resumeScrollTimer);
            window.resumeScrollTimer = setTimeout(() => {
              window.isUserPausingScroll = false;
            }, 3500);
            setTimeout(() => {
              window.isRemoteApplyingScroll = false;
            }, 80);
          }
          break;
        }

        case 'set_pace': {
          const speed = parseFloat(payload?.speed);
          if (!isNaN(speed)) {
            if (typeof window.onScrollSpeedSliderChange === 'function') {
              window.onScrollSpeedSliderChange(speed, false);
            }
            const slider = document.getElementById('qaScrollSpeedSlider');
            if (slider) slider.value = speed.toFixed(1);
            const label = document.getElementById('qaScrollSpeedLabel');
            if (label) label.textContent = `${speed.toFixed(1)}x`;
          }
          break;
        }

        case 'toggle_scroll_pause': {
          const isPaused = Boolean(payload?.isPaused);
          window.isScrollManuallyPaused = isPaused;
          if (typeof window.updatePlayPauseButtonUI === 'function') {
            window.updatePlayPauseButtonUI();
          }
          if (!isPaused && typeof window.startTeleprompterAutoScroll === 'function' && !window.teleprompterRaf) {
            window.startTeleprompterAutoScroll(true);
          } else if (isPaused && typeof window.stopTeleprompterAutoScroll === 'function') {
            window.stopTeleprompterAutoScroll();
          }
          break;
        }

        case 'select_turn': {
          const turnIndex = parseInt(payload?.turnIndex, 10);
          if (!isNaN(turnIndex) && typeof window.selectHistoryTurn === 'function') {
            window.selectHistoryTurn(turnIndex, false);
          }
          break;
        }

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

        case 'set_generation_mode': {
          const mode = payload?.mode || 'auto';
          if (typeof window.setGenerationMode === 'function') {
            window.setGenerationMode(mode, false);
          }
          break;
        }

        case 'set_style': {
          const style = payload?.style;
          if (style && typeof window.toggleBrevity === 'function') {
            window.toggleBrevity(style === 'deep' ? 'detailed' : 'concise', false);
          } else if (style && typeof window.setActiveBrevity === 'function') {
            window.setActiveBrevity(style === 'deep' ? 'detailed' : 'concise', false);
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
            window.clearActiveTurn(false);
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
      if (el) {
        el.innerHTML = '';
      }
    }
  }

  // Expose singleton instance globally
  window.PlanckRemoteController = new PlanckRemoteController();

})(window);
