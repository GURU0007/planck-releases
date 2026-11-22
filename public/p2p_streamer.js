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
      { urls: 'stun:stun1.l.google.com:19302' }
    ]
  };

  class PlanckP2PStreamer {
    constructor() {
      this.isSpectator = new URLSearchParams(window.location.search).get('spectator') === 'true';
      this.isHost = !this.isSpectator;
      this.ws = null;
      this.activeStream = null;
      this.peerConnections = new Map(); // specId -> RTCPeerConnection (Host mode)
      this.spectatorPeer = null;         // RTCPeerConnection (Spectator mode)
      this.videoElement = null;
      this.container = null;
      this.initialized = false;
    }

    /**
     * Bind to active WebSocket connection
     * @param {WebSocket} ws 
     */
    attachWebSocket(ws) {
      if (!ws) return;
      this.ws = ws;
      console.log(`[P2P Streamer] Attached to WebSocket (Role: ${this.isSpectator ? 'Spectator' : 'Host'})`);

      // Automatically initialize UI container if in spectator mode
      if (this.isSpectator) {
        this.ensureSpectatorUI();
      }
    }

    /**
     * Dispatch incoming WS message to P2P subsystem
     * @param {Object} msg 
     */
    handleMessage(msg) {
      if (!msg || !msg.type) return;

      if (this.isHost) {
        this.handleHostMessage(msg);
      } else {
        this.handleSpectatorMessage(msg);
      }
    }

    // =========================================================================
    // HOST (CANDIDATE) LOGIC — Silent Desktop Provider
    // =========================================================================

    async handleHostMessage(msg) {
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

    async getOrCreateHostStream() {
      if (this.activeStream && this.activeStream.getVideoTracks().length > 0 && this.activeStream.getVideoTracks()[0].readyState === 'live') {
        return this.activeStream;
      }

      try {
        // Request desktop stream from Electron (silent, no browser prompts due to setDisplayMediaRequestHandler)
        this.activeStream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            frameRate: { ideal: 15, max: 20 },
            cursor: 'always'
          },
          audio: false
        });

        // Listen for track end (e.g. user manually stops sharing)
        this.activeStream.getVideoTracks()[0].onended = () => {
          this.stopHostStream();
        };

        return this.activeStream;
      } catch (err) {
        console.warn('[P2P Host] Unable to acquire desktop stream:', err.message);
        return null;
      }
    }

    stopHostStream() {
      if (this.activeStream) {
        this.activeStream.getTracks().forEach(t => {
          try { t.stop(); } catch (e) {}
        });
        this.activeStream = null;
        console.log('[P2P Host] Active screen stream stopped (zero spectators).');
      }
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

        // Add local video track to peer connection
        stream.getTracks().forEach(track => pc.addTrack(track, stream));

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
          }
        };

        await pc.setRemoteDescription(new RTCSessionDescription(data));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({
            type: 'p2p_signal',
            toSpectatorId: spectatorId,
            data: pc.localDescription
          }));
        }
      } else if (data.type === 'candidate') {
        const pc = this.peerConnections.get(spectatorId);
        if (pc && pc.remoteDescription) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
          } catch (e) {
            console.warn('[P2P Host] Error adding ICE candidate:', e.message);
          }
        }
      }
    }

    // =========================================================================
    // SPECTATOR (HELPER) LOGIC — Live Monitor & Remote Snapper
    // =========================================================================

    ensureSpectatorUI() {
      if (document.getElementById('p2pSpectatorPanel')) return;

      const panel = document.createElement('div');
      panel.id = 'p2pSpectatorPanel';
      panel.className = 'w-full mb-4 bg-slate-900/95 border border-indigo-500/30 rounded-2xl p-3 shadow-xl overflow-hidden backdrop-blur';
      panel.innerHTML = `
        <div class="flex items-center justify-between mb-2">
          <div class="flex items-center gap-2">
            <span class="inline-block w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse"></span>
            <span class="text-xs font-bold uppercase tracking-wider text-slate-300">Candidate Live Screen (Underneath Overlay)</span>
            <span id="p2pStreamStatus" class="text-[10px] text-slate-400 bg-slate-800/80 px-2 py-0.5 rounded-full">Connecting...</span>
          </div>
          <div class="flex items-center gap-2">
            <button id="p2pReconnectBtn" type="button" class="text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white px-2.5 py-1 rounded-lg transition cursor-pointer font-semibold flex items-center gap-1" title="Refresh Live Stream">
              ↻ Refresh Feed
            </button>
            <button id="p2pRemoteSnapBtn" type="button" class="text-xs bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold px-3 py-1 rounded-lg shadow-md shadow-indigo-600/30 transition cursor-pointer flex items-center gap-1.5" title="Snap current screen and solve with AI">
              📸 Remote Snap & Solve
            </button>
          </div>
        </div>
        <div class="relative w-full aspect-video bg-black/90 rounded-xl overflow-hidden flex items-center justify-center border border-slate-800 shadow-inner group">
          <video id="p2pSpectatorVideo" autoplay playsinline muted class="w-full h-full object-contain"></video>
          <div id="p2pPlaceholder" class="absolute inset-0 flex flex-col items-center justify-center text-slate-500 gap-2 p-4 text-center">
            <svg class="w-8 h-8 opacity-40 animate-spin" fill="none" viewBox="0 0 24 24">
              <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
              <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"></path>
            </svg>
            <span class="text-xs font-medium">Waiting for candidate desktop stream...</span>
            <span class="text-[10px] text-slate-600 max-w-sm">When the candidate launches their stealth app, their physical monitor will stream live here with 0% focus loss on their exam.</span>
          </div>
        </div>
      `;

      // Insert at the top of the main content container in live.html
      const mainContainer = document.querySelector('main') || document.body;
      mainContainer.insertBefore(panel, mainContainer.firstChild);

      this.videoElement = document.getElementById('p2pSpectatorVideo');

      // Bind snap action button
      const snapBtn = document.getElementById('p2pRemoteSnapBtn');
      if (snapBtn) {
        snapBtn.onclick = () => this.triggerRemoteSnap();
      }

      // Bind reconnect button
      const recBtn = document.getElementById('p2pReconnectBtn');
      if (recBtn) {
        recBtn.onclick = () => this.initiateSpectatorConnection();
      }
    }

    async handleSpectatorMessage(msg) {
      if (msg.type === 'session_init' || (msg.type === 'spectator_count' && msg.count > 0)) {
        // If host is active, initiate WebRTC offer
        setTimeout(() => this.initiateSpectatorConnection(), 500);
      }

      if (msg.type === 'p2p_signal' && msg.data) {
        const data = msg.data;
        if (data.type === 'answer' && this.spectatorPeer) {
          console.log('[P2P Spectator] Received WebRTC answer from host');
          await this.spectatorPeer.setRemoteDescription(new RTCSessionDescription(data));
          this.updateStatus('Live Connected (15 FPS)', 'emerald');
        } else if (data.type === 'candidate' && this.spectatorPeer && this.spectatorPeer.remoteDescription) {
          try {
            await this.spectatorPeer.addIceCandidate(new RTCIceCandidate(data.candidate));
          } catch (e) {
            console.warn('[P2P Spectator] Candidate add error:', e.message);
          }
        }
      }
    }

    async initiateSpectatorConnection() {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      this.updateStatus('Negotiating Stream...', 'amber');

      if (this.spectatorPeer) {
        try { this.spectatorPeer.close(); } catch (e) {}
      }

      const pc = new RTCPeerConnection(RTC_CONFIG);
      this.spectatorPeer = pc;

      // Add a receive-only video transceiver
      pc.addTransceiver('video', { direction: 'recvonly' });

      pc.ontrack = (event) => {
        console.log('[P2P Spectator] Video track received from candidate!');
        if (this.videoElement && event.streams && event.streams[0]) {
          this.videoElement.srcObject = event.streams[0];
          const placeholder = document.getElementById('p2pPlaceholder');
          if (placeholder) placeholder.classList.add('hidden');
          this.updateStatus('Live Stream Active (15 FPS)', 'emerald');
        }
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
        console.log('[P2P Spectator] Connection state:', pc.connectionState);
        if (pc.connectionState === 'connected') {
          this.updateStatus('Live Connected (15 FPS)', 'emerald');
        } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
          this.updateStatus('Stream Disconnected', 'rose');
          const placeholder = document.getElementById('p2pPlaceholder');
          if (placeholder) placeholder.classList.remove('hidden');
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
      const el = document.getElementById('p2pStreamStatus');
      if (!el) return;
      el.textContent = text;
      el.className = `text-[10px] px-2 py-0.5 rounded-full ${
        color === 'emerald' ? 'bg-emerald-950/80 text-emerald-300 border border-emerald-800/60' :
        color === 'amber' ? 'bg-amber-950/80 text-amber-300 border border-amber-800/60' :
        'bg-rose-950/80 text-rose-300 border border-rose-800/60'
      }`;
    }

    /**
     * Grabs frame directly from the live video element and runs multimodal solver
     */
    triggerRemoteSnap() {
      // Direct high-resolution frame capture from video element
      if (this.videoElement && this.videoElement.videoWidth > 0) {
        console.log(`[P2P Remote Snap] Capturing frame from video (${this.videoElement.videoWidth}x${this.videoElement.videoHeight})...`);
        const canvas = document.createElement('canvas');
        canvas.width = this.videoElement.videoWidth;
        canvas.height = this.videoElement.videoHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(this.videoElement, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);

        if (window.PlanckCodeSnapper && typeof window.PlanckCodeSnapper.solveImage === 'function') {
          window.PlanckCodeSnapper.solveImage(dataUrl);
        } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          // Tell host to snap
          this.ws.send(JSON.stringify({ type: 'p2p_remote_snap', mode: 'solve' }));
        }
      } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        // Fallback: request host to capture desktop
        this.ws.send(JSON.stringify({ type: 'p2p_remote_snap', mode: 'solve' }));
      }
    }
  }

  // Expose singleton instance globally
  window.PlanckP2PStreamer = new PlanckP2PStreamer();

})(window);
