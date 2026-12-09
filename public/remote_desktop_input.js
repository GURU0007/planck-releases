/**
 * ============================================================================
 * Planck.ai Remote Desktop Input (Loosely Coupled Module)
 * ============================================================================
 * Captures 1:1 hardware mouse and keyboard interactions from the companion
 * laptop when focusing on the candidate's live video stream.
 *
 * Runs 100% inside WebRTC DataChannel (sub-30ms) with WebSocket fallback.
 * Zero OS driver injection, zero extra ports, zero proctoring detection.
 * ============================================================================
 */
(function(window) {
  'use strict';

  class PlanckRemoteDesktopInput {
    constructor() {
      this.isEnabled = false;
      this.videoEl = null;
      this.dataChannel = null;
      this.ws = null;
      this.lastMoveTime = 0;
      this.moveThrottleMs = 25; // 40 FPS cursor tracking
      this.hostScreenWidth = 1920;
      this.hostScreenHeight = 1080;
      this._activeMouseButton = null;

      // Bound event listeners for clean teardown
      this._onMouseDown = this.handleMouseDown.bind(this);
      this._onMouseUp = this.handleMouseUp.bind(this);
      this._onWindowMouseUp = this.handleWindowMouseUp.bind(this);
      this._onMouseMove = this.handleMouseMove.bind(this);
      this._onContextMenu = this.handleContextMenu.bind(this);
      this._onWheel = this.handleWheel.bind(this);
      this._onKeyDown = this.handleKeyDown.bind(this);
    }

    /**
     * Attach WebRTC DataChannel or WebSocket transport
     * @param {RTCDataChannel|WebSocket} transport 
     */
    attachTransport(transport) {
      if (!transport) return;
      if (typeof transport.send === 'function') {
        if (transport instanceof WebSocket || transport.url) {
          this.ws = transport;
        } else {
          this.dataChannel = transport;
        }
      }
    }

    /**
     * Send OS input event packet over fastest available channel
     * @param {Object} packet 
     */
    sendInput(packet) {
      if (!packet) return false;
      const payload = JSON.stringify({
        type: 'os_remote_input',
        data: packet,
        timestamp: Date.now()
      });

      // Prefer low-latency WebRTC DataChannel
      if (this.dataChannel && this.dataChannel.readyState === 'open') {
        try {
          this.dataChannel.send(payload);
          return true;
        } catch (e) {}
      }

      // Fallback to WebSocket
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(payload);
          return true;
        } catch (e) {}
      }

      return false;
    }

    /**
     * Calculate normalized coordinates (0.000 to 1.000) inside letterboxed video
     * @param {MouseEvent} e 
     * @returns {{normX: number, normY: number}|null}
     */
    getNormalizedCoordinates(e, clampToBounds = false) {
      if (!this.videoEl) return null;
      const rect = this.videoEl.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;

      // Calculate actual rendered video dimensions inside letterboxed video container
      const videoRatio = (this.videoEl.videoWidth && this.videoEl.videoHeight)
        ? this.videoEl.videoWidth / this.videoEl.videoHeight
        : 16 / 9;
      const elementRatio = rect.width / rect.height;

      let renderedWidth = rect.width;
      let renderedHeight = rect.height;
      let offsetX = 0;
      let offsetY = 0;

      if (elementRatio > videoRatio) {
        // Element is wider than video (pillarbox: black bars on left and right)
        renderedWidth = rect.height * videoRatio;
        offsetX = (rect.width - renderedWidth) / 2;
      } else {
        // Element is taller than video (letterbox: black bars on top and bottom)
        renderedHeight = rect.width / videoRatio;
        offsetY = (rect.height - renderedHeight) / 2;
      }

      const clientX = e.clientX - rect.left - offsetX;
      const clientY = e.clientY - rect.top - offsetY;

      // Click outside rendered video area (on black letterbox bars)
      if (!clampToBounds && (clientX < 0 || clientX > renderedWidth || clientY < 0 || clientY > renderedHeight)) {
        return null;
      }

      const normX = Math.max(0, Math.min(1, clientX / renderedWidth));
      const normY = Math.max(0, Math.min(1, clientY / renderedHeight));

      return {
        normX: Number(normX.toFixed(4)),
        normY: Number(normY.toFixed(4))
      };
    }

    /**
     * Enable or disable remote OS control on video element
     * @param {boolean} enable 
     * @param {HTMLVideoElement|string} [videoElement] 
     */
    toggleRemoteControl(enable, videoElement) {
      this.isEnabled = (typeof enable === 'boolean') ? enable : !this.isEnabled;

      if (videoElement) {
        this.videoEl = (typeof videoElement === 'string')
          ? document.getElementById(videoElement)
          : videoElement;
      } else if (!this.videoEl) {
        this.videoEl = document.getElementById('p2pInlineVideo');
      }

      const toggleBtn = document.getElementById('p2pRemoteControlToggleBtn');
      const toggleIcon = document.getElementById('p2pRemoteControlToggleIcon');
      const toggleText = document.getElementById('p2pRemoteControlToggleText');

      if (this.isEnabled) {
        if (this.videoEl) {
          this.videoEl.addEventListener('mousedown', this._onMouseDown);
          this.videoEl.addEventListener('mouseup', this._onMouseUp);
          this.videoEl.addEventListener('mousemove', this._onMouseMove);
          this.videoEl.addEventListener('contextmenu', this._onContextMenu);
          this.videoEl.addEventListener('wheel', this._onWheel, { passive: false });
          window.addEventListener('mouseup', this._onWindowMouseUp);
          window.addEventListener('keydown', this._onKeyDown);
          this.videoEl.style.cursor = 'crosshair';
          this.videoEl.title = 'Remote Control Active: Click and type directly into candidate PC';
        }
        if (toggleBtn) {
          toggleBtn.className = 'text-[11px] sm:text-xs bg-cyan-600 hover:bg-cyan-500 active:scale-95 text-white font-bold px-1.5 sm:px-2.5 py-1.5 sm:py-1 rounded-lg border border-cyan-400 shadow-md shadow-cyan-600/30 transition cursor-pointer flex items-center justify-center gap-1 whitespace-nowrap shrink-0';
          // Release button focus so Space / Enter keystrokes go to the remote PC instead of toggling Control off
          if (typeof toggleBtn.blur === 'function') toggleBtn.blur();
        }
        if (toggleIcon) toggleIcon.textContent = '🎮';
        if (toggleText) toggleText.textContent = 'Active';
        console.log('[Remote Desktop] 🎮 Remote Control Mode: ACTIVATED');
      } else {
        if (this.videoEl) {
          this.videoEl.removeEventListener('mousedown', this._onMouseDown);
          this.videoEl.removeEventListener('mouseup', this._onMouseUp);
          this.videoEl.removeEventListener('mousemove', this._onMouseMove);
          this.videoEl.removeEventListener('contextmenu', this._onContextMenu);
          this.videoEl.removeEventListener('wheel', this._onWheel);
          this.videoEl.style.cursor = 'default';
          this.videoEl.title = '';
        }
        window.removeEventListener('mouseup', this._onWindowMouseUp);
        window.removeEventListener('keydown', this._onKeyDown);
        this._activeMouseButton = null;
        if (toggleBtn) {
          toggleBtn.className = 'text-[11px] sm:text-xs bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-300 hover:text-white font-bold px-1.5 sm:px-2.5 py-1.5 sm:py-1 rounded-lg border border-slate-700/60 transition cursor-pointer flex items-center justify-center gap-1 whitespace-nowrap shrink-0';
        }
        if (toggleIcon) toggleIcon.textContent = '🖱️';
        if (toggleText) toggleText.textContent = 'Control';
        console.log('[Remote Desktop] 🖱️ Remote Control Mode: DEACTIVATED');
      }
      return this.isEnabled;
    }

    // =========================================================================
    // EVENT HANDLERS
    // =========================================================================

    handleMouseDown(e) {
      if (!this.isEnabled) return;
      const coords = this.getNormalizedCoordinates(e);
      if (!coords) return;
      e.preventDefault();

      const button = (e.button === 2) ? 'right' : (e.button === 1 ? 'middle' : 'left');
      this._activeMouseButton = button;
      this.sendInput({
        action: 'mouse_down',
        button,
        x: coords.normX,
        y: coords.normY
      });
    }

    handleMouseUp(e) {
      if (!this.isEnabled) return;
      const button = (e.button === 2) ? 'right' : (e.button === 1 ? 'middle' : 'left');
      const coords = this.getNormalizedCoordinates(e, this._activeMouseButton === button);
      this._activeMouseButton = null;
      if (!coords) return;

      this.sendInput({
        action: 'mouse_up',
        button,
        x: coords.normX,
        y: coords.normY
      });
    }

    handleWindowMouseUp(e) {
      if (!this.isEnabled || !this._activeMouseButton) return;
      if (this.videoEl && e.target === this.videoEl) return;
      const button = this._activeMouseButton;
      this._activeMouseButton = null;
      const coords = this.getNormalizedCoordinates(e, true);
      if (!coords) return;

      this.sendInput({
        action: 'mouse_up',
        button,
        x: coords.normX,
        y: coords.normY
      });
    }

    handleMouseMove(e) {
      if (!this.isEnabled) return;
      const now = performance.now();
      if (now - this.lastMoveTime < this.moveThrottleMs) return;
      this.lastMoveTime = now;

      const coords = this.getNormalizedCoordinates(e);
      if (!coords) return;

      this.sendInput({
        action: 'mouse_move',
        x: coords.normX,
        y: coords.normY
      });
    }

    handleContextMenu(e) {
      if (!this.isEnabled) return;
      e.preventDefault(); // Suppress companion local browser context menu!
    }

    handleWheel(e) {
      if (!this.isEnabled) return;
      e.preventDefault();
      const coords = this.getNormalizedCoordinates(e);
      this.sendInput({
        action: 'mouse_wheel',
        deltaY: e.deltaY > 0 ? 120 : -120,
        x: coords ? coords.normX : undefined,
        y: coords ? coords.normY : undefined
      });
    }

    handleKeyDown(e) {
      if (!this.isEnabled) return;

      // Do not capture keystrokes if typing inside an active companion input field
      const activeTag = (document.activeElement && document.activeElement.tagName)
        ? document.activeElement.tagName.toLowerCase()
        : '';
      if (activeTag === 'input' || activeTag === 'textarea') return;

      // Capture special code-editing shortcuts
      const allowedKeys = [
        'Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowUp', 'ArrowDown',
        'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space'
      ];

      const isModifierCombo = e.ctrlKey || e.metaKey || e.altKey;
      const isAllowedKey = allowedKeys.includes(e.key);
      const isChar = e.key && e.key.length === 1;

      if (!isModifierCombo && !isAllowedKey && !isChar) return;

      // Stop browser default action for navigation/activation keys & common editor shortcuts
      const preventKeys = [
        'Tab', 'Backspace', ' ', 'Space', 'Enter',
        'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
        'Home', 'End', 'PageUp', 'PageDown'
      ];
      const lowerKey = (e.key && e.key.length === 1) ? e.key.toLowerCase() : e.key;
      const isEditorCombo = (e.ctrlKey || e.metaKey) && ['a', 'c', 'v', 'x', 'z', 'y', 's', 'f'].includes(lowerKey);
      if (preventKeys.includes(e.key) || isEditorCombo) {
        e.preventDefault();
      }

      // Normalize single-char key under Ctrl/Alt when Shift is off so CapsLock doesn't send ^A (Ctrl+Shift+A)
      let outKey = e.key;
      if ((e.ctrlKey || e.altKey) && !e.shiftKey && outKey && outKey.length === 1) {
        outKey = outKey.toLowerCase();
      }

      this.sendInput({
        action: 'key_press',
        key: outKey,
        code: e.code,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey
      });
    }

    /**
     * Send arbitrary code block or typed text string directly to candidate PC
     * @param {string} text 
     */
    sendText(text) {
      if (!text) return false;
      return this.sendInput({
        action: 'type_string',
        text: text
      });
    }
  }

  // Expose singleton instance globally
  window.PlanckRemoteDesktopInput = new PlanckRemoteDesktopInput();

})(window);
