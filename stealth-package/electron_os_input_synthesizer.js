/**
 * ============================================================================
 * Planck.ai Windows OS Input Synthesizer (Zero-Dependency Daemon)
 * ============================================================================
 * Synthesizes hardware mouse and keyboard events at the Windows OS level.
 * Allows the Companion Laptop to control candidate applications (VS Code,
 * Chrome, terminal, LeetCode) with zero OS driver installation and zero npm bloat.
 * ============================================================================
 */
const { spawn } = require('child_process');

class PlanckOSInputSynthesizer {
  constructor() {
    this.psProc = null;
    this.isReady = false;
    this.screenWidth = 1920;
    this.screenHeight = 1080;
    if (process.env.NODE_ENV !== 'test' && process.env.TEST !== 'true') {
      this.initProcess();
    }
  }

  /**
   * Initialize long-lived PowerShell daemon for instant (<5ms) input execution
   */
  initProcess() {
    if (process.platform !== 'win32') {
      console.log('[OS Input Synthesizer] Non-Windows OS detected. Native simulation disabled.');
      return;
    }

    try {
      this.psProc = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-Command', '-'
      ], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      // Single-line bootstrap so PowerShell -Command - never stalls on multiline here-strings
      const bootstrapScript = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        'Add-Type -AssemblyName System.Drawing;',
        `$signature = '[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);';`,
        'Add-Type -MemberDefinition $signature -Name Win32Mouse -Namespace Planck;',
        'Write-Output "PLANCK_OS_INPUT_READY";'
      ].join(' ') + '\r\n';

      this.psProc.stdin.write(bootstrapScript);

      this.psProc.stdout.on('data', (data) => {
        const text = data.toString();
        if (text.includes('PLANCK_OS_INPUT_READY')) {
          this.isReady = true;
          console.log('[OS Input Synthesizer] ✅ Windows OS input engine initialized & ready');
        }
      });

      this.psProc.stderr.on('data', (data) => {
        const errText = data.toString().trim();
        if (errText) {
          console.warn('[OS Input Synthesizer] PowerShell stderr:', errText);
        }
      });

      this.psProc.on('exit', (code) => {
        console.warn('[OS Input Synthesizer] PowerShell daemon exited. Code:', code);
        this.isReady = false;
        this.psProc = null;
      });

      this.psProc.on('error', (err) => {
        console.error('[OS Input Synthesizer] Process error:', err);
        this.isReady = false;
      });
    } catch (e) {
      console.error('[OS Input Synthesizer] Init failure:', e);
    }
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
   * Escape arbitrary text safely for Windows Forms SendKeys inside a PowerShell single-quoted string.
   * Strips control chars / newlines (preventing PowerShell stdin breakout) and escapes all SendKeys
   * metacharacters (+ ^ % ~ ( ) { } [ ]) so typed text can never trigger OS shortcuts like Ctrl+Esc.
   * @param {string} text
   * @returns {string}
   */
  escapeSendKeysText(text) {
    if (typeof text !== 'string' || !text) return '';
    // Strip ASCII control chars including CR/LF so stdin remains strictly single-line
    const cleaned = text.replace(/[\x00-\x1F\x7F]/g, '').slice(0, 2000);
    if (!cleaned) return '';
    // Escape SendKeys special metacharacters in a single pass so braces are not double-escaped
    const escapedSendKeys = cleaned.replace(/[{}^%+~()\[\]]/g, (ch) => `{${ch}}`);
    // Escape PowerShell single-quoted string delimiter
    return escapedSendKeys.replace(/'/g, "''");
  }

  /**
   * Build a strictly validated PowerShell command string for a single OS input packet.
   * Returns '' if the input is invalid or blocked.
   * @param {Object} input
   * @returns {string}
   */
  buildPsCommand(input) {
    if (!input || typeof input !== 'object') return '';
    const { action, x, y, button, text, key, ctrlKey, altKey, shiftKey } = input;

    // Map normalized (0.0000 - 1.0000) to actual host physical screen pixels
    const hasCoords = typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y);
    const targetX = hasCoords ? Math.round(Math.max(0, Math.min(1, x)) * this.screenWidth) : null;
    const targetY = hasCoords ? Math.round(Math.max(0, Math.min(1, y)) * this.screenHeight) : null;

    let psCommand = '';

    switch (action) {
      case 'mouse_move': {
        if (targetX !== null && targetY !== null) {
          psCommand = `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${targetX}, ${targetY});`;
        }
        break;
      }

      case 'mouse_down': {
        if (targetX !== null && targetY !== null) {
          psCommand += `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${targetX}, ${targetY});`;
        }
        // 0x0002 = LEFTDOWN, 0x0008 = RIGHTDOWN, 0x0020 = MIDDLEDOWN
        const flag = (button === 'right') ? 0x0008 : (button === 'middle' ? 0x0020 : 0x0002);
        psCommand += `[Planck.Win32Mouse]::mouse_event(${flag}, 0, 0, 0, 0);`;
        break;
      }

      case 'mouse_up': {
        if (targetX !== null && targetY !== null) {
          psCommand += `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${targetX}, ${targetY});`;
        }
        // 0x0004 = LEFTUP, 0x0010 = RIGHTUP, 0x0040 = MIDDLEUP
        const flag = (button === 'right') ? 0x0010 : (button === 'middle' ? 0x0040 : 0x0004);
        psCommand += `[Planck.Win32Mouse]::mouse_event(${flag}, 0, 0, 0, 0);`;
        break;
      }

      case 'mouse_wheel': {
        const rawDelta = (input.deltaY === undefined || input.deltaY === null) ? 120 : Number(input.deltaY);
        if (!Number.isFinite(rawDelta)) return '';
        const clampedDelta = Math.max(-1200, Math.min(1200, Math.round(rawDelta)));
        if (targetX !== null && targetY !== null) {
          psCommand += `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${targetX}, ${targetY});`;
        }
        // 0x0800 = MOUSEEVENTF_WHEEL
        psCommand += `[Planck.Win32Mouse]::mouse_event(0x0800, 0, 0, ${-clampedDelta}, 0);`;
        break;
      }

      case 'key_press': {
        if (typeof key !== 'string' || !key) return '';
        // Block high-risk OS shell/session escape combos (Start menu, Alt+F4, Ctrl+Alt+Del)
        if ((ctrlKey && key === 'Escape') || (altKey && key === 'F4') || (ctrlKey && altKey && key === 'Delete')) {
          return '';
        }

        let sendKeyStr = '';
        if (key === 'Enter') sendKeyStr = '{ENTER}';
        else if (key === 'Backspace') sendKeyStr = '{BACKSPACE}';
        else if (key === 'Tab') sendKeyStr = '{TAB}';
        else if (key === 'Escape') sendKeyStr = '{ESC}';
        else if (key === 'Delete') sendKeyStr = '{DELETE}';
        else if (key === 'ArrowUp') sendKeyStr = '{UP}';
        else if (key === 'ArrowDown') sendKeyStr = '{DOWN}';
        else if (key === 'ArrowLeft') sendKeyStr = '{LEFT}';
        else if (key === 'ArrowRight') sendKeyStr = '{RIGHT}';
        else if (key === 'Home') sendKeyStr = '{HOME}';
        else if (key === 'End') sendKeyStr = '{END}';
        else if (key === 'PageUp') sendKeyStr = '{PGUP}';
        else if (key === 'PageDown') sendKeyStr = '{PGDN}';
        else if (key === 'Space' || key === ' ') sendKeyStr = ' ';
        else if (key.length === 1 && !/[\x00-\x1F\x7F]/.test(key)) {
          // Escape SendKeys special characters: + ^ % ~ ( ) { } [ ]
          if (['+', '^', '%', '~', '(', ')', '{', '}', '[', ']'].includes(key)) {
            sendKeyStr = `{${key}}`;
          } else {
            sendKeyStr = key;
          }
        }

        if (sendKeyStr) {
          let prefix = '';
          if (ctrlKey) prefix += '^';
          if (shiftKey && key.length > 1) prefix += '+';
          if (altKey) prefix += '%';
          psCommand = `[System.Windows.Forms.SendKeys]::SendWait('${prefix}${sendKeyStr.replace(/'/g, "''")}');`;
        }
        break;
      }

      case 'type_string': {
        const safeText = this.escapeSendKeysText(text);
        if (safeText) {
          psCommand = `[System.Windows.Forms.SendKeys]::SendWait('${safeText}');`;
        }
        break;
      }
    }

    return psCommand;
  }

  /**
   * Execute synthetic OS input command
   * @param {Object} input 
   */
  handleInput(input) {
    if (!input) return false;
    if ((!this.psProc || !this.psProc.stdin || !this.psProc.stdin.writable) && process.platform === 'win32') {
      this.initProcess();
    }
    if (!this.psProc || !this.psProc.stdin || !this.psProc.stdin.writable) return false;
    const psCommand = this.buildPsCommand(input);
    if (psCommand) {
      try {
        this.psProc.stdin.write(psCommand + '\r\n');
        return true;
      } catch (err) {
        console.error('[OS Input Synthesizer] Stdin write error:', err);
      }
    }
    return false;
  }

  /**
   * Terminate persistent process cleanly
   */
  destroy() {
    if (this.psProc) {
      try {
        this.psProc.stdin.end();
        this.psProc.kill();
      } catch (e) {}
      this.psProc = null;
      this.isReady = false;
    }
  }
}

module.exports = new PlanckOSInputSynthesizer();
