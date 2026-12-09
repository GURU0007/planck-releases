/**
 * ============================================================================
 * Planck.ai macOS OS Input Synthesizer (Native AppleScript / JXA Bridge)
 * ============================================================================
 * Synthesizes hardware mouse and keyboard events at the macOS OS level.
 * Allows the Companion Laptop to control candidate applications on Mac (VS Code,
 * Chrome, terminal, LeetCode) with zero compilation or native addon dependencies.
 * ============================================================================
 */
const { execFile } = require('child_process');

class PlanckMacOSInputSynthesizer {
  constructor() {
    this.screenWidth = 1920;
    this.screenHeight = 1080;
    this.isReady = (process.platform === 'darwin');
  }

  /**
   * Set target physical screen resolution
   * @param {number} width 
   * @param {number} height 
   */
  setScreenBounds(width, height) {
    if (
      typeof width === 'number' && Number.isFinite(width) && width > 0 && width <= 16384 &&
      typeof height === 'number' && Number.isFinite(height) && height > 0 && height <= 16384
    ) {
      this.screenWidth = Math.round(width);
      this.screenHeight = Math.round(height);
    }
  }

  /**
   * Escape text safely for an AppleScript double-quoted string literal (no shell involved).
   * @param {string} text
   * @returns {string}
   */
  escapeAppleScriptText(text) {
    if (typeof text !== 'string' || !text) return '';
    const cleaned = text.replace(/[\x00-\x1F\x7F]/g, '').slice(0, 2000);
    if (!cleaned) return '';
    return cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  /**
   * Build safe execFile command specification (never invokes /bin/sh).
   * @param {Object} input
   * @returns {{bin: string, args: string[]}|null}
   */
  buildExecutionSpec(input) {
    if (!input || typeof input !== 'object') return null;
    const { action, x, y, button, text, key, ctrlKey, altKey, shiftKey, metaKey } = input;

    const hasCoords = typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y);
    const targetX = hasCoords ? Math.round(Math.max(0, Math.min(1, x)) * this.screenWidth) : null;
    const targetY = hasCoords ? Math.round(Math.max(0, Math.min(1, y)) * this.screenHeight) : null;

    switch (action) {
      case 'mouse_move':
      case 'mouse_down':
      case 'mouse_up': {
        if (targetX !== null && targetY !== null) {
          const btn = (button === 'right')
            ? '$.kCGMouseButtonRight'
            : (button === 'middle' ? '$.kCGMouseButtonCenter' : '$.kCGMouseButtonLeft');
          let eventType = '$.kCGEventMouseMoved';
          if (action === 'mouse_down') {
            eventType = (button === 'right')
              ? '$.kCGEventRightMouseDown'
              : (button === 'middle' ? '$.kCGEventOtherMouseDown' : '$.kCGEventLeftMouseDown');
          } else if (action === 'mouse_up') {
            eventType = (button === 'right')
              ? '$.kCGEventRightMouseUp'
              : (button === 'middle' ? '$.kCGEventOtherMouseUp' : '$.kCGEventLeftMouseUp');
          }
          const jxa = `ObjC.import('CoreGraphics'); var p = {x: ${targetX}, y: ${targetY}}; $.CGWarpMouseCursorPosition(p); $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, ${eventType}, p, ${btn}));`;
          return {
            bin: 'osascript',
            args: ['-l', 'JavaScript', '-e', jxa]
          };
        }
        return null;
      }

      case 'mouse_wheel': {
        const rawDelta = (input.deltaY === undefined || input.deltaY === null) ? 120 : Number(input.deltaY);
        if (!Number.isFinite(rawDelta)) return null;
        const scrollLines = rawDelta > 0 ? -3 : 3;
        const moveCode = (targetX !== null && targetY !== null)
          ? `var p = {x: ${targetX}, y: ${targetY}}; $.CGWarpMouseCursorPosition(p); `
          : '';
        return {
          bin: 'osascript',
          args: ['-l', 'JavaScript', '-e', `ObjC.import('CoreGraphics'); ${moveCode}$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, ${scrollLines}));`]
        };
      }

      case 'key_press': {
        if (typeof key !== 'string' || !key) return null;
        if ((ctrlKey && key === 'Escape') || (altKey && key === 'F4') || (ctrlKey && altKey && key === 'Delete')) {
          return null;
        }
        const keyCodes = {
          Enter: 36,
          Backspace: 51,
          Tab: 48,
          Escape: 53,
          Delete: 117,
          Space: 49,
          ArrowUp: 126,
          ArrowDown: 125,
          ArrowLeft: 123,
          ArrowRight: 124,
          Home: 115,
          End: 119,
          PageUp: 116,
          PageDown: 121
        };
        if (Object.prototype.hasOwnProperty.call(keyCodes, key)) {
          return { bin: 'osascript', args: ['-e', `tell application "System Events" to key code ${keyCodes[key]}`] };
        }
        if (key.length === 1 && !/[\x00-\x1F\x7F]/.test(key)) {
          const safeKey = this.escapeAppleScriptText(key);
          let modifierStr = '';
          const modifiers = [];
          if (metaKey || ctrlKey) modifiers.push('command down');
          if (altKey) modifiers.push('option down');
          if (shiftKey) modifiers.push('shift down');
          if (modifiers.length > 0) {
            modifierStr = ` using {${modifiers.join(', ')}}`;
          }
          return {
            bin: 'osascript',
            args: ['-e', `tell application "System Events" to keystroke "${safeKey}"${modifierStr}`]
          };
        }
        return null;
      }

      case 'type_string': {
        const safeText = this.escapeAppleScriptText(text);
        if (safeText) {
          return {
            bin: 'osascript',
            args: ['-e', `tell application "System Events" to keystroke "${safeText}"`]
          };
        }
        return null;
      }
    }

    return null;
  }

  /**
   * Execute synthetic OS input command on macOS
   * @param {Object} input 
   */
  handleInput(input) {
    if (!input || process.platform !== 'darwin') return false;
    const spec = this.buildExecutionSpec(input);
    if (!spec) return false;

    execFile(spec.bin, spec.args, (err) => {
      if (err && !err.message.includes('System Events')) {
        console.warn('[macOS Input Synthesizer] Execution notice:', err.message);
      }
    });
    return true;
  }

  destroy() {
    this.isReady = false;
  }
}

module.exports = new PlanckMacOSInputSynthesizer();
