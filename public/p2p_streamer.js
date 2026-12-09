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
      this.hostDisconnectTimers = new Map(); // specId -> timeout handle for disconnect grace window
      this.spectatorPeer = null;         // RTCPeerConnection (Viewer mode)
      this.pendingViewerCandidates = []; // Array<candidate> (Viewer candidate queue)
      this.reconnectTimer = null;
      this.viewerIceRestartAttempted = false;
      this.viewerWasConnected = false;
      this.videoElement = null;

      // Isolated on-demand Candidate Mic mixing (Spectator/Companion P2P ONLY; never touches Deepgram/liveAudioStream)
      this.micRequestingSpectators = new Set();
      this.micRequestSeq = new Map();
      this.candidateMicStream = null;
      this.p2pMixerCtx = null;
      this.p2pMixerDest = null;
      this.p2pClonedLoopbackTrack = null;
      this.p2pMixedAudioTrack = null;
      this.isCandidateMicEnabled = false;
      this.isCandidateMicPending = false;
      this.isVideoCollapsed = false;
      this.videoZoom = 1;
      this.videoPanX = 0;
      this.videoPanY = 0;
      this._zoomGesturesBound = false;
      this._osInputSeq = 0;

      // Sync fullscreen button label & release orientation lock when user presses Esc / Android Back
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        const syncFs = () => this.updateFullscreenUI();
        document.addEventListener('fullscreenchange', syncFs);
        document.addEventListener('webkitfullscreenchange', syncFs);
      }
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
        viewer.classList.add('flex');
        this.isWatching = true;
        this.videoElement = document.getElementById('p2pInlineVideo');
        this._bindVideoZoomGestures();
        this.applyVideoTransform();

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
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        if (fsEl && fsEl === viewer) {
          try {
            if (document.exitFullscreen) document.exitFullscreen();
            else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
          } catch (e) {}
        }
        viewer.classList.remove('flex');
        viewer.classList.add('hidden');
        this.isWatching = false;
        if (window.PlanckRemoteDesktopInput && window.PlanckRemoteDesktopInput.isEnabled) {
          window.PlanckRemoteDesktopInput.toggleRemoteControl(false);
        }
        this.toggleVideoCollapse(false);
        this.resetVideoZoom();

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
        if ((this.isCandidateMicEnabled || this.isCandidateMicPending) && this.ws && this.ws.readyState === WebSocket.OPEN) {
          try {
            this.ws.send(JSON.stringify({
              type: 'p2p_signal',
              data: { type: 'p2p_set_candidate_mic', enabled: false }
            }));
          } catch (e) {}
        }
        this.isCandidateMicEnabled = false;
        this.isCandidateMicPending = false;
        this.updateCandidateMicUI();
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
          // Include monotonic _seq so consecutive identical inputs always fire page-title-updated in Chromium
          this._osInputSeq = (this._osInputSeq || 0) + 1;
          const uniquePacket = Object.assign({}, inputData, { _seq: this._osInputSeq });
          document.title = '__OS_INPUT__:' + encodeURIComponent(JSON.stringify(uniquePacket));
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
        if (msg.disconnectedSpectatorId) {
          const pc = this.peerConnections.get(msg.disconnectedSpectatorId);
          if (pc) {
            try { pc.close(); } catch (e) {}
            this.peerConnections.delete(msg.disconnectedSpectatorId);
          }
          if (this.micRequestingSpectators.has(msg.disconnectedSpectatorId) || this.micRequestSeq.has(msg.disconnectedSpectatorId)) {
            this.micRequestingSpectators.delete(msg.disconnectedSpectatorId);
            this.micRequestSeq.delete(msg.disconnectedSpectatorId);
            if (this.micRequestingSpectators.size === 0) {
              this._cleanupMixerResources();
              console.log('[P2P Host] Released candidate microphone (requesting spectator disconnected).');
            }
          }
        }
        if (count === 0) {
          // Immediately release candidate mic when zero spectators remain (never wait 30s)
          this.releaseAllCandidateMic(false);
          if (!this._stopStreamTimeout) {
            this._stopStreamTimeout = setTimeout(() => {
              this._stopStreamTimeout = null;
              this.stopHostStream();
            }, 30000);
          }
        } else {
          if (this._stopStreamTimeout) {
            clearTimeout(this._stopStreamTimeout);
            this._stopStreamTimeout = null;
          }
        }
      }

      // 2. Incoming WebRTC signal from a spectator
      if (msg.type === 'p2p_signal' && msg.fromSpectatorId && msg.data) {
        await this.processHostSignal(msg.fromSpectatorId, msg.data);
      }

      // 3. Remote trigger to snap & solve code from spectator
      if (msg.type === 'p2p_remote_snap') {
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
        this.releaseAllCandidateMic(false);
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
      this.releaseAllCandidateMic(false);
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

    /**
     * Release all isolated P2P candidate mic & Web Audio mixer resources without touching window._planck_liveAudioStream
     */
    _cleanupMixerResources() {
      if (this.candidateMicStream) {
        this.candidateMicStream.getTracks().forEach(t => {
          try { t.onended = null; t.stop(); } catch (e) {}
        });
        this.candidateMicStream = null;
      }
      if (this.p2pClonedLoopbackTrack) {
        try { this.p2pClonedLoopbackTrack.stop(); } catch (e) {}
        this.p2pClonedLoopbackTrack = null;
      }
      if (this.p2pMixerCtx) {
        try {
          if (this.p2pMixerCtx.state !== 'closed') {
            this.p2pMixerCtx.close();
          }
        } catch (e) {}
        this.p2pMixerCtx = null;
      }
      this.p2pMixerDest = null;
      this.p2pMixedAudioTrack = null;
    }

    /**
     * Hot-swap the outgoing audio track on an active spectator RTCPeerConnection
     */
    async swapPeerAudioTrack(pc, newTrack) {
      if (!pc || !newTrack) return;
      let audioSender = null;
      if (typeof pc.getTransceivers === 'function') {
        const audioTransceiver = pc.getTransceivers().find(t =>
          (t.sender && t.sender.track && t.sender.track.kind === 'audio') ||
          (t.receiver && t.receiver.track && t.receiver.track.kind === 'audio')
        );
        if (audioTransceiver) audioSender = audioTransceiver.sender;
      }
      if (!audioSender && typeof pc.getSenders === 'function') {
        audioSender = pc.getSenders().find(s => s.track && s.track.kind === 'audio');
      }
      if (audioSender && typeof audioSender.replaceTrack === 'function') {
        await audioSender.replaceTrack(newTrack);
      }
    }

    /**
     * Build an isolated Web Audio mix of loopback audio + candidate microphone ONLY for P2P spectators.
     * Never modifies window._planck_liveAudioStream (Deepgram stays 100% loopback-only).
     */
    async ensureMixedAudioTrack(baseStream) {
      if (
        this.p2pMixedAudioTrack &&
        this.p2pMixedAudioTrack.readyState === 'live' &&
        this.candidateMicStream &&
        this.candidateMicStream.getAudioTracks().some(t => t.readyState === 'live')
      ) {
        return this.p2pMixedAudioTrack;
      }

      this._cleanupMixerResources();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Microphone capture is not supported in this environment.');
      }

      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        },
        video: false
      });

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const mixerCtx = new AudioCtx();
      if (mixerCtx.state === 'suspended') {
        try { await mixerCtx.resume(); } catch (e) {}
      }
      const dest = mixerCtx.createMediaStreamDestination();

      const baseAudioTrack = baseStream && baseStream.getAudioTracks ? baseStream.getAudioTracks()[0] : null;
      let loopbackTrack = null;
      if (baseAudioTrack && baseAudioTrack.readyState === 'live') {
        try {
          loopbackTrack = typeof baseAudioTrack.clone === 'function' ? baseAudioTrack.clone() : baseAudioTrack;
        } catch (e) {
          loopbackTrack = baseAudioTrack;
        }
        this.p2pClonedLoopbackTrack = (loopbackTrack !== baseAudioTrack) ? loopbackTrack : null;
        const loopbackSource = mixerCtx.createMediaStreamSource(new MediaStream([loopbackTrack]));
        const loopbackGain = mixerCtx.createGain();
        loopbackGain.gain.value = 1.0;
        loopbackSource.connect(loopbackGain);
        loopbackGain.connect(dest);
      }

      const micSource = mixerCtx.createMediaStreamSource(micStream);
      const micGain = mixerCtx.createGain();
      micGain.gain.value = 1.0;
      micSource.connect(micGain);
      micGain.connect(dest);

      const mixedTrack = dest.stream.getAudioTracks()[0];
      if (!mixedTrack) {
        micStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
        try { mixerCtx.close(); } catch (e) {}
        throw new Error('Failed to initialize mixed audio stream.');
      }

      this.candidateMicStream = micStream;
      this.p2pMixerCtx = mixerCtx;
      this.p2pMixerDest = dest;
      this.p2pMixedAudioTrack = mixedTrack;

      const micTrack = micStream.getAudioTracks()[0];
      if (micTrack) {
        micTrack.onended = () => {
          console.warn('[P2P Host] Candidate microphone track ended externally. Reverting spectators to loopback audio.');
          this.releaseAllCandidateMic(true);
        };
      }

      console.log('[P2P Host] Isolated candidate mic + loopback mixer active (Deepgram remains loopback-only).');
      return this.p2pMixedAudioTrack;
    }

    /**
     * On-demand toggle of candidate microphone for a specific spectator
     */
    async setCandidateMicForSpectator(spectatorId, enabled) {
      const seq = (this.micRequestSeq.get(spectatorId) || 0) + 1;
      this.micRequestSeq.set(spectatorId, seq);

      const sendMicState = (isOn, errorMsg) => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          const payload = { type: 'p2p_candidate_mic_state', enabled: Boolean(isOn) };
          if (errorMsg) payload.error = errorMsg;
          this.ws.send(JSON.stringify({
            type: 'p2p_signal',
            toSpectatorId: spectatorId,
            data: payload
          }));
        }
      };

      const baseStream = this.activeHostStream || window._planck_liveAudioStream;

      if (enabled) {
        if (!baseStream || baseStream.getAudioTracks().length === 0) {
          sendMicState(false, 'Start candidate session first');
          return;
        }
        try {
          const mixedTrack = await this.ensureMixedAudioTrack(baseStream);
          // Guard against stale async completion (e.g., spectator toggled off or disconnected while getUserMedia was pending)
          if (this.micRequestSeq.get(spectatorId) !== seq) {
            if (this.micRequestingSpectators.size === 0) {
              this._cleanupMixerResources();
            }
            return;
          }
          this.micRequestingSpectators.add(spectatorId);
          const pc = this.peerConnections.get(spectatorId);
          if (pc) {
            await this.swapPeerAudioTrack(pc, mixedTrack);
          }
          sendMicState(true);
        } catch (err) {
          console.warn('[P2P Host] Candidate mic activation failed:', err && err.message ? err.message : err);
          this.micRequestingSpectators.delete(spectatorId);
          if (this.micRequestingSpectators.size === 0) {
            this._cleanupMixerResources();
          }
          if (this.micRequestSeq.get(spectatorId) === seq) {
            sendMicState(false, (err && err.message) ? err.message : 'Microphone access denied');
          }
        }
      } else {
        this.micRequestingSpectators.delete(spectatorId);
        const pc = this.peerConnections.get(spectatorId);
        const loopbackTrack = baseStream && baseStream.getAudioTracks ? baseStream.getAudioTracks()[0] : null;
        if (pc && loopbackTrack && loopbackTrack.readyState === 'live') {
          try { await this.swapPeerAudioTrack(pc, loopbackTrack); } catch (e) {}
        }
        if (this.micRequestingSpectators.size === 0) {
          this._cleanupMixerResources();
          console.log('[P2P Host] Candidate microphone released (no spectators requesting mic).');
        }
        sendMicState(false);
      }
    }

    /**
     * Immediately release candidate mic across all spectators and revert peers to loopback audio
     */
    releaseAllCandidateMic(notifySpectators = false) {
      const hadMic = this.micRequestingSpectators.size > 0 || Boolean(this.candidateMicStream || this.p2pMixerCtx);
      const baseStream = this.activeHostStream || window._planck_liveAudioStream;
      const loopbackTrack = baseStream && baseStream.getAudioTracks ? baseStream.getAudioTracks()[0] : null;

      if (loopbackTrack && loopbackTrack.readyState === 'live') {
        this.micRequestingSpectators.forEach((specId) => {
          const pc = this.peerConnections.get(specId);
          if (pc) {
            this.swapPeerAudioTrack(pc, loopbackTrack).catch(() => {});
          }
        });
      }

      this.micRequestingSpectators.clear();
      this.micRequestSeq.clear();
      this._cleanupMixerResources();

      if (hadMic && notifySpectators && this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({
          type: 'p2p_signal',
          data: { type: 'p2p_candidate_mic_state', enabled: false }
        }));
      }
    }

    async processHostSignal(spectatorId, data) {
      if (data.type === 'p2p_set_candidate_mic') {
        await this.setCandidateMicForSpectator(spectatorId, Boolean(data.enabled));
        return;
      }

      if (data.type === 'offer') {
        console.log('[P2P Host] Received WebRTC offer from spectator:', spectatorId);
        const stream = await this.getOrCreateHostStream();
        if (!stream) {
          console.warn('[P2P Host] Failed to start screen stream for offer');
          return;
        }

        let pc = this.peerConnections.get(spectatorId);
        // Handle in-place ICE restart without tearing down existing peer connection / media tracks
        if (pc && data.isIceRestart && pc.signalingState === 'stable' && pc.connectionState !== 'closed') {
          console.log('[P2P Host] Applying in-place ICE restart offer for spectator:', spectatorId);
          const existingTimer = this.hostDisconnectTimers.get(spectatorId);
          if (existingTimer) {
            clearTimeout(existingTimer);
            this.hostDisconnectTimers.delete(spectatorId);
          }
          await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: data.sdp }));
          const restartAnswer = await pc.createAnswer();
          await pc.setLocalDescription(restartAnswer);
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
              type: 'p2p_signal',
              toSpectatorId: spectatorId,
              data: pc.localDescription
            }));
          }
          return;
        }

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
        const useMixedForSpectator =
          this.micRequestingSpectators.has(spectatorId) &&
          this.p2pMixedAudioTrack &&
          this.p2pMixedAudioTrack.readyState === 'live';

        if (useMixedForSpectator) {
          this.p2pMixedAudioTrack.enabled = true;
          pc.addTrack(this.p2pMixedAudioTrack, stream);
        } else {
          audioTracks.forEach(track => {
            track.enabled = true;
            pc.addTrack(track, stream);
          });
        }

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
          if (pc.connectionState === 'connected') {
            const existingTimer = this.hostDisconnectTimers.get(spectatorId);
            if (existingTimer) {
              clearTimeout(existingTimer);
              this.hostDisconnectTimers.delete(spectatorId);
            }
          } else if (pc.connectionState === 'disconnected') {
            // Grace window (3.5s) before tearing down so transient Wi-Fi glitches / ICE restarts can self-heal
            if (!this.hostDisconnectTimers.has(spectatorId)) {
              const timer = setTimeout(() => {
                this.hostDisconnectTimers.delete(spectatorId);
                const currentPc = this.peerConnections.get(spectatorId);
                if (currentPc === pc && (pc.connectionState === 'disconnected' || pc.connectionState === 'failed')) {
                  try { pc.close(); } catch (e) {}
                  this.peerConnections.delete(spectatorId);
                  this.pendingHostCandidates.delete(spectatorId);
                }
              }, 3500);
              this.hostDisconnectTimers.set(spectatorId, timer);
            }
          } else if (pc.connectionState === 'failed') {
            const existingTimer = this.hostDisconnectTimers.get(spectatorId);
            if (existingTimer) {
              clearTimeout(existingTimer);
              this.hostDisconnectTimers.delete(spectatorId);
            }
            try { pc.close(); } catch (e) {}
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
          this.ws.send(JSON.stringify({
            type: 'p2p_signal',
            toSpectatorId: spectatorId,
            data: { type: 'p2p_candidate_mic_state', enabled: Boolean(useMixedForSpectator) }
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
          this.isCandidateMicEnabled = false;
          this.isCandidateMicPending = false;
          this.updateCandidateMicUI();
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
                  <a href="/download/desktop-exe" download="Planck-Setup.exe" class="text-[11px] bg-emerald-700 hover:bg-emerald-600 text-white font-bold px-2.5 py-1 rounded-lg border border-emerald-500 shadow-sm flex items-center gap-1 transition" title="Download for Windows (.exe - Single Click)">
                    <span>🪟</span><span>Windows .exe</span>
                  </a>
                </div>
              `;
            }
          } else {
            if (this.spectatorPeer && (this.spectatorPeer.connectionState === 'connected' || this.spectatorPeer.iceConnectionState === 'connected')) {
              return;
            }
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
            if (this.spectatorPeer && (this.spectatorPeer.connectionState === 'connected' || this.spectatorPeer.iceConnectionState === 'connected')) {
              return;
            }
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
          this.isCandidateMicEnabled = false;
          this.isCandidateMicPending = false;
          this.updateCandidateMicUI();
          return;
        }

        if (data.type === 'p2p_candidate_mic_state') {
          this.isCandidateMicEnabled = Boolean(data.enabled);
          this.isCandidateMicPending = false;
          this.updateCandidateMicUI(data.error);
          if (this.spectatorPeer && (this.spectatorPeer.connectionState === 'connected' || this.spectatorPeer.iceConnectionState === 'connected')) {
            this.updateStatus(
              this.isCandidateMicEnabled ? 'Live Connected (Both Audio)' : 'Live Connected (Screen + Audio)',
              'emerald'
            );
          } else if (data.error) {
            this.updateStatus(`Mic unavailable: ${data.error}`, 'amber');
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
      if (this.spectatorPeer && (this.spectatorPeer.connectionState === 'connected' || this.spectatorPeer.iceConnectionState === 'connected')) {
        console.log('[P2P Viewer] Spectator peer already healthy and connected, skipping teardown.');
        return;
      }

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
          this.updateStatus(
            this.isCandidateMicEnabled ? 'Live Connected (Both Audio)' : 'Live Connected (Screen + Audio)',
            'emerald'
          );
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
          if (this.viewerIceRestartAttempted) {
            this.reportWebRtcMetric('ice_restart_success');
          } else if (this.viewerWasConnected) {
            this.reportWebRtcMetric('reconnect_success');
          }
          this.viewerWasConnected = true;
          this.viewerIceRestartAttempted = false;
          this.reportActiveIcePath(pc);
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
        } else if (pc.connectionState === 'disconnected') {
          this.updateStatus('Stream Reconnecting...', 'amber');
          // Attempt in-place ICE restart first (preserves tracks & avoids full cold teardown on brief blips)
          if (this.isWatching && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(async () => {
              this.reconnectTimer = null;
              if (!this.isWatching || !this.spectatorPeer || this.spectatorPeer !== pc) return;
              if (pc.connectionState === 'connected') return;

              if (!this.viewerIceRestartAttempted && this.ws && this.ws.readyState === WebSocket.OPEN && pc.signalingState === 'stable') {
                try {
                  this.viewerIceRestartAttempted = true;
                  this.reportWebRtcMetric('ice_restart_attempt');
                  console.log('[P2P Viewer] Attempting in-place ICE restart...');
                  if (typeof pc.restartIce === 'function') pc.restartIce();
                  const restartOffer = await pc.createOffer({ iceRestart: true });
                  await pc.setLocalDescription(restartOffer);
                  this.ws.send(JSON.stringify({
                    type: 'p2p_signal',
                    data: {
                      type: pc.localDescription.type,
                      sdp: pc.localDescription.sdp,
                      isIceRestart: true
                    }
                  }));
                  // If ICE restart does not recover within 3.5s, fall back to full renegotiation
                  this.reconnectTimer = setTimeout(() => {
                    this.reconnectTimer = null;
                    if (this.isWatching && this.spectatorPeer === pc && pc.connectionState !== 'connected') {
                      this.reportWebRtcMetric('reconnect_attempt');
                      this.initiateSpectatorConnection();
                    }
                  }, 3500);
                  return;
                } catch (iceErr) {
                  console.warn('[P2P Viewer] ICE restart failed, falling back to full reconnect:', iceErr?.message || iceErr);
                }
              }

              const placeholder = document.getElementById('p2pInlinePlaceholder');
              if (placeholder) placeholder.classList.remove('hidden');
              this.reportWebRtcMetric('reconnect_attempt');
              this.initiateSpectatorConnection();
            }, 1000);
          }
        } else if (pc.connectionState === 'failed') {
          this.updateStatus('Stream Reconnecting...', 'amber');
          const placeholder = document.getElementById('p2pInlinePlaceholder');
          if (placeholder) placeholder.classList.remove('hidden');

          if (this.isWatching && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              if (this.isWatching) {
                console.log('[P2P Viewer] Peer failed — full auto-reconnecting live stream...');
                this.reportWebRtcMetric('reconnect_attempt');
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

    reportWebRtcMetric(eventType) {
      if (!eventType || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.send(JSON.stringify({ type: 'webrtc_metric', event: eventType }));
      } catch (e) {}
    }

    async reportActiveIcePath(pc) {
      if (!pc || typeof pc.getStats !== 'function') return;
      try {
        const stats = await pc.getStats();
        let selectedPair = null;
        stats.forEach((report) => {
          if (report.type === 'transport' && report.selectedCandidatePairId) {
            selectedPair = stats.get(report.selectedCandidatePairId);
          } else if (!selectedPair && report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
            selectedPair = report;
          }
        });
        if (selectedPair) {
          const localCand = stats.get(selectedPair.localCandidateId);
          const remoteCand = stats.get(selectedPair.remoteCandidateId);
          const isTurn = (localCand && localCand.candidateType === 'relay') || (remoteCand && remoteCand.candidateType === 'relay');
          this.reportWebRtcMetric(isTurn ? 'ice_turn' : 'ice_direct');
        }
      } catch (e) {}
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
     * Spectator/Companion on-demand toggle to hear candidate's microphone mixed with computer audio.
     * Candidate's Stealth App Deepgram/AI pipeline remains strictly loopback-only.
     */
    toggleCandidateMic(forceState) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.updateStatus('Not connected to candidate', 'amber');
        return;
      }
      const desired = typeof forceState === 'boolean' ? forceState : !this.isCandidateMicEnabled;
      this.isCandidateMicPending = true;
      this.updateCandidateMicUI();

      // Auto-unmute player when enabling candidate mic so viewer immediately hears both voices
      if (desired && !this.isAudioUnmuted) {
        this.toggleAudio();
      }

      this.ws.send(JSON.stringify({
        type: 'p2p_signal',
        data: {
          type: 'p2p_set_candidate_mic',
          enabled: desired
        }
      }));
    }

    updateCandidateMicUI(errorMsg) {
      const btn = document.getElementById('p2pCandidateMicBtn');
      const icon = document.getElementById('p2pCandidateMicIcon');
      const text = document.getElementById('p2pCandidateMicText');
      if (!btn) return;

      if (this.isCandidateMicPending) {
        btn.className = 'text-[11px] sm:text-xs bg-amber-600/80 text-white font-bold px-1.5 sm:px-2.5 py-1.5 sm:py-1 rounded-lg border border-amber-400/70 transition cursor-wait flex items-center justify-center gap-1 whitespace-nowrap shrink-0';
        if (icon) icon.textContent = '⏳';
        if (text) text.textContent = 'Mic...';
        return;
      }

      if (this.isCandidateMicEnabled) {
        btn.className = 'text-[11px] sm:text-xs bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold px-1.5 sm:px-2.5 py-1.5 sm:py-1 rounded-lg border border-emerald-400 shadow-md shadow-emerald-600/30 transition cursor-pointer flex items-center justify-center gap-1 whitespace-nowrap shrink-0';
        btn.title = 'Candidate Mic ON (Hearing Interviewer + Candidate). Click to revert to Computer Audio only.';
        if (icon) icon.textContent = '🎙️';
        if (text) text.textContent = 'Both';
      } else {
        btn.className = 'text-[11px] sm:text-xs bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-300 hover:text-white font-bold px-1.5 sm:px-2.5 py-1.5 sm:py-1 rounded-lg border border-slate-700/60 transition cursor-pointer flex items-center justify-center gap-1 whitespace-nowrap shrink-0';
        btn.title = errorMsg
          ? `Candidate Mic failed: ${errorMsg}`
          : 'On-Demand: Mix Candidate Mic + Computer Audio for Spectator/Companion Only (AI stays interviewer-only)';
        if (icon) icon.textContent = '🎙️';
        if (text) text.textContent = '+ Mic';
      }
    }

    /**
     * Toggle Audio-Only collapsed state on mobile (0px video frame while WebRTC audio & Snap stay live)
     */
    toggleVideoCollapse(forceState) {
      const wrapper = document.getElementById('p2pVideoWrapper');
      const btn = document.getElementById('p2pCollapseVideoBtn');
      const icon = document.getElementById('p2pCollapseVideoIcon');
      const text = document.getElementById('p2pCollapseVideoText');
      if (!wrapper) return;

      const nextCollapsed = typeof forceState === 'boolean' ? forceState : !this.isVideoCollapsed;
      this.isVideoCollapsed = nextCollapsed;

      if (this.isVideoCollapsed) {
        wrapper.classList.add('p2p-video-collapsed');
        this.resetVideoZoom();
        if (btn) {
          btn.className = 'text-[10px] bg-cyan-600 hover:bg-cyan-500 text-white font-bold px-1.5 py-1 rounded-lg border border-cyan-400 shadow-sm transition cursor-pointer flex items-center gap-1 whitespace-nowrap';
          btn.title = 'Show Live Screen video';
        }
        if (icon) icon.textContent = '📺';
        if (text) text.textContent = 'Show';
      } else {
        wrapper.classList.remove('p2p-video-collapsed');
        if (btn) {
          btn.className = 'text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold px-1.5 py-1 rounded-lg border border-slate-700/60 transition cursor-pointer flex items-center gap-1 whitespace-nowrap';
          btn.title = 'Hide video and keep Audio-Only bar';
        }
        if (icon) icon.textContent = '👁️';
        if (text) text.textContent = 'Hide';
      }
    }

    /**
     * Cycle quick zoom presets (1x -> 1.8x -> 2.5x -> 1x)
     */
    toggleVideoZoom() {
      if (this.isVideoCollapsed) {
        this.toggleVideoCollapse(false);
      }
      if (this.videoZoom < 1.5) {
        this.setVideoZoom(1.8, 0, 0);
      } else if (this.videoZoom < 2.2) {
        this.setVideoZoom(2.5, 0, 0);
      } else {
        this.resetVideoZoom();
      }
    }

    resetVideoZoom() {
      this.videoZoom = 1;
      this.videoPanX = 0;
      this.videoPanY = 0;
      this.applyVideoTransform();
    }

    setVideoZoom(scale, panX = this.videoPanX, panY = this.videoPanY) {
      const clampedScale = Math.max(1, Math.min(3.5, Number(scale) || 1));
      this.videoZoom = Math.round(clampedScale * 100) / 100;

      if (this.videoZoom <= 1.02) {
        this.videoZoom = 1;
        this.videoPanX = 0;
        this.videoPanY = 0;
      } else {
        const wrapper = document.getElementById('p2pVideoWrapper');
        const rect = wrapper ? wrapper.getBoundingClientRect() : null;
        if (rect && rect.width > 0 && rect.height > 0) {
          const maxPanX = (rect.width * (this.videoZoom - 1)) / 2;
          const maxPanY = (rect.height * (this.videoZoom - 1)) / 2;
          this.videoPanX = Math.max(-maxPanX, Math.min(maxPanX, panX));
          this.videoPanY = Math.max(-maxPanY, Math.min(maxPanY, panY));
        } else {
          this.videoPanX = panX;
          this.videoPanY = panY;
        }
      }
      this.applyVideoTransform();
    }

    applyVideoTransform() {
      const video = this.videoElement || document.getElementById('p2pInlineVideo');
      if (video) {
        video.style.transform = this.videoZoom > 1
          ? `translate3d(${this.videoPanX.toFixed(1)}px, ${this.videoPanY.toFixed(1)}px, 0) scale(${this.videoZoom})`
          : '';
      }

      const label = this.videoZoom > 1 ? `${this.videoZoom.toFixed(1).replace(/\.0$/, '')}x` : '1x';
      const desktopBtn = document.getElementById('p2pZoomBtn');
      const desktopText = document.getElementById('p2pZoomText');
      const mobileBtn = document.getElementById('p2pMobileZoomBtn');
      const mobileText = document.getElementById('p2pMobileZoomText');
      if (desktopText) desktopText.textContent = label;
      if (mobileText) mobileText.textContent = label;

      const isZoomed = this.videoZoom > 1;
      if (desktopBtn) {
        desktopBtn.className = isZoomed
          ? 'hidden sm:inline-flex text-xs bg-cyan-600 hover:bg-cyan-500 active:scale-95 text-white font-bold px-2 py-1 rounded-lg border border-cyan-400 shadow-md shadow-cyan-600/30 transition cursor-pointer items-center justify-center gap-1 whitespace-nowrap shrink-0'
          : 'hidden sm:inline-flex text-xs bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-200 hover:text-white font-bold px-2 py-1 rounded-lg border border-slate-700/60 transition cursor-pointer items-center justify-center gap-1 whitespace-nowrap shrink-0';
      }
      if (mobileBtn) {
        mobileBtn.className = isZoomed
          ? 'text-[10px] bg-cyan-600 hover:bg-cyan-500 text-white font-bold px-1.5 py-1 rounded-lg border border-cyan-400 shadow-sm transition cursor-pointer flex items-center gap-0.5 whitespace-nowrap'
          : 'text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold px-1.5 py-1 rounded-lg border border-slate-700/60 transition cursor-pointer flex items-center gap-0.5 whitespace-nowrap';
      }
    }

    /**
     * Bind smooth 2-finger pinch-to-zoom, 1-finger pan (when zoomed), and double-tap zoom on #p2pVideoWrapper
     */
    _bindVideoZoomGestures() {
      if (this._zoomGesturesBound) return;
      const wrapper = document.getElementById('p2pVideoWrapper');
      if (!wrapper || typeof wrapper.addEventListener !== 'function') return;
      this._zoomGesturesBound = true;

      let pinchStartDist = 0;
      let pinchStartZoom = 1;
      let panStartX = 0;
      let panStartY = 0;
      let panOriginX = 0;
      let panOriginY = 0;
      let isPanning = false;
      let lastTapTime = 0;

      const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

      wrapper.addEventListener('touchstart', (e) => {
        if (e.touches.length === 2) {
          isPanning = false;
          pinchStartDist = touchDist(e.touches[0], e.touches[1]);
          pinchStartZoom = this.videoZoom;
        } else if (e.touches.length === 1) {
          const now = Date.now();
          const remoteActive = Boolean(window.PlanckRemoteDesktopInput && window.PlanckRemoteDesktopInput.isEnabled);
          if (!remoteActive && now - lastTapTime < 280) {
            lastTapTime = 0;
            if (this.videoZoom > 1) {
              this.resetVideoZoom();
            } else {
              const rect = wrapper.getBoundingClientRect();
              const tapRelX = (e.touches[0].clientX - rect.left) - rect.width / 2;
              const tapRelY = (e.touches[0].clientY - rect.top) - rect.height / 2;
              this.setVideoZoom(2.0, -tapRelX, -tapRelY);
            }
            return;
          }
          lastTapTime = now;

          if (this.videoZoom > 1 && !remoteActive) {
            isPanning = true;
            panStartX = e.touches[0].clientX;
            panStartY = e.touches[0].clientY;
            panOriginX = this.videoPanX;
            panOriginY = this.videoPanY;
          }
        }
      }, { passive: true });

      wrapper.addEventListener('touchmove', (e) => {
        if (e.touches.length === 2 && pinchStartDist > 0) {
          e.preventDefault();
          const dist = touchDist(e.touches[0], e.touches[1]);
          const nextZoom = pinchStartZoom * (dist / pinchStartDist);
          this.setVideoZoom(nextZoom, this.videoPanX, this.videoPanY);
        } else if (e.touches.length === 1 && isPanning && this.videoZoom > 1) {
          e.preventDefault();
          const dx = e.touches[0].clientX - panStartX;
          const dy = e.touches[0].clientY - panStartY;
          this.setVideoZoom(this.videoZoom, panOriginX + dx, panOriginY + dy);
        }
      }, { passive: false });

      wrapper.addEventListener('touchend', (e) => {
        if (e.touches.length < 2) pinchStartDist = 0;
        if (e.touches.length === 0) isPanning = false;
      }, { passive: true });

      // Desktop mouse drag to pan when zoomed & Remote OS Control is OFF
      wrapper.addEventListener('mousedown', (e) => {
        const remoteActive = Boolean(window.PlanckRemoteDesktopInput && window.PlanckRemoteDesktopInput.isEnabled);
        if (this.videoZoom <= 1 || remoteActive || e.button !== 0) return;
        isPanning = true;
        panStartX = e.clientX;
        panStartY = e.clientY;
        panOriginX = this.videoPanX;
        panOriginY = this.videoPanY;
      });
      window.addEventListener('mousemove', (e) => {
        if (!isPanning || this.videoZoom <= 1) return;
        this.setVideoZoom(this.videoZoom, panOriginX + (e.clientX - panStartX), panOriginY + (e.clientY - panStartY));
      });
      window.addEventListener('mouseup', () => {
        isPanning = false;
      });
    }

    /**
     * Toggle true edge-to-edge Fullscreen on the Live Candidate Screen Viewer
     * Automatically locks mobile devices to landscape so 16:9 laptop streams fill 100% of the screen.
     */
    toggleFullscreen() {
      const viewer = document.getElementById('p2pInlineViewer');
      const video = this.videoElement || document.getElementById('p2pInlineVideo');
      if (!viewer) return;

      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      if (fsEl) {
        try {
          if (document.exitFullscreen) document.exitFullscreen();
          else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
        } catch (e) {}
        if (typeof screen !== 'undefined' && screen.orientation && typeof screen.orientation.unlock === 'function') {
          try { screen.orientation.unlock(); } catch (e) {}
        }
        return;
      }

      // Ensure video is expanded before entering fullscreen
      if (this.isVideoCollapsed) {
        this.toggleVideoCollapse(false);
      }

      const tryLockLandscape = () => {
        const isMobile = (typeof window !== 'undefined') && (window.innerWidth < 1024 || 'ontouchstart' in window);
        if (isMobile && typeof screen !== 'undefined' && screen.orientation && typeof screen.orientation.lock === 'function') {
          screen.orientation.lock('landscape').catch(() => {});
        }
      };

      if (viewer.requestFullscreen) {
        viewer.requestFullscreen().then(tryLockLandscape).catch(() => {
          if (video && video.webkitEnterFullscreen) {
            try { video.webkitEnterFullscreen(); } catch (e) {}
          }
        });
      } else if (viewer.webkitRequestFullscreen) {
        try {
          viewer.webkitRequestFullscreen();
          tryLockLandscape();
        } catch (e) {}
      } else if (video && video.webkitEnterFullscreen) {
        try { video.webkitEnterFullscreen(); } catch (e) {}
      }
    }

    updateFullscreenUI() {
      const viewer = document.getElementById('p2pInlineViewer');
      const desktopBtn = document.getElementById('p2pFullscreenBtn');
      const desktopIcon = document.getElementById('p2pFullscreenIcon');
      const desktopText = document.getElementById('p2pFullscreenText');
      const mobileBtn = document.getElementById('p2pMobileFullscreenBtn');
      const mobileIcon = document.getElementById('p2pMobileFullscreenIcon');
      const mobileText = document.getElementById('p2pMobileFullscreenText');

      const isFs = Boolean(viewer && (document.fullscreenElement === viewer || document.webkitFullscreenElement === viewer));

      if (!isFs && typeof screen !== 'undefined' && screen.orientation && typeof screen.orientation.unlock === 'function') {
        try { screen.orientation.unlock(); } catch (e) {}
      }

      if (desktopBtn) {
        desktopBtn.className = isFs
          ? 'hidden sm:inline-flex text-xs bg-cyan-600 hover:bg-cyan-500 active:scale-95 text-white font-bold px-2 py-1 rounded-lg border border-cyan-400 shadow-md shadow-cyan-600/30 transition cursor-pointer items-center justify-center gap-1 whitespace-nowrap shrink-0'
          : 'hidden sm:inline-flex text-xs bg-slate-800 hover:bg-slate-700 active:scale-95 text-slate-200 hover:text-white font-bold px-2 py-1 rounded-lg border border-slate-700/60 transition cursor-pointer items-center justify-center gap-1 whitespace-nowrap shrink-0';
        if (desktopIcon) desktopIcon.textContent = isFs ? '⤢' : '⛶';
        if (desktopText) desktopText.textContent = isFs ? 'Exit' : 'Full';
      }

      if (mobileBtn) {
        mobileBtn.className = isFs
          ? 'text-[10px] bg-cyan-600 hover:bg-cyan-500 text-white font-bold px-1.5 py-1 rounded-lg border border-cyan-400 shadow-sm transition cursor-pointer flex items-center gap-0.5 whitespace-nowrap'
          : 'text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold px-1.5 py-1 rounded-lg border border-slate-700/60 transition cursor-pointer flex items-center gap-0.5 whitespace-nowrap';
        if (mobileIcon) mobileIcon.textContent = isFs ? '⤢' : '⛶';
        if (mobileText) mobileText.textContent = isFs ? 'Exit' : 'Full';
      }
    }

    /**
     * Grabs frame directly from the live video element and runs multimodal solver
     */
    async triggerRemoteSnap() {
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
