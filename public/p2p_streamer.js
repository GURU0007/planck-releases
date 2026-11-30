/**
 * planck.ai — Isolated P2P WebRTC Desktop Companion Streamer
 * 
 * Provides silent, hardware-accelerated 1080p 15 FPS screen streaming
 * directly between Candidate (Host) and Spectator (Helper) with zero server bandwidth cost.
 * Fully isolated: Can be toggled or removed without impacting voice/transcription engines.
 */

(function (window) {
  'use strict';

  const RTC_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
      {
        urls: [
          'turn:openrelay.metered.ca:80',
          'turn:openrelay.metered.ca:443',
          'turn:openrelay.metered.ca:443?transport=tcp'
        ],
        username: 'openrelayproject',
        credential: 'openrelayproject'
      }
    ],
    iceCandidatePoolSize: 2
  };

  class PlanckP2PStreamer {
    constructor() {
      this.isExplicitSpectator = new URLSearchParams(window.location.search).get('spectator') === 'true';
      this.isElectronHost = Boolean(
        window._isElectronStealthApp ||
        (document.documentElement && document.documentElement.classList.contains('is-stealth-app')) ||
        (window.navigator && window.navigator.userAgent && window.navigator.userAgent.toLowerCase().includes('electron')) ||
        window.location.search.includes('stealth') ||
        window.location.search.includes('app=stealth')
      );
      this.isWatching = false;
      this.ws = null;
      this.activeHostStream = null;
      this.peerConnections = new Map(); // specId -> RTCPeerConnection (Host mode)
      this.pendingHostCandidates = new Map(); // specId -> Array<candidate> (Host candidate queue)
      this.spectatorPeer = null;         // RTCPeerConnection (Viewer mode)
      this.pendingViewerCandidates = []; // Array<candidate> (Viewer candidate queue)
      this.reconnectTimer = null;
      this.videoElement = null;
    }

    /**
     * Bind to active WebSocket connection
     * @param {WebSocket} ws 
     */
    attachWebSocket(ws) {
      if (!ws) return;
      this.ws = ws;
      console.log(`[P2P Streamer] Attached to WebSocket (Electron Host: ${this.isElectronHost}, Explicit Spectator: ${this.isExplicitSpectator})`);

      if (window.PlanckRemoteController) {
        window.PlanckRemoteController.attachWebSocket(ws);
      }
      if (window.PlanckRemoteDesktopInput) {
        window.PlanckRemoteDesktopInput.attachTransport(ws);
      }

      // If user arrived with explicit ?spectator=true URL, open inline viewer automatically
      if (this.isExplicitSpectator) {
        setTimeout(() => this.toggleWatchScreen(true), 300);
      }
    }

    /**
     * Toggle the inline Live Screen Viewer directly inside the HUD
     * @param {boolean|undefined} forceState
     */
    toggleWatchScreen(forceState) {
      const viewer = document.getElementById('p2pInlineViewer');
      const toggleBtn = document.getElementById('p2pWatchScreenBtn');
      const mobileToggleBtn = document.getElementById('mobileWatchScreenBtn');
      if (!viewer) return;

      const shouldOpen = typeof forceState === 'boolean' ? forceState : viewer.classList.contains('hidden');

      if (shouldOpen) {
        viewer.classList.remove('hidden');
        this.isWatching = true;
        this.videoElement = document.getElementById('p2pInlineVideo');

        if (toggleBtn) {
          toggleBtn.classList.remove('bg-slate-900', 'text-slate-300', 'border-slate-700/80');
          toggleBtn.classList.add('bg-cyan-600', 'text-white', 'border-cyan-400', 'shadow-md', 'shadow-cyan-600/30');
        }
        if (mobileToggleBtn) {
          mobileToggleBtn.classList.remove('bg-slate-900', 'text-slate-300', 'border-slate-800');
          mobileToggleBtn.classList.add('bg-cyan-600', 'text-white', 'border-cyan-400', 'shadow-md', 'shadow-cyan-600/30');
        }

        if (window.PlanckRemoteController) {
          window.PlanckRemoteController.renderCompanionDeck('remoteCompanionDeckContainer');
        }

        this.initiateSpectatorConnection();
      } else {
        viewer.classList.add('hidden');
        this.isWatching = false;

        if (toggleBtn) {
          toggleBtn.classList.remove('bg-cyan-600', 'text-white', 'border-cyan-400', 'shadow-md', 'shadow-cyan-600/30');
          toggleBtn.classList.add('bg-slate-900', 'text-slate-300', 'border-slate-700/80');
        }
        if (mobileToggleBtn) {
          mobileToggleBtn.classList.remove('bg-cyan-600', 'text-white', 'border-cyan-400', 'shadow-md', 'shadow-cyan-600/30');
          mobileToggleBtn.classList.add('bg-slate-900', 'text-slate-300', 'border-slate-800');
        }

        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        if (this.spectatorPeer) {
          try { this.spectatorPeer.close(); } catch (e) {}
          this.spectatorPeer = null;
        }

        if (this.videoElement) {
          this.videoElement.srcObject = null;
        }
      }
    }

    /**
     * Dispatch incoming WS message to P2P subsystem
     * @param {Object} msg 
     */
    handleMessage(msg) {
      if (!msg || !msg.type) return;

      // Check if this client is running inside the candidate Stealth App
      const isStealthHost = window._isElectronStealthApp ||
        (document.documentElement && document.documentElement.classList.contains('is-stealth-app')) ||
        (window.navigator && window.navigator.userAgent && window.navigator.userAgent.toLowerCase().includes('electron')) ||
        (window.location && window.location.search && (window.location.search.includes('stealth') || window.location.search.includes('app=stealth')));

      // Handle Host (candidate screen provider) events ONLY if this client is the Stealth App Host!
      // Web browser HUD / companion viewers are strictly listeners and must NEVER prompt screen share
      if (isStealthHost && !this.isWatching) {
        this.handleHostMessage(msg);
      }

      // Handle Viewer (spectator) events if in watching mode
      if (this.isWatching || this.isExplicitSpectator) {
        this.handleSpectatorMessage(msg);
      }
    }

    // =========================================================================
    // HOST (CANDIDATE) LOGIC — Silent Desktop Provider
    // =========================================================================

    async handleHostMessage(msg) {
      if (msg.type === 'os_remote_input') {
        const inputData = msg.data;
        if (inputData) {
          // Injected via Document Title bridge directly into Electron OS Synthesizer
          document.title = '__OS_INPUT__:' + encodeURIComponent(JSON.stringify(inputData));
        }
        return;
      }

      if (msg.type === 'copilot_remote_command') {
        if (window.PlanckRemoteController) {
          window.PlanckRemoteController.handleIncomingCommand(msg);
        }
        return;
      }

      // 1. Spectator count changed
      if (msg.type === 'spectator_count') {
        const count = msg.count || 0;
        if (count === 0) {
          this.stopHostStream();
        }
        if (msg.disconnectedSpectatorId) {
          const pc = this.peerConnections.get(msg.disconnectedSpectatorId);
          if (pc) {
            pc.close();
            this.peerConnections.delete(msg.disconnectedSpectatorId);
          }
        }
      }

      // Check if session capture has been started by candidate clicking [Start]
      const isCapturing = Boolean(
        window.isCapturingAudio ||
        window.isHostCapturing ||
        (this.ws && this.ws.url && this.ws.url.includes('/ws?sampleRate'))
      );

      // 2. Incoming WebRTC signal from a spectator
      if (msg.type === 'p2p_signal' && msg.fromSpectatorId && msg.data) {
        if (!isCapturing && !isStealthHost) {
          console.warn('[P2P Host] Rejecting stream request: Candidate has not clicked [Start] yet.');
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
              type: 'p2p_signal',
              toSpectatorId: msg.fromSpectatorId,
              data: {
                type: 'p2p_session_inactive',
                message: 'Waiting for candidate to click [Start] on Stealth App.'
              }
            }));
          }
          return;
        }
        await this.processHostSignal(msg.fromSpectatorId, msg.data);
      }

      // 3. Remote trigger to snap & solve code from spectator
      if (msg.type === 'p2p_remote_snap') {
        if (!isCapturing && !isStealthHost) {
          console.warn('[P2P Host] Remote snap blocked: Candidate has not clicked [Start].');
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
              type: 'p2p_signal',
              toSpectatorId: msg.fromSpectatorId,
              data: {
                type: 'p2p_session_inactive',
                message: 'Session is paused. Click [Start] on the Stealth App to solve code.'
              }
            }));
          }
          return;
        }
        console.log('[P2P Host] Remote snap request received from spectator:', msg.fromSpectatorId);
        if (window.PlanckCodeSnapper && typeof window.PlanckCodeSnapper.snap === 'function') {
          window.PlanckCodeSnapper.snap();
        }
      }
    }

    /**
     * Broadcast live session state to spectators
     * @param {boolean} active 
     */
    notifySessionState(active) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      console.log(`[P2P Host] Broadcasting session state: ${active ? 'active' : 'inactive'}`);
      if (active) {
        this.ws.send(JSON.stringify({
          type: 'p2p_signal',
          data: {
            type: 'p2p_session_active'
          }
        }));
      } else {
        this.ws.send(JSON.stringify({
          type: 'p2p_signal',
          data: {
            type: 'p2p_session_inactive',
            message: 'Session is paused. Click [Start] on the Stealth App to resume.'
          }
        }));
      }
    }

    async getOrCreateHostStream() {
      // 1. Highest priority: Instantly reuse candidate's active capture stream acquired on [Start] click!
      const activeCapture = window._planck_liveAudioStream;
      if (activeCapture && activeCapture.getVideoTracks().length > 0 && activeCapture.getVideoTracks()[0].readyState === 'live') {
        activeCapture.getVideoTracks().forEach(vt => { vt.enabled = true; });
        this.activeHostStream = activeCapture;
        console.log('[P2P Host] Reusing active candidate screen & loopback audio capture stream.');
        return this.activeHostStream;
      }

      if (this.activeHostStream && this.activeHostStream.getVideoTracks().length > 0 && this.activeHostStream.getVideoTracks()[0].readyState === 'live') {
        return this.activeHostStream;
      }

      try {
        // Request desktop & loopback audio stream from Electron (silent, no browser prompts due to setDisplayMediaRequestHandler)
        this.activeHostStream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            frameRate: { ideal: 15, max: 20 },
            cursor: 'always'
          },
          audio: true
        });

        // Listen for track end (e.g. user manually stops sharing)
        this.activeHostStream.getVideoTracks()[0].onended = () => {
          this.stopHostStream();
        };

        return this.activeHostStream;
      } catch (err) {
        console.warn('[P2P Host] Unable to acquire desktop stream:', err.message);
        return null;
      }
    }

    stopHostStream() {
      // Only stop tracks if they were created exclusively by p2p streamer, NOT the main liveAudioStream!
      if (this.activeHostStream && this.activeHostStream !== window._planck_liveAudioStream) {
        this.activeHostStream.getTracks().forEach(t => {
          try { t.stop(); } catch (e) {}
        });
      }
      this.activeHostStream = null;
      console.log('[P2P Host] Active screen stream stopped (zero spectators).');
      this.peerConnections.forEach(pc => {
        try { pc.close(); } catch (e) {}
      });
      this.peerConnections.clear();
    }

    async processHostSignal(spectatorId, data) {
      if (data.type === 'offer') {
        console.log('[P2P Host] Received WebRTC offer from spectator:', spectatorId);
        const stream = await this.getOrCreateHostStream();
        if (!stream) {
          console.warn('[P2P Host] Failed to start screen stream for offer');
          return;
        }

        let pc = this.peerConnections.get(spectatorId);
        if (pc) {
          pc.close();
        }

        pc = new RTCPeerConnection(RTC_CONFIG);
        this.peerConnections.set(spectatorId, pc);

        // Explicitly add video tracks first (matching transceiver 0 'video'), then audio tracks (transceiver 1 'audio')
        const videoTracks = stream.getVideoTracks();
        const audioTracks = stream.getAudioTracks();
        videoTracks.forEach(track => {
          track.enabled = true;
          pc.addTrack(track, stream);
        });
        audioTracks.forEach(track => {
          track.enabled = true;
          pc.addTrack(track, stream);
        });

        pc.onicecandidate = (event) => {
          if (event.candidate && this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
              type: 'p2p_signal',
              toSpectatorId: spectatorId,
              data: { type: 'candidate', candidate: event.candidate }
            }));
          }
        };

        pc.onconnectionstatechange = () => {
          console.log(`[P2P Host] Peer state with ${spectatorId}:`, pc.connectionState);
          if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            pc.close();
            this.peerConnections.delete(spectatorId);
            this.pendingHostCandidates.delete(spectatorId);
          }
        };

        await pc.setRemoteDescription(new RTCSessionDescription(data));

        // Flush any candidates that arrived while screen stream was initializing
        const queued = this.pendingHostCandidates.get(spectatorId) || [];
        for (const cand of queued) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch (e) {}
        }
        this.pendingHostCandidates.delete(spectatorId);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({
            type: 'p2p_signal',
            toSpectatorId: spectatorId,
            data: pc.localDescription
          }));
        }
      } else if (data.type === 'candidate' && data.candidate) {
        const pc = this.peerConnections.get(spectatorId);
        if (pc && pc.remoteDescription) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
          } catch (e) {
            console.warn('[P2P Host] Error adding ICE candidate:', e.message);
          }
        } else {
          // Queue candidate for when setRemoteDescription completes
          if (!this.pendingHostCandidates.has(spectatorId)) {
            this.pendingHostCandidates.set(spectatorId, []);
          }
          this.pendingHostCandidates.get(spectatorId).push(data.candidate);
        }
      }
    }

    // =========================================================================
    // VIEWER (SPECTATOR) LOGIC — Inline HUD Screen Player & Remote Snapper
    // =========================================================================

    async handleSpectatorMessage(msg) {
      if (msg.type === 'copilot_remote_command') {
        if (window.PlanckRemoteController) {
          window.PlanckRemoteController.handleIncomingCommand(msg);
        }
        return;
      }

      if (msg.type === 'host_status') {
        const isHostActive = Boolean(msg.active);
        console.log('[P2P Viewer] Host status broadcast received:', isHostActive);
        if (window.PlanckRemoteController) {
          window.PlanckRemoteController.setCaptureState(isHostActive);
        }
        const snapBtn = document.getElementById('p2pInlineSnapBtn');
        if (isHostActive) {
          if (snapBtn) {
            snapBtn.disabled = false;
            snapBtn.classList.remove('opacity-50', 'cursor-not-allowed');
          }
          if (this.isWatching) {
            this.updateStatus('Candidate Started! Connecting...', 'emerald');
            const placeholder = document.getElementById('p2pInlinePlaceholder');
            if (placeholder) placeholder.classList.add('hidden');
            setTimeout(() => this.initiateSpectatorConnection(), 300);
          }
        } else {
          this.updateStatus('Session Inactive (Start Required)', 'amber');
          const placeholder = document.getElementById('p2pInlinePlaceholder');
          if (placeholder) {
            placeholder.classList.remove('hidden');
            placeholder.innerHTML = `
              <div class="flex flex-col items-center justify-center p-3 text-center">
                <span class="text-2xl mb-1">⏸️</span>
                <span class="text-xs font-bold text-amber-300">Candidate Session Inactive</span>
                <span class="text-[10px] text-slate-300 max-w-xs mt-1">Waiting for candidate to click <strong class="text-emerald-400">[Start]</strong> on their Stealth PC to begin live screen and audio sync.</span>
                <button onclick="if(window.PlanckRemoteController) window.PlanckRemoteController.toggleCapture(true);" class="mt-2 text-xs bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold px-3 py-1.5 rounded-lg shadow-md transition cursor-pointer flex items-center gap-1.5">
                  <span>🎙️</span>
                  <span>Start Candidate PC</span>
                </button>
              </div>
            `;
          }
          if (snapBtn) {
            snapBtn.disabled = true;
            snapBtn.classList.add('opacity-50', 'cursor-not-allowed');
          }
          if (this.spectatorPeer) {
            try { this.spectatorPeer.close(); } catch (e) {}
            this.spectatorPeer = null;
          }
        }
        return;
      }

      if (msg.type === 'p2p_session_active') {
        console.log('[P2P Viewer] Candidate clicked Start! Session is active.');
        if (window.PlanckRemoteController) {
          window.PlanckRemoteController.setCaptureState(true);
        }
        const snapBtn = document.getElementById('p2pInlineSnapBtn');
        if (snapBtn) {
          snapBtn.disabled = false;
          snapBtn.classList.remove('opacity-50', 'cursor-not-allowed');
        }
        const placeholder = document.getElementById('p2pInlinePlaceholder');
        if (placeholder) placeholder.classList.add('hidden');
        if (this.isWatching) {
          this.updateStatus('Candidate Started! Connecting...', 'emerald');
          setTimeout(() => this.initiateSpectatorConnection(), 300);
        }
        return;
      }

      if (msg.type === 'session_init' || msg.type === 'spectator_count') {
        if (msg.type === 'session_init') {
          if (msg.hostActive === true) {
            console.log('[P2P Viewer] session_init: Host is already active!');
            if (window.PlanckRemoteController) {
              window.PlanckRemoteController.setCaptureState(true);
            }
            const snapBtn = document.getElementById('p2pInlineSnapBtn');
            if (snapBtn) {
              snapBtn.disabled = false;
              snapBtn.classList.remove('opacity-50', 'cursor-not-allowed');
            }
            const placeholder = document.getElementById('p2pInlinePlaceholder');
            if (placeholder) placeholder.classList.add('hidden');
            if (this.isWatching) {
              this.updateStatus('Candidate Active! Connecting...', 'emerald');
              setTimeout(() => this.initiateSpectatorConnection(), 200);
            }
            return;
          } else if (this.isWatching) {
            this.updateStatus('Session Inactive (Start Required)', 'amber');
            const placeholder = document.getElementById('p2pInlinePlaceholder');
            if (placeholder) {
              placeholder.classList.remove('hidden');
              placeholder.innerHTML = `
                <div class="flex flex-col items-center justify-center p-3 text-center">
                  <span class="text-2xl mb-1">⏸️</span>
                  <span class="text-xs font-bold text-amber-300">Candidate Session Inactive</span>
                  <span class="text-[10px] text-slate-300 max-w-xs mt-1">Waiting for candidate to click <strong class="text-emerald-400">[Start]</strong> on their Stealth PC to begin live screen and audio sync.</span>
                </div>
              `;
            }
            const snapBtn = document.getElementById('p2pInlineSnapBtn');
            if (snapBtn) {
              snapBtn.disabled = true;
              snapBtn.classList.add('opacity-50', 'cursor-not-allowed');
            }
            return;
          }
        }

        const count = msg.count || 1;
        if (this.isWatching && msg.type === 'spectator_count') {
          if (count <= 1) {
            this.updateStatus('Waiting for Candidate PC...', 'amber');
            const placeholder = document.getElementById('p2pInlinePlaceholder');
            if (placeholder) {
              placeholder.classList.remove('hidden');
              placeholder.innerHTML = `
                <svg class="w-8 h-8 text-amber-400/80 mb-1" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
                <span class="text-xs font-bold text-amber-300">Candidate Laptop Not Connected</span>
                <span class="text-[10px] text-slate-400 max-w-xs text-center">Open Planck Desktop App on your candidate laptop:</span>
                <div class="mt-2 flex items-center gap-2">
                  <a href="/download/desktop-mac" class="text-[11px] bg-slate-800 hover:bg-slate-700 text-white font-semibold px-2.5 py-1 rounded-lg border border-slate-700 flex items-center gap-1 transition" title="Download for macOS (.dmg)">
                    <span>🍏</span><span>macOS .dmg</span>
                  </a>
                  <a href="/download/desktop-exe" download="Planck-Desktop-Setup.exe" class="text-[11px] bg-emerald-700 hover:bg-emerald-600 text-white font-bold px-2.5 py-1 rounded-lg border border-emerald-500 shadow-sm flex items-center gap-1 transition" title="Download for Windows (.exe - Single Click)">
                    <span>🪟</span><span>Windows .exe</span>
                  </a>
                </div>
              `;
            }
          } else {
            this.updateStatus('Connecting to Candidate...', 'amber');
            setTimeout(() => this.initiateSpectatorConnection(), 400);
          }
        }
      }

      if (msg.type === 'p2p_signal' && msg.data) {
        const data = msg.data;
        if (data.type === 'p2p_session_active') {
          console.log('[P2P Viewer] Candidate clicked Start! Session is active.');
          if (window.PlanckRemoteController) {
            window.PlanckRemoteController.setCaptureState(true);
          }
          const snapBtn = document.getElementById('p2pInlineSnapBtn');
          if (snapBtn) {
            snapBtn.disabled = false;
            snapBtn.classList.remove('opacity-50', 'cursor-not-allowed');
          }
          const placeholder = document.getElementById('p2pInlinePlaceholder');
          if (placeholder) placeholder.classList.add('hidden');
          if (this.isWatching) {
            this.updateStatus('Candidate Started! Connecting...', 'emerald');
            setTimeout(() => this.initiateSpectatorConnection(), 300);
          }
          return;
        }

        if (data.type === 'p2p_session_inactive') {
          console.warn('[P2P Viewer] Candidate session inactive:', data.message);
          if (window.PlanckRemoteController) {
            window.PlanckRemoteController.setCaptureState(false);
          }
          this.updateStatus('Session Inactive (Start Required)', 'amber');
          const placeholder = document.getElementById('p2pInlinePlaceholder');
          if (placeholder) {
            placeholder.classList.remove('hidden');
            placeholder.innerHTML = `
              <div class="flex flex-col items-center justify-center p-3 text-center">
                <span class="text-2xl mb-1">⏸️</span>
                <span class="text-xs font-bold text-amber-300">Candidate Session Inactive</span>
                <span class="text-[10px] text-slate-300 max-w-xs mt-1">Waiting for candidate to click <strong class="text-emerald-400">[Start]</strong> on their Stealth PC to begin live screen and audio sync.</span>
                <button onclick="if(window.PlanckRemoteController) window.PlanckRemoteController.toggleCapture(true);" class="mt-2 text-xs bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold px-3 py-1.5 rounded-lg shadow-md transition cursor-pointer flex items-center gap-1.5">
                  <span>🎙️</span>
                  <span>Start Candidate PC</span>
                </button>
              </div>
            `;
          }
          const snapBtn = document.getElementById('p2pInlineSnapBtn');
          if (snapBtn) {
            snapBtn.disabled = true;
            snapBtn.classList.add('opacity-50', 'cursor-not-allowed');
          }
          return;
        }

        if (data.type === 'answer' && this.spectatorPeer) {
          console.log('[P2P Viewer] Received WebRTC answer from host');
          await this.spectatorPeer.setRemoteDescription(new RTCSessionDescription(data));
          this.updateStatus('Live Connected', 'emerald');

          // Flush queued viewer candidates
          for (const cand of this.pendingViewerCandidates) {
            try {
              await this.spectatorPeer.addIceCandidate(new RTCIceCandidate(cand));
            } catch (e) {}
          }
          this.pendingViewerCandidates = [];
        } else if (data.type === 'candidate' && data.candidate) {
          if (this.spectatorPeer && this.spectatorPeer.remoteDescription) {
            try {
              await this.spectatorPeer.addIceCandidate(new RTCIceCandidate(data.candidate));
            } catch (e) {
              console.warn('[P2P Viewer] Candidate add error:', e.message);
            }
          } else {
            this.pendingViewerCandidates.push(data.candidate);
          }
        }
      }
    }

    async initiateSpectatorConnection() {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      this.updateStatus('Negotiating Stream...', 'amber');
      this.pendingViewerCandidates = [];
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      if (this.spectatorPeer) {
        try { this.spectatorPeer.close(); } catch (e) {}
      }

      const pc = new RTCPeerConnection(RTC_CONFIG);
      this.spectatorPeer = pc;

      // Add receive-only transceivers for both video and live audio
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });

      pc.ontrack = (event) => {
        console.log('[P2P Viewer] Track received from candidate:', event.track.kind);
        const video = this.videoElement || document.getElementById('p2pInlineVideo');
        if (video) {
          let stream = (event.streams && event.streams[0]) ? event.streams[0] : null;
          if (!stream) {
            if (!video.srcObject) {
              stream = new MediaStream();
              video.srcObject = stream;
            } else {
              stream = video.srcObject;
            }
            try { stream.addTrack(event.track); } catch (e) {}
          } else {
            video.srcObject = stream;
          }
          if (this.isAudioUnmuted) {
            video.muted = false;
            video.volume = 1.0;
          }
          video.style.display = 'block';
          try { video.play().catch(() => {}); } catch (e) {}
          const placeholder = document.getElementById('p2pInlinePlaceholder');
          if (placeholder) {
            placeholder.style.display = 'none';
            placeholder.classList.add('hidden');
          }
          this.updateStatus('Live Connected (Screen + Audio)', 'emerald');
        }

        // Listen for track unmute / keyframe arrival
        event.track.onunmute = () => {
          console.log('[P2P Viewer] Track unmuted! Rendering active frames.');
          const video = this.videoElement || document.getElementById('p2pInlineVideo');
          if (video) {
            video.style.display = 'block';
            try { video.play().catch(() => {}); } catch (e) {}
          }
          const placeholder = document.getElementById('p2pInlinePlaceholder');
          if (placeholder) {
            placeholder.style.display = 'none';
            placeholder.classList.add('hidden');
          }
        };
      };

      pc.onicecandidate = (event) => {
        if (event.candidate && this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({
            type: 'p2p_signal',
            data: { type: 'candidate', candidate: event.candidate }
          }));
        }
      };

      pc.onconnectionstatechange = () => {
        console.log('[P2P Viewer] Connection state:', pc.connectionState);
        if (pc.connectionState === 'connected') {
          this.updateStatus('Live Connected', 'emerald');
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
        } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
          this.updateStatus('Stream Reconnecting...', 'amber');
          const placeholder = document.getElementById('p2pInlinePlaceholder');
          if (placeholder) placeholder.classList.remove('hidden');

          // Automatic instant reconnection if watching
          if (this.isWatching && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              if (this.isWatching) {
                console.log('[P2P Viewer] Auto-reconnecting live stream...');
                this.initiateSpectatorConnection();
              }
            }, 1200);
          }
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      this.ws.send(JSON.stringify({
        type: 'p2p_signal',
        data: pc.localDescription
      }));
    }

    updateStatus(text, color) {
      const el = document.getElementById('p2pInlineStatus');
      if (!el) return;
      el.textContent = text;
      el.className = `text-[10px] px-2 py-0.5 rounded-full ${
        color === 'emerald' ? 'bg-emerald-950/80 text-emerald-300 border border-emerald-800/60' :
        color === 'amber' ? 'bg-amber-950/80 text-amber-300 border border-amber-800/60' :
        'bg-rose-950/80 text-rose-300 border border-rose-800/60'
      }`;
    }

    toggleAudio() {
      const video = this.videoElement || document.getElementById('p2pInlineVideo');
      const icon = document.getElementById('p2pAudioIcon');
      const text = document.getElementById('p2pAudioText');
      if (!video) return;
      this.isAudioUnmuted = !this.isAudioUnmuted;
      video.muted = !this.isAudioUnmuted;
      if (this.isAudioUnmuted) {
        video.volume = 1.0;
        video.play().catch(() => {});
        if (icon) icon.textContent = '🔊';
        if (text) text.textContent = 'Mute';
      } else {
        if (icon) icon.textContent = '🔇';
        if (text) text.textContent = 'Unmute';
      }
    }

    /**
     * Grabs frame directly from the live video element and runs multimodal solver
     */
    async triggerRemoteSnap() {
      if (window.PlanckCodeSnapper && typeof window.PlanckCodeSnapper.checkSessionStarted === 'function') {
        if (!window.PlanckCodeSnapper.checkSessionStarted()) {
          const started = await window.PlanckCodeSnapper.promptStartBeforeSnap();
          if (!started) return;
        }
      }

      const video = this.videoElement || document.getElementById('p2pInlineVideo');
      if (video && video.videoWidth > 0) {
        console.log(`[P2P Remote Snap] Capturing frame from video (${video.videoWidth}x${video.videoHeight})...`);
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);

        if (window.PlanckCodeSnapper && typeof window.PlanckCodeSnapper.solveImage === 'function') {
          window.PlanckCodeSnapper.solveImage(dataUrl);
        } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'p2p_remote_snap', mode: 'solve' }));
        }
      } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'p2p_remote_snap', mode: 'solve' }));
      }
    }
  }

  // Expose singleton instance globally
  window.PlanckP2PStreamer = new PlanckP2PStreamer();

})(window);
